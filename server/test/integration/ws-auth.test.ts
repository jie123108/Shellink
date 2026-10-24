import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import type { FastifyInstance } from 'fastify'
import { WebSocket } from 'ws'
import { buildApp } from '../../src/app.js'
import { setupWsGateway } from '../../src/ws/gateway.js'

describe('Web UI WebSocket authentication', () => {
  let app: FastifyInstance
  let wsBase: string
  const headers = { host: 'shellink.example', origin: 'https://shellink.example' }

  beforeAll(async () => {
    app = await buildApp({ logger: false, skipMarkStale: true })
    await app.listen({ host: '127.0.0.1', port: 0 })
    setupWsGateway(app.server)
    const address = app.server.address() as { port: number }
    wsBase = `ws://127.0.0.1:${address.port}`
  })

  afterAll(async () => { await app.close() })

  function issue(path = '/shellink/ws/events', extra: Record<string, string> = {}) {
    return app.inject({
      method: 'POST', url: '/shellink/api/auth/ws-ticket',
      headers: { ...headers, authorization: 'Bearer test-token', ...extra },
      payload: { path },
    })
  }

  function upgrade(path: string, protocols: string[] = [], requestHeaders = headers): Promise<{ status: number; protocol?: string }> {
    return new Promise((resolve, reject) => {
      const ws = new WebSocket(`${wsBase}${path}`, protocols, { headers: requestHeaders })
      ws.once('open', () => { resolve({ status: 101, protocol: ws.protocol }); ws.close() })
      ws.once('unexpected-response', (req, response) => {
        resolve({ status: response.statusCode ?? 0 })
        response.resume()
        req.destroy()
      })
      ws.once('error', reject)
    })
  }

  it('protects ticket issuance with HTTP authentication and Origin checks', async () => {
    expect((await issue(undefined, { authorization: 'Bearer wrong' })).statusCode).toBe(401)
    expect((await issue(undefined, { origin: 'https://evil.example' })).statusCode).toBe(403)
    expect((await issue('/shellink/ws/unknown')).statusCode).toBe(400)
    const res = await issue()
    expect(res.statusCode).toBe(200)
    expect(res.headers['cache-control']).toBe('no-store')
    expect(res.json().expiresAt - Date.now()).toBeGreaterThan(25_000)
  })

  it('authenticates via a one-time subprotocol ticket and never echoes the credential', async () => {
    const { ticket } = (await issue()).json()
    const protocols = ['shellink', `shellink-ticket.${ticket}`]
    expect(await upgrade('/shellink/ws/events', protocols)).toEqual({ status: 101, protocol: 'shellink' })
    expect((await upgrade('/shellink/ws/events', protocols)).status).toBe(401)
  })

  it('rejects query tokens and unauthenticated loopback upgrades', async () => {
    expect((await upgrade('/shellink/ws/events?token=test-token')).status).toBe(401)
    const local = { host: new URL(wsBase).host, origin: wsBase.replace('ws:', 'http:') }
    expect((await upgrade('/shellink/ws/events', [], local)).status).toBe(401)
    const res = await app.inject({ method: 'POST', url: '/shellink/api/auth/ws-ticket', headers: local,
      payload: { path: '/shellink/ws/events' } })
    expect(res.statusCode).toBe(200)
    expect((await upgrade('/shellink/ws/events', ['shellink', `shellink-ticket.${res.json().ticket}`], local)).status).toBe(101)
  })

  it('rejects a valid ticket on another path or from an untrusted Origin', async () => {
    const { ticket } = (await issue()).json()
    expect((await upgrade('/shellink/ws/sessions/other', ['shellink', `shellink-ticket.${ticket}`])).status).toBe(401)
    const other = (await issue()).json().ticket
    expect((await upgrade('/shellink/ws/events', ['shellink', `shellink-ticket.${other}`], {
      ...headers, origin: 'https://evil.example',
    })).status).toBe(401)
  })
})
