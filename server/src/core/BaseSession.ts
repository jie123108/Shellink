import { config } from '../config.js'
import { stripAnsi } from './ansi.js'
import { bus } from './events.js'
import type { SessionState, InteractionMode } from './types.js'

export interface BaseSessionConfig {
  id: string
  profileId: string
  profileName: string
  term: string
  cols: number
  rows: number
  promptRegex?: string | null
}

const DEFAULT_PROMPT_REGEX = /[$#>%](\s|\u00a0)*$/

/**
 * Shared session logic: output pipeline, silence state machine, history, waitForStable.
 * Subclasses implement the transport (ssh2 / local PTY).
 */
export abstract class BaseSession {
  readonly id: string

  state: SessionState = 'CONNECTING'
  mode: InteractionMode = 'AUTO'
  lastSeq = 0
  readonly createdAt = Date.now()
  /** Local PTY queues need a chance to drain after each data line. */
  readonly transferLinesPerWrite: number = 1

  protected closed = false
  private silenceTimer: NodeJS.Timeout | null = null

  /** Rolling plain-text buffer for prompt detection and the state API. */
  private recentPlain = ''
  /** Non-internal output only — what Agents see via recentOutput(). */
  private recentPublicPlain = ''
  /** Nesting depth for transfer/edit protocol traffic (beginInternal/endInternal). */
  private internalDepth = 0
  /** Until the first prompt is seen, keep the session in CONNECTING. */
  protected loginPhase = true
  private promptRegex: RegExp
  private primaryPrompt: string | undefined
  private size: { cols: number; rows: number }
  private resizeOwner?: { connection: object; previous: { cols: number; rows: number } }

  constructor(protected readonly base: BaseSessionConfig) {
    this.id = base.id
    this.size = { cols: base.cols, rows: base.rows }
    this.promptRegex = base.promptRegex ? new RegExp(base.promptRegex) : DEFAULT_PROMPT_REGEX
  }

  /** Establish the connection / start the process. */
  abstract connect(): void

  /** Write raw data to the underlying transport. */
  protected abstract writeRaw(data: string): void

  abstract resize(cols: number, rows: number): void

  abstract close(reason?: string): void

  get terminalSize() { return { ...this.size } }

  applySize(cols: number, rows: number): void {
    this.resize(cols, rows)
    this.size = { cols, rows }
  }

  restoreSize(previous: { cols: number; rows: number }): void {
    if (this.size.cols === previous.cols && this.size.rows === previous.rows) return
    try { this.applySize(previous.cols, previous.rows) } catch { /* transport closed */ }
  }

  resizeFrom(connection: object, cols: number, rows: number): void {
    if (this.mode !== 'MANUAL' || this.isInternal() || this.closed) return
    if (this.resizeOwner && this.resizeOwner.connection !== connection) return
    this.resizeOwner ??= { connection, previous: this.terminalSize }
    this.applySize(cols, rows)
  }

  releaseSize(connection: object): void {
    if (this.resizeOwner?.connection !== connection) return
    const { cols, rows } = this.resizeOwner.previous
    this.resizeOwner = undefined
    if (!this.closed) this.applySize(cols, rows)
  }

  /** Mark subsequent input/output as internal transfer/edit protocol traffic. */
  beginInternal(): void {
    this.internalDepth += 1
  }

  /** Leave an internal transfer/edit region opened by beginInternal. */
  endInternal(): void {
    if (this.internalDepth > 0) this.internalDepth -= 1
  }

  /** Whether the session is currently recording internal protocol traffic. */
  isInternal(): boolean {
    return this.internalDepth > 0
  }

  /**
   * Discard any partial line in the remote readline buffer (Ctrl+U).
   * Used after stty -echo transfers: xterm OSC color replies can land as
   * buffered input and otherwise execute as junk commands on the next Enter.
   */
  discardPendingLine(): void {
    try {
      this.write('\u0015', { record: false })
    } catch {
      // session may already be closed
    }
  }

  /**
   * Inject output into history/WS without writing to the PTY.
   * Used to put a visual break after a hidden internal transfer region.
   */
  emitDisplayOutput(text: string): void {
    if (this.closed || !text) return
    const plain = stripAnsi(text)
    this.appendRecent(plain)
    this.recordChunk('output', text, plain)
  }

  /** Write to the terminal (AI input / Web manual input / exec). */
  write(data: string, opts: { direction?: 'input'; record?: boolean } = {}): void {
    if (opts.record !== false) {
      this.recordChunk('input', data, data)
    }
    this.writeRaw(data)
  }

  setMode(mode: InteractionMode): void {
    if (this.mode === mode) return
    if (mode === 'AUTO' && this.resizeOwner) this.releaseSize(this.resizeOwner.connection)
    this.mode = mode
    bus.emit('session.mode', { sessionId: this.id, mode })
  }

  /** Whether the underlying transport has been closed. */
  isClosed(): boolean {
    return this.closed
  }

  /**
   * Wait until the session reaches a stable state. exec defaults to not treating IDLE
   * as done. An aborted `signal` resolves immediately with `timedOut: true` — callers
   * treat that the same as a real timeout, which lets long-running transfer/edit waits
   * stop as soon as the caller cancels instead of blocking until timeoutMs elapses.
   */
  waitForStable(
    timeoutMs: number,
    opts: { acceptIdle?: boolean; signal?: AbortSignal } = {},
  ): Promise<{ state: SessionState; timedOut: boolean }> {
    const acceptIdle = opts.acceptIdle !== false
    return new Promise((resolve) => {
      if (this.state === 'DISCONNECTED') {
        resolve({ state: this.state, timedOut: false })
        return
      }
      if (opts.signal?.aborted) {
        resolve({ state: this.state, timedOut: true })
        return
      }
      const onState = (e: { sessionId: string; state: SessionState }) => {
        if (e.sessionId !== this.id) return
        const done =
          e.state === 'WAITING_INPUT' ||
          e.state === 'DISCONNECTED' ||
          (acceptIdle && e.state === 'IDLE')
        if (done) {
          cleanup()
          resolve({ state: e.state, timedOut: false })
        }
      }
      const onAbort = () => {
        cleanup()
        resolve({ state: this.state, timedOut: true })
      }
      const timer = setTimeout(() => {
        cleanup()
        resolve({ state: this.state, timedOut: true })
      }, timeoutMs)
      const cleanup = () => {
        clearTimeout(timer)
        bus.off('session.state', onState)
        opts.signal?.removeEventListener('abort', onAbort)
      }
      bus.on('session.state', onState)
      opts.signal?.addEventListener('abort', onAbort)
    })
  }

  /**
   * Optional backpressure hook for local-process transports. Bun's expect/pipe
   * transports can silently drop input bytes when written faster than the OS pipe
   * drains; overriding subclasses resolve once queued writes have flushed. SSH and
   * mocked sessions have no such risk and resolve immediately.
   */
  drain(): Promise<void> {
    return Promise.resolve()
  }

  /** Return the last N lines of recent plain output (excluding internal transfer traffic). */
  recentOutput(maxLines = 15): string {
    const lines = this.recentPublicPlain.split('\n')
    return lines.slice(-maxLines).join('\n')
  }

  // ---------- Output pipeline for subclasses ----------

  protected handleOutput(raw: string): void {
    if (this.closed) return
    const plain = stripAnsi(raw)
    this.appendRecent(plain)
    this.recordChunk('output', raw, plain)
    this.transition('OUTPUTTING')
    this.resetSilenceTimer()
  }

  /** Synthetic connection-phase output (e.g. auth prompts) also goes to history and the Web terminal. */
  protected emitSyntheticOutput(text: string): void {
    const plain = stripAnsi(text)
    this.appendRecent(plain)
    this.recordChunk('output', text, plain)
    this.resetSilenceTimer()
  }

  protected recordChunk(direction: 'output' | 'input', raw: string, plain: string): void {
    this.lastSeq += 1
    bus.emit('session.data', {
      sessionId: this.id,
      seq: this.lastSeq,
      direction,
      raw,
      plain,
      internal: this.internalDepth > 0,
    })
  }

  protected handleClose(reason: string, exitCode: number | null): void {
    if (this.closed) return
    this.closed = true
    if (this.silenceTimer) clearTimeout(this.silenceTimer)
    this.transition('DISCONNECTED')
    bus.emit('session.closed', { sessionId: this.id, reason, exitCode })
  }

  protected completeLogin(): void {
    this.loginPhase = false
  }

  // ---------- Internals ----------

  private appendRecent(plain: string): void {
    // Prompt detection must see the real PTY stream, including transfer markers.
    this.recentPlain = (this.recentPlain + plain).slice(-16_384)
    if (this.internalDepth === 0) {
      this.recentPublicPlain = (this.recentPublicPlain + plain).slice(-16_384)
    }
  }

  private resetSilenceTimer(): void {
    if (this.silenceTimer) clearTimeout(this.silenceTimer)
    this.silenceTimer = setTimeout(() => this.evaluateSilence(), config.silenceThresholdMs)
  }

  /** State evaluation after output has been silent for the threshold. */
  private evaluateSilence(): void {
    if (this.closed) return
    const lines = this.recentPlain.split('\n')
    const lastLine = lines[lines.length - 1] ?? ''
    let atPrompt = this.promptRegex.test(lastLine)
    if (atPrompt && !this.base.promptRegex) {
      const line = lastLine.trimEnd()
      // A percentage is common in no-newline progress output. A lone ">"
      // after a shell prompt is PS2, but can also be a CLI's primary prompt.
      if (/(?:^|[^\p{L}\d])\d+(?:[.,]\d+)?\s*%$/u.test(line)) atPrompt = false
      if (line.trim() === '>' && !this.loginPhase && this.primaryPrompt !== '>') atPrompt = false
      if (atPrompt) this.primaryPrompt = line.trim()
    }

    if (this.loginPhase) {
      if (atPrompt) {
        this.completeLogin()
        this.transition('WAITING_INPUT')
      } else {
        this.transition('CONNECTING')
      }
      return
    }
    this.transition(atPrompt ? 'WAITING_INPUT' : 'IDLE')
  }

  protected transition(next: SessionState): void {
    // During login, keep CONNECTING except for disconnect.
    if (this.loginPhase && next === 'OUTPUTTING') next = 'CONNECTING'
    if (this.state === next) return
    const prev = this.state
    this.state = next
    bus.emit('session.state', { sessionId: this.id, state: next, prevState: prev, at: Date.now() })
  }
}
