<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import { LayoutDashboard, Server, Webhook, KeyRound } from '@lucide/vue'
import { useRoute, useRouter, RouterLink } from 'vue-router'
import {
  NConfigProvider,
  NMessageProvider,
  NDialogProvider,
  darkTheme,
  lightTheme,
  enUS,
  dateEnUS,
  zhCN,
  dateZhCN,
} from 'naive-ui'
import { getToken, getSensitiveOpsAuth } from './api'
import { i18n } from './i18n'
import { useI18n } from 'vue-i18n'
import { useTheme } from './theme/useTheme'
import { useSessionsStore } from './stores/sessions'
import ThemeSwitcher from './components/ThemeSwitcher.vue'
import LocaleToggle from './components/LocaleToggle.vue'

const route = useRoute()
const router = useRouter()
const { t } = useI18n()
const { themeOverrides, isDark } = useTheme()
const sessionsStore = useSessionsStore()

const isLogin = computed(() => route.path === '/login')
const isTerminal = computed(() => /^\/sessions\/[^/]+$/.test(route.path))
const hasToken = ref(!!getToken())
/** Show token chip / login entry only when the server requires a token. */
const showTokenEntry = ref(false)

watch(
  () => route.fullPath,
  () => {
    hasToken.value = !!getToken()
  },
)

onMounted(async () => {
  const auth = await getSensitiveOpsAuth()
  showTokenEntry.value = auth.requireToken
  if (!isLogin.value) {
    void sessionsStore.init()
  }
})

watch(isLogin, (login) => {
  if (login) {
    sessionsStore.dispose()
    return
  }
  void sessionsStore.init()
})

onBeforeUnmount(() => sessionsStore.dispose())

const selectedLocale = computed(() => i18n.global.locale.value)
const naiveLocale = computed(() => (selectedLocale.value === 'zh-CN' ? zhCN : enUS))
const naiveDateLocale = computed(() => (selectedLocale.value === 'zh-CN' ? dateZhCN : dateEnUS))
const naiveTheme = computed(() => (isDark.value ? darkTheme : lightTheme))

const navItems = computed(() => [
  { key: '/', label: t('app.dashboard'), icon: LayoutDashboard },
  { key: '/profiles', label: t('app.profiles'), icon: Server },
  { key: '/webhook-messages', label: t('app.webhookMessages'), icon: Webhook },
])

const activeKey = computed(() => {
  if (route.path.startsWith('/sessions')) return '/'
  if (route.path.startsWith('/profiles')) return '/profiles'
  if (route.path.startsWith('/webhook-messages')) return '/webhook-messages'
  return route.path
})

const pageMeta = computed(() => {
  if (route.path.startsWith('/profiles')) {
    return { title: t('app.profiles'), subtitle: t('app.profilesSub') }
  }
  if (route.path.startsWith('/webhook-messages')) {
    return { title: t('app.webhookMessages'), subtitle: '' }
  }
  if (route.path.includes('/history')) {
    return { title: t('history.title'), subtitle: '' }
  }
  return { title: t('app.dashboard'), subtitle: t('app.dashSub') }
})

const tokenLabel = computed(() =>
  [t('app.setToken'), hasToken.value ? t('app.tokenSet') : t('app.tokenUnset')].join(' · '),
)

function goSetToken() {
  router.push({ path: '/login', query: { redirect: route.fullPath } })
}

function isNavActive(key: string) {
  return activeKey.value === key
}
</script>

<template>
  <NConfigProvider
    :theme="naiveTheme"
    :theme-overrides="themeOverrides"
    :locale="naiveLocale"
    :date-locale="naiveDateLocale"
  >
    <NMessageProvider>
      <NDialogProvider>
        <template v-if="isLogin">
          <router-view />
        </template>
        <div v-else class="app-shell">
          <aside class="sidebar">
            <div class="sidebar-brand">
              <img src="/shellink-logo.png" alt="" width="26" height="26" />
              <span class="name">Shellink</span>
              <span class="tag">{{ t('app.brandTag') }}</span>
            </div>

            <div class="sidebar-stat">
              <div class="label">{{ t('app.activeSessions') }}</div>
              <div class="value">
                <span class="dot" />
                {{ sessionsStore.activeCount }}
              </div>
            </div>

            <div class="sidebar-section-label">{{ t('app.navigate') }}</div>
            <nav class="sidebar-nav" :aria-label="t('app.navigate')">
              <RouterLink
                v-for="item in navItems"
                :key="item.key"
                :to="item.key"
                :aria-label="item.label"
                :title="item.label"
                class="sidebar-nav-item"
                :class="{ active: isNavActive(item.key) }"
              >
                <component :is="item.icon" aria-hidden="true" />
                <span>{{ item.label }}</span>
              </RouterLink>
            </nav>

            <div class="sidebar-spacer" />

            <div class="sidebar-footer">
              <div v-if="showTokenEntry" class="sidebar-token-row">
                <button
                  type="button"
                  class="token-chip"
                  :aria-label="tokenLabel"
                  :title="tokenLabel"
                  :class="{ set: hasToken }"
                  @click="goSetToken"
                >
                  <KeyRound :size="15" aria-hidden="true" />
                  <span>{{ hasToken ? t('app.tokenSet') : t('app.tokenUnset') }}</span>
                </button>
                <button type="button" class="link-btn" @click="goSetToken">{{ t('app.setToken') }}</button>
              </div>
              <LocaleToggle />
            </div>
          </aside>

          <div class="main-col">
            <template v-if="isTerminal">
              <router-view />
            </template>
            <template v-else>
              <header class="topbar">
                <div>
                  <div class="page-title">{{ pageMeta.title }}</div>
                  <div v-if="pageMeta.subtitle" class="page-desc">{{ pageMeta.subtitle }}</div>
                </div>
                <div class="topbar-spacer" />
                <div class="topbar-actions">
                  <ThemeSwitcher />
                </div>
              </header>
              <div class="content-scroll">
                <router-view />
              </div>
            </template>
          </div>
        </div>
      </NDialogProvider>
    </NMessageProvider>
  </NConfigProvider>
</template>
