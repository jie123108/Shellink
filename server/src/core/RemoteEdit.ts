import { commitEdit, shellEditScript } from './shellEdit.js'
import crypto from 'node:crypto'
import { config } from '../config.js'
import type { BaseSession } from './BaseSession.js'
import {
  echoProofEcho,
  hasMarkerLine,
  restoreTransferPrompt,
  shellQuote,
  type TransferHistorySource,
  validateRemotePath,
} from './FileTransfer.js'
import { OperationBudget } from './OperationBudget.js'
import { TransferError } from './TransferError.js'
import type { SessionOpLock } from './SessionOpLock.js'

export type EditEngine = 'python3' | 'python' | 'sed'

export interface TextEdit {
  oldText: string
  newText: string
}

export interface RemoteEditResult {
  ok: true
  path: string
  engine: EditEngine
  replaced: number
  durationMs: number
}

/**
 * 远端精确字符串替换脚本（Python 3）。
 * stdin: JSON { "path": "...", "edits": [{ "oldText", "newText" }] }
 * stdout: SP_EDIT:ok:<n> 或 SP_EDIT:err:<code>:<message>
 */
const PYTHON_EDIT_SCRIPT = `
import sys, json, os

def fail(code, msg):
    msg = str(msg).replace("\\n", " ").replace("\\r", " ")
    # Leading \\n: local echo is off by the time this runs, so a bare marker can land
    # glued to a no-newline shell prompt and silently fail the line-anchored match.
    sys.stdout.write("\\nSP_EDIT:err:%s:%s\\n" % (code, msg))
    sys.exit(0)

try:
    payload = json.loads(sys.stdin.read())
except Exception as e:
    fail("bad_payload", e)

path = payload.get("path")
edits = payload.get("edits")
if not isinstance(path, str) or not path:
    fail("bad_path", "path required")
if not isinstance(edits, list) or len(edits) == 0:
    fail("bad_edits", "edits must be a non-empty array")

norm_edits = []
for i, e in enumerate(edits):
    if not isinstance(e, dict):
        fail("bad_edits", "edits[%d] must be object" % i)
    old = e.get("oldText")
    new = e.get("newText")
    if not isinstance(old, str) or not isinstance(new, str):
        fail("bad_edits", "edits[%d] oldText/newText must be strings" % i)
    if len(old) == 0:
        fail("empty_old", "edits[%d].oldText must not be empty" % i)
    # normalize CRLF in patterns to LF for matching against LF-normalized content
    old_n = old.replace("\\r\\n", "\\n").replace("\\r", "\\n")
    new_n = new.replace("\\r\\n", "\\n").replace("\\r", "\\n")
    norm_edits.append((i, old_n, new_n))

try:
    with open(path, "rb") as f:
        data = f.read()
except FileNotFoundError:
    fail("missing", "file not found")
except OSError as e:
    fail("io", e)

bom = b""
if data.startswith(b"\\xef\\xbb\\xbf"):
    bom = b"\\xef\\xbb\\xbf"
    data = data[3:]

try:
    text = data.decode("utf-8")
except UnicodeDecodeError as e:
    fail("encoding", "file is not valid utf-8: %s" % e)

ending = "\\n"
if "\\r\\n" in text:
    ending = "\\r\\n"
elif "\\r" in text and "\\n" not in text:
    ending = "\\r"

content = text.replace("\\r\\n", "\\n").replace("\\r", "\\n")

matches = []
for i, old_n, new_n in norm_edits:
    idx = content.find(old_n)
    if idx < 0:
        if len(norm_edits) == 1:
            fail("not_found", "Could not find the exact text. oldText must match exactly including whitespace.")
        fail("not_found", "Could not find edits[%d]. oldText must match exactly including whitespace." % i)
    if content.find(old_n, idx + 1) >= 0:
        if len(norm_edits) == 1:
            fail("duplicate", "Found multiple occurrences. oldText must be unique. Provide more context.")
        fail("duplicate", "Found multiple occurrences of edits[%d]. Each oldText must be unique." % i)
    matches.append((i, idx, len(old_n), new_n))

matches.sort(key=lambda m: m[1])
for j in range(1, len(matches)):
    prev = matches[j - 1]
    cur = matches[j]
    if prev[1] + prev[2] > cur[1]:
        fail("overlap", "edits[%d] and edits[%d] overlap. Merge them or target disjoint regions." % (prev[0], cur[0]))

new_content = content
for i, idx, length, new_n in reversed(matches):
    new_content = new_content[:idx] + new_n + new_content[idx + length:]

if new_content == content:
    fail("no_change", "No changes made; replacement produced identical content.")

if ending == "\\r\\n":
    out_text = new_content.replace("\\n", "\\r\\n")
elif ending == "\\r":
    out_text = new_content.replace("\\n", "\\r")
else:
    out_text = new_content

out_bytes = bom + out_text.encode("utf-8")
tmp = payload["stage"]
try:
    fd = os.open(tmp, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
except OSError as e:
    fail("write", e)
try:
    with os.fdopen(fd, "wb") as f:
        f.write(out_bytes)
    os.chmod(tmp, os.stat(path).st_mode & 0o7777)
except Exception as e:
    try:
        os.unlink(tmp)
    except Exception:
        pass
    fail("write", e)

sys.stdout.write("\\nSP_EDIT:ok:%d\\n" % len(matches))
`.trim()

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms))
}

