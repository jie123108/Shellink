<script setup lang="ts">
import { ref, onMounted, computed } from 'vue'
import { Copy, ChevronRight, Search, Pencil, Trash2, Plus } from '@lucide/vue'
import { useProfileList, useCreateSession } from '../useProfiles'
import {
  NButton,
  NEmpty,
  NAlert,
  NSpin,
  NModal,
  NForm,
  NFormItem,
  NInput,
  NInputNumber,
  NSelect,
  NSpace,
  NTag,
  NPopconfirm,
  useMessage,
} from 'naive-ui'
import { api, type Profile } from '../api'
import { useI18n } from 'vue-i18n'

const message = useMessage()
const { t } = useI18n()

const { profiles, load, loading, loadError } = useProfileList()
const { createSession, creatingId } = useCreateSession()
const deletingId = ref<string>()
const searchKeyword = ref('')
const showModal = ref(false)
const editingId = ref<string | null>(null)
const saving = ref(false)

const form = ref({
  name: '',
  uniqueId: '',
  connectType: 'ssh' as 'ssh' | 'command',
  command: '',
  host: '',
  port: 22,
  username: '',
  authType: 'password' as 'password' | 'key',
  password: '',
  privateKey: '',
  passphrase: '',
  term: 'xterm-256color',
  cols: 160,
  rows: 42,
  promptRegex: '',
})

const connectTypeOptions = computed(() => [
  { label: t('profiles.ssh'), value: 'ssh' },
  { label: t('profiles.commandType'), value: 'command' },
])

const authTypeOptions = computed(() => [
  { label: t('common.password'), value: 'password' },
  { label: t('profiles.key'), value: 'key' },
])

function resetForm() {
  form.value = {
    name: '',
    uniqueId: '',
    connectType: 'ssh',
    command: '',
    host: '',
    port: 22,
    username: '',
    authType: 'password',
    password: '',
    privateKey: '',
    passphrase: '',
    term: 'xterm-256color',
    cols: 160,
    rows: 42,
    promptRegex: '',
  }
}

function openCreate() {
  editingId.value = null
  resetForm()
  showModal.value = true
}

function openEdit(p: Profile) {
  editingId.value = p.id
  form.value = {
    name: p.name,
    uniqueId: p.uniqueId ?? '',
    connectType: p.connectType ?? 'ssh',
    command: p.command ?? '',
    host: p.host,
    port: p.port,
    username: p.username,
    authType: p.authType,
    password: '',
    privateKey: '',
    passphrase: '',
    term: p.term,
    cols: p.cols,
    rows: p.rows,
    promptRegex: p.promptRegex ?? '',
  }
  showModal.value = true
}

const valid = computed(() => {
  const f = form.value
  if (!f.name.trim() || !f.cols || !f.rows) return false
  return f.connectType === 'command' ? !!f.command.trim() : !!(f.host.trim() && f.port && f.username.trim())
})

async function save() {
  if (saving.value || !valid.value) return
  saving.value = true
  try {
    const f = form.value
    const body: Record<string, unknown> = {
      name: f.name,
      uniqueId: f.uniqueId.trim() || null,
      connectType: f.connectType,
      term: f.term,
      cols: f.cols,
      rows: f.rows,
      promptRegex: f.promptRegex || null,
    }
    if (f.connectType === 'command') {
      body.command = f.command
    } else {
      body.host = f.host
      body.port = f.port
      body.username = f.username
      body.authType = f.authType
      // Submit credentials only when supplied; an empty edit field preserves its existing value.
      if (f.password) body.password = f.password
      if (f.privateKey) body.privateKey = f.privateKey
      if (f.passphrase) body.passphrase = f.passphrase
    }

    const id = editingId.value
    const saved = await api<Profile>(id ? `/profiles/${id}` : '/profiles', { method: id ? 'PUT' : 'POST', body })
    profiles.value = [saved, ...profiles.value.filter(p => p.id !== saved.id)]
    message.success(t(id ? 'profiles.updated' : 'profiles.created'))
    showModal.value = false
    resetForm()
    void load()
  } catch (e) {
    message.error((e as Error).message)
  } finally {
    saving.value = false
  }
}

async function remove(id: string) {
  if (deletingId.value) return false
  deletingId.value = id
  try {
    await api(`/profiles/${id}`, { method: 'DELETE' })
    profiles.value = profiles.value.filter(p => p.id !== id)
    message.success(t('profiles.deleted'))
    void load()
    return true
  } catch (e) {
    message.error((e as Error).message)
    return false
  } finally {
    deletingId.value = undefined
  }
}

/** A profile target is user@host:port for SSH and the original command for command profiles. */
function targetOf(p: Profile): string {
  return p.connectType === 'command' ? (p.command ?? '') : `${p.username}@${p.host}:${p.port}`
}

