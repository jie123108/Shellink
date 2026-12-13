<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, ref, watch } from 'vue'
import { useRoute, useRouter } from 'vue-router'
import { NAlert, NButton, NInput, NSpace, NSpin, useMessage } from 'naive-ui'
import { ArrowLeft, ChevronDown, ChevronUp, Copy, RefreshCw, Search } from '@lucide/vue'
import { api } from '../api'
import { useI18n } from 'vue-i18n'

type Direction = 'latest' | 'older' | 'newer'
interface HistoryPage { snapshot: number; before: number | null; text: string }

const route = useRoute()
const router = useRouter()
const sessionId = computed(() => String(route.params.id))
const { t } = useI18n()
const message = useMessage()
const page = ref<HistoryPage>()
const text = computed(() => page.value?.text ?? '')
const block = ref<HTMLElement>()
const loading = ref(false)
const error = ref('')
const cursors = ref<number[]>([])
const query = ref('')
const match = ref(0)
let lastDirection: Direction = 'latest'
let controller: AbortController | undefined

async function load(direction: Direction) {
  controller?.abort()
  const { signal } = controller = new AbortController()
  lastDirection = direction
  loading.value = true
  error.value = ''
  const trail = direction === 'latest' ? [] : cursors.value.slice()
  if (direction === 'older' && page.value?.before) trail.push(page.value.before)
  if (direction === 'newer') trail.pop()
  const params = new URLSearchParams()
  if (direction !== 'latest' && page.value) params.set('snapshot', String(page.value.snapshot))
  if (trail.length) params.set('before', String(trail.at(-1)))
  try {
    const result = await api<HistoryPage>(
      `/sessions/${encodeURIComponent(sessionId.value)}/history/page?${params}`, { signal },
    )
    if (signal.aborted) return
    page.value = result
    cursors.value = trail
    match.value = 0
    await nextTick()
    if (signal.aborted || !block.value) return
    if (matches.value.length) reveal()
    else block.value.scrollTop = direction === 'newer' ? 0 : block.value.scrollHeight
  } catch (cause) {
    if (!signal.aborted) error.value = (cause as Error).message
  } finally {
    if (!signal.aborted) loading.value = false
  }
}

const matches = computed(() => {
  if (!query.value) return []
  const escaped = query.value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  return Array.from(text.value.matchAll(new RegExp(escaped, 'gi')), m => m.index)
})
const position = computed(() => matches.value[match.value])

function reveal() {
  block.value?.querySelector('mark')?.scrollIntoView({ block: 'center' })
}

function move(delta: number) {
  const size = matches.value.length
  if (!size) return
  match.value = (match.value + delta + size) % size
  void nextTick(reveal)
}

async function copy() {
  try {
    await navigator.clipboard.writeText(text.value)
    message.success(t('common.copied'))
  } catch {
    if (block.value) window.getSelection()?.selectAllChildren(block.value)
    message.error(t('common.copyFailed'))
  }
}

watch(query, () => {
  match.value = 0
  void nextTick(reveal)
})

watch(sessionId, () => {
  page.value = undefined
  cursors.value = []
  query.value = ''
  void load('latest')
}, { immediate: true })

onBeforeUnmount(() => controller?.abort())
</script>

<template>
  <div class="history-view">
    <div class="page-header">
      <div class="history-title">
        <NButton size="small" quaternary :aria-label="t('common.back')" :title="t('common.back')" @click="router.back()">
          <template #icon><ArrowLeft :size="16" aria-hidden="true" /></template>
        </NButton>
        <h1>{{ t('history.title') }} · {{ sessionId }}</h1>
      </div>
      <NSpace :size="6">
        <NButton size="small" :disabled="loading || !page?.before" @click="load('older')">{{ t('history.older') }}</NButton>
        <NButton size="small" :disabled="loading || !cursors.length" @click="load('newer')">{{ t('history.newer') }}</NButton>
        <NButton size="small" :loading="loading" @click="load('latest')">
          <template #icon><RefreshCw :size="14" aria-hidden="true" /></template>
          {{ t('history.latest') }}
        </NButton>
      </NSpace>
    </div>
    <NAlert v-if="error" type="error" role="alert">
      <NSpace align="center">
        {{ error }}
        <NButton size="small" @click="load(lastDirection)">{{ t('history.retry') }}</NButton>
      </NSpace>
    </NAlert>
    <div class="history-tools">
      <NInput
        v-model:value="query"
        clearable
        :input-props="{ 'aria-label': t('history.search') }"
        :placeholder="t('history.search')"
        @keydown.enter.prevent="move($event.shiftKey ? -1 : 1)"
      >
        <template #prefix><Search :size="14" aria-hidden="true" /></template>
      </NInput>
      <span v-if="query" class="match-count" aria-live="polite">{{ matches.length ? match + 1 : 0 }}/{{ matches.length }}</span>
      <NButton size="small" :disabled="!matches.length" :title="t('history.previous')" :aria-label="t('history.previous')" @click="move(-1)">
        <template #icon><ChevronUp :size="16" aria-hidden="true" /></template>
      </NButton>
      <NButton size="small" :disabled="!matches.length" :title="t('history.next')" :aria-label="t('history.next')" @click="move(1)">
        <template #icon><ChevronDown :size="16" aria-hidden="true" /></template>
      </NButton>
      <NButton size="small" :disabled="!text" :title="t('history.copy')" :aria-label="t('history.copy')" @click="copy">
        <template #icon><Copy :size="15" aria-hidden="true" /></template>
      </NButton>
    </div>
    <NSpin v-if="loading && !page" size="small" />
    <pre v-if="page" ref="block" class="history-block" tabindex="0"><template v-if="position !== undefined">{{ text.slice(0, position) }}<mark>{{ text.slice(position, position + query.length) }}</mark>{{ text.slice(position + query.length) }}</template><template v-else>{{ text || t('history.empty') }}</template></pre>
  </div>
</template>

<style scoped>
.history-view { height: 100%; display: flex; flex-direction: column; gap: 12px; }
.history-title, .history-tools { display: flex; align-items: center; flex-wrap: wrap; gap: 6px; }
.page-header { margin: 0; }
.history-tools .n-input { flex: 1; min-width: 140px; max-width: 400px; }
.match-count { color: var(--text-muted); font-variant-numeric: tabular-nums; }
.history-block { margin: 0; max-height: none; min-height: 120px; flex: 1; overflow-wrap: anywhere; }
.history-block mark { color: #191a1c; background: #ffe282; }
</style>
