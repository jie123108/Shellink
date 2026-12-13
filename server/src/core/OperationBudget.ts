import type { BaseSession } from './BaseSession.js'
import { TransferError } from './TransferError.js'

/** A single time budget for all probes, retries, data and the final commit. */
export class OperationBudget {
  readonly start = Date.now()
  private readonly until: number

  constructor(
    private readonly name: 'Edit' | 'Upload' | 'Download',
    timeoutMs: number,
    readonly signal?: AbortSignal,
  ) {
    this.until = this.start + timeoutMs
  }

  remaining(message = `${this.name} timed out`): number {
    if (this.signal?.aborted) throw new TransferError(`${this.name} canceled`, 499)
    const ms = this.until - Date.now()
    if (ms <= 0) throw new TransferError(message, 504)
    return ms
  }

  // Once the rename has been sent, an RPC timeout can no longer promise
  // the original is intact. Only observe its result, never resend the write.
  observeCommit(onCommit?: (remaining: number) => void): number {
    const ms = Math.max(0, this.until - Date.now())
    if (!onCommit) return ms
    onCommit(ms)
    return ms + 30_000
  }

  // Leave room for the RPC reply within the CLI's additional 1s. Once the
  // budget expires only interrupt, cleanup and terminal restoration may run.
  cleanupMs(): number {
    const left = this.signal?.aborted ? 0 : this.until - Date.now()
    return Math.max(1, Math.min(5000, left + 600))
  }

  async drain(session: BaseSession): Promise<void> {
    const ms = this.remaining()
    let timer: ReturnType<typeof setTimeout> | undefined
    let onAbort: () => void
    const stop = new Promise<void>((_, reject) => {
      onAbort = () => reject(new TransferError(`${this.name} canceled`, 499))
      this.signal?.addEventListener('abort', onAbort, { once: true })
      timer = setTimeout(() => reject(new TransferError(`${this.name} timed out`, 504)), ms)
    })
    try {
      await Promise.race([session.drain(), stop])
    } finally {
      clearTimeout(timer)
      this.signal?.removeEventListener('abort', onAbort!)
    }
  }
}
