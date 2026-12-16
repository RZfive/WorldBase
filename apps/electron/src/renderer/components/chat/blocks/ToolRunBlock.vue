<script setup lang="ts">
import { computed } from 'vue'
import { useI18n } from 'vue-i18n'
import UiIconText from '../../ui/icon/UiIconText.vue'
import type { ChatMessageBlock } from '../types'
import { describeTool } from '../tool-labels'
import { translateProgressEntry } from '../progress-i18n'
import ExecutionDisclosure from './ExecutionDisclosure.vue'
import { useWorkElapsed } from './useWorkElapsed'

const props = defineProps<{
  block: Extract<ChatMessageBlock, { kind: 'tool' }>
  stopped?: boolean
}>()
const expanded = defineModel<boolean>('expanded', { default: false })
const emit = defineEmits<{
  (e: 'openFilePath', filePath: string): void
}>()

const { t } = useI18n()
const run = computed(() => props.block.toolRun)
const label = computed(() => describeTool(run.value, t))
const icons = { read: 'document', edit: 'pencil', run: 'code', search: 'search', web: 'globe', other: 'wrench' }
const status = computed(() => props.stopped && run.value.status === 'running' ? 'neutral' : run.value.status)
const elapsed = useWorkElapsed(() => ({
  startedAt: run.value.startedAt, endedAt: run.value.endedAt, running: status.value === 'running'
}))
const statusLabel = computed(() => {
  switch (status.value) {
    case 'running': return t('chatUi.toolStatusRunning')
    case 'completed': return t('chatUi.toolStatusCompleted')
    case 'failed': return t('chatUi.toolStatusFailed')
    default: return t('chatUi.toolStageStopped')
  }
})

// Older runs may only have a display summary. Never open a truncated path,
// a project-relative target, or a patch/replace suffix as a file.
const openableFilePath = computed(() => {
  const { name, filePath, summary } = run.value
  if (filePath?.trim()) return filePath.trim()
  if (!/^(read|write|edit|patch|delete)_workspace_file$/.test(name)) return ''
  if (!summary || summary.includes('…')) return ''
  return summary.trim().replace(/ · (?:replace_all|\d+ patch(?:es)?)$/, '').replace(/:\d+$/, '')
})

const steps = computed(() => run.value.progress.map(step => {
  const translated = translateProgressEntry(step, t)
  return step.stage === 'error' ? { ...translated, stage: t('chatUi.toolStageError') } : translated
}))

// The final diagnostic stays within the disclosure and is easy to reach even
// when dozens of progress messages preceded it.
const failure = computed(() => status.value === 'failed' ? steps.value.at(-1) : undefined)
const history = computed(() => failure.value ? steps.value.slice(0, -1) : steps.value)
</script>

<template>
  <ExecutionDisclosure
    v-model:expanded="expanded"
    class="tool-run"
    :title="label.action"
    :icon="status === 'failed' ? 'alert' : icons[label.category]"
    :detail="label.target"
    :path-detail="label.category === 'read' || label.category === 'edit'"
    :file-path="openableFilePath"
    :status="status"
    @open-file-path="emit('openFilePath', $event)"
  >
    <template #meta>
      <span class="run-state" :class="status">
        <span :class="{ 'sr-only': status === 'completed' }">{{ statusLabel }}</span>
        <span v-if="elapsed" class="run-duration">{{ elapsed }}</span>
      </span>
    </template>
    <div class="tool-run-details">
      <div v-if="failure" class="tool-failure">
        <strong><UiIconText :text="failure.stage" /></strong>
        <div v-if="failure.detail" class="tool-output">{{ failure.detail }}</div>
      </div>
      <div class="tool-identity">
        <code>{{ run.name }}</code>
        <span v-if="label.target" class="tool-target">{{ label.target }}</span>
      </div>
      <div v-for="(step, index) in history" :key="index" class="tool-step">
        <UiIconText :text="step.stage" />
        <div v-if="step.detail" class="tool-output">{{ step.detail }}</div>
      </div>
    </div>
  </ExecutionDisclosure>
</template>

<style scoped>
@reference '../../../../tailwind.css';

.tool-run { container-type: inline-size; }
.run-state {
  flex: none;
  margin-left: auto;
  display: inline-flex;
  gap: 8px;
  white-space: nowrap;
  font-size: var(--text-ui-caption);
}
.run-state.running { color: var(--app-accent-strong); }
.run-state.failed { color: var(--app-danger); font-weight: 500; }
.run-duration { color: var(--app-text-muted); font-weight: 400; }
.tool-run.tool-group .run-state { margin-left: 0; }
.tool-run.tool-group .run-state.completed:has(.run-duration) { margin-left: 3px; }
@container (max-width: 300px) {
  .run-duration { display: none; }
  .tool-run > :deep(.execution-summary > .execution-title) { max-width: min(65%, 100% - 100px); }
}

.tool-run-details {
  display: grid;
  min-width: 0;
  max-height: min(48vh, 360px);
  overflow: auto;
  gap: 8px;
  user-select: text;
  @apply text-ui-caption;
}
.tool-identity {
  display: flex;
  flex-wrap: wrap;
  gap: 4px 12px;
  overflow-wrap: anywhere;
}
.tool-identity code { color: var(--app-text-muted); }
.tool-target, .tool-step { color: var(--app-text-strong); }
.tool-output {
  margin-top: 3px;
  color: var(--app-text-muted);
  white-space: pre-wrap;
  overflow-wrap: anywhere;
  font-family: var(--font-mono, monospace);
}
.tool-failure { color: var(--app-danger); }
.tool-failure .tool-output { color: var(--app-text-strong); }
</style>