/** Match the search keyword against both name and target without regard to case. */
const filteredProfiles = computed(() => {
  const kw = searchKeyword.value.trim().toLowerCase()
  if (!kw) return profiles.value
  return profiles.value.filter(
    (p) =>
      p.name.toLowerCase().includes(kw)
      || targetOf(p).toLowerCase().includes(kw)
      || (p.uniqueId?.toLowerCase().includes(kw) ?? false),
  )
})

async function copyTarget(profile: Profile) {
  try {
    await navigator.clipboard.writeText(targetOf(profile))
    message.success(t('common.copied'))
  } catch {
    message.error(t('common.copyFailed'))
  }
}

onMounted(load)
</script>

<template>
  <div>
    <div class="page-header profile-header">
      <div>
        <h1>{{ t('profiles.title') }}</h1>
        <div class="sub">{{ t('app.profilesSub') }}</div>
      </div>
      <NInput
        v-model:value="searchKeyword"
        class="profile-search"
        :placeholder="t('profiles.filter')"
        :input-props="{ 'aria-label': t('profiles.filter') }"
        clearable
      >
        <template #prefix><Search :size="15" aria-hidden="true" /></template>
      </NInput>
      <NButton type="primary" @click="openCreate">
        <template #icon><Plus :size="16" aria-hidden="true" /></template>
        {{ t('profiles.newProfile') }}
      </NButton>
    </div>

    <NAlert v-if="loadError" type="error" role="alert">
      <NSpace align="center">
        {{ loadError }}
        <NButton size="small" @click="load">{{ t('common.refresh') }}</NButton>
      </NSpace>
    </NAlert>
    <NSpin v-else-if="loading" size="small" />
    <NEmpty v-else-if="!filteredProfiles.length" :description="t('profiles.empty')" />
    <table v-if="filteredProfiles.length" class="profiles-table">
      <thead>
        <tr>
          <th scope="col">{{ t('common.name') }}</th>
          <th scope="col">{{ t('common.target') }}</th>
          <th scope="col">{{ t('common.authentication') }}</th>
          <th scope="col">{{ t('common.actions') }}</th>
        </tr>
      </thead>
      <tbody>
        <tr v-for="profile in filteredProfiles" :key="profile.id">
          <th scope="row">{{ profile.name }}</th>
          <td class="profile-target">
            <div class="target-row">
              <details>
                <summary>
                  <ChevronRight :size="15" aria-hidden="true" />
                  <code>{{ targetOf(profile) }}</code>
                </summary>
              </details>
              <NButton size="small" quaternary :aria-label="t('profiles.copyTarget')" :title="t('profiles.copyTarget')" @click="copyTarget(profile)">
                <template #icon><Copy :size="15" aria-hidden="true" /></template>
              </NButton>
            </div>
          </td>
          <td class="profile-auth">
            <NTag v-if="profile.connectType === 'command'" size="small" type="warning">{{ t('profiles.command') }}</NTag>
            <NTag v-else size="small">{{ profile.authType === 'password' ? t('common.password') : t('profiles.key') }}</NTag>
          </td>
          <td class="profile-actions">
            <NSpace align="center" :size="8">
              <NButton size="small" type="primary" ghost :loading="creatingId === profile.id" :disabled="!!creatingId || deletingId === profile.id" @click="createSession(profile)">{{ t('profiles.newSession') }}</NButton>
              <NButton size="small" :disabled="deletingId === profile.id || creatingId === profile.id" :title="t('common.edit')" :aria-label="t('common.edit')" @click="openEdit(profile)">
                <template #icon><Pencil :size="15" aria-hidden="true" /></template>
              </NButton>
              <NPopconfirm @positive-click="remove(profile.id)">
                <template #trigger>
                  <NButton size="small" type="error" ghost :loading="deletingId === profile.id" :disabled="!!deletingId || creatingId === profile.id" :title="t('common.delete')" :aria-label="t('common.delete')">
                    <template #icon><Trash2 :size="15" aria-hidden="true" /></template>
                  </NButton>
                </template>
                {{ t('profiles.deleteConfirm') }}
              </NPopconfirm>
            </NSpace>
          </td>
        </tr>
      </tbody>
    </table>

    <NModal
      v-model:show="showModal"
      :closable="!saving"
      :mask-closable="!saving"
      :close-on-esc="!saving"
      preset="card"
      :title="editingId ? t('profiles.editProfile') : t('profiles.newProfile')"
      style="width: 720px; max-height: 85vh; overflow: auto"
    >
      <NForm label-placement="top" :disabled="saving">
        <NFormItem :label="t('common.name')" required>
          <NInput v-model:value="form.name" :placeholder="t('profiles.namePlaceholder')" />
        </NFormItem>
        <NFormItem :label="t('profiles.uniqueId')">
          <NInput v-model:value="form.uniqueId" :placeholder="t('profiles.uniqueIdPlaceholder')" />
        </NFormItem>
        <NFormItem :label="t('common.connectionType')">
          <NSelect
            v-model:value="form.connectType"
            :options="connectTypeOptions"
            style="max-width: 100%; width: 240px"
          />
        </NFormItem>
        <template v-if="form.connectType === 'command'">
          <NFormItem :label="t('common.command')" required>
            <NInput
              v-model:value="form.command"
              :placeholder="t('profiles.commandPlaceholder')"
            />
          </NFormItem>
        </template>
        <template v-else>
          <NSpace>
            <NFormItem :label="t('common.host')" required>
              <NInput v-model:value="form.host" placeholder="host.example.com" style="width: 220px" />
            </NFormItem>
            <NFormItem :label="t('common.port')">
              <NInputNumber v-model:value="form.port" :min="1" :max="65535" style="width: 110px" />
            </NFormItem>
            <NFormItem :label="t('common.username')" required>
              <NInput v-model:value="form.username" style="width: 150px" />
            </NFormItem>
          </NSpace>
          <NFormItem :label="t('common.authentication')">
            <NSelect
              v-model:value="form.authType"
              :options="authTypeOptions"
              style="width: 150px"
            />
          </NFormItem>
          <NFormItem v-if="form.authType === 'password'" :label="t('common.password')">
            <NInput
              v-model:value="form.password"
              type="password"
              show-password-on="click"
              :placeholder="editingId ? t('profiles.unchanged') : ''"
            />
          </NFormItem>
          <template v-else>
            <NFormItem :label="t('common.privateKey')">
              <NInput
                v-model:value="form.privateKey"
                type="textarea"
                :rows="3"
                :placeholder="editingId ? t('profiles.unchanged') : '-----BEGIN ... PRIVATE KEY-----'"
              />
            </NFormItem>
            <NFormItem :label="t('common.passphrase')">
              <NInput v-model:value="form.passphrase" type="password" show-password-on="click" />
            </NFormItem>
          </template>
        </template>
        <NSpace>
          <NFormItem :label="t('common.terminalType')">
            <NInput v-model:value="form.term" style="width: 160px" />
          </NFormItem>
          <NFormItem :label="t('common.columnsRows')">
            <NInputNumber v-model:value="form.cols" :min="20" :max="500" style="width: 100px" />
            <span style="margin: 0 6px">x</span>
            <NInputNumber v-model:value="form.rows" :min="5" :max="200" style="width: 100px" />
          </NFormItem>
        </NSpace>
        <NFormItem :label="t('profiles.promptRegex')">
          <NInput
            v-model:value="form.promptRegex"
            :placeholder="t('profiles.promptPlaceholder')"
          />
        </NFormItem>

      </NForm>

      <template #footer>
        <NSpace justify="end">
          <NButton :disabled="saving" @click="showModal = false">{{ t('common.cancel') }}</NButton>
          <NButton type="primary" :loading="saving" :disabled="!valid || saving" @click="save">{{ t('common.save') }}</NButton>
        </NSpace>
      </template>
    </NModal>

  </div>
