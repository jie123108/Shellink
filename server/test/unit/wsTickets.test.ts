import { afterEach, describe, expect, it, vi } from 'vitest'
import { WsTicketStore } from '../../src/ws/tickets.js'

afterEach(() => vi.restoreAllMocks())

describe('WebSocket tickets', () => {
  it('expires after 30 seconds and can only be consumed once', () => {
    const now = vi.spyOn(Date, 'now').mockReturnValue(1000)
    const store = new WsTicketStore()
    const first = store.issue('/shellink/ws/events', 'localhost:7070')!
    expect(first.expiresAt).toBe(31_000)
    expect(store.consume(first.ticket, '/shellink/ws/events', 'localhost:7070')).toBe(true)
    expect(store.consume(first.ticket, '/shellink/ws/events', 'localhost:7070')).toBe(false)
    const expired = store.issue('/shellink/ws/events', 'localhost:7070')!
    now.mockReturnValue(expired.expiresAt)
    expect(store.consume(expired.ticket, '/shellink/ws/events', 'localhost:7070')).toBe(false)
  })

  it('binds credentials to the target path, host and browser origin', () => {
    const store = new WsTicketStore()
    for (const [path, host, origin] of [
      ['/shellink/ws/sessions/other', 'localhost:7070', 'http://localhost:7070'],
      ['/shellink/ws/events', 'other:7070', 'http://localhost:7070'],
      ['/shellink/ws/events', 'localhost:7070', 'https://evil.example'],
      ['/shellink/ws/events', 'localhost:7070', undefined],
    ]) {
      const { ticket } = store.issue('/shellink/ws/events', 'localhost:7070', 'http://localhost:7070')!
      expect(store.consume(ticket, path!, host!, origin)).toBe(false)
    }
  })

  it('bounds outstanding credentials and reclaims expired tickets', () => {
    const now = vi.spyOn(Date, 'now').mockReturnValue(0)
    const store = new WsTicketStore()
    for (let i = 0; i < 1024; i++) expect(store.issue('/shellink/ws/events', 'localhost')).toBeDefined()
    expect(store.issue('/shellink/ws/events', 'localhost')).toBeUndefined()
    now.mockReturnValue(30_000)
    expect(store.issue('/shellink/ws/events', 'localhost')).toBeDefined()
  })
})
