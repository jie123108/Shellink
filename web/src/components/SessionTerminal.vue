<script setup lang="ts">
import { ref, computed, onMounted, onBeforeUnmount, watch, nextTick } from 'vue'
import { useRouter } from 'vue-router'
import {
  NButton,
  NTag,
  NSpace,
  NSwitch,
  NPopconfirm,
  NModal,
  NForm,
  NFormItem,
  NInput,
  NUpload,
  NUploadDragger,
  useMessage,
  type UploadFileInfo,
} from 'naive-ui'
import { Terminal } from '@xterm/xterm'
import { FitAddon } from '@xterm/addon-fit'
import { WebLinksAddon } from '@xterm/addon-web-links'
import '@xterm/xterm/css/xterm.css'
import { api, ApiError, openWebSocket, downloadSessionFile, uploadSessionFile } from '../api'
import { useI18n } from 'vue-i18n'
import { useTheme } from '../theme/useTheme'

function readCssVar(name: string): string {
  return getComputedStyle(document.documentElement).getPropertyValue(name).trim()
}

function terminalThemeFromCss() {
  return {
    background: readCssVar('--terminal-bg') || '#0e1613',
    foreground: readCssVar('--terminal-fg') || '#cfe3db',
    cursor: readCssVar('--terminal-cursor') || '#38d9b9',
    selectionBackground: readCssVar('--terminal-selection') || '#1f5c4f',
  }
}

const props = defineProps<{
  sessionId: string
  active: boolean
}>()

const router = useRouter()
const message = useMessage()
const { t } = useI18n()
const { themeId } = useTheme()

const termRef = ref<HTMLElement | null>(null)
const state = ref('CONNECTING')
const mode = ref<'AUTO' | 'MANUAL'>('AUTO')
const connected = ref(false)
const transferring = ref(false)

const showDownload = ref(false)
const downloadPath = ref('')
const showUpload = ref(false)
const uploadPath = ref('')
const uploadFileList = ref<UploadFileInfo[]>([])
let uploadDirectory: string | null = '/tmp/'
const resolvedUploadPath = computed(() => resolveUploadRemotePath(uploadPath.value, uploadFileList.value[0]?.name ?? ''))

const live = computed(() => connected.value && state.value !== 'DISCONNECTED')
const transferHint = computed(() => {
  if (!live.value) return t('session.monitoringDisconnected')
  if (transferring.value) return t('session.transferRunning')
  if (mode.value !== 'AUTO' || switching.value) return t('session.transferManual')
  if (state.value !== 'WAITING_INPUT') return t('session.transferBusy')
  return ''
})
const canTransfer = computed(() => !transferHint.value)

let term: Terminal | null = null
let fit: FitAddon | null = null
let ws: WebSocket | null = null
const connectionAbort = new AbortController()
let resizeObserver: ResizeObserver | null = null
let retryTimer: number | undefined
let reconnects = 0
const switching = ref(false)
let tookControl = false

const stateColor: Record<string, 'default' | 'success' | 'warning' | 'error' | 'info'> = {
  CONNECTING: 'warning',
  OUTPUTTING: 'info',
  IDLE: 'warning',
  WAITING_INPUT: 'success',
  DISCONNECTED: 'default',
}

async function switchMode(manual: boolean) {
  if (!live.value || switching.value) return
  switching.value = true
  const socket = ws
  const next = manual ? 'MANUAL' : 'AUTO'
  try {
    await api(`/sessions/${props.sessionId}/mode`, { method: 'POST', body: { mode: next } })
    if (socket !== ws || !live.value) return
    mode.value = next
    tookControl = manual
    if (manual) sendResize()
    term?.focus()
  } catch (e) {
    message.error((e as Error).message)
  } finally {
    switching.value = false
  }
}

async function closeSession() {
  try {
    await api(`/sessions/${props.sessionId}`, { method: 'DELETE' })
    message.success(t('session.closed'))
  } catch (e) {
    message.error((e as Error).message)
  }
}

function openDownload() {
  downloadPath.value = ''
  showDownload.value = true
}

function openUpload() {
  uploadDirectory = '/tmp/'
  uploadPath.value = ''
  uploadFileList.value = []
  showUpload.value = true
}

