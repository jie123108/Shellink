import fs from 'node:fs'
import type { FastifyInstance } from 'fastify'
import { buildApp } from './app.js'
import { config } from './config.js'
import { sessionManager } from './core/SessionManager.js'
import { acquireDaemonLock, closeDatabase } from './db/index.js'
import { ShellinkSocketServer } from './socket/SocketServer.js'
import { setupWsGateway } from './ws/gateway.js'

export class Runtime {
  private http: FastifyInstance | null = null
  private readonly socket = new ShellinkSocketServer(() => void this.stop())
  private releaseLock?: () => void
  private starting?: Promise<void>
  private stopping: Promise<void> | null = null

  start(): Promise<void> {
    return this.starting ??= this.startRuntime()
  }

  private async startRuntime(): Promise<void> {
    this.releaseLock = acquireDaemonLock()
    try {
      if (config.httpEnabled) {
        this.http = await buildApp({ skipMarkStale: true })
        await this.http.listen({ port: config.port, host: config.host })
      }
      await this.socket.listen()
      if (this.http) setupWsGateway(this.http.server)
      sessionManager.markStaleSessions()
      fs.writeFileSync(config.pidPath, `${process.pid}\n`, { mode: 0o600 })
    } catch (error) {
      try {
        await this.socket.close()
        await this.http?.close()
      } finally {
        this.releaseLock()
        this.releaseLock = undefined
      }
      throw error
    }
  }

  stop(): Promise<void> {
    if (this.stopping) return this.stopping
    this.stopping = this.shutdown().finally(() => {
      this.releaseLock?.()
      this.releaseLock = undefined
    })
    return this.stopping
  }

  private async shutdown(): Promise<void> {
    try { await this.starting } catch { return }
    if (!this.releaseLock) return
    await this.socket.close()
    if (this.http) await this.http.close()
    for (const item of sessionManager.list()) {
      if (!item.active || typeof item.id !== 'string') continue
      sessionManager.get(item.id)?.close('Shellink daemon shut down')
    }
    sessionManager.flushHistory()
    closeDatabase()
    try { fs.unlinkSync(config.pidPath) } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
    }
  }
}
