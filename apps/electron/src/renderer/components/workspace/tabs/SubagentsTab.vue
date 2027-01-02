<script setup lang="ts">
import { computed, inject, nextTick, onBeforeUnmount, onMounted, ref, toRefs, watch } from 'vue'
import { useI18n } from 'vue-i18n'
import { ChevronDown, ChevronLeft, ChevronRight, ChevronUp, Network, RotateCcw } from '@lucide/vue'
import { subagentActive, subagentRoot } from '../../../../shared/subagents.js'
import TeamWorkbench from './TeamWorkbench.vue'
import TeamInlineLink from './TeamInlineLink.vue'
import { formatElapsedDuration } from '../../chat/message-utils'
import { workerActivity } from '../../subagents/activity'
import { teamStatusLabel } from '../../../../shared/team.js'
import UiButton from '../../ui/button/Button.vue'
import UiInput from '../../ui/input/Input.vue'
import type { WorkspaceTabInstance } from '../tab-registry'
import { subagentReader, subagentWorkspaceKey, type TeamFocus, type WorkspaceTask } from '../subagent-workspace'
import SubagentAvatar from '../../subagents/SubagentAvatar.vue'
import { subagentIdentities, subagentIdentity } from '../../subagents/identity'
import SubagentThread from './SubagentThread.vue'

defineOptions({ inheritAttrs: false })
const { t, locale } = useI18n()
const workspace = inject(subagentWorkspaceKey)!
const props = defineProps<{ tab: WorkspaceTabInstance }>()
const reader = subagentReader(props.tab)
const { selectedId, query, attentionOnly, limit, visit } = toRefs(reader)
const { items, summary } = workspace
const archiveRuns = workspace.archive?.runs
const hasArchive = computed(() => !!archiveRuns?.value.length)
const journalOpen = computed(() => hasArchive.value && !reader.team.legacy)
const showLegacy = computed(() => items.value.some(item => !archiveRuns?.value.some(r => r.rootId === subagentRoot(item.task.taskId))))
const byKey = computed(() => new Map(items.value.map(item => [item.key, item])))
const selected = computed(() => byKey.value.get(selectedId.value))
const identities = computed(() => subagentIdentities(items.value.map(item => item.task.taskId), locale.value))
function identityOf (item: WorkspaceTask) {
  return identities.value.get(item.task.taskId) ?? subagentIdentity(item.task.taskId, locale.value)
}
const list = ref<HTMLElement>()
const thread = ref<HTMLElement>()
const pageSize = 24
const showSearch = computed(() => items.value.length > 7 || query.value.length > 0)
const matched = computed(() => {
  const q = query.value.trim().toLocaleLowerCase()
  return q ? items.value.filter(item =>
    [identityOf(item).name, item.task.description, item.sourceLabel, item.task.model, item.task.error, item.task.result]
      .some(text => text?.toLocaleLowerCase().includes(q))) : items.value
})
const active = computed(() => matched.value.filter(({ task }) => subagentActive(task.status)))
const ended = computed(() => matched.value.filter(({ task }) => !subagentActive(task.status)))
const returned = computed(() => ended.value.filter(({ task }) => task.status === 'failed' || task.status === 'handoff'))
const done = computed(() => attentionOnly.value ? returned.value : ended.value)
const groups = computed(() => [
  { id: 'active', title: t('chatUi.subagents.active'), items: active.value, count: active.value.length },
  { id: 'done', title: t('chatUi.subagents.done'), items: done.value.slice(0, limit.value), count: done.value.length }
])
const failedBatch = computed(() => {
  // A batch retry belongs to a single conversation and tool invocation.
  const first = done.value.find(({ task }) => task.status === 'failed')
  if (!first || query.value.trim() || first.batchKey !== items.value[0]?.batchKey) return []
  return done.value.filter(item => item.batchKey === first.batchKey && item.owner === first.owner && item.task.status === 'failed')
})
function retryFailed () {
  const batch = failedBatch.value
  if (!batch.length) return
  const names = batch.map(item => '• ' + item.task.description)
  workspace.draft(batch[0].owner, 'retry', [t('chatUi.subagents.retryBatchDraft'), ...names].join('\n'))
}
watch(query, () => { limit.value = pageSize; attentionOnly.value = false })
watch(() => returned.value.length, count => { if (!count) attentionOnly.value = false })

