<script setup lang="ts">
import { onBeforeUnmount, onMounted, ref } from 'vue'
import { ChevronDown, Check } from '@lucide/vue'
import { useI18n } from 'vue-i18n'
import { useTheme } from '../theme/useTheme'
import type { ThemeId } from '../theme/themes'

const { locale } = useI18n()
const { themes, themeId, theme, setTheme } = useTheme()

const open = ref(false)
const rootRef = ref<HTMLElement | null>(null)

function toggle() {
  open.value = !open.value
}

function pick(id: ThemeId) {
  setTheme(id)
  open.value = false
}

function onDocDown(e: MouseEvent) {
  if (!open.value || !rootRef.value) return
  if (!rootRef.value.contains(e.target as Node)) open.value = false
}

function onKey(e: KeyboardEvent) {
  if (e.key === 'Escape') open.value = false
}

onMounted(() => {
  document.addEventListener('mousedown', onDocDown)
  document.addEventListener('keydown', onKey)
})
onBeforeUnmount(() => {
  document.removeEventListener('mousedown', onDocDown)
  document.removeEventListener('keydown', onKey)
})
</script>

<template>
  <div ref="rootRef" class="popover-anchor">
    <button type="button" class="theme-trigger" :aria-expanded="open" :aria-label="$t('app.colorScheme') + ' · ' + (locale === 'zh-CN' ? theme.name : theme.nameEn)" @click="toggle">
      <span class="swatch" :style="{ background: theme.swatches[0] }" />
      <span class="theme-name">{{ locale === 'zh-CN' ? theme.name : theme.nameEn }}</span>
      <ChevronDown :size="13" aria-hidden="true" />
    </button>
    <div v-if="open" class="theme-popover">
      <div class="theme-menu-title">{{ $t('app.colorScheme') }}</div>
      <button
        v-for="t in themes"
        :key="t.id"
        type="button"
        class="theme-option"
        :aria-pressed="t.id === themeId"
        :class="{ active: t.id === themeId }"
        @click="pick(t.id)"
      >
        <span class="swatch-group">
          <span v-for="(c, i) in t.swatches" :key="i" :style="{ background: c }" />
        </span>
        <span class="name">{{ locale === 'zh-CN' ? t.name : t.nameEn }}</span>
        <span class="mode-badge">{{ t.mode === 'dark' ? $t('app.dark') : $t('app.light') }}</span>
        <Check v-if="t.id === themeId" :size="14" aria-hidden="true" />
      </button>
    </div>
  </div>
</template>