export function escapeSedReplacement(s: string): string {
  // Use | as delimiter; escape \, |, & and newlines (newlines rejected earlier)
  return s.replace(/\\/g, '\\\\').replace(/\|/g, '\\|').replace(/&/g, '\\&')
}

export function parseEditResult(output: string): { ok: true; replaced: number } | { ok: false; code: string; message: string } {
  // 只认行首标记，并取最后一次，避免命中命令回显
  const re = /(?:^|\r?\n)SP_EDIT:(ok|err):([^\r\n]*)/g
  let m: RegExpExecArray | null = null
  let last: RegExpExecArray | null = null
  while ((m = re.exec(output)) !== null) last = m
  if (!last) {
    throw new TransferError('Edit result marker was not found (the remote command may have failed or output was truncated)', 502)
  }
  if (last[1] === 'ok') {
    const replaced = Number(last[2])
    if (!Number.isFinite(replaced) || replaced < 1) {
      throw new TransferError('Unable to parse the edit result', 502)
    }
    return { ok: true, replaced }
  }
  const rest = last[2] ?? ''
  const colon = rest.indexOf(':')
  const code = colon >= 0 ? rest.slice(0, colon) : rest
  const message = colon >= 0 ? rest.slice(colon + 1) : rest
  return { ok: false, code: code || 'error', message: message || 'edit failed' }
}

export function mapEditError(code: string, message: string): TransferError {
  const status =
    code === 'missing'
      ? 404
      : code === 'bad_payload' ||
          code === 'bad_path' ||
          code === 'bad_edits' ||
          code === 'empty_old' ||
          code === 'not_found' ||
          code === 'duplicate' ||
          code === 'overlap' ||
          code === 'no_change' ||
          code === 'sed_unsupported'
        ? 400
        : 502
  return new TransferError(message || code, status)
}

export class RemoteEdit {
  private engineCache = new Map<string, EditEngine>()

  constructor(
    private readonly historySource: TransferHistorySource,
    private readonly opLock: SessionOpLock,
  ) {}

  private decodeCache = new Map<string, 'openssl' | 'base64' | 'python3' | 'xxd'>()

  clearSession(sessionId: string): void {
    this.engineCache.delete(sessionId)
    this.decodeCache.delete(sessionId)
  }

  private assertReady(session: BaseSession): void {
    if (session.mode === 'MANUAL') {
      throw new TransferError('Session is in MANUAL mode; file editing was rejected', 409)
    }
    if (session.state !== 'WAITING_INPUT') {
      throw new TransferError(
        `Session state is ${session.state}; files can be edited only while WAITING_INPUT`,
        409,
      )
    }
  }

  /** 加宽 PTY，避免长命令被终端折行插入空格破坏路径/参数 */
  private async widenPty(session: BaseSession, timeoutMs: number, signal?: AbortSignal): Promise<void> {
    try {
      session.applySize(10_000, 50)
    } catch {
      // ignore
    }
    await this.execCapture(
      session,
      'stty cols 10000 rows 50 2>/dev/null || stty cols 2000 rows 50 2>/dev/null || true',
      Math.min(timeoutMs, 10_000),
      signal,
    ).catch(() => {})
  }

