import { defineStore } from 'pinia'

const STORAGE_KEY = 'shellink_terminal_tabs'

function readIds(): string[] {
  try {
    const saved: unknown = JSON.parse(sessionStorage.getItem(STORAGE_KEY) ?? '[]')
    return Array.isArray(saved) ? [...new Set(saved.filter((id): id is string => typeof id === 'string'))] : []
  } catch { return [] }
}

export interface TerminalTab {
  id: string
  title: string
}

/** Terminal workspace tab state, retained across routes and restored when returning. */
export const useTabsStore = defineStore('tabs', {
  state: () => ({
    tabs: [] as TerminalTab[],
    activeId: '',
    restored: false,
  }),
  getters: {
    labels(state) {
      const counts = new Map<string, number>()
      for (const { title } of state.tabs) counts.set(title, (counts.get(title) ?? 0) + 1)
      return state.tabs.map(tab => ({
        ...tab, suffix: counts.get(tab.title)! > 1 ? tab.id.slice(0, 8) : '',
      }))
    },
  },
  actions: {
    persist() {
      if (!this.restored) return
      try { sessionStorage.setItem(STORAGE_KEY, JSON.stringify(this.tabs.map(t => t.id))) }
      catch { /* Storage may be unavailable in private browsing. */ }
    },
    sync(sessions: Array<{ id: string; profileName: string }>) {
      const names = new Map(sessions.map(s => [s.id, s.profileName]))
      if (!this.restored) {
        // A route may open before the first snapshot. Keep its position in the saved order.
        const ids = readIds().filter(id => names.has(id))
        const current = new Map(this.tabs.map(t => [t.id, t.title]))
        this.tabs = [...new Set([...ids, ...current.keys()])].map(id => ({
          id, title: names.get(id) || current.get(id) || id,
        }))
        this.restored = true
        this.persist()
      } else {
        for (const tab of this.tabs) tab.title = names.get(tab.id) || tab.title
      }
    },
    open(id: string, title?: string) {
      const existing = this.tabs.find((t) => t.id === id)
      if (!existing) {
        this.tabs.push({ id, title: title ?? id.slice(0, 8) })
      } else if (title) {
        existing.title = title
      }
      this.activeId = id
      this.persist()
    },
    close(id: string): string | null {
      const idx = this.tabs.findIndex((t) => t.id === id)
      if (idx === -1) return this.activeId || null
      this.tabs.splice(idx, 1)
      if (this.activeId === id) {
        const next = this.tabs[Math.min(idx, this.tabs.length - 1)]
        this.activeId = next?.id ?? ''
      }
      this.persist()
      return this.activeId || null
    },
  },
})
