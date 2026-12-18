<script setup lang="ts">
import { computed, ref, watch } from 'vue'
import { useI18n } from 'vue-i18n'
import { ChevronDown, ChevronRight, CornerDownRight } from '@lucide/vue'
import { subagentActive, type SubagentTask } from '../../../../shared/subagents.js'
import { describeTool } from '../tool-labels'
import { formatElapsedDuration } from '../message-utils'
import { orderedSubagents, summarizeSubagents } from '../subagent-progress'
import type { ToolRun } from '../types'
import UiButton from '../../ui/button/Button.vue'
import SubagentAvatar from '../../subagents/SubagentAvatar.vue'
import { subagentIdentities, subagentIdentity, type SubagentIdentity } from '../../subagents/identity'

const props = defineProps<{ run: ToolRun }>()
const emit = defineEmits<{
  openSubagent: [taskId: string, keyboard: boolean]
  openSubagents: [keyboard: boolean]
}>()
const { t, locale } = useI18n()

const expanded = ref(false)
const tasks = computed(() => orderedSubagents(props.run.subagents ?? []))
const summary = computed(() => summarizeSubagents(tasks.value))
const identities = computed(() => subagentIdentities(tasks.value.map(task => task.taskId), locale.value))

function identityFor (taskId: string): SubagentIdentity {
  return identities.value.get(taskId) ?? subagentIdentity(taskId, locale.value)
}

const now = ref(Date.now())
watch(() => summary.value.active > 0, (running, _, cleanup) => {
  if (!running) return
  now.value = Date.now()
  const timer = window.setInterval(() => { now.value = Date.now() }, 1000)
  cleanup(() => window.clearInterval(timer))
}, { immediate: true })

function elapsed (task: SubagentTask): string {
  const ms = task.elapsedMs + (subagentActive(task.status) ? Math.max(0, now.value - task.updatedAt) : 0)
  return formatElapsedDuration(ms / 1000, t)
}

function taskHint (task: SubagentTask): string {
  let text = t('chatUi.subagents.status.' + task.status)
  if (task.status === 'running' && task.tool) {
    text += ' · ' + describeTool({ name: task.tool, id: '', status: 'running', progress: [] }, t).action
  } else if (task.status === 'failed' && task.error) {
    text += ' · ' + task.error.slice(0, 120)
  }
  return text
}

const taskIds = computed(() => new Set(tasks.value.map(task => task.taskId)))
const rows = computed(() => tasks.value.map(task => ({
  key: task.taskId,
  task,
  identity: identityFor(task.taskId),
  hint: taskHint(task),
  elapsed: elapsed(task),
  nested: Boolean(task.parentTaskId && taskIds.value.has(task.parentTaskId))
})))
const stack = computed(() => rows.value.slice(0, 4))
const overflow = computed(() => Math.max(0, rows.value.length - stack.value.length))
const state = computed(() => {
  if (tasks.value.length) return summary.value.status
  if (props.run.status === 'running') return 'running'
  if (props.run.status === 'failed') return 'failed'
  return 'completed'
})
const title = computed(() => tasks.value.length
  ? t('chatUi.subagents.batch.dispatched', { count: tasks.value.length })
  : t('chatUi.subagents.batch.preparing'))
const statusText = computed(() => {
  const result = summary.value
  if (!tasks.value.length) return ''
  const parts: string[] = []
  if (result.active > 0) {
    if (result.count.running) parts.push(t('chatUi.subagents.batch.running', { count: result.count.running }))
    if (result.count.queued) parts.push(t('chatUi.subagents.batch.queued', { count: result.count.queued }))
    if (result.count.reviewing) parts.push(t('chatUi.subagents.batch.reviewing', { count: result.count.reviewing }))
    if (result.count.completed) parts.push(t('chatUi.subagents.batch.completed', { done: result.count.completed, total: result.total }))
  } else {
    parts.push(t('chatUi.subagents.batch.completed', { done: result.count.completed, total: result.total }))
  }
  if (result.count.failed) parts.push(t('chatUi.subagents.batch.failed', { count: result.count.failed }))
  if (result.count.handoff) parts.push(t('chatUi.subagents.batch.handoff', { count: result.count.handoff }))
  if (result.count.cancelled) parts.push(t('chatUi.subagents.batch.cancelled', { count: result.count.cancelled }))
  return parts.join(' · ')
})
const names = computed(() => rows.value.map(row => row.identity.name).join(locale.value.startsWith('zh') ? '、' : ', '))
const summaryTitle = computed(() => [title.value, statusText.value, names.value].filter(Boolean).join(' · '))
</script>

