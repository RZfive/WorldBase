<script setup lang="ts">
import { computed } from 'vue'
import { useI18n } from 'vue-i18n'
import { commandStatusTools } from '../../../../shared/tool-run-details.js'
import type { ChatMessageBlock } from '../types'
import { toolRunStatus } from '../tool-labels'
import { describeRun, openableFilePath, toolIcons } from '../tool-presentation'
import ToolRunDetails from './ToolRunDetails.vue'
import ExecutionDisclosure from './ExecutionDisclosure.vue'
import { useWorkElapsed } from './useWorkElapsed'

const props = defineProps<{
  block: Extract<ChatMessageBlock, { kind: 'tool' }>
  stopped?: boolean
  disableFileLink?: boolean
  repeat?: number
}>()
defineSlots<{ progress?: (props: { text: string; index: number }) => unknown }>()
const expanded = defineModel<boolean>('expanded', { default: false })
const emit = defineEmits<{
  (e: 'openFilePath', filePath: string): void
}>()

const { t } = useI18n()
const run = computed(() => props.block.toolRun)
const label = computed(() => describeRun(run.value, t))
const command = computed(() => run.value.command)
const status = computed(() => {
  const state = toolRunStatus(run.value)
  if ((props.stopped && state === 'running') || command.value?.state === 'running') return 'neutral'
  return state
})
const elapsed = useWorkElapsed(() => ({
  startedAt: run.value.startedAt, endedAt: run.value.endedAt, running: status.value === 'running'
}))
const statusLabel = computed(() => {
  if (command.value?.state === 'running') {
    return t(commandStatusTools.includes(run.value.name) ? 'chatUi.commandDetails.stillRunning' : 'chatUi.commandDetails.background')
  }
  if (command.value?.state === 'timed_out') return t('chatUi.commandDetails.timeout')
  switch (status.value) {
    case 'running': return t('chatUi.toolStatusRunning')
    case 'completed': return t('chatUi.toolStatusCompleted')
    case 'failed': return t('chatUi.toolStatusFailed')
    default: return t('chatUi.toolStageStopped')
  }
})
const duration = computed(() => {
  const { startedAt, endedAt } = run.value
  if (startedAt != null && endedAt != null && endedAt > startedAt && endedAt - startedAt < 1000) {
    return t('chatUi.toolResult.milliseconds', { count: endedAt - startedAt })
  }
  return elapsed.value
})
</script>

<template>
  <ExecutionDisclosure
    v-model:expanded="expanded"
    class="tool-run"
    :title="repeat ? label.action + ' ×' + repeat : label.action"
    :icon="status === 'failed' ? 'alert' : run.name === 'view_image' || run.previewId ? 'image' : toolIcons[label.category]"
    :detail="label.target"
    :hint="expanded ? undefined : label.hint"
    :path-detail="label.category === 'read' || label.category === 'edit'"
    :file-path="disableFileLink ? undefined : openableFilePath(run)"
    :status="status"
    @open-file-path="emit('openFilePath', $event)"
  >
    <template #meta>
      <span class="run-state" :class="status" :title="statusLabel">
        <span class="run-status">{{ statusLabel }}</span>
        <span v-if="duration && !repeat" class="run-duration">{{ duration }}</span>
      </span>
    </template>
    <ToolRunDetails :run="run" :repeat="repeat">
      <template v-if="$slots.progress" #progress="props"><slot name="progress" v-bind="props" /></template>
    </ToolRunDetails>
  </ExecutionDisclosure>
</template>

<style scoped>
@reference '../../../../tailwind.css';

.tool-run { container-type: inline-size; }
.run-state {
  grid-column: 4;
  flex: none;
  min-width: 0;
  max-width: 48cqi;
  margin-left: auto;
  display: inline-flex;
  gap: 8px;
  white-space: nowrap;
  font-size: var(--text-ui-caption);
}
.run-status { overflow: hidden; text-overflow: ellipsis; }
.run-state.running { color: var(--app-accent-strong); }
.run-state.failed { color: var(--app-danger); font-weight: 500; }
.run-duration { color: var(--app-text-muted); font-weight: 400; }
@container (max-width: 380px) {
  .run-duration { display: none; }
  .tool-run > :deep(.execution-summary) { column-gap: 5px; padding-inline: 4px; }
  .tool-run > :deep(.execution-summary:not(.with-hint) > .execution-title) { max-width: 38%; }
}
</style>
