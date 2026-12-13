import { sessionManager } from '../core/SessionManager.js'
import crypto from 'node:crypto'
import fs from 'node:fs'
import net from 'node:net'
import path from 'node:path'
import { AppError, FrameDecoder, FrameKind, ProtocolError, RpcErrorCode, encodeFrame, type RpcEvent, type RpcRequest, type RpcResponse } from '@shellink/protocol'
import { config } from '../config.js'
import { sessionService } from '../services/SessionService.js'
import { SystemService } from '../services/SystemService.js'
import { RpcDispatcher, eventBus, subscriptionEventNames, type SubscriptionEventName, type SubscriptionSink } from './RpcDispatcher.js'

interface Subscription { cleanup: () => void }

async function assertStaleSocket(socketPath: string): Promise<void> {
  await new Promise<void>((resolve, reject) => {
    const socket = net.createConnection(socketPath)
    socket.once('connect', () => {
      socket.destroy()
      reject(new Error('Shellink daemon is already running'))
    })
    socket.once('error', (error: NodeJS.ErrnoException) => {
      if (error.code === 'ECONNREFUSED' || error.code === 'ENOENT') resolve()
      else reject(error)
    })
    socket.setTimeout(300, () => {
      socket.destroy()
      reject(new Error(`Timed out probing existing socket at ${socketPath}`))
    })
  })
}

function sameSocket(left: fs.Stats | undefined, right: fs.Stats | undefined): boolean {
  return !!left && !!right && left.isSocket() && right.isSocket() && left.dev === right.dev && left.ino === right.ino
}

function privateBindPath(socketPath: string): string {
  const dir = path.dirname(socketPath)
  const maxBytes = process.platform === 'darwin' ? 103 : 107
  if (Buffer.byteLength(socketPath) > maxBytes) throw new Error(`Unix socket path is too long: ${socketPath}`)
  const available = maxBytes - Buffer.byteLength(path.join(dir, '/'))
  for (let i = 0; i < 32; i++) {
    const name = crypto.randomBytes(12).toString('base64url').slice(0, available)
    const candidate = path.join(dir, name)
    if (candidate !== socketPath && !fs.lstatSync(candidate, { throwIfNoEntry: false })) return candidate
  }
  throw new Error(`Unable to allocate a private socket name in ${dir}`)
}

export class ShellinkSocketServer {
  private server?: net.Server
  private readonly connections = new Set<net.Socket>()
  private identity?: fs.Stats
  private monitor?: NodeJS.Timeout
  private repairing?: Promise<void>
  private lastWarning?: string
  private readonly socketPath = config.socketPath
  private readonly dispatcher: RpcDispatcher

  constructor(requestStop: () => void) {
    this.dispatcher = new RpcDispatcher(new SystemService(requestStop))
  }

  async listen(): Promise<void> {
    const existing = fs.lstatSync(this.socketPath, { throwIfNoEntry: false })
    if (existing) {
      if (!existing.isSocket()) throw new Error(`Refusing to remove a non-socket path: ${this.socketPath}`)
      await assertStaleSocket(this.socketPath)
      const current = fs.lstatSync(this.socketPath, { throwIfNoEntry: false })
      if (sameSocket(existing, current)) fs.unlinkSync(this.socketPath)
    }
    await this.bind()
    this.monitor = setInterval(() => {
      this.repairing ??= this.checkPath().catch((error: Error) => {
        if (error.message !== this.lastWarning) console.warn('[Shellink] Unix socket recovery:', error.message)
        this.lastWarning = error.message
      }).finally(() => { this.repairing = undefined })
    }, 1000).unref()
  }

  private async checkPath(): Promise<void> {
    const current = fs.lstatSync(this.socketPath, { throwIfNoEntry: false })
    if (current) {
      if (!sameSocket(this.identity, current)) throw new Error(`Another entry occupies ${this.socketPath}`)
    } else {
      await this.bind()
      console.log(`[Shellink] Restored Unix socket: ${this.socketPath}`)
    }
    this.lastWarning = undefined
  }

