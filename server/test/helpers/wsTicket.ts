/** Exercise the same HTTP ticket exchange as the bundled Web UI. */
export async function wsProtocols(url: string, headers: Record<string, string> = {}): Promise<string[]> {
  const target = new URL(url)
  const endpoint = new URL('/shellink/api/auth/ws-ticket', target)
  endpoint.protocol = target.protocol === 'wss:' ? 'https:' : 'http:'
  const response = await fetch(endpoint, {
    method: 'POST',
    headers: { authorization: 'Bearer test-token', 'content-type': 'application/json', ...headers },
    body: JSON.stringify({ path: target.pathname }),
  })
  if (!response.ok) throw new Error(`Ticket request failed: HTTP ${response.status}`)
  const { ticket } = await response.json() as { ticket: string }
  return ['shellink', `shellink-ticket.${ticket}`]
}
