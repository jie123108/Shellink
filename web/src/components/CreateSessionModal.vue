<script setup lang="ts">
import { computed, onMounted, ref } from 'vue'
import { NAlert, NButton, NModal, NSelect, NSpace } from 'naive-ui'
import { useI18n } from 'vue-i18n'
import { useCreateSession, useProfileList } from '../useProfiles'

const props = defineProps<{ replace?: boolean }>()
const emit = defineEmits<{ close: [] }>()
const { t } = useI18n()
const { profiles, loading, loadError, load } = useProfileList()
const { creatingId, createSession } = useCreateSession()
const selectedId = ref<string | null>(null)
const selected = computed(() => profiles.value.find(p => p.id === selectedId.value))
const options = computed(() => profiles.value.map(p => {
  const target = p.connectType === 'command' ? p.command : `${p.username}@${p.host}`
  return { label: `${p.name} (${target})`, value: p.id }
}))

async function submit() {
  if (!selected.value || loading.value || creatingId.value) return
  if (await createSession(selected.value, props.replace)) emit('close')
}

onMounted(load)
</script>

<template>
  <NModal
    show
    preset="card"
    style="width: 460px"
    :title="t('session.newSession')"
    :mask-closable="!creatingId"
    :closable="!creatingId"
    :close-on-esc="!creatingId"
    @update:show="visible => !visible && emit('close')"
  >
    <NAlert v-if="loadError" type="error" role="alert">
      <NSpace align="center">
        {{ loadError }}
        <NButton size="small" @click="load">{{ t('common.refresh') }}</NButton>
      </NSpace>
    </NAlert>
    <NSelect
      v-else
      v-model:value="selectedId"
      filterable
      clearable
      :loading="loading"
      :disabled="loading || !!creatingId"
      :placeholder="t('session.profileSearch')"
      :options="options"
    />
    <template #footer>
      <NSpace justify="end">
        <NButton :disabled="!!creatingId" @click="emit('close')">{{ t('common.cancel') }}</NButton>
        <NButton type="primary" :disabled="loading || !selected || !!creatingId" :loading="!!creatingId" @click="submit">
          {{ t('common.create') }}
        </NButton>
      </NSpace>
    </template>
  </NModal>
</template>