  private async execCapture(
    session: BaseSession,
    command: string,
    timeoutMs: number,
    signal?: AbortSignal,
  ): Promise<{ output: string; timedOut: boolean; state: string }> {
    if (signal?.aborted) throw new TransferError('Edit canceled', 499)
    const startSeq = session.lastSeq
    session.write(command.endsWith('\n') || command.endsWith('\r') ? command : command + '\n')
    const { state, timedOut } = await session.waitForStable(timeoutMs, { signal, acceptIdle: false })
    if (signal?.aborted) throw new TransferError('Edit canceled', 499)
    const { text } = this.historySource.history(session.id, startSeq, 50_000)
    return { output: text, timedOut, state }
  }

  private async probeEngine(session: BaseSession, timeoutMs: number, signal?: AbortSignal): Promise<EditEngine> {
    const cached = this.engineCache.get(session.id)
    if (cached) return cached

    // 分行写，避免 80 列折行把标记插空格
    const probe = await this.execCapture(
      session,
      [
        'if command -v python3 >/dev/null 2>&1; then',
        '  echo SP_EDIT_ENGINE:python3',
        'elif command -v python >/dev/null 2>&1 && python -c "import sys; assert sys.version_info[0]>=3" >/dev/null 2>&1; then',
        '  echo SP_EDIT_ENGINE:python',
        'elif command -v sed >/dev/null 2>&1; then',
        '  echo SP_EDIT_ENGINE:sed',
        'else',
        '  echo SP_EDIT_ENGINE:none',
        'fi',
      ].join('\n'),
      Math.min(timeoutMs, 30_000),
      signal,
    )
    if (probe.timedOut) {
      throw new TransferError('Timed out probing remote edit engines', 504)
    }
    const m = (() => {
      const re = /(?:^|\r?\n)SP_EDIT_ENGINE:(python3|python|sed|none)/g
      let last: RegExpExecArray | null = null
      let cur: RegExpExecArray | null
      while ((cur = re.exec(probe.output)) !== null) last = cur
      return last
    })()
    const name = m?.[1]
    if (name === 'python3' || name === 'python' || name === 'sed') {
      this.engineCache.set(session.id, name)
      return name
    }
    throw new TransferError('No remote edit engine is available (requires python3, python>=3, or sed)', 502)
  }

  private async probeDecoder(session: BaseSession, timeoutMs: number, signal?: AbortSignal): Promise<'openssl' | 'base64' | 'python3' | 'xxd'> {
    const cached = this.decodeCache.get(session.id)
    if (cached) return cached
    // Leading \n on each branch: this probe runs after stty -echo in the caller, so a
    // bare `echo` can land glued to a no-newline shell prompt and fail the line-anchored match.
    const probe = await this.execCapture(
      session,
      [
        "if command -v openssl >/dev/null 2>&1; then printf '\\nSP_DEC:openssl\\n'",
        "elif command -v base64 >/dev/null 2>&1; then printf '\\nSP_DEC:base64\\n'",
        "elif command -v python3 >/dev/null 2>&1; then printf '\\nSP_DEC:python3\\n'",
        "elif command -v xxd >/dev/null 2>&1; then printf '\\nSP_DEC:xxd\\n'",
        "else printf '\\nSP_DEC:none\\n'; fi",
      ].join('\n'),
      Math.min(timeoutMs, 15_000),
      signal,
    )
    if (probe.timedOut) throw new TransferError('Timed out probing the remote decoder', 504)
    const m = (() => {
      const re = /(?:^|\r?\n)SP_DEC:(openssl|base64|python3|xxd|none)/g
      let last: RegExpExecArray | null = null
      let cur: RegExpExecArray | null
      while ((cur = re.exec(probe.output)) !== null) last = cur
      return last
    })()
    if (m?.[1] === 'openssl' || m?.[1] === 'base64' || m?.[1] === 'python3' || m?.[1] === 'xxd') {
      this.decodeCache.set(session.id, m[1])
      return m[1]
    }
    throw new TransferError('No remote file decoder is available (requires openssl, base64, python3, or xxd)', 502)
  }

