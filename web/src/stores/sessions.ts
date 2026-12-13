import { computed, ref } from 'vue'
import { defineStore } from 'pinia'
import { api, ApiError, openWebSocket, type SessionSummary } from '../api'

/** Global session list + active count, kept fresh via a single /events WebSocket. */
export const useSessionsStore = defineStore('sessions', () => {
  const sessions = ref<SessionSummary[]>([])
  const loading = ref(false)
  const ready = ref(false)
  const error = ref('')
  let request: Promise<void> | null = null
  let retryTimer: number | undefined
  let listAbort: AbortController | null = null
  let eventTimer: number | undefined
  let snapshotQueued = false
  type Patch = Partial<Pick<SessionSummary, 'state' | 'mode'>>
  const pendingPatches = new Map<string, Patch>()
  let ws: WebSocket | null = null
  let started = false
  let connectionAbort: AbortController | null = null
  let reconnectTimer: number | undefined

  const byId = computed(() => new Map(sessions.value.map(s => [s.id, s])))
  const activeSessions = computed(() => sessions.value.filter((s) => s.active))
  const activeCount = computed(() => activeSessions.value.length)
  const closedSessions = computed(() =>
    sessions.value.filter((s) => !s.active).slice(0, 20),
  )

  function stateOf(id: string): string | undefined {
    return byId.value.get(id)?.state
  }

  function refresh(): Promise<void> {
    window.clearTimeout(eventTimer)
    eventTimer = undefined
    snapshotQueued = false
    listAbort?.abort()
    const controller = new AbortController()
    listAbort = controller
    pendingPatches.clear()
    window.clearTimeout(retryTimer)
    loading.value = true
    request = api<SessionSummary[]>('/sessions', { signal: controller.signal }).then(items => {
      if (controller.signal.aborted) return
      // The snapshot can predate a state or mode frame received during the fetch.
      if (pendingPatches.size) {
        for (const item of items) {
          const patch = pendingPatches.get(item.id)
          if (item.active && patch) Object.assign(item, patch)
        }
      }
      sessions.value = items
      error.value = ''
      ready.value = true
      if (started && !ws && !connectionAbort) void connectEvents()
    }).catch(e => {
      if (controller.signal.aborted) return
      error.value = e instanceof Error ? e.message : String(e)
      if (started && !(e instanceof ApiError && e.status === 401)) {
        retryTimer = window.setTimeout(refresh, 2000)
      }
    }).finally(() => {
      if (controller.signal.aborted) return
      pendingPatches.clear()
      listAbort = null
      request = null
      loading.value = false
      if (snapshotQueued && started && !error.value) queueSnapshot()
    })
    return request
  }

  function queueSnapshot() {
    if (request) {
      // Keep at most one follow-up, even on a busy server with a slow list request.
      snapshotQueued = true
      return
    }
    if (eventTimer !== undefined) return
    eventTimer = window.setTimeout(refresh, 100)
  }

  function applyEvent(raw: string) {
    let frame: { type?: string; sessionId?: string; state?: string; mode?: string }
    try { frame = JSON.parse(raw) } catch { return }
    if (typeof frame?.sessionId !== 'string') return
    const id = frame.sessionId
    if (frame.type === 'created' || frame.type === 'closed') {
      queueSnapshot()
      return
    }
    const patch: Patch | null = frame.type === 'state' && typeof frame.state === 'string'
      ? { state: frame.state }
      : frame.type === 'mode' && typeof frame.mode === 'string' ? { mode: frame.mode } : null
    if (!patch) return
    const session = byId.value.get(id)
    if (!session) queueSnapshot()
    else if (session.active) Object.assign(session, patch)
    if (listAbort) pendingPatches.set(id, { ...pendingPatches.get(id), ...patch })
  }

  function scheduleReconnect() {
    if (!started) return
    window.clearTimeout(reconnectTimer)
    reconnectTimer = window.setTimeout(() => { if (started) void connectEvents() }, 2000)
  }

  async function connectEvents() {
    if (connectionAbort || (ws && (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING))) {
      return
    }
    const controller = new AbortController()
    connectionAbort = controller
    try {
      const socket = await openWebSocket('/events', controller.signal)
      if (controller.signal.aborted) { socket.close(); return }
      ws = socket
    } catch (error) {
      if (!controller.signal.aborted && !(error instanceof ApiError && error.status === 401)) scheduleReconnect()
      return
    } finally {
      if (connectionAbort === controller) connectionAbort = null
    }
    const socket = ws
    // Reconcile events missed between the list request and socket open.
    socket.onopen = () => { if (ws === socket) void refresh() }
    socket.onmessage = event => { if (ws === socket) applyEvent(event.data) }
    socket.onclose = () => {
      if (ws !== socket) return
      ws = null
      scheduleReconnect()
    }
  }

  function init() {
    if (started && ready.value && !error.value) return Promise.resolve()
    started = true
    return request ?? refresh()
  }

  function dispose() {
    window.clearTimeout(eventTimer)
    eventTimer = undefined
    snapshotQueued = false
    pendingPatches.clear()
    listAbort?.abort()
    listAbort = null
    started = false
    request = null
    loading.value = false
    ready.value = false
    error.value = ''
    sessions.value = []
    window.clearTimeout(retryTimer)
    window.clearTimeout(reconnectTimer)
    connectionAbort?.abort()
    connectionAbort = null
    ws?.close()
    ws = null
  }

  return {
    sessions,
    loading,
    ready,
    error,
    activeCount,
    activeSessions,
    closedSessions,
    stateOf,
    byId,
    refresh,
    init,
    dispose,
  }
})