<template>
  <section v-if="tasks.length || run.status === 'running'" class="subagent-delegation" :data-state="state">
    <UiButton type="button" variant="ghost" size="row" class="delegation-summary"
      :aria-expanded="tasks.length ? expanded : undefined" :title="summaryTitle"
      @click="expanded = tasks.length ? !expanded : false">
      <span v-if="stack.length" class="delegation-avatars" aria-hidden="true">
        <SubagentAvatar v-for="row in stack" :key="row.key" :identity="row.identity" :status="row.task.status" size="sm" />
        <span v-if="overflow" class="delegation-more">+{{ overflow }}</span>
      </span>
      <span class="delegation-copy">
        <span class="delegation-headline">
          <span class="delegation-title">{{ title }}</span>
          <span v-if="statusText" class="delegation-status">{{ statusText }}</span>
        </span>
        <span v-if="names" class="delegation-names" :title="names">{{ names }}</span>
      </span>
      <ChevronDown v-if="tasks.length" class="delegation-chevron" aria-hidden="true" />
    </UiButton>
    <div v-if="expanded && tasks.length" class="delegation-body">
      <button v-for="row in rows" :key="row.key" type="button" class="delegation-task"
        :class="{ nested: row.nested }" :data-task-id="row.task.taskId" :data-status="row.task.status"
        @click="emit('openSubagent', row.task.taskId, $event.detail === 0)">
        <CornerDownRight v-if="row.nested" class="delegation-indent" aria-hidden="true" />
        <SubagentAvatar :identity="row.identity" :status="row.task.status" size="md" />
        <span class="delegation-task-copy">
          <span class="delegation-task-heading">
            <span class="delegation-task-name">{{ row.identity.name }}</span>
            <span class="delegation-task-desc" :title="row.task.description">{{ row.task.description }}</span>
          </span>
          <span class="delegation-task-hint">{{ row.hint }}</span>
        </span>
        <span class="delegation-task-time">{{ row.elapsed }}</span>
        <ChevronRight class="delegation-task-chevron" aria-hidden="true" />
      </button>
      <div class="delegation-footer">
        <UiButton class="delegation-open-workspace" variant="ghost" size="xs" type="button"
          @click="emit('openSubagents', $event.detail === 0)">
          {{ t('chatUi.subagents.batch.openWorkspace') }}
          <ChevronRight aria-hidden="true" />
        </UiButton>
      </div>
    </div>
  </section>
</template>