  private async sendAndConfirm(
    session: BaseSession, command: string, marker: string, budget: OperationBudget,
    onCommit?: (ms: number) => void,
  ): Promise<void> {
    const message = 'Timed out writing the remote temporary file'
    const since = session.lastSeq
    budget.remaining(message)
    session.write(command + '\n')
    const end = onCommit ? Date.now() + budget.observeCommit(onCommit) : undefined
    for (;;) {
      const { text } = this.historySource.history(session.id, since, 50_000)
      if (hasMarkerLine(text, marker)) return
      if (hasMarkerLine(text, 'SP_MOVE_FAILED')) throw new TransferError('Could not atomically replace the remote file', 502)
      if (hasMarkerLine(text, 'SP_WRITE_FAILED')) throw new TransferError('Could not decode the remote temporary file', 502)
      if (session.isClosed()) throw new TransferError('Session disconnected during file edit', 502)
      if (end !== undefined && Date.now() >= end) throw new TransferError('Remote edit result could not be confirmed', 504)
      if (budget.signal?.aborted || end === undefined) budget.remaining(message)
      await sleep(8)
    }
  }

  private async writeRemoteBase64File(
    session: BaseSession,
    remotePath: string,
    data: Buffer,
    budget: OperationBudget,
    decoder: 'openssl' | 'base64' | 'python3' | 'xxd',
  ): Promise<void> {
    const token = crypto.randomBytes(8).toString('hex')
    const out = shellQuote(remotePath)
    const b64Name = remotePath + '.b64'
    const quotedB64 = shellQuote(b64Name)
    const encoded = decoder === 'xxd' ? data.toString('hex') : data.toString('base64')
    const marker = `SP_WROTE_${token}`

    // Keep one short, acknowledged line in flight for interactive shells.
    const chunkSize = 768
    for (let i = 0; i < encoded.length; i += chunkSize) {
      const chunk = encoded.slice(i, i + chunkSize)
      const sync = `SP_S_${token}_${i}`
      const append = `printf '%s' '${chunk}' ${i ? '>>' : '>'} ${quotedB64}`
      await this.sendAndConfirm(session,
        `(umask 077; ${append}) && ${echoProofEcho(sync)} || printf '\\nSP_WRITE_FAILED\\n'`, sync, budget)
    }

    const decode = decoder === 'openssl'
      ? `openssl base64 -d -A -in ${quotedB64} -out ${out}`
      : decoder === 'base64'
        ? `base64 -d < ${quotedB64} > ${out}`
        : decoder === 'python3'
          ? `python3 -c ${shellQuote(`import base64; open(${JSON.stringify(remotePath)},"wb").write(base64.b64decode(open(${JSON.stringify(b64Name)},"rb").read()))`)}`
          : `xxd -r -p < ${quotedB64} > ${out}`

    await this.sendAndConfirm(session,
      `(umask 077; ${decode}) && [ "$(wc -c < ${out})" -eq ${data.length} ] && rm -f ${quotedB64} && ${echoProofEcho(marker)} || printf '\\nSP_WRITE_FAILED\\n'`,
      marker, budget)
  }

  private validateShellEdit(edits: TextEdit[]): void {
    if (edits.length !== 1) {
      throw new TransferError(
        'Only sed is available remotely and it does not support multiple edits; install python3 or split this into single-edit operations',
        400,
      )
    }
    const { oldText, newText } = edits[0]!
    if (/[\r\n]/.test(oldText + newText)) {
      throw new TransferError('Only sed is available remotely and it does not support replacements containing newlines; install python3', 400)
    }
    if (oldText.includes('\0') || newText.includes('\0')) {
      throw new TransferError('The shell edit engine cannot edit NUL bytes', 400)
    }
  }

