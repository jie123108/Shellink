import crypto from 'node:crypto'

export const WS_PROTOCOL = 'shellink'
export const WS_TICKET_PREFIX = 'shellink-ticket.'
const TTL_MS = 30_000
const MAX_TICKETS = 1024

interface Ticket {
  path: string
  host: string
  origin: string | undefined
  expiresAt: number
}

/** Bounded, short-lived credentials for one WebSocket upgrade, never for HTTP/RPC. */
export class WsTicketStore {
  private readonly tickets = new Map<string, Ticket>()

  issue(path: string, host: string, origin?: string): { ticket: string; expiresAt: number } | undefined {
    const now = Date.now()
    for (const [key, value] of this.tickets) {
      if (value.expiresAt <= now) this.tickets.delete(key)
    }
    if (this.tickets.size >= MAX_TICKETS) return undefined
    const ticket = crypto.randomBytes(32).toString('base64url')
    const expiresAt = now + TTL_MS
    this.tickets.set(ticket, { path, host: host.toLowerCase(), origin, expiresAt })
    return { ticket, expiresAt }
  }

  consume(ticket: string | undefined, path: string, host: string, origin?: string): boolean {
    if (!ticket) return false
    const value = this.tickets.get(ticket)
    this.tickets.delete(ticket)
    return !!value && value.expiresAt > Date.now() && value.path === path
      && value.host === host.toLowerCase() && value.origin === origin
  }
}

export const wsTickets = new WsTicketStore()
