import { onBeforeUnmount, ref } from 'vue'
import { useRouter } from 'vue-router'
import { useI18n } from 'vue-i18n'
import { useMessage } from 'naive-ui'
import { api, type Profile } from './api'
import { useSessionsStore } from './stores/sessions'
import { useTabsStore } from './stores/tabs'

export function useProfileList() {
  const profiles = ref<Profile[]>([])
  const loading = ref(false)
  const loadError = ref('')
  let controller: AbortController | undefined

  async function load() {
    controller?.abort()
    const { signal } = controller = new AbortController()
    loading.value = true
    loadError.value = ''
    try {
      const items = await api<Profile[]>('/profiles', { signal })
      if (!signal.aborted) profiles.value = items
    } catch (e) {
      if (!signal.aborted) loadError.value = (e as Error).message
    } finally {
      if (!signal.aborted) loading.value = false
    }
  }

  onBeforeUnmount(() => controller?.abort())
  return { profiles, loading, loadError, load }
}

export function useCreateSession() {
  const router = useRouter()
  const message = useMessage()
  const { t } = useI18n()
  const sessions = useSessionsStore()
  const tabs = useTabsStore()
  const creatingId = ref<string>()
  let disposed = false
  onBeforeUnmount(() => { disposed = true })

  async function createSession(profile: Profile, replace = false) {
    if (creatingId.value) return false
    creatingId.value = profile.id
    let id: string
    try {
      const result = await api<{ id: string }>('/sessions', { method: 'POST', body: { profileId: profile.id } })
      id = result.id
    } catch (e) {
      message.error((e as Error).message)
      creatingId.value = undefined
      return false
    }

    // The POST succeeded. A failed list request or navigation must not invite a second POST.
    void sessions.refresh()
    if (!disposed) {
      tabs.open(id, profile.name)
      const url = `/sessions/${id}`
      try {
        const failure = await (replace ? router.replace(url) : router.push(url))
        if (failure) message.warning(t('session.created', { id }))
      } catch {
        message.warning(t('session.created', { id }))
      }
    }
    creatingId.value = undefined
    return true
  }

  return { creatingId, createSession }
}