function triggerDownloadBlob(data: ArrayBuffer, filename: string) {
  const blob = new Blob([new Uint8Array(data)])
  const url = URL.createObjectURL(blob)
  const a = document.createElement('a')
  a.href = url
  a.download = filename
  a.click()
  URL.revokeObjectURL(url)
}

async function doDownload() {
  if (!canTransfer.value) return
  const path = downloadPath.value.trim()
  if (!path) {
    message.warning(t('session.downloadRequired'))
    return
  }
  transferring.value = true
  try {
    const result = await downloadSessionFile(props.sessionId, path)
    triggerDownloadBlob(result.data, result.filename)
    message.success(t('session.downloaded', { filename: result.filename, size: result.size }))
    showDownload.value = false
  } catch (e) {
    message.error((e as Error).message)
  } finally {
    transferring.value = false
  }
}

/** If the target is a directory (trailing slash), append the upload file's basename. */
function resolveUploadRemotePath(remotePath: string, fileName: string): string {
  const path = remotePath.trim()
  const base = fileName.split(/[/\\]/).filter(Boolean).pop() || fileName.trim()
  if (!path || !base) return path
  if (path.endsWith('/') || path.endsWith('\\')) return `${path}${base}`
  return path
}

function setUploadTarget(value: string) {
  uploadPath.value = value
  const path = value.trim()
  uploadDirectory = !path ? '/tmp/' : /[/\\]$/.test(path) ? path : null
}

function onUploadChange(list: UploadFileInfo[]) {
  uploadFileList.value = list.slice(-1)
  if (uploadDirectory === null) return
  const file = uploadFileList.value[0]
  uploadPath.value = file ? resolveUploadRemotePath(uploadDirectory, file.name) : uploadDirectory
}

async function doUpload() {
  if (!canTransfer.value) return
  const path = uploadPath.value.trim()
  const file = uploadFileList.value[0]?.file
  if (!path) {
    message.warning(t('session.uploadPathRequired'))
    return
  }
  if (!file) {
    message.warning(t('session.uploadFileRequired'))
    return
  }
  const remotePath = resolveUploadRemotePath(path, file.name)
  transferring.value = true
  try {
    const result = await uploadSessionFile(props.sessionId, remotePath, file)
    message.success(t('session.uploaded', { path: result.remotePath, size: result.size }))
    showUpload.value = false
  } catch (e) {
    message.error((e as Error).message)
  } finally {
    transferring.value = false
  }
}

function fitIfVisible() {
  if (!termRef.value || termRef.value.offsetWidth === 0) return
  fit?.fit()
  sendResize()
}

function sendResize() {
  if (!props.active || !live.value || mode.value !== 'MANUAL' || !tookControl) return
  if (!term || !ws || ws.readyState !== WebSocket.OPEN) return
  ws.send(JSON.stringify({ type: 'resize', cols: term.cols, rows: term.rows }))
}

watch(
  () => props.active,
  async (active) => {
    if (active) {
      await nextTick()
      fitIfVisible()
      term?.focus()
    }
  },
)

watch(themeId, () => {
  if (term) {
    term.options.theme = terminalThemeFromCss()
  }
})

onMounted(async () => {
  term = new Terminal({
    fontSize: 13,
    fontFamily: 'var(--font-mono), Menlo, Monaco, "Courier New", monospace',
    theme: terminalThemeFromCss(),
    scrollback: 5000,
    cursorBlink: true,
  })
  fit = new FitAddon()
  term.loadAddon(fit)
  term.loadAddon(new WebLinksAddon())
  term.open(termRef.value!)
  fitIfVisible()

  // Forward keyboard input while manually controlling the session or entering an OTP during connection.
  // Never forward xterm's automatic replies to OSC/DCS queries (e.g. color reports like
  // ESC]11;rgb:...ESC\) — those look like typed input and become `11: command not found`
  // after the next Enter.
  term.onData((data) => {
    if (
      data.startsWith('\x1b]') ||
      data.startsWith('\x1bP') ||
      data.startsWith('\x1b_') ||
      data.startsWith('\x1b^') ||
      data.startsWith('\x1bX')
    ) {
      return
    }
    if (live.value && (mode.value === 'MANUAL' || state.value === 'CONNECTING') && ws?.readyState === WebSocket.OPEN) {
      ws.send(JSON.stringify({ type: 'input', data }))
    }
  })

  resizeObserver = new ResizeObserver(() => fitIfVisible())
  resizeObserver.observe(termRef.value!)

  void connect()
})