const now = ref(Date.now())
watch(() => !!summary.value?.active, (running, _, cleanup) => {
  if (!running) return
  now.value = Date.now()
  const timer = window.setInterval(() => { now.value = Date.now() }, 1000)
  cleanup(() => window.clearInterval(timer))
}, { immediate: true })

function elapsed ({ task }: WorkspaceTask) {
  const ms = task.elapsedMs + (subagentActive(task.status) ? Math.max(0, now.value - task.updatedAt) : 0)
  return formatElapsedDuration(ms / 1000, t)
}
function hint ({ task, sourceLabel }: WorkspaceTask) {
  let text = teamStatusLabel(task, t)
  const action = workerActivity(task, t)
  if (action) {
    text += ' · ' + action
  } else if (task.status === 'completed' && task.result?.trim()) {
    text = task.result.trim().slice(0, 180).replace(/[#*_\x60>]/g, '').replace(/\s+/g, ' ')
  } else if (task.status === 'failed' && task.error) {
    text += ' · ' + task.error.slice(0, 120)
  }
  return [sourceLabel, text].filter(Boolean).join(' · ')
}

// Freeze navigation order for the duration of a visit. A task completing
// while being read must not switch the reader to another task.
const order = computed(() => visit.value.filter(id => byKey.value.has(id)))
const position = computed(() => order.value.indexOf(selectedId.value))
function savePosition () {
  if (selected.value) reader.positions.set(selectedId.value, thread.value?.scrollTop ?? 0)
  else reader.listTop = list.value?.scrollTop ?? 0
}
function restorePosition () {
  if (selected.value && thread.value) thread.value.scrollTop = reader.positions.get(selectedId.value) ?? 0
  else if (list.value) list.value.scrollTop = reader.listTop
}
let mounted = false
async function consumeFocus (request: TeamFocus) {
  const activeElement = document.activeElement
  const safe = !activeElement || activeElement === document.body ||
    (activeElement instanceof HTMLElement && Boolean(activeElement.closest('.subagent-delegation')))
  if (request.taskId) {
    const header = archiveRuns?.value.find(run => run.rootId === request.taskId)
    if (header) {
      Object.assign(reader.team, { root: header.rootId, batchAnchor: '', selected: '', page: request.page ?? (header.backgroundReport ? 'deliveries' : 'roster'), through: Infinity, legacy: false })
      return
    }
    const root = subagentRoot(request.taskId)
    if (root && (archiveRuns?.value.some(run => run.rootId === root) ||
        items.value.some(item => item.task.taskId === request.taskId && item.task.assignment))) {
      const board = request.page === 'roster' || request.page === 'office'
      Object.assign(reader.team, { root, batchAnchor: request.taskId, selected: board ? '' : request.taskId,
        page: request.page ?? reader.team.page, through: Infinity, legacy: false })
      return
    }
    reader.team.legacy = true
    const item = items.value.find(entry => entry.task.taskId === request.taskId) ??
      items.value.find(entry => entry.key === request.taskId)
    if (item) await open(item.key, safe)
    return
  }
  if (hasArchive.value) {
    const latest = archiveRuns?.value[0]
    Object.assign(reader.team, { root: latest?.rootId ?? '', batchAnchor: '', selected: '', page: request.page ?? (latest?.backgroundReport ? 'deliveries' : 'roster'), through: Infinity, legacy: false })
    return
  }
  if (selectedId.value) {
    savePosition()
    selectedId.value = ''
  }
  await nextTick()
  restorePosition()
  if (request.keyboard && safe) list.value?.querySelector<HTMLElement>('.subagent-item, input')?.focus()
}
onBeforeUnmount(savePosition)
onMounted(() => {
  mounted = true
  restorePosition()
  const request = workspace.focusRequest.value
  if (!request) return
  workspace.focusRequest.value = null
  void consumeFocus(request)
})
watch(() => workspace.focusRequest.value, request => {
  if (!mounted || !request) return
  workspace.focusRequest.value = null
  void consumeFocus(request)
})

async function open (id: string, focus = true) {
  const item = byKey.value.get(id)
  if (!item) return
  savePosition()
  if (!selected.value) visit.value = [...active.value, ...done.value].map(item => item.key)
  if (!visit.value.includes(id)) visit.value.push(id)
  if (!reader.threads.has(id)) {
    reader.threads.set(id, {
      draft: '', editing: undefined, pending: undefined, busy: false, stopping: false, error: ''
    })
  }
  selectedId.value = id
  await nextTick()
  restorePosition()
  if (focus) thread.value?.querySelector<HTMLElement>('.task-title')?.focus({ preventScroll: true })
}
async function back () {
  const previous = selectedId.value
  savePosition()
  selectedId.value = ''
  const index = done.value.findIndex(item => item.key === previous)
  if (index >= limit.value) limit.value = index + 1
  await nextTick()
  if (!list.value) return
  restorePosition()
  const row = list.value.querySelector<HTMLElement>('[data-task-id="' + CSS.escape(previous) + '"]')
  row?.focus({ preventScroll: true })
  row?.scrollIntoView({ block: 'nearest' })
}
function navigateList (event: KeyboardEvent) {
  if (!list.value || event.isComposing || event.altKey || event.metaKey || event.ctrlKey || event.shiftKey) return
  if (!(event.target instanceof HTMLElement)) return
  const fromSearch = event.target.matches('input') && event.key === 'ArrowDown'
  if (!fromSearch && !event.target.matches('.subagent-item')) return
  if (!['ArrowUp', 'ArrowDown', 'Home', 'End'].includes(event.key)) return
  const rows = Array.from(list.value.querySelectorAll<HTMLElement>('.subagent-item'))
  const index = rows.indexOf(event.target)
  const next = event.key === 'Home' ? 0 : event.key === 'End' ? rows.length - 1 :
    index + (event.key === 'ArrowUp' ? -1 : 1)
  event.preventDefault()
  event.stopPropagation()
  if (next === -1) list.value.querySelector('input')?.focus()
  else rows[next]?.focus()
}
function handleEscape (event: KeyboardEvent) {
  if (event.isComposing || (!selected.value && !query.value)) return
  event.stopPropagation()
  event.preventDefault()
  if (selected.value) void back()
  else query.value = ''
}
</script>

<template>
  <TeamWorkbench v-if="journalOpen" :reader="reader" :legacy="showLegacy" />
  <section v-else class="task-workspace" :aria-label="t('chatUi.subagents.title')" @keydown.esc="handleEscape">
    <UiButton v-if="hasArchive" type="button" variant="ghost" size="sm" @click="reader.team.legacy = false">
      <Network />{{ t('team.history') }}
    </UiButton>
    <div v-show="!selected" ref="list" class="agents-list" @keydown="navigateList">
      <div v-if="!items.length" class="agents-empty">
        <Network class="size-5" aria-hidden="true" />
        {{ t('chatUi.subagents.empty') }}
      </div>
      <template v-else>
        <div v-if="showSearch" class="agents-search">
          <UiInput as-child variant="search">
            <input v-model="query" type="search" :placeholder="t('chatUi.subagents.search')" :aria-label="t('chatUi.subagents.search')">
          </UiInput>
        </div>
        <div v-if="!matched.length" class="agents-empty">{{ t('chatUi.subagents.noMatches') }}</div>
        <template v-for="group in groups" :key="group.id">
          <section v-if="group.count" class="agent-group" :data-section="group.id" :aria-label="group.title">
            <header class="agent-group-title">
              <h3>{{ group.title }} <span>{{ group.count }}</span></h3>
              <span v-if="group.id === 'active' && summary && !query" role="status" class="agent-progress">
                <span class="sr-only">{{ t('chatUi.subagents.progress', { done: summary.count.completed, total: summary.total }) }}</span>
                <span aria-hidden="true">{{ t('chatUi.subagents.finished') }} {{ summary.count.completed }}/{{ summary.total }}</span>
              </span>
              <UiButton v-if="group.id === 'done' && returned.length && (ended.length > 4 || attentionOnly)"
                type="button" size="xs" variant="ghost" class="agent-filter" :aria-pressed="attentionOnly"
                @click="attentionOnly = !attentionOnly">{{ t('chatUi.subagents.attention') }} {{ returned.length }}</UiButton>
            </header>
            <UiButton v-for="item in group.items" :key="item.key" variant="ghost" size="row" type="button"
              class="subagent-item" :data-task-id="item.key" :data-status="item.task.status"
              :class="{ nested: item.parentName }" @click="open(item.key)">
              <TeamInlineLink v-if="item.parentName" class="agent-indent" :task="item.task" :now="now"
                :parent="item.parentKey && byKey.has(item.parentKey) ? identityOf(byKey.get(item.parentKey)!).name : item.parentName" :name="identityOf(item).name" />
              <SubagentAvatar :identity="identityOf(item)" :status="item.task.status" size="md" />
              <span class="agent-copy">
                <span class="agent-name-row">
                  <span class="agent-name">{{ identityOf(item).name }}</span>
                  <span class="agent-task" :title="item.task.description">{{ item.task.description }}</span>
                </span>
                <span class="agent-hint" :title="hint(item)">{{ hint(item) }}</span>
              </span>
              <span class="agent-time">{{ elapsed(item) }}</span>
              <ChevronRight class="agent-chevron size-3.5" aria-hidden="true" />
            </UiButton>
          </section>
        </template>
        <div v-if="done.length > limit || failedBatch.length > 1" class="agents-footer">
          <UiButton v-if="done.length > limit" type="button" variant="ghost" size="xs" @click="limit += pageSize">
            {{ t('chatUi.subagents.more') }}
          </UiButton>
          <UiButton v-if="failedBatch.length > 1" type="button" variant="ghost" size="xs"
            :title="t('chatUi.subagents.retryHint')" @click="retryFailed">
            <RotateCcw aria-hidden="true" />{{ t('chatUi.subagents.retryBatch') }} · {{ failedBatch.length }}
          </UiButton>
        </div>
      </template>
    </div>
    <header v-if="selected" class="thread-nav">
      <UiButton class="thread-back" variant="ghost" type="button" size="xs" @click="back">
        <ChevronLeft aria-hidden="true" />{{ t('chatUi.subagents.title') }}
      </UiButton>
      <template v-if="order.length > 1">
        <span class="thread-counter">{{ position + 1 }} / {{ order.length }}</span>
        <UiButton variant="ghost" size="icon-sm" type="button" class="thread-prev" :disabled="position <= 0"
          :aria-label="t('chatUi.subagents.previous')" :title="t('chatUi.subagents.previous')" @click="open(order[position - 1])">
          <ChevronUp aria-hidden="true" />
        </UiButton>
        <UiButton variant="ghost" size="icon-sm" type="button" class="thread-next" :disabled="position >= order.length - 1"
          :aria-label="t('chatUi.subagents.next')" :title="t('chatUi.subagents.next')" @click="open(order[position + 1])">
          <ChevronDown aria-hidden="true" />
        </UiButton>
      </template>
    </header>
    <div v-show="!!selected" ref="thread" class="thread-content">
      <UiButton v-if="selected?.parentName && selected.parentKey" size="xs" type="button" variant="ghost"
        class="thread-parent" @click="open(selected.parentKey)">
        <CornerDownRight aria-hidden="true" /><span class="truncate">{{ selected.parentName }}</span>
      </UiButton>
      <SubagentThread v-if="selected" :key="selected.key" :state="reader.threads.get(selected.key)!" :task="selected.task"
        :identity="identityOf(selected)" :now="now" :session-id="selected.sessionId"
        @add-to-context="workspace.draft(selected.owner, 'quote', $event)"
        @draft-subagent-retry="workspace.draft(selected.owner, 'retry', $event)" />
    </div>
  </section>
</template>

<style scoped>
@reference '../../../../tailwind.css';
.task-workspace {
  @apply flex h-full min-h-0 min-w-0 flex-col;
  container: task-workspace / inline-size;
  color: var(--ui-ink);
  font-size: 13px;
  font-variant-numeric: tabular-nums;
  --task-pad: 12px;
}
.agents-list, .thread-content {
  @apply min-h-0 min-w-0 flex-1 overflow-y-auto;
  overscroll-behavior: contain;
  scrollbar-gutter: stable;
}
.agents-list { padding: 5px var(--task-pad) 24px; }
.agent-group + .agent-group { padding-top: 12px; margin-top: 12px; border-top: 1px solid var(--ui-stroke); }
.agent-group-title {
  @apply flex flex-wrap items-center justify-between gap-x-2 text-ui-caption;
  min-height: 38px;
  padding-inline: 10px;
  color: var(--ui-muted);
}
.agent-group-title h3 { @apply m-0 inline-flex items-baseline gap-2 text-ui-caption font-semibold; color: var(--ui-ink); }
.agent-group-title h3 span { color: var(--ui-muted); font-weight: 400; }
.agent-progress { color: var(--ui-muted); }
.subagent-item {
  @apply flex w-full min-w-0 items-center text-left;
  border-radius: 10px;
  padding: 10px;
  gap: 10px;
  color: var(--ui-muted);
  outline-offset: -2px;
}
.subagent-item:hover, .subagent-item:focus-visible { background: var(--ui-field); }
.subagent-item .agent-indent { flex-shrink: 0; margin-left: 5px; }
.agent-copy { @apply flex min-w-0 flex-1 flex-col gap-0.5; }
.agent-name-row { @apply flex min-w-0 items-baseline gap-1.5; }
.agent-name { @apply shrink-0 font-semibold; color: var(--ui-ink); font-size: 13px; line-height: 20px; }
.agent-task { @apply min-w-0 truncate; color: var(--ui-muted); font-size: 12px; line-height: 20px; }
.agent-hint { @apply truncate text-ui-caption; line-height: 18px; }
.subagent-item:is([data-status=running],[data-status=reviewing]) .agent-hint { color: var(--ui-accent-ink); }
.subagent-item[data-status=handoff] .agent-hint { color: var(--ui-handoff-ink); }
.subagent-item[data-status=failed] .agent-hint { color: var(--app-danger); }
.agent-time { @apply shrink-0 text-ui-caption; }
.agent-chevron { opacity: .55; margin-left: -5px; }
.subagent-item:hover .agent-chevron { opacity: 1; }
.agent-filter[aria-pressed=true] { background: var(--ui-field); color: var(--ui-ink); }
.agent-filter { margin-right: -8px; }
.agents-footer { @apply flex flex-wrap justify-end gap-2 pt-2; color: var(--ui-muted); }
.agents-empty { @apply flex h-full flex-col items-center justify-center gap-3 text-ui-caption; color: var(--ui-muted); }
.agents-search { @apply relative mx-2 mb-2 mt-3; color: var(--ui-muted); }
.agents-search input { font-size: 13px; }
.thread-nav { @apply flex shrink-0 items-center gap-1; padding: 10px var(--task-pad); color: var(--ui-muted); }
.thread-back { margin-right: auto; }
.thread-parent { @apply min-w-0; margin: 0 12px; max-width: calc(100% - 24px); color: var(--ui-muted); }
.thread-counter { @apply mr-1 text-ui-caption; }
@container task-workspace (max-width: 355px) {
  .agents-list { padding-inline: 6px; }
  .subagent-item { gap: 8px; padding-inline: 8px; }
  .subagent-item .agent-indent { margin-left: 0; }
  .agent-chevron { display: none; }
}
</style>
