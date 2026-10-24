import type { FastifyInstance } from 'fastify'
import { sensitiveOpsRequireToken } from './auth.js'
import { wsTickets } from '../ws/tickets.js'

export function registerAuthRoutes(app: FastifyInstance): void {
  // Protected by authGuard, including Origin validation and the local CLI policy.
  app.post('/api/auth/ws-ticket', async (req, reply) => {
    reply.header('Cache-Control', 'no-store')
    const path = (req.body as { path?: unknown } | null)?.path
    if (typeof path !== 'string' || !/^\/shellink\/ws\/(?:events|sessions\/[\w-]+)$/.test(path)) {
      return reply.code(400).send({ error: 'Invalid WebSocket path' })
    }
    const ticket = wsTickets.issue(path, req.headers.host ?? '', req.headers.origin)
    if (!ticket) return reply.code(429).send({ error: 'Too many pending WebSocket connections' })
    return ticket
  })

  /** Public: whether the caller must set a token for sensitive ops (delete/purge). */
  app.get('/api/auth/sensitive-ops', async (req) => ({
    requireToken: sensitiveOpsRequireToken(req),
  }))
}
