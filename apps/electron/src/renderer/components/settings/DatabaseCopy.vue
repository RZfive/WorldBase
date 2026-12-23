<script setup lang="ts">
import { ref, watch } from 'vue'
import { useTimeoutFn } from '@vueuse/core'
import UiButton from '../ui/button/Button.vue'
import UiIcon from '../ui/icon/UiIcon.vue'
import { copyTextToClipboard } from '../chat/export-utils'

const props = defineProps<{ text: string }>()
const status = ref('')
const { start } = useTimeoutFn(() => { status.value = '' }, 1800, { immediate: false })
watch(() => props.text, () => { status.value = '' })

async function copy () {
  try {
    await copyTextToClipboard(props.text)
    status.value = 'copied'
  } catch {
    status.value = 'copyFailed'
  }
  start()
}
</script>

<template>
  <UiButton size="xs" variant="ghost" aria-live="polite" @click="copy">
    <UiIcon :name="status === 'copied' ? 'check' : 'copy'" />
    {{ status ? $t('settings.database.' + status) : $t('common.copy') }}
  </UiButton>
</template>
