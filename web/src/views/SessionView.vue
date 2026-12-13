<script setup lang="ts">
import { ref, watch, nextTick, onMounted, onBeforeUnmount } from 'vue'
import { useRoute, useRouter } from 'vue-router'
import { ArrowLeft, Plus, X } from '@lucide/vue'
import CreateSessionModal from '../components/CreateSessionModal.vue'
import { useTabsStore } from '../stores/tabs'
import { useSessionsStore } from '../stores/sessions'
import SessionTerminal from '../components/SessionTerminal.vue'
import { useI18n } from 'vue-i18n'

const route = useRoute()
const router = useRouter()
const tabsStore = useTabsStore()
const sessionsStore = useSessionsStore()
const { t } = useI18n()

const showCreate = ref(false)

const STATE_DOT: Record<string, string> = {
  CONNECTING: 'var(--warning)',
  OUTPUTTING: 'var(--info)',
  IDLE: 'var(--warning)',
  WAITING_INPUT: 'var(--success)',
  DISCONNECTED: 'var(--text-muted)',
}

function tabState(id: string): string {
  return sessionsStore.stateOf(id) ?? 'WAITING_INPUT'
}

function stateColor(id: string): string {
  return STATE_DOT[tabState(id)] ?? STATE_DOT.WAITING_INPUT!
}

const tabList = ref<HTMLElement>()

watch(
  () => route.params.id,
  id => {
    if (typeof id !== 'string' || !id) return
    tabsStore.open(id, sessionsStore.byId.get(id)?.profileName)
    void sessionsStore.init()
  },
  { immediate: true },
)

watch(
  () => sessionsStore.ready && sessionsStore.sessions,
  sessions => { if (sessions) tabsStore.sync(sessions) },
  { immediate: true },
)

function revealTab() {
  tabList.value?.querySelector('.active')?.scrollIntoView({ inline: 'nearest', block: 'nearest' })
}

watch([() => tabsStore.activeId, () => tabsStore.labels], () => void nextTick(revealTab), { immediate: true })
const tabResize = new ResizeObserver(revealTab)
onMounted(() => { if (tabList.value) tabResize.observe(tabList.value) })
onBeforeUnmount(() => tabResize.disconnect())

function onSwitch(id: string | number) {
  const sid = String(id)
  tabsStore.activeId = sid
  router.replace(`/sessions/${sid}`)
}

function onClose(id: string | number) {
  const nextId = tabsStore.close(String(id))
  if (nextId) {
    router.replace(`/sessions/${nextId}`)
  } else {
    router.push('/')
  }
}

</script>

<template>
  <div class="workspace">
    <div class="tabbar">
      <button type="button" class="back-btn" :title="t('common.back')" @click="router.push('/')">
        <ArrowLeft :size="16" aria-hidden="true" />
      </button>
      <div ref="tabList" class="tabs">
        <div v-for="tab in tabsStore.labels" :key="tab.id" class="session-tab" :class="{ active: tab.id === tabsStore.activeId }">
          <button type="button" class="session-tab-label" :title="tab.title + ' · ' + tab.id" :aria-current="tab.id === tabsStore.activeId ? 'page' : undefined" @click="onSwitch(tab.id)">
            <span class="state-dot" :style="{ background: stateColor(tab.id) }" />
            <span class="label">{{ tab.title }}</span>
            <code v-if="tab.suffix">{{ tab.suffix }}</code>
          </button>
          <button type="button" class="close-tab" :aria-label="t('session.closeTab', { id: tab.id })" :title="t('session.closeTab', { id: tab.id })" @click="onClose(tab.id)">
            <X :size="14" aria-hidden="true" />
          </button>
        </div>
      </div>
      <button type="button" class="back-btn" :title="t('session.newSession')" @click="showCreate = true">
        <Plus :size="17" aria-hidden="true" />
      </button>
    </div>

    <div class="panes">
      <SessionTerminal
        v-for="tab in tabsStore.tabs"
        v-show="tab.id === tabsStore.activeId"
        :key="tab.id"
        :session-id="tab.id"
        :active="tab.id === tabsStore.activeId"
      />
    </div>

    <CreateSessionModal v-if="showCreate" replace @close="showCreate = false" />
  </div>
</template>

<style scoped>
.workspace {
  display: flex;
  flex-direction: column;
  height: 100%;
  min-height: 0;
  background: var(--terminal-bg);
}
.tabbar {
  display: flex;
  align-items: stretch;
  gap: 0;
  background: var(--terminal-panel);
  border-bottom: 1px solid var(--terminal-line);
  padding: 0 8px;
  flex-shrink: 0;
  height: 42px;
  position: relative;
}
.back-btn {
  display: flex;
  align-items: center;
  justify-content: center;
  width: 34px;
  color: var(--terminal-fg);
  opacity: 0.7;
  background: none;
  border: none;
  cursor: pointer;
  flex-shrink: 0;
}
.back-btn:hover { opacity: 1; }
.tabs {
  display: flex;
  min-width: 0;
  gap: 4px;
  align-items: flex-start;
  padding-top: 4px;
  overflow-x: auto;
  scrollbar-width: thin;
}
.session-tab {
  flex: none;
  display: flex;
  align-items: center;
  height: 32px;
  border: 1px solid transparent;
  border-radius: var(--radius-md) var(--radius-md) 0 0;
  color: var(--terminal-fg);
}
.session-tab.active {
  background: var(--terminal-bg);
  border-color: var(--terminal-line);
  font-weight: 600;
}
.session-tab button {
  padding: 0 8px;
  height: 100%;
  background: none;
  border: 0;
  cursor: pointer;
}
.session-tab button:hover { background: color-mix(in srgb, var(--terminal-fg) 12%, transparent); }
.tabbar button:focus-visible { outline: 2px solid var(--terminal-cursor); outline-offset: -2px; }
.session-tab-label { max-width: min(192px, 100vw - 124px); font-size: 13px; }
.session-tab-label code { font-size: 11px; }
.close-tab { display: inline-flex; align-items: center; }
.session-tab-label .state-dot {
  width: 6px;
  height: 6px;
  border-radius: 50%;
  flex-shrink: 0;
}
.session-tab-label .label {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.panes {
  flex: 1;
  min-height: 0;
  position: relative;
}
</style>