function retry() {
  connected.value = false
  if (connectionAbort.signal.aborted || state.value === 'DISCONNECTED') return
  window.clearTimeout(retryTimer)
  retryTimer = window.setTimeout(connect, Math.min(1000 * 2 ** reconnects++, 15_000))
}

async function connect() {
  if (connectionAbort.signal.aborted || state.value === 'DISCONNECTED' || ws) return
  let socket: WebSocket
  try {
    socket = await openWebSocket(`/sessions/${props.sessionId}`, connectionAbort.signal)
  } catch (error) {
    if (connectionAbort.signal.aborted || (error instanceof ApiError && error.status === 401)) return
    retry()
    return
  }
  if (connectionAbort.signal.aborted) { socket.close(); return }
  ws = socket
  socket.onclose = () => {
    if (ws !== socket) return
    ws = null
    retry()
  }
  socket.onmessage = (ev) => {
    if (ws !== socket || connectionAbort.signal.aborted) return
    const msg = JSON.parse(ev.data)
    switch (msg.type) {
      case 'replay':
        // The gateway sends a complete snapshot on every connection.
        term?.reset()
        term?.write(msg.data)
        break
      case 'data':
        term?.write(msg.data)
        break
      case 'status':
        state.value = msg.state
        mode.value = msg.mode
        if (mode.value === 'AUTO') tookControl = false
        connected.value = true
        reconnects = 0
        if (live.value) sendResize()
        break
      case 'state':
        state.value = msg.state
        break
      case 'mode':
        mode.value = msg.mode
        if (mode.value === 'AUTO') tookControl = false
        break
      case 'closed':
        state.value = 'DISCONNECTED'
        term?.write(`\r\n\x1b[31m${t('session.closedTerminal', { reason: msg.reason })}\x1b[0m\r\n`)
        break
    }
  }
}

onBeforeUnmount(() => {
  window.clearTimeout(retryTimer)
  connectionAbort.abort()
  resizeObserver?.disconnect()
  ws?.close()
  term?.dispose()
})
</script>

<template>
  <div class="session-pane">
    <div class="toolbar">
      <NSpace align="center">
        <NTag v-if="connected || state === 'DISCONNECTED'" :type="stateColor[state] ?? 'default'" size="small">{{ state }}</NTag>
        <NTag v-else type="error" size="small">{{ t('session.monitoringDisconnected') }}</NTag>
      </NSpace>
      <NSpace align="center">
        <span class="mode-label">{{ t('session.manualControl') }}</span>
        <NSwitch
          class="mode-switch"
          :aria-label="t('session.manualControl')"
          size="small"
          :value="mode === 'MANUAL'"
          :disabled="!live || switching"
          :loading="switching"
          @update:value="switchMode"
        />
        <NButton size="tiny" :disabled="!canTransfer" :loading="transferring" @click="openDownload">
          {{ t('common.download') }}
        </NButton>
        <NButton size="tiny" :disabled="!canTransfer" :loading="transferring" @click="openUpload">
          {{ t('common.upload') }}
        </NButton>
        <NButton size="tiny" @click="router.push(`/sessions/${sessionId}/history`)">{{ t('common.history') }}</NButton>
        <NPopconfirm @positive-click="closeSession">
          <template #trigger>
            <NButton size="tiny" type="error" ghost :disabled="!live">
              {{ t('session.closeSession') }}
            </NButton>
          </template>
          {{ t('session.closeConfirm') }}
        </NPopconfirm>
      </NSpace>
    </div>
    <div v-if="live && transferHint" class="transfer-hint" role="status">{{ transferHint }}</div>
    <div class="terminal-wrap">
      <div ref="termRef" class="terminal-host"></div>
    </div>

    <NModal
      v-model:show="showDownload"
      preset="card"
      :title="t('session.downloadTitle')"
      style="width: 480px"
      :mask-closable="!transferring"
    >
      <NForm label-placement="top">
        <NFormItem :label="t('session.remotePath')" required>
          <NInput
            v-model:value="downloadPath"
            placeholder="/path/on/remote"
            :disabled="transferring"
            @keyup.enter="doDownload"
          />
        </NFormItem>
      </NForm>
      <template #footer>
        <NSpace justify="end">
          <NButton :disabled="transferring" @click="showDownload = false">{{ t('common.cancel') }}</NButton>
          <NButton type="primary" :disabled="!canTransfer" :title="transferHint" :loading="transferring" @click="doDownload">{{ t('common.download') }}</NButton>
        </NSpace>
      </template>
    </NModal>

    <NModal
      v-model:show="showUpload"
      preset="card"
      :title="t('session.uploadTitle')"
      style="width: 480px"
      :mask-closable="!transferring"
    >
      <NForm label-placement="top">
        <NFormItem :label="t('session.remoteTargetPath')" required>
          <NInput
            :value="uploadPath"
            @update:value="setUploadTarget"
            placeholder="/tmp/filename or /tmp/"
            :disabled="transferring"
          />
        </NFormItem>
        <div v-if="resolvedUploadPath && resolvedUploadPath !== uploadPath.trim()" class="mono" style="overflow-wrap:anywhere;margin-bottom:12px">
          {{ resolvedUploadPath }}
        </div>
        <NFormItem :label="t('session.localFile')" required>
          <NUpload
            :default-upload="false"
            :max="1"
            :file-list="uploadFileList"
            :disabled="transferring"
            @update:file-list="onUploadChange"
          >
            <NUploadDragger>
              <div style="padding: 12px; color: var(--text-muted)">{{ t('session.dropFile') }}</div>
            </NUploadDragger>
          </NUpload>
        </NFormItem>
      </NForm>
      <template #footer>
        <NSpace justify="end">
          <NButton :disabled="transferring" @click="showUpload = false">{{ t('common.cancel') }}</NButton>
          <NButton type="primary" :disabled="!canTransfer" :title="transferHint" :loading="transferring" @click="doUpload">{{ t('common.upload') }}</NButton>
        </NSpace>
      </template>
    </NModal>
  </div>
