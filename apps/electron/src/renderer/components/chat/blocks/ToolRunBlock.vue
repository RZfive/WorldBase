<script setup lang="ts">
import { computed } from 'vue'
import { useI18n } from 'vue-i18n'
import { commandStatusTools } from '../../../../shared/tool-run-details.js'
import UiIconText from '../../ui/icon/UiIconText.vue'
import type { ChatMessageBlock } from '../types'
import { describeResult, describeTool, toolRunStatus } from '../tool-labels'
import { translateProgressEntry } from '../progress-i18n'
import CommandDetails from './CommandDetails.vue'
import ExecutionDisclosure from './ExecutionDisclosure.vue'
import { useWorkElapsed } from './useWorkElapsed'

const props = defineProps<{
  block: Extract<ChatMessageBlock, { kind: 'tool' }>
  stopped?: boolean
  grouped?: boolean
  repeat?: number
}>()
const expanded = defineModel<boolean>('expanded', { default: false })
const emit = defineEmits<{
  (e: 'openFilePath', filePath: string): void
}>()

const { t } = useI18n()
const run = computed(() => props.block.toolRun)
const label = computed(() => describeTool(run.value, t))
const icons = { read: 'document', edit: 'pencil', run: 'code', search: 'search', web: 'globe', other: 'wrench' }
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
const result = computed(() => describeResult(run.value.stats, t))
const hint = computed(() => {
  if (!props.grouped || expanded.value) return ''
  const cmd = command.value
  const last = run.value.progress.at(-1)
  if (cmd) {
    const exit = cmd.exitCode == null ? '' : t('chatUi.progressDetailExitCode', { code: cmd.exitCode })
    const diagnostic = status.value === 'failed' && (cmd.stderr?.trim().split('\n', 1)[0] || cmd.error || last?.detail)
    return [exit, diagnostic || cmd.cwd].filter(Boolean).join(' · ').slice(0, 200)
  }
  if (result.value) return result.value
  if (!last || last.stage === 'permission') return ''
  const { stage, detail } = translateProgressEntry(last, t)
  const text = detail || stage
  if (!text || text.startsWith('{') || text === statusLabel.value || label.value.target.includes(text) || label.value.action === text) return ''
  return text.slice(0, 180).replace(/\s+/g, ' ')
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
    :title="repeat ? label.action + ' ×' + repeat : label.action"
    :icon="status === 'failed' ? 'alert' : run.name === 'view_image' || run.previewId ? 'image' : icons[label.category]"
    :detail="label.target"
    :hint="hint"
    :path-detail="label.category === 'read' || label.category === 'edit'"
    :file-path="openableFilePath"
    :status="status"
    @open-file-path="emit('openFilePath', $event)"
  >
    <template #meta>
      <span class="run-state" :class="status" :title="statusLabel">
        <span class="run-status">{{ statusLabel }}</span>
        <span v-if="duration && !repeat" class="run-duration">{{ duration }}</span>
      </span>
    </template>
    <div class="tool-run-details">
      <div v-if="failure" class="tool-failure">
        <strong><UiIconText :text="failure.stage" /></strong>
        <div v-if="failure.detail" class="tool-output">{{ failure.detail }}</div>
      </div>
      <CommandDetails v-if="command" :command="command" />
      <div v-else class="tool-identity">
        <code>{{ run.name }}</code>
        <span v-if="label.target" class="tool-target">{{ label.target }}</span>
        <span v-if="result">{{ result }}</span>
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
.tool-run.tool-group .run-state { margin-left: 0; }
@container (max-width: 380px) {
  .run-duration { display: none; }
  .tool-run > :deep(.execution-summary) { column-gap: 5px; padding-inline: 4px; }
  .tool-run > :deep(.execution-summary:not(.with-hint) > .execution-title) { max-width: 38%; }
}

.tool-run-details {
  display: grid;
  grid-template-columns: minmax(0, 1fr);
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
