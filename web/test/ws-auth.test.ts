import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { downloadName, openWebSocket, uiRoute } from '../src/api'

vi.mock('../src/i18n', () => ({ i18n: { global: { t: (key: string) => key } } }))

const fetchMock = vi.fn()
const closeMock = vi.fn()
const socketMock = vi.fn(function () {
  return { close: closeMock, addEventListener: vi.fn() }
})

beforeEach(() => {
  vi.stubGlobal('window', { location: { protocol: 'https:', host: 'shellink.example', hostname: 'shellink.example', pathname: '/shellink/ui/' } })
  vi.stubGlobal('localStorage', { getItem: () => 'long-lived-secret', removeItem: vi.fn() })
  vi.stubGlobal('fetch', fetchMock)
  vi.stubGlobal('WebSocket', socketMock)
})

afterEach(() => { vi.unstubAllGlobals(); vi.clearAllMocks() })

it.each(['北京.txt', '上海.txt', '测试 "内容".txt'])('uses UTF-8 filenames for %s', name => {
  const cd = `attachment; filename="__.txt"; filename*=UTF-8''${encodeURIComponent('../folder/' + name)}`
  expect(downloadName(cd, 'fallback')).toBe(name)
  expect(downloadName(`attachment; filename="ok.txt"; filename*=UTF-8''%FF`, 'fallback')).toBe('ok.txt')
})

it('keeps local route queries and fragments through login, including old links with a UI prefix', () => {
  const path = '/sessions/abc/history?highlight=a%3Db#row'
  expect(uiRoute('/shellink/ui' + path)).toBe(path)
  expect(uiRoute(path)).toBe(path)
  for (const value of [undefined, ['/profiles'], '//outside', '/login?redirect=/', '/shellink/ui//outside']) {
    expect(uiRoute(value)).toBe('/')
  }
})

describe('WebSocket ticket exchange', () => {
  it('sends the long-lived token only via HTTP and the ticket only via subprotocol', async () => {
    fetchMock.mockResolvedValue(new Response(JSON.stringify({ ticket: 'one-time-ticket' })))
    await openWebSocket('/sessions/demo')
    expect(fetchMock).toHaveBeenCalledWith('/shellink/api/auth/ws-ticket', expect.objectContaining({
      method: 'POST', body: JSON.stringify({ path: '/shellink/ws/sessions/demo' }),
      headers: expect.objectContaining({ Authorization: 'Bearer long-lived-secret' }),
    }))
    expect(socketMock).toHaveBeenCalledWith('wss://shellink.example/shellink/ws/sessions/demo', [
      'shellink', 'shellink-ticket.one-time-ticket',
    ])
  })

  it('does not open a socket if HTTP authentication fails', async () => {
    fetchMock.mockResolvedValue(new Response('{}', { status: 401 }))
    await expect(openWebSocket('/events')).rejects.toMatchObject({ status: 401 })
    expect(socketMock).not.toHaveBeenCalled()
  })

  it('does not open a socket when unmounted during the ticket request', async () => {
    const controller = new AbortController()
    fetchMock.mockImplementation(async () => {
      controller.abort()
      return new Response(JSON.stringify({ ticket: 'unused' }))
    })
    await expect(openWebSocket('/events', controller.signal)).rejects.toMatchObject({ name: 'AbortError' })
    expect(socketMock).not.toHaveBeenCalled()
  })

  it('closes a newly constructed socket if the component unmounts before attaching handlers', async () => {
    const controller = new AbortController()
    fetchMock.mockResolvedValue(new Response(JSON.stringify({ ticket: 'unused' })))
    await openWebSocket('/events', controller.signal)
    controller.abort()
    expect(closeMock).toHaveBeenCalledOnce()
  })
})