<style scoped>
@reference '../../../../tailwind.css';
.subagent-delegation {
  width: min(100%, 700px);
  max-width: 100%;
  min-width: 0;
  box-sizing: border-box;
  border: 1px solid var(--ui-stroke);
  border-radius: var(--ui-radius-control);
  background: var(--ui-surface);
  color: var(--ui-ink);
  overflow: hidden;
}
.delegation-summary {
  display: flex;
  align-items: center;
  justify-content: flex-start;
  gap: 12px;
  width: 100%;
  min-width: 0;
  height: auto;
  padding: 10px 12px;
  text-align: left;
  white-space: normal;
  color: var(--ui-ink);
}
.delegation-summary:hover { background: var(--ui-field); }
.delegation-avatars {
  display: inline-flex;
  align-items: center;
  flex: none;
}
.delegation-avatars :deep(.subagent-avatar + .subagent-avatar) { margin-left: -7px; }
.delegation-more {
  display: inline-grid;
  place-items: center;
  min-width: 22px;
  height: 22px;
  margin-left: -7px;
  padding-inline: 5px;
  border-radius: 999px;
  background: var(--ui-field);
  color: var(--ui-muted);
  font-size: 11px;
  font-variant-numeric: tabular-nums;
}
.delegation-copy {
  display: flex;
  flex-direction: column;
  gap: 2px;
  flex: 1 1 auto;
  min-width: 0;
}
.delegation-headline {
  display: flex;
  flex-wrap: wrap;
  align-items: baseline;
  gap: 2px 8px;
  min-width: 0;
}
.delegation-title {
  font-weight: 600;
  font-size: 13px;
  line-height: 19px;
  color: var(--ui-ink);
}
.delegation-status {
  min-width: 0;
  font-size: 12px;
  line-height: 19px;
  color: var(--ui-muted);
  font-variant-numeric: tabular-nums;
}
.subagent-delegation:is([data-state=running], [data-state=reviewing], [data-state=queued]) .delegation-status {
  color: var(--ui-accent-ink);
}
.subagent-delegation[data-state=failed] .delegation-status { color: var(--app-danger); }
.delegation-names {
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  font-size: 12px;
  line-height: 18px;
  color: var(--ui-muted);
}
.delegation-chevron {
  flex: none;
  color: var(--ui-muted);
  opacity: .7;
  transition: transform .15s ease;
}
.delegation-summary[aria-expanded=true] .delegation-chevron { transform: rotate(180deg); }
.delegation-body {
  display: flex;
  flex-direction: column;
  gap: 2px;
  padding: 6px;
  border-top: 1px solid var(--ui-stroke);
}
.delegation-task {
  display: flex;
  align-items: center;
  gap: 8px;
  width: 100%;
  min-width: 0;
  padding: 7px 8px;
  border: 0;
  border-radius: 10px;
  background: transparent;
  color: inherit;
  font: inherit;
  text-align: left;
  cursor: pointer;
}
.delegation-task:hover, .delegation-task:focus-visible { background: var(--ui-field); }
.delegation-task:focus-visible { outline: 2px solid var(--ui-accent-ink); outline-offset: -2px; }
.delegation-indent { flex: none; width: 12px; height: 12px; margin-left: 3px; color: var(--ui-muted); }
.delegation-task-copy {
  display: flex;
  flex-direction: column;
  gap: 1px;
  flex: 1 1 auto;
  min-width: 0;
}
.delegation-task-heading {
  display: flex;
  align-items: baseline;
  gap: 6px;
  min-width: 0;
}
.delegation-task-name {
  flex: none;
  font-weight: 600;
  font-size: 13px;
  line-height: 19px;
  color: var(--ui-ink);
}
.delegation-task-desc {
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  font-size: 12px;
  line-height: 19px;
  color: var(--ui-muted);
}
.delegation-task-hint {
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  font-size: 12px;
  line-height: 18px;
  color: var(--ui-muted);
}
.delegation-task:is([data-status=running], [data-status=reviewing], [data-status=handoff]) .delegation-task-hint {
  color: var(--ui-accent-ink);
}
.delegation-task[data-status=failed] .delegation-task-hint { color: var(--app-danger); }
.delegation-task-time {
  flex: none;
  font-size: 12px;
  color: var(--ui-muted);
  font-variant-numeric: tabular-nums;
}
.delegation-task-chevron { flex: none; opacity: .45; color: var(--ui-muted); }
.delegation-task:hover .delegation-task-chevron { opacity: 1; }
.delegation-footer {
  display: flex;
  justify-content: flex-end;
  padding: 2px 2px 0;
}
.delegation-open-workspace { color: var(--ui-muted); }
.subagent-delegation { container: subagent-delegation / inline-size; }
@container subagent-delegation (max-width: 380px) {
  .delegation-task-time { display: none; }
  .delegation-summary { gap: 8px; padding-inline: 10px; }
}
@media (prefers-reduced-motion: reduce) {
  .delegation-chevron { transition: none; }
}
</style>