  private async bind(): Promise<void> {
    const dir = path.dirname(this.socketPath)
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 })
    fs.chmodSync(dir, 0o700)
    // net.Server.close() can unlink its bind pathname. Bind under a private
    // name so retiring a listener can never unlink the public endpoint.
    const bindPath = privateBindPath(this.socketPath)
    const server = net.createServer((socket) => this.handle(socket))
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject)
      server.listen(bindPath, () => { server.off('error', reject); resolve() })
    })
    try {
      fs.chmodSync(bindPath, 0o600)
      const identity = fs.lstatSync(bindPath)
      // link() publishes exclusively, including if a foreign endpoint appeared
      // while listen() was pending. Both names are on the same filesystem.
      fs.linkSync(bindPath, this.socketPath)
      this.identity = identity
    } catch (error) {
      server.close()
      throw error
    }
    this.server?.close()
    this.server = server
    // The public endpoint is live. A cleanup failure must not retire it.
    try { fs.unlinkSync(bindPath) } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') console.warn('[Shellink] Private socket cleanup:', error)
    }
  }

  async close(): Promise<void> {
    clearInterval(this.monitor)
    await this.repairing
    const server = this.server
    if (!server) return
    this.server = undefined
    try {
      const current = fs.lstatSync(this.socketPath, { throwIfNoEntry: false })
      if (sameSocket(this.identity, current)) fs.unlinkSync(this.socketPath)
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') console.warn('[Shellink] Unix socket cleanup:', error)
    }
    const timer = setTimeout(() => {
      for (const socket of this.connections) socket.destroy()
    }, 100).unref()
    await new Promise<void>((resolve) => server.close(() => resolve()))
    // Clients of a retired listener also belong to this daemon.
    for (const socket of this.connections) socket.destroy()
    clearTimeout(timer)
  }

  private handle(socket: net.Socket): void {
    this.connections.add(socket)
    const decoder = new FrameDecoder(config.maxFrameBytes)
    let helloComplete = false
    let closing = false
    const subscriptions = new Map<string, Subscription>()

    const send = (kind: FrameKind, payload: unknown): boolean => {
      if (socket.destroyed || closing) return false
      const frame = encodeFrame(kind, payload, config.maxFrameBytes)
      if (socket.writableLength + frame.length > config.socketMaxQueueBytes) {
        closing = true
        socket.destroy(new Error('socket client write queue exceeded'))
        return false
      }
      socket.write(frame)
      return true
    }

    const sink: SubscriptionSink = {
      addSubscription: (sessionId, replay) => {
        const subscriptionId = crypto.randomUUID()
        const handlers: Array<[SubscriptionEventName, (event: any) => void]> = []
        // Per-subscription: hide transfer/edit protocol traffic from live terminal sinks.
        let hidingInternal = false
        for (const name of subscriptionEventNames) {
          const handler = (data: any) => {
            if (sessionId && data.sessionId !== sessionId) return
            if (name === 'session.data') {
              if (data.direction !== 'output') return
              if (data.internal) {
                if (!hidingInternal) {
                  hidingInternal = true
                  send(FrameKind.Event, {
                    subscriptionId,
                    event: name,
                    data: {
                      sessionId: data.sessionId,
                      direction: 'output',
                      raw: '\r\n[shellink] file transfer in progress...\r\n',
                      plain: '\n[shellink] file transfer in progress...\n',
                      internal: false,
                    },
                  } satisfies RpcEvent)
                }
                return
              }
              if (hidingInternal) {
                hidingInternal = false
                send(FrameKind.Event, {
                  subscriptionId,
                  event: name,
                  data: {
                    sessionId: data.sessionId,
                    direction: 'output',
                    raw: '\r\n[shellink] transfer output hidden\r\n',
                    plain: '\n[shellink] transfer output hidden\n',
                    internal: false,
                  },
                } satisfies RpcEvent)
              }
            }
            const event: RpcEvent = { subscriptionId, event: name, data }
            if (typeof data.seq === 'number') event.seq = data.seq
            send(FrameKind.Event, event)
          }
          eventBus().on(name, handler)
          handlers.push([name, handler])
        }
        const cleanup = () => { for (const [name, handler] of handlers) eventBus().off(name, handler) }
        subscriptions.set(subscriptionId, { cleanup })
        let initial: unknown = { sessions: sessionService.list() }
        if (sessionId) initial = { state: sessionService.state(sessionId), replay: replay ? sessionService.rawHistory(sessionId) : undefined }
        return { subscriptionId, initial }
      },
      removeSubscription: (id) => {
        const subscription = subscriptions.get(id)
        if (!subscription) return false
        subscription.cleanup(); subscriptions.delete(id); return true
      },
    }

    socket.on('data', (chunk) => {
      try {
        for (const frame of decoder.push(typeof chunk === 'string' ? Buffer.from(chunk) : chunk)) {
          if (frame.kind !== FrameKind.Request) throw new ProtocolError('Client may only send request frames')
          const request = frame.payload as Partial<RpcRequest>
          if ((typeof request.id !== 'string' && typeof request.id !== 'number') || typeof request.method !== 'string') throw new ProtocolError('Invalid request envelope')
          if (!helloComplete && request.method !== 'system.hello') throw new ProtocolError('First request must be system.hello')
          void this.dispatcher.dispatch(request.method, request.params, sink).then((result) => {
            if (request.method === 'system.hello') helloComplete = true
            send(FrameKind.Response, { id: request.id!, ok: true, result } satisfies RpcResponse)
          }).catch((error) => {
            const appError = error instanceof AppError ? error : new AppError(RpcErrorCode.INTERNAL_ERROR, error instanceof Error ? error.message : 'Internal error', 500)
            send(FrameKind.Response, { id: request.id!, ok: false, error: appError.toJSON() } satisfies RpcResponse)
            if (request.method === 'system.hello') setImmediate(() => socket.destroy())
          })
        }
      } catch (error) {
        const appError = new AppError(RpcErrorCode.PROTOCOL_ERROR, error instanceof Error ? error.message : 'Protocol error', 400)
        send(FrameKind.Response, { id: 0, ok: false, error: appError.toJSON() })
        setImmediate(() => socket.destroy())
      }
    })
    socket.on('end', () => { try { decoder.finish() } catch { socket.destroy() } })
    socket.on('error', () => {})
    socket.on('close', () => {
      this.connections.delete(socket)
      sessionManager.releaseSizes(sink)
      for (const subscription of subscriptions.values()) subscription.cleanup()
      subscriptions.clear()
    })
  }
}
