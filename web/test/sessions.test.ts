import { createPinia, setActivePinia } from 'pinia'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { useSessionsStore } from '../src/stores/sessions'
import { api, openWebSocket } from '../src/api'

vi.mock('../src/api', () => ({
  api: vi.fn(), openWebSocket: vi.fn(), ApiError: class extends Error {},
}))

beforeEach(() => {
  setActivePinia(createPinia())
  vi.useFakeTimers()
  vi.stubGlobal('window', globalThis)
})
afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); vi.resetAllMocks() })

it.each([0, 1, 20, 21])('keeps the newest closed records in server closure order for %i records', count => {
  const store = useSessionsStore()
  const records = Array.from({ length: count }, (_, i) => ({
    id: String(i), profileId: 'p', profileName: 'test', target: 'host',
    state: 'DISCONNECTED', mode: 'AUTO', active: false, createdAt: i,
    closedAt: 100 - i, closeReason: 'test',
  }))
  store.sessions = records
  expect(store.closedSessions.map(item => item.id)).toEqual(records.slice(0, 20).map(item => item.id))
})

it('shares the initial request, retries after 503 and reconciles on a single open socket', async () => {
  vi.mocked(api).mockRejectedValueOnce(new Error('503')).mockResolvedValue([{ id: 'recovered', active: true }])
  const socket = { close: vi.fn() } as unknown as WebSocket
  vi.mocked(openWebSocket).mockResolvedValue(socket)
  const store = useSessionsStore()
  await Promise.all([store.init(), store.init()])
  expect(api).toHaveBeenCalledTimes(1)
  expect(store.error).toBe('503')
  expect(store.ready).toBe(false)
  await vi.advanceTimersByTimeAsync(2000)
  expect(store.activeCount).toBe(1)
  expect(store.error).toBe('')
  expect(openWebSocket).toHaveBeenCalledTimes(1)
  socket.onopen?.(new Event('open'))
  await vi.advanceTimersByTimeAsync(0)
  expect(api).toHaveBeenCalledTimes(3)
  await store.init()
  expect(openWebSocket).toHaveBeenCalledTimes(1)
  store.dispose()
  await vi.advanceTimersByTimeAsync(5000)
  expect(socket.close).toHaveBeenCalledOnce()
  expect(api).toHaveBeenCalledTimes(3)
})

async function connected() {
  const socket = { close: vi.fn() } as unknown as WebSocket
  vi.mocked(openWebSocket).mockResolvedValue(socket)
  vi.mocked(api).mockImplementation(async () => [{ id: 'a', state: 'IDLE', mode: 'AUTO', active: true }])
  const store = useSessionsStore()
  await store.init()
  const send = (type: string, data: object = {}) =>
    socket.onmessage?.(new MessageEvent('message', { data: JSON.stringify({ type, sessionId: 'a', ...data }) }))
  return { store, send, socket }
}

it('patches status by ID and ignores unrelated events without a list request', async () => {
  const { store, send } = await connected()
  send('state', { state: 'OUTPUTTING' })
  send('mode', { mode: 'MANUAL' })
  send('webhookReceived')
  send('loginExternal')
  await vi.advanceTimersByTimeAsync(1000)
  expect(store.stateOf('a')).toBe('OUTPUTTING')
  expect(store.activeSessions[0]?.mode).toBe('MANUAL')
  expect(api).toHaveBeenCalledTimes(1)
  store.dispose()
})

it('merges lifecycle events, including new sessions during a slow snapshot', async () => {
  const { store, send } = await connected()
  let finish!: (rows: unknown[]) => void
  vi.mocked(api).mockImplementationOnce(() => new Promise(r => { finish = r }))
  send('created', { sessionId: 'b' })
  send('closed')
  send('state', { sessionId: 'b', state: 'IDLE' })
  await vi.advanceTimersByTimeAsync(200)
  expect(api).toHaveBeenCalledTimes(2)
  send('mode', { mode: 'MANUAL' })
  send('state', { state: 'WAITING_INPUT' })
  send('created', { sessionId: 'c' })
  await vi.advanceTimersByTimeAsync(500)
  expect(api).toHaveBeenCalledTimes(2)
  finish([{ id: 'a', state: 'IDLE', mode: 'AUTO', active: true }])
  await vi.advanceTimersByTimeAsync(0)
  expect(store.sessions[0]).toMatchObject({ mode: 'MANUAL', state: 'WAITING_INPUT' })
  vi.mocked(api).mockResolvedValueOnce([{ id: 'c', active: true }])
  await vi.advanceTimersByTimeAsync(150)
  expect(api).toHaveBeenCalledTimes(3)
  expect(store.activeSessions[0]?.id).toBe('c')
  store.dispose()
})

it('rejects late snapshots, reconciles on reconnect and stops after disposal', async () => {
  const { store, send, socket } = await connected()
  let finish!: (rows: unknown[]) => void
  vi.mocked(api).mockImplementationOnce(() => new Promise(r => { finish = r }))
  const obsolete = store.refresh()
  await store.refresh()
  finish([{ id: 'old', active: true }])
  await obsolete
  expect(store.sessions[0]?.id).toBe('a')
  socket.onclose?.(new Event('close') as CloseEvent)
  const replacement = { close: vi.fn() } as unknown as WebSocket
  vi.mocked(openWebSocket).mockResolvedValueOnce(replacement)
  await vi.advanceTimersByTimeAsync(2000)
  replacement.onopen?.(new Event('open'))
  await vi.advanceTimersByTimeAsync(0)
  send('mode', { mode: 'MANUAL' })
  expect(store.sessions[0]?.mode).toBe('AUTO')
  expect(api).toHaveBeenCalledTimes(4)
  store.dispose()
  await vi.advanceTimersByTimeAsync(500)
  expect(store.sessions).toEqual([])
  expect(api).toHaveBeenCalledTimes(4)
})
