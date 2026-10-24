import crypto from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

export function parseMasterKey(hex: string | undefined): Buffer {
  if (!hex) {
    console.warn('[Shellink] Warning: SHELLINK_MASTER_KEY is not set. Credentials will use an insecure default key. Set a 32-byte hex master key in production.')
    return crypto.createHash('sha256').update('shellink-insecure-default-key').digest()
  }
  if (!/^[0-9a-fA-F]{64}$/.test(hex)) throw new Error('SHELLINK_MASTER_KEY must be a 32-byte hex string (64 hex characters)')
  return Buffer.from(hex, 'hex')
}

function defaultDataHome(): string {
  if (process.env.SHELLINK_HOME) return path.resolve(process.env.SHELLINK_HOME)
  if (process.env.SHELLINK_DB) return path.dirname(path.resolve(process.env.SHELLINK_DB))
  return path.join(os.homedir(), '.Shellink')
}

function defaultSocketPath(): string {
  if (process.env.SHELLINK_SOCKET) return path.resolve(process.env.SHELLINK_SOCKET)
  const uid = typeof process.getuid === 'function' ? process.getuid() : 0
  if (process.platform === 'darwin') return path.join(process.env.TMPDIR ?? os.tmpdir(), `shellink-${uid}`, 'shellink.sock')
  if (process.env.XDG_RUNTIME_DIR) return path.join(process.env.XDG_RUNTIME_DIR, 'shellink', 'shellink.sock')
  return path.join('/tmp', `shellink-${uid}`, 'shellink.sock')
}

export function loadMasterKey(home: string, envHex = process.env.SHELLINK_MASTER_KEY): Buffer {
  fs.mkdirSync(home, { recursive: true, mode: 0o700 })
  const keyPath = path.join(home, 'master.key')
  const envKey = envHex ? parseMasterKey(envHex) : undefined
  if (fs.existsSync(keyPath)) {
    const stat = fs.statSync(keyPath)
    if ((stat.mode & 0o777) !== 0o600) throw new Error(`${keyPath} permissions must be 0600`)
    const stored = parseMasterKey(fs.readFileSync(keyPath, 'utf8').trim())
    if (envKey && !crypto.timingSafeEqual(stored, envKey)) throw new Error('SHELLINK_MASTER_KEY does not match the existing master.key')
    return stored
  }
  const key = envKey ?? crypto.randomBytes(32)
  fs.writeFileSync(keyPath, key.toString('hex') + '\n', { mode: 0o600, flag: 'wx' })
  return key
}

/** Parse a tri-state boolean env var: unset → undefined, otherwise true/false. */
export function parseOptionalBool(raw: string | undefined, name: string): boolean | undefined {
  if (raw === undefined || raw === '') return undefined
  const v = raw.trim().toLowerCase()
  if (['1', 'true', 'yes', 'on'].includes(v)) return true
  if (['0', 'false', 'no', 'off'].includes(v)) return false
  throw new Error(`${name} must be a boolean (true/false)`)
}

const dataHome = defaultDataHome()
const socketPath = defaultSocketPath()
export function parseIntegerEnv(name: string, raw: string | undefined, fallback: number, min: number, max: number): number {
  const value = raw === undefined || raw.trim() === '' ? fallback : Number(raw)
  if (!Number.isSafeInteger(value) || value < min || value > max) {
    throw new Error(`${name} must be an integer between ${min} and ${max}; got ${raw ?? String(fallback)}`)
  }
  return value
}

const maxFrameBytes = parseIntegerEnv('SHELLINK_MAX_FRAME_BYTES', process.env.SHELLINK_MAX_FRAME_BYTES, 16 * 1024 * 1024, 1024, 256 * 1024 * 1024)
const transferMaxBytes = parseIntegerEnv('SHELLINK_TRANSFER_MAX_BYTES', process.env.SHELLINK_TRANSFER_MAX_BYTES, 6_291_456, 0, maxFrameBytes)
const host = process.env.SHELLINK_HOST ?? '127.0.0.1'
const token = process.env.SHELLINK_TOKEN ?? 'change-me'
const hostIsLoopback = ['127.0.0.1', '::1', 'localhost'].includes(host.toLowerCase())
if (!hostIsLoopback && (!process.env.SHELLINK_TOKEN || token === 'change-me')) {
  throw new Error('SHELLINK_TOKEN must be explicitly set to a non-default value when SHELLINK_HOST is not loopback')
}

export const config = {
  dataHome,
  socketPath,
  logPath: path.resolve(process.env.SHELLINK_LOG ?? path.join(dataHome, 'shellink.log')),
  pidPath: path.join(dataHome, 'shellink.pid'),
  // Port 0 remains supported for tests and callers that request an ephemeral port.
  port: parseIntegerEnv('SHELLINK_PORT', process.env.SHELLINK_PORT, 7070, 0, 65535),
  host,
  httpEnabled: !['0', 'false', 'no'].includes((process.env.SHELLINK_HTTP_ENABLED ?? 'true').toLowerCase()),
  token,
  corsOrigins: (process.env.SHELLINK_CORS_ORIGINS ?? '').split(',').map((value) => value.trim()).filter(Boolean),
  /**
   * Force whether sensitive ops (session record delete/purge) require a Bearer token.
   * `undefined` = derive from whether the request is local.
   */
  requireTokenForSensitiveOps: parseOptionalBool(
    process.env.SHELLINK_REQUIRE_TOKEN_FOR_SENSITIVE_OPS,
    'SHELLINK_REQUIRE_TOKEN_FOR_SENSITIVE_OPS',
  ),
  masterKey: loadMasterKey(dataHome),
  dbPath: path.resolve(process.env.SHELLINK_DB ?? path.join(dataHome, 'shellink.db')),
  maxFrameBytes,
  socketMaxQueueBytes: parseIntegerEnv('SHELLINK_SOCKET_MAX_QUEUE_BYTES', process.env.SHELLINK_SOCKET_MAX_QUEUE_BYTES, 4 * 1024 * 1024, 1024, 256 * 1024 * 1024),
  silenceThresholdMs: parseIntegerEnv('SHELLINK_SILENCE_MS', process.env.SHELLINK_SILENCE_MS, 800, 1, 3_600_000),
  execDefaultTimeoutMs: parseIntegerEnv('SHELLINK_EXEC_TIMEOUT_MS', process.env.SHELLINK_EXEC_TIMEOUT_MS, 20_000, 1_000, 600_000),
  transferMaxBytes,
  transferTimeoutMs: parseIntegerEnv('SHELLINK_TRANSFER_TIMEOUT_MS', process.env.SHELLINK_TRANSFER_TIMEOUT_MS, 120_000, 1_000, 600_000),
  editTimeoutMs: parseIntegerEnv('SHELLINK_EDIT_TIMEOUT_MS', process.env.SHELLINK_EDIT_TIMEOUT_MS, 25_000, 1_000, 600_000),
  sshReadyTimeoutMs: parseIntegerEnv('SHELLINK_SSH_READY_TIMEOUT_MS', process.env.SHELLINK_SSH_READY_TIMEOUT_MS, 30_000, 1_000, 600_000),
}

export function webUiUrl(): string {
  const host = config.host === '0.0.0.0' || config.host === '::' ? '127.0.0.1' : config.host
  return `http://${host}:${config.port}/shellink/ui/`
}
