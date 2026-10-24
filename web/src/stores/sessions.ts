import { computed, ref } from 'vue'
import { defineStore } from 'pinia'
import { api, ApiError, openWebSocket, type SessionSummary } from '../api'

/** Global session list + active count, kept fresh via a single /events WebSocket. */
export const useSessionsStore = defineStore('sessions', () => {
  const sessions = ref<SessionSummary[]>([])
  const loading = ref(false)
  const ready = ref(false)
  let ws: WebSocket | null = null
  let started = false
  let connectionAbort: AbortController | null = null
  let reconnectTimer: number | undefined

  const activeCount = computed(() => sessions.value.filter((s) => s.active).length)
  const activeSessions = computed(() => sessions.value.filter((s) => s.active))
  const closedSessions = computed(() =>
    sessions.value.filter((s) => !s.active).slice(-20).reverse(),
  )

  function stateOf(id: string): string | undefined {
    return sessions.value.find((s) => s.id === id)?.state
  }

  async function refresh() {
    loading.value = true
    try {
      sessions.value = await api<SessionSummary[]>('/sessions')
      ready.value = true
    } finally {
      loading.value = false
    }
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
      ws = await openWebSocket('/events', controller.signal)
    } catch (error) {
      if (!controller.signal.aborted && !(error instanceof ApiError && error.status === 401)) scheduleReconnect()
      return
    } finally {
      if (connectionAbort === controller) connectionAbort = null
    }
    const socket = ws
    socket.onmessage = () => {
      void refresh()
    }
    socket.onclose = () => {
      if (ws !== socket) return
      ws = null
      scheduleReconnect()
    }
  }

  async function init() {
    if (started) return
    started = true
    await refresh()
    if (started) void connectEvents()
  }

  function dispose() {
    started = false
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
    activeCount,
    activeSessions,
    closedSessions,
    stateOf,
    refresh,
    init,
    dispose,
  }
})