</template>

<style scoped>
.session-pane {
  display: flex;
  flex-direction: column;
  height: 100%;
  min-height: 0;
}
.toolbar {
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
  justify-content: space-between;
  align-items: center;
  padding: 8px 14px;
  background: var(--terminal-panel);
  border-bottom: 1px solid var(--terminal-line);
  flex-shrink: 0;
}
.mode-label {
  font-size: 12px;
  color: var(--terminal-fg);
}
.toolbar :deep(.n-button) {
  --n-text-color: var(--terminal-fg) !important;
  --n-text-color-hover: var(--terminal-cursor) !important;
  --n-text-color-focus: var(--terminal-cursor) !important;
  --n-text-color-pressed: var(--terminal-fg) !important;
  --n-text-color-disabled: var(--terminal-fg) !important;
  --n-border: 1px solid color-mix(in srgb, var(--terminal-fg) 40%, transparent) !important;
  --n-opacity-disabled: 0.55 !important;
}
.toolbar :deep(.n-button--error-type) {
  --n-text-color: #ff9d9d !important;
  --n-text-color-hover: #ffc4c4 !important;
  --n-text-color-focus: #ffc4c4 !important;
  --n-text-color-pressed: #ff9d9d !important;
  --n-border: 1px solid #ff9d9d !important;
}
/* Switch sits on dark --terminal-panel. Naive sets --n-rail-* inline, so
   paint the rail directly (inline vars would otherwise win over class vars). */
.mode-switch:focus-visible { outline: 2px solid var(--terminal-fg); outline-offset: 3px; }
.mode-switch :deep(.n-switch__rail) {
  background-color: rgba(255, 255, 255, 0.28) !important;
}
.mode-switch.n-switch--active :deep(.n-switch__rail) {
  background-color: var(--terminal-cursor) !important;
}
.transfer-hint {
  color: var(--terminal-fg);
  background: var(--terminal-panel);
  font-size: 12px;
  padding: 2px 12px;
}
.terminal-wrap {
  flex: 1;
  min-height: 0;
  padding: 10px 0 6px 12px;
  overflow: hidden;
  background: var(--terminal-bg);
}
/* Unpadded host so FitAddon measures usable space (parent padding + border-box
   otherwise over-counts rows and clips the bottom line). */
.terminal-host {
  width: 100%;
  height: 100%;
  overflow: hidden;
}
</style>
