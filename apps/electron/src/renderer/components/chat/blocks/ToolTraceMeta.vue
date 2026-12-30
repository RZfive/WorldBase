<script setup lang="ts">
import { computed } from 'vue'
import { useI18n } from 'vue-i18n'
import type { ToolRun } from '../types'

const props = defineProps<{ run: ToolRun }>()
const { t, locale } = useI18n()
const timing = computed(() => {
  const { startedAt, endedAt } = props.run
  if (!startedAt || !Number.isFinite(startedAt)) return ''
  const time = (ms: number) => new Date(ms).toLocaleTimeString(locale.value, { hour12: false })
  const start = time(startedAt)
  const end = endedAt && endedAt > startedAt ? time(endedAt) : ''
  return end && end !== start ? start + ' – ' + end : start
})
</script>

<template>
  <div class="tool-identity">
    <code>{{ run.name }}</code>
    <span v-if="timing">{{ timing }}</span>
    <code v-if="run.callId" class="tool-call-id">{{ t('chatUi.toolTrace.callId') }} {{ run.callId }}</code>
  </div>
</template>

<style scoped>
@reference '../../../../tailwind.css';

.tool-identity {
  @apply flex flex-wrap gap-x-[14px] gap-y-[2px] tabular-nums select-text;
  color: var(--app-text-muted);
  font-size: var(--text-ui-caption);
}
.tool-identity:not(:first-child) { @apply pt-[6px]; border-top: 1px solid var(--app-border); }
</style>