  async edit(
    session: BaseSession,
    remotePath: string,
    edits: TextEdit[],
    timeoutMs = config.editTimeoutMs,
    signal?: AbortSignal,
    onCommit?: (ms: number) => void,
  ): Promise<RemoteEditResult> {
    const pathClean = validateRemotePath(remotePath)
    if (!Array.isArray(edits) || edits.length === 0) {
      throw new TransferError('edits must contain at least one replacement', 400)
    }
    for (let i = 0; i < edits.length; i++) {
      const e = edits[i]!
      if (typeof e.oldText !== 'string' || typeof e.newText !== 'string') {
        throw new TransferError(`edits[${i}].oldText and newText must be strings`, 400)
      }
      if (e.oldText.length === 0) {
        throw new TransferError(`edits[${i}].oldText must not be empty`, 400)
      }
    }

    this.assertReady(session)

    return this.opLock.withLock(session.id, async () => {
      const previousSize = session.terminalSize
      const budget = new OperationBudget('Edit', timeoutMs, signal)
      budget.remaining()
      const token = crypto.randomBytes(12).toString('hex')
      const dest = pathClean.startsWith('/') ? pathClean : './' + pathClean
      const stage = dest.slice(0, dest.lastIndexOf('/') + 1) + '.shellink-edit-' + token
      const files: string[] = []
      let interrupted = false
      let committed = false
      session.beginInternal()
      try {
        const engine = await this.probeEngine(session, budget.remaining(), signal)
        this.assertReady(session)
        if (engine === 'sed') this.validateShellEdit(edits)
        if (engine !== 'sed') {
          await this.widenPty(session, budget.remaining(), signal)
          const echo = await this.execCapture(session, 'stty -echo 2>/dev/null || true', Math.min(10_000, budget.remaining()), signal)
          if (echo.timedOut) throw new TransferError('Remote edit timed out', 504)
          this.assertReady(session)
        }
        const decoder = await this.probeDecoder(session, budget.remaining(), signal)
        this.assertReady(session)

        const script = `/tmp/spe${token}.${engine === 'sed' ? 'sh' : 'py'}`
        files.push(script, script + '.b64', stage)
        const source = engine === 'sed'
          ? shellEditScript(pathClean, edits[0]!.oldText, edits[0]!.newText, stage)
          : PYTHON_EDIT_SCRIPT
        await this.writeRemoteBase64File(session, script, Buffer.from(source), budget, decoder)
        let prepare = `/bin/sh ${shellQuote(script)}`
        if (engine !== 'sed') {
          const payload = `/tmp/spe${token}.json`
          files.push(payload, payload + '.b64')
          const bytes = Buffer.from(JSON.stringify({ path: pathClean, edits, stage }))
          await this.writeRemoteBase64File(session, payload, bytes, budget, decoder)
          prepare = `${engine} ${shellQuote(script)} < ${shellQuote(payload)}`
        }

        // A slow script may only produce a candidate. Commit separately,
        // after validating the result and checking the caller's deadline.
        // The previous marker precedes its prompt. Consume that transition
        // first so it cannot finish the wait for a slower Python process.
        if (session.state !== 'WAITING_INPUT') {
          const prompt = await session.waitForStable(budget.remaining(), { signal, acceptIdle: false })
          if (prompt.timedOut) {
            budget.remaining()
            throw new TransferError('Remote edit timed out', 504)
          }
        }
        this.assertReady(session)
        const r = await this.execCapture(session, prepare, budget.remaining(), signal)
        if (r.timedOut) throw new TransferError('Remote edit timed out', 504)
        const parsed = parseEditResult(r.output)
        if (!parsed.ok) throw mapEditError(parsed.code, parsed.message)
        const marker = `SP_EDIT_MOVED_${token}`
        await this.sendAndConfirm(session, commitEdit(pathClean, stage, marker), marker, budget, onCommit)
        committed = true
        return { ok: true, path: pathClean, engine, replaced: parsed.replaced, durationMs: Date.now() - budget.start }
      } catch (error) {
        interrupted = error instanceof TransferError && [499, 504].includes(error.statusCode)
        throw error
      } finally {
        if (!session.isClosed()) {
          try {
            if (interrupted) session.write('\u0003')
            session.discardPendingLine()
            if (files.length) session.write(`rm -f ${files.map(shellQuote).join(' ')}\n`)
          } catch { /* session closed */ }
        }
        if (!session.isClosed()) session.restoreSize(previousSize)
        if (committed) await restoreTransferPrompt(session, this.historySource, budget)
        else {
          session.endInternal()
          if (!session.isClosed() && session.state !== 'DISCONNECTED') {
            await this.execCapture(session, 'stty echo 2>/dev/null || true', budget.cleanupMs()).catch(() => {})
          }
        }
      }
    }, undefined, 'transfer', signal)
  }
}