</template>

<style scoped>
.profile-search { width: 270px; margin-left: auto; }
.profiles-table {
  width: 100%;
  table-layout: fixed;
  border-spacing: 0;
  text-align: left;
  font-size: 14px;
  background: var(--surface);
  border: 1px solid var(--line);
  border-radius: var(--radius-md);
  overflow: hidden;
}
th, td { padding: 10px 12px; overflow-wrap: anywhere; }
th { font-weight: 600; }
thead { background: var(--surface-muted); color: var(--text-muted); }
thead th:first-child { width: 24%; }
thead th:nth-child(3) { width: 140px; }
thead th:last-child { width: 242px; }
tbody tr > * { border-top: 1px solid var(--line); }
tbody tr:hover { background: var(--surface-hover); }
.target-row, summary { display: flex; align-items: center; gap: 6px; }
details { flex: 1; min-width: 0; }
summary { cursor: pointer; color: var(--text-muted); }
summary::-webkit-details-marker { display: none; }
summary svg { flex: none; }
summary code { font-size: 12.5px; overflow: hidden; white-space: nowrap; text-overflow: ellipsis; }
details[open] summary svg { transform: rotate(90deg); }
details[open] code { white-space: pre-wrap; color: var(--text); }
@media (max-width: 980px) {
  .profile-search { order: 1; width: 100%; }
  .profiles-table, tbody { display: block; }
  thead { position: absolute; clip-path: inset(50%); width: 1px; height: 1px; overflow: hidden; }
  tbody tr {
    display: grid;
    grid-template-columns: minmax(0, 1fr) auto;
    align-items: center;
    gap: 6px 12px;
    padding: 12px;
  }
  tbody tr + tr { border-top: 1px solid var(--line); }
  tbody tr > * { border: 0; padding: 0; }
  .profile-auth { grid-area: 1 / 2; }
  .profile-target, .profile-actions { grid-column: 1 / -1; }
  .profile-actions :deep(.n-button) { min-height: 34px; min-width: 34px; }
}
</style>
