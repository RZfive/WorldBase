<script setup lang="ts">
import { computed, inject, nextTick, onBeforeUnmount, ref, watch } from 'vue'
import { useI18n } from 'vue-i18n'
import { useElementSize } from '@vueuse/core'
import { ArrowLeft, ArrowUpLeft, Bot, Building2, ChartGantt, Check, ChevronRight, Clock3, CornerDownRight, Files, Info, ListChecks, ListTree, Maximize, Minimize, Network, Rows2, Rows3, Search, Settings2, TriangleAlert, X } from '@lucide/vue'
import { subagentActive, type SubagentTask } from '../../../../shared/subagents.js'
import { isBotWorkspaceId } from '../../../../shared/bot-workspace.js'
import { executorName, localTeamCounts, teamStatus, teamStatusLabel } from '../../../../shared/team.js'
import Button from '../../ui/button/Button.vue'
import UiInput from '../../ui/input/Input.vue'
import TeamChoice from './TeamChoice.vue'
import TeamExecutorTag from './TeamExecutorTag.vue'
import { delivered } from '../team-deliveries'
import { Dialog, DialogContent, DialogDescription, DialogTitle } from '../../ui/dialog'
import { useTeamBoard } from '../team-board'
import TeamGraph from './TeamGraph.vue'
import TeamOffice from './TeamOffice.vue'
import TeamPlayback from './TeamPlayback.vue'
import { useTeamEventCopy } from '../team-event-copy'
import { isIssue, operatorOf } from '../team-timeline'
import TeamHandoff from './TeamHandoff.vue'
import { subagentWorkspaceKey } from '../subagent-workspace'
import { useTeamView, type TeamReader } from '../team-view'
import SubagentAvatar from '../../subagents/SubagentAvatar.vue'
import { materialIssue } from '../../subagents/activity'
import SubagentThread from './SubagentThread.vue'
import TeamPager from './TeamPager.vue'
import TeamTimeline from './TeamTimeline.vue'
import TeamDraft from './TeamDraft.vue'
import TeamDeliveryTools from './TeamDeliveryTools.vue'
import TeamFollowup from './TeamFollowup.vue'

const props = defineProps<{ reader: TeamReader; legacy: boolean; bot?: boolean }>()
defineEmits<{ close: []; settings: [] }>()
const { t } = useI18n()
const workspace = inject(subagentWorkspaceKey)!
const archive = workspace.archive
const team = useTeamView(props.reader, archive)
const {
  root, runs, conversation, choose, page, run, records, artifacts, retainedTasks, loading, error, refresh,
  replay, live, through, now, clock, date, visible, attempts, board, batches, batch, pickBatch, roster, counts, identity, name,
  selected, task, thread, latest, revisions, children, attention, gaps, newRecords, eligible, seek
} = team
watch([attempts, replay], ([tasks, replay]) => { workspace.displayed.value = { tasks, replay } }, { immediate: true })
onBeforeUnmount(() => { workspace.displayed.value = undefined })
const eventCopy = useTeamEventCopy()
const cursorLabel = computed(() => {
  const record = replay.value && visible.value.at(-1)
  if (!record) return ''
  return [name(operatorOf(record)), eventCopy.label(record), eventCopy.detail(record)].filter(Boolean).join(' · ')
})
const contact = computed(() => retainedTasks.value.find(item => item.taskId === selected.value))
const authorization = computed(() => {
  if (!task.value?.assignment || task.value.assignment.executor === 'worldbase') return ''
  const record = visible.value.findLast(r => r.owner === selected.value &&
    (r.action === 'granted' || r.action === 'autoGranted' || r.action === 'reviewGranted' || r.action === 'denied'))
  return record ? eventCopy.label(record) + ' · ' + clock(record.at) : ''
})
const pages = ['roster', 'office', 'timeline', 'deliveries'] as const
const icons = { roster: Network, office: Building2, timeline: ChartGantt, deliveries: Files }
const panel = ref<HTMLElement>()
const { width } = useElementSize(panel)
const multiple = computed(() => board.value && batches.value.length > 1)
const batchChoices = computed(() => batches.value.map(({ members: tasks, number, anchor, attempts }) => {
  const pending = tasks.filter(attention).length
  const active = tasks.filter(task => subagentActive(task.status)).length
  const label = t('team.batchNumber', { n: number })
  return {
    value: anchor, pending, active, label, menu: label + ' · ' + t('team.boardMembers', { n: tasks.length }),
    detail: [label, t('team.boardMembers', { n: tasks.length }), clock(attempts[0].queuedAt ?? attempts[0].updatedAt),
      pending && t('team.attention', { n: pending }), active && t('team.inProgress', { n: active })].filter(Boolean).join(' · ')
  }
}))
const canResume = computed(() => !live.value && !replay.value && gaps.value.length > 0)
const gapHint = computed(() => t(run.value?.status === 'interrupted' ? 'team.reconnect' : 'team.ends'))
const compact = computed(() => props.reader.team.compact ?? roster.value.length > 6)
const collapsed = ref(new Set<string>())
const body = ref<HTMLElement>()
const searchOpen = ref(false)
const expanded = ref(false)
const paused = ref(false)
const trace = ref('')
const brief = ref(false)
const player = ref<InstanceType<typeof TeamPlayback>>()
const problem = ref('')
const confirming = ref(false)
const affected = computed(() => task.value ? children(task.value).filter(c => subagentActive(c.status)).map(c => name(c.taskId) + ' · ' + c.description) : [])
const todo = computed(() => visible.value.filter(r => r.owner === selected.value && r.todo).at(-1)?.todo)
const {
  members, issues, query, executor, target: targeted, filter, entries, totals, leads, focused, focusGroup,
  filtering, filtered, large, overview, current, pageCount, locate, dispatch
} = useTeamBoard(team)
const handoffsOnly = computed(() => issues.value.every(member => member.state.kind === 'handoff'))
function changeBatch (anchor: string) {
  player.value?.pause()
  pickBatch(anchor)
}
const locals = computed(() => localTeamCounts(roster.value))
function toggleExecutor (kind: string) {
  executor.value = executor.value === kind ? '' : kind
  query.value = ''
  filter.value = 'all'
}
// A stop on a blocked handoff should show the actual worker, even on a
// different page. Ordinary progress frames must never move a live reader.
let livePage: number | undefined
watch([through, page, root], ([order, view, runId], [before, from, lastRun], cleanup) => {
  if (!board.value || runId !== lastRun) { livePage = undefined; return }
  if (order === Infinity) {
    if (livePage !== undefined) current.value = Math.max(0, Math.min(pageCount.value - 1, livePage))
    livePage = undefined
    return
  }
  if (before === Infinity) livePage = current.value
  if (order === before && [from, view].every(v => v === 'roster' || v === 'office')) return
  const record = visible.value.at(-1)
  if (!record || !(isIssue(record) || record.action === 'requested' || record.task?.phase === 'awaitingApproval')) return
  const id = operatorOf(record)
  if (!id || !locate(id)) return
  if (record.task?.parentTaskId) collapsed.value.delete(record.task.parentTaskId)
  const frame = requestAnimationFrame(() => {
    body.value?.querySelector<HTMLElement>('.person[aria-current=step]')?.scrollIntoView({ block: 'nearest' })
  })
  cleanup(() => cancelAnimationFrame(frame))
})
function focusLane (id: string) {
  player.value?.pause()
  const from = focused.value?.id
  focusGroup(id)
  if (body.value) body.value.scrollTop = 0
  if (!id && from) void nextTick(() => {
    const button = body.value?.querySelector<HTMLElement>('[data-focus-group="' + CSS.escape(from) + '"]')
    button?.focus({ preventScroll: true })
    button?.scrollIntoView({ block: 'nearest' })
  })
}
const traced = computed(() => members.value.find(member => member.id === trace.value))
const rootStatus = computed(() => replay.value ? 'replay' : live.value ? 'watching' : run.value?.status)
const executing = computed(() => Math.max(0, totals.value.busy - counts.value.reviewing))
const rootDetail = computed(() => [
  run.value?.mode === 'team' ? t(counts.value.groups === roster.value.length ? 'team.directTotal' : 'team.total', { passed: counts.value.accepted, groups: counts.value.groups }) :
    t('chatUi.subagents.batch.completed', { done: roster.value.filter(task => task.status === 'completed').length, total: roster.value.length }),
  executing.value && t('team.inProgress', { n: executing.value }),
  totals.value.silent && t('team.quietCount', { n: totals.value.silent }),
  counts.value.reviewing && t('team.reviewCount', { n: counts.value.reviewing }),
  counts.value.waiting && t('team.waiting', { n: counts.value.waiting }),
  counts.value.queued && t('team.queued', { n: counts.value.queued })
].filter(Boolean).join(' · '))
const summary = computed(() => large.value && board.value
  ? leads.value ? t('team.boardCount', { leads: leads.value, workers: roster.value.length - leads.value }) : t('team.boardDirect', { n: roster.value.length })
  : rootDetail.value)
const stats = computed(() => [
  t('team.boardMembers', { n: roster.value.length }), rootDetail.value,
  ...locals.value.map(item => item.name + ' ×' + item.count)
].join(' · '))
let lastAnchor: { id: string; top: number } | undefined
watch([query, filter, executor, current, root, dispatch, () => focused.value?.id], () => { trace.value = ''; lastAnchor = undefined })
watch([query, filter, executor, current, dispatch], () => { if (body.value) body.value.scrollTop = 0 })
watch(dispatch, () => { searchOpen.value = false; collapsed.value.clear() })
function toggleTrace (id: string) {
  player.value?.pause()
  trace.value = trace.value === id ? '' : id
  if (trace.value) void nextTick(() => {
    body.value?.querySelector<HTMLElement>('[data-attempt="' + CSS.escape(id) + '"]')?.scrollIntoView({ block: 'nearest' })
  })
}
function closeTrace () {
  const id = trace.value
  trace.value = ''
  const source = body.value?.querySelector<HTMLElement>('[data-trace="' + CSS.escape(id) + '"]')
  source?.focus({ preventScroll: true })
}
function replayLink (order: number) {
  trace.value = ''
  player.value?.pause()
  seek(order)
}
function toggleSearch () {
  query.value = ''
  executor.value = ''
  searchOpen.value = !searchOpen.value
  if (searchOpen.value) void nextTick(() => body.value?.closest('.team-panel')?.querySelector<HTMLInputElement>('.team-search input')?.focus())
}
watch(brief, open => {
  if (open && body.value) body.value.scrollTop = 0
})
const turnLabel = (label: string) => label.replace(/\s+/g, ' ').slice(0, 68)
function inspect (id: string) {
  player.value?.pause()
  trace.value = ''
  selected.value = id
}
function back () {
  if (!selected.value) return
  const id = selected.value
  if (board.value) pickBatch(id)
  selected.value = ''
  lastAnchor = undefined
  void nextTick(() => {
    const row = body.value?.querySelector<HTMLElement>('[data-attempt="' + CSS.escape(id) + '"]')
    row?.focus({ preventScroll: true })
    row?.scrollIntoView({ block: 'nearest' })
  })
}
const history = computed(() => runs.value.map(item => ({
  value: item.rootId, label: date(item.createdAt) + ' · ' + turnLabel(item.label), detail: item.label
})))
const deliveryPage = ref(0)
const deliveryFilter = ref('all')
const deliverySize = 20
const deliveryQuery = ref('')
const filesByTask = computed(() => {
  const index = new Map<string, typeof artifacts.value>()
  if (replay.value) return index
  for (const file of artifacts.value) {
    if (!index.has(file.taskId)) index.set(file.taskId, [])
    index.get(file.taskId)!.push(file)
  }
  return index
})
const deliveries = computed(() => {
  const q = deliveryQuery.value.trim().toLocaleLowerCase()
  const alias = q.replace(/[\s_-]+/g, '')
  return attempts.value.filter(item => {
    if (deliveryFilter.value === 'draft' && !filesByTask.value.has(item.taskId)) return false
    if (deliveryFilter.value === 'attention' && !attention(item)) return false
    if (deliveryFilter.value === 'done' && !delivered(item)) return false
    return !q || (!!alias && executorName(item.assignment?.executor ?? 'worldbase').toLowerCase().replace(/ /g, '').includes(alias)) ||
      [name(item.taskId), item.description, item.assignment?.review?.evidence, item.result, item.error,
      ...(filesByTask.value.get(item.taskId)?.map(f => f.file) ?? [])]
      .some(text => text?.toLocaleLowerCase().includes(q))
  })
})
const deliveryCount = computed(() => Math.ceil(deliveries.value.length / deliverySize))
const slice = computed(() => deliveries.value.slice(deliveryPage.value * deliverySize, (deliveryPage.value + 1) * deliverySize))
const deliveryTabs = { all: 'boardAll', done: 'entryDelivered', attention: 'boardAttention', draft: 'entryDraft' }
watch([deliveryFilter, deliveryQuery], () => { deliveryPage.value = 0 })
watch([root, page, () => attempts.value.length > deliverySize], () => {
  deliveryPage.value = 0
  deliveryFilter.value = 'all'
  deliveryQuery.value = ''
})
watch(replay, active => { if (active && deliveryFilter.value === 'draft') deliveryFilter.value = 'all' })
watch(deliveryPage, () => { if (body.value) body.value.scrollTop = 0 })
function pick (id: unknown) {
  if (typeof id === 'string' && id !== root.value) choose(id)
}
function toggle (id: string) {
  if (collapsed.value.has(id)) collapsed.value.delete(id)
  else collapsed.value.add(id)
}
function draft (text: string, quote = false) {
  if (!conversation.value || replay.value) return
  workspace.draft(conversation.value, quote ? 'quote' : 'retry', text)
}
function resume (item?: SubagentTask) {
  if (live.value || replay.value || !run.value) return
  const list = item ? [item] : gaps.value
  const title = turnLabel(run.value.label)
  const intro = item ? t('team.retryDraft', { name: item.description }) : t('team.continueDraft', { title })
  draft(['/team ' + intro, ...list.map(entry => {
    const a = entry.assignment
    const limitation = a?.review?.evidence || entry.error || t(teamStatus(entry))
    return '• ' + [entry.description, a?.scope, a?.acceptance, limitation].filter(Boolean).join(' · ').slice(0, 1200)
  })].join('\n'))
}
async function release () {
  if (!conversation.value || live.value || replay.value || !archive.api) return
  confirming.value = false
  const id = root.value
  const ok = await archive.api.release({ conversationId: conversation.value, rootId: id }).catch(() => false)
  if (root.value !== id) return
  if (!ok) problem.value = t('team.unreachable')
  refresh()
}
// Rows wrap at different widths in the map, office and expanded dialog.
// Preserve the member being read rather than copying a pixel scroll offset.
function boardAnchor (panel: HTMLElement) {
  if (trace.value) return trace.value
  // The expanded board might fit the entire page. Keep our original anchor
  // until the user scrolls, even when there is no scroll offset to sample.
  if (lastAnchor && (panel.scrollHeight <= panel.clientHeight + 1 || Math.abs(panel.scrollTop - lastAnchor.top) < 2) &&
    panel.querySelector('[data-attempt="' + CSS.escape(lastAnchor.id) + '"]')) return lastAnchor.id
  if (panel.scrollTop < 2) return ''
  const middle = panel.getBoundingClientRect().top + panel.clientHeight / 2
  let found = ''
  let best = Infinity
  for (const card of panel.querySelectorAll<HTMLElement>('.person[data-attempt]')) {
    if (card.closest('.chief, .station.boss')) continue
    const rect = card.getBoundingClientRect()
    const distance = Math.abs(rect.top + rect.height / 2 - middle)
    if (distance < best) {
      found = card.dataset.attempt ?? ''
      best = distance
    }
  }
  return found
}
watch([root, page, expanded], ([id, to], [prev, from], cleanup) => {
  if (id === prev && to === from && (!board.value || selected.value)) return
  if (id === prev && board.value && (from === 'roster' || from === 'office')) {
    const before = body.value
    if (!before) return
    const anchor = boardAnchor(before)
    if (!anchor) return
    const atEnd = before.scrollTop > 0 && before.scrollHeight - before.clientHeight - before.scrollTop < 2
    // A full page can become visible before its first resize callback. Keep
    // the anchor even if the dialog is immediately collapsed again.
    lastAnchor = { id: anchor, top: 0 }
    // Newly mounted grids choose their column count in ResizeObserver.
    let frame = requestAnimationFrame(() => { frame = requestAnimationFrame(restore) })
    function restore () {
      const panel = body.value
      const member = panel?.querySelector<HTMLElement>('[data-attempt="' + CSS.escape(anchor) + '"]')
      if (!panel || !member) return
      const rect = member.getBoundingClientRect()
      const top = panel.scrollTop + rect.top - panel.getBoundingClientRect().top
      const end = panel.scrollHeight - panel.clientHeight
      panel.scrollTop = atEnd && top > end + 55 ? end : top + (rect.height - panel.clientHeight) / 2
      lastAnchor = { id: anchor, top: panel.scrollTop }
    }
    cleanup(() => cancelAnimationFrame(frame))
    return
  }
  lastAnchor = undefined
  query.value = ''
  executor.value = ''
  trace.value = ''
  searchOpen.value = false
  brief.value = false
  targeted.value = false
  confirming.value = false
  collapsed.value.clear()
  problem.value = ''
  if (body.value) body.value.scrollTop = 0
})
watch(selected, id => {
  if (id) void nextTick(() => {
    if (body.value) body.value.scrollTop = 0
    body.value?.querySelector<HTMLElement>('.task-title')?.focus({ preventScroll: true })
  })
})
function navigate (event: KeyboardEvent) {
  if (event.key === 'Escape' && !event.defaultPrevented && !event.isComposing) {
    if (selected.value) { event.preventDefault(); back(); return }
    if (traced.value) { event.preventDefault(); closeTrace(); return }
    if (brief.value) { event.preventDefault(); brief.value = false; return }
    if (focused.value) { event.preventDefault(); focusLane(''); return }
  }
  if (!['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(event.key) || !(event.target instanceof HTMLElement) ||
    !event.target.matches('.person') || !body.value) return
  const list = [...body.value.querySelectorAll<HTMLElement>('.person')]
  const index = list.indexOf(event.target)
  const next = event.key === 'Home' ? 0 : event.key === 'End' ? list.length - 1 : index + (event.key === 'ArrowUp' ? -1 : 1)
  event.preventDefault()
  list[next]?.focus()
}
</script>

<template>
  <Dialog v-model:open="expanded">
  <component :is="expanded ? DialogContent : 'div'" v-bind="expanded ? { showCloseButton: false } : {}"
    :class="expanded ? 'h-[93vh] w-[96vw] max-w-[1120px] overflow-hidden rounded-2xl p-0 sm:max-w-[1120px]' : 'h-full min-h-0 min-w-0'">
  <section ref="panel" class="team-panel" :class="{ 'reduce-motion': paused }" :aria-label="t('team.history')" @keydown="navigate">
    <DialogTitle v-if="expanded" class="sr-only">{{ t('team.history') }}</DialogTitle>
    <DialogDescription v-if="expanded" class="sr-only">{{ run?.label }}</DialogDescription>
    <header class="team-head">
      <nav v-if="!task" class="team-tabs" :aria-label="t('team.history')">
        <Button v-for="key in pages" :key="key" type="button" variant="ghost" size="xs" :title="t('team.' + key)"
          :aria-label="t('team.' + key)" :aria-pressed="page === key" :data-page="key" @click="page = key">
          <component :is="icons[key]" /><span>{{ t('team.' + key) }}</span>
        </Button>
        <Button v-if="legacy" variant="ghost" size="icon-xs" :title="t('team.legacy')" :aria-label="t('team.legacy')"
          @click="reader.team.legacy = true; expanded = false"><ListTree /></Button>
        <Button v-if="bot && !expanded" type="button" variant="ghost" size="icon-xs" class="ml-auto bot-team-settings"
          :title="t('team.botRunSettings')" :aria-label="t('team.botRunSettings')" @click="$emit('settings')"><Settings2 /></Button>
        <Button type="button" variant="ghost" size="icon-xs" class="expand-map" :class="{ 'ml-auto': !bot || expanded }" :aria-pressed="expanded"
          :title="t(expanded ? 'team.restoreMap' : 'team.expandMap')" :aria-label="t(expanded ? 'team.restoreMap' : 'team.expandMap')"
          @click="expanded = !expanded"><Minimize v-if="expanded" /><Maximize v-else /></Button>
        <Button v-if="bot && !expanded" type="button" variant="ghost" size="icon-xs" class="bot-team-close"
          :title="t('team.botClose')" :aria-label="t('team.botClose')" @click="$emit('close')"><X /></Button>
      </nav>
      <div v-else class="team-tabs">
        <Button type="button" variant="ghost" size="xs" @click="back"><ArrowLeft />{{ t('team.' + page) }}</Button>
        <Button v-if="task.parentTaskId" variant="ghost" size="xs" class="min-w-0" @click="inspect(task.parentTaskId)">
          <CornerDownRight />{{ name(task.parentTaskId) }}
        </Button>
        <span class="min-w-0 truncate text-xs text-ui-muted">/ {{ name(task.taskId) }}</span>
        <Button v-if="expanded" type="button" variant="ghost" size="icon-xs" class="ml-auto" :aria-label="t('team.restoreMap')" @click="expanded = false"><Minimize /></Button>
      </div>
      <template v-if="run && !error">
        <div v-if="runs.length > 1 && !task" class="mx-3 mt-2 flex min-w-0">
          <TeamChoice :model-value="root" :options="history" :label="t('team.history')" @update:model-value="pick" />
          <Button v-if="runs[0].status === 'live' && runs[0].rootId !== root" type="button" size="xs" variant="ghost"
            class="ml-1 shrink-0 text-ui-accent-ink" @click="pick(runs[0].rootId)">{{ t('team.live') }}</Button>
        </div>
        <div v-if="!task" class="team-main">
          <nav v-if="multiple && batch" class="team-batches" :aria-label="t('team.batchPicker')">
            <template v-if="batchChoices.length <= 3 && width >= 465">
              <Button v-for="choice in batchChoices" :key="choice.value" type="button" size="xs" variant="ghost"
                :title="choice.detail" :aria-label="choice.detail" :aria-pressed="batch.anchor === choice.value"
                @click="changeBatch(choice.value)">
                {{ choice.label }}
                <i v-if="choice.pending || choice.active" :class="{ pending: choice.pending }" />
              </Button>
            </template>
            <template v-else>
              <TeamChoice :model-value="batch.anchor" :label="t('team.batchPicker')"
                :options="batchChoices.map(item => ({ value: item.value, label: item.menu, detail: item.detail }))" @update:model-value="changeBatch" />
              <Button v-if="batch !== batches.at(-1) && width >= 320 && !canResume" variant="ghost" type="button" size="xs"
                @click="changeBatch(batches.at(-1)!.anchor)">{{ t('team.latestBatch') }}</Button>
            </template>
          </nav>
          <div v-else class="run-overview" :title="[date(run.createdAt), run.label, stats].join(' · ')">
            <strong v-if="!large || !board">{{ t('team.people', { n: counts.people }) }}</strong>
            <span class="run-stats">{{ summary }}</span>
            <span v-if="!live && (!board || rootStatus === 'interrupted')" class="run-summary"
              :title="rootStatus === 'interrupted' ? gapHint : undefined">{{ t('team.' + rootStatus) }}</span>
          </div>
          <div class="board-actions">
            <Button v-if="board && issues.length && (!canResume || targeted || issues.length < roster.length)"
              size="xs" type="button" variant="ghost" class="issues" :class="{ handoffs: handoffsOnly }"
              :title="t('team.attention', { n: issues.length })" :aria-label="t('team.attention', { n: issues.length })"
              :aria-pressed="targeted" @click="targeted = !targeted">
              <ArrowUpLeft v-if="handoffsOnly" /><TriangleAlert v-else /><span>{{ issues.length }}</span>
            </Button>
            <Button v-if="canResume" type="button" variant="ghost" size="xs" class="resume-checks"
              :title="gapHint + ' ' + t('team.resume')" :aria-label="t('team.resumeCount', { n: gaps.length })" @click="resume()">
              <ListChecks /><span>{{ t('team.resumeCount', { n: gaps.length }) }}</span>
            </Button>
            <template v-if="board">
              <Button type="button" variant="ghost" size="icon-xs" class="toggle-search" :aria-pressed="searchOpen"
                :title="t('chatUi.subagents.search')" :aria-label="t('chatUi.subagents.search')" @click="toggleSearch"><Search /></Button>
              <Button v-if="page === 'roster' && !overview" type="button" variant="ghost" size="icon-xs" class="density"
                :title="t(compact ? 'team.detailed' : 'team.compact')" :aria-label="t(compact ? 'team.detailed' : 'team.compact')"
                @click="reader.team.compact = !compact"><Rows2 v-if="compact" /><Rows3 v-else /></Button>
              <Button type="button" variant="ghost" size="icon-xs" class="brief" :aria-expanded="brief"
                :title="t('team.dispatchNote') + ' · ' + stats" :aria-label="t('team.dispatchNote')" @click="brief = !brief">
                <Info />
              </Button>
            </template>
          </div>
        </div>
        <div v-if="board && large && !task" class="roster-tools">
          <template v-if="focused">
            <Button size="xs" type="button" variant="ghost" class="back-all" @click="focusLane('')">
              <ArrowLeft />{{ t('team.boardBack') }}
            </Button>
            <b class="min-w-0 truncate">{{ focused.identity.name }} · {{ focused.task.description }}</b>
          </template>
          <nav v-else class="state-filter" :aria-label="t('team.boardFilter')">
            <Button v-for="key in entries" :key="key" type="button" variant="ghost" size="xs"
              :aria-pressed="filter === key" :data-board-filter="key" @click="filter = filter === key ? 'all' : key">
              {{ t('team.board' + key[0].toUpperCase() + key.slice(1)) }} <span v-if="key !== 'all'">{{ totals[key] }}</span>
            </Button>
          </nav>
          <TeamPager v-model="current" class="board-pager" :pages="pageCount" />
        </div>
        <div v-if="page === 'deliveries' && !task && attempts.length > deliverySize" class="delivery-search">
          <UiInput as-child variant="search">
            <input v-model="deliveryQuery" type="search" :aria-label="t('team.entrySearch')" :placeholder="t('team.entrySearch')">
          </UiInput>
          <div class="flex min-w-0 flex-wrap items-center gap-1">
            <Button v-for="(label, key) in deliveryTabs" v-show="key !== 'draft' || filesByTask.size || deliveryFilter === key" :key="key"
              type="button" size="xs" variant="ghost" :aria-pressed="deliveryFilter === key" :data-delivery-filter="key"
              @click="deliveryFilter = key">{{ t('team.' + label) }}</Button>
            <span class="text-xs text-ui-muted">{{ t('team.entryCount', { n: deliveries.length }) }}</span>
            <TeamPager v-model="deliveryPage" :pages="deliveryCount" />
          </div>
        </div>
        <div v-if="searchOpen && board && !task" class="team-search" @keydown.esc.stop.prevent="toggleSearch">
          <UiInput as-child variant="search">
            <input v-model="query" type="search" :aria-label="t('chatUi.subagents.search')" :placeholder="t('chatUi.subagents.search')">
          </UiInput>
          <Button type="button" variant="ghost" size="icon-xs" :aria-label="t('team.searchClose')" @click="toggleSearch"><X /></Button>
          <div v-if="locals.length" class="executor-filters">
            <Button v-for="item in locals" :key="item.kind" size="xs" type="button" variant="ghost"
              :aria-pressed="executor === item.kind" :data-filter-executor="item.kind"
              :title="t('team.filterExecutor', { name: item.name, n: item.count })"
              :aria-label="t('team.filterExecutor', { name: item.name, n: item.count })" @click="toggleExecutor(item.kind)">
              <TeamExecutorTag :kind="item.kind" :count="item.count" :compact="width < 440" />
            </Button>
          </div>
        </div>
        <div v-if="replay" class="replay-row">
          <time>{{ clock(now) }}</time><span>{{ t('team.replay') }}</span>
          <span class="cursor-label" :title="cursorLabel">{{ cursorLabel }}</span>
          <span v-if="newRecords" class="later">{{ t('team.newEvents', { n: newRecords }) }}</span>
          <Button type="button" variant="ghost" size="xs" class="ml-auto" @click="replayLink(Infinity)">{{ t('team.latest') }}</Button>
        </div>
      </template>
    </header>
    <div v-if="error || problem" class="p-4" role="alert">
      {{ problem || t('team.unreachable') }}
      <Button type="button" size="xs" variant="ghost" @click="problem = ''; refresh()">{{ t('team.reload') }}</Button>
    </div>
    <div v-else-if="loading || !run" class="p-4 text-ui-muted">{{ t('team.loading') }}</div>
    <div v-else ref="body" class="team-scroll">
      <template v-if="task && thread">
        <div v-if="revisions(task).length > 1" class="flex flex-wrap gap-1 px-3">
          <Button v-for="version in revisions(task)" :key="version.taskId" type="button" variant="ghost" size="xs"
            :aria-pressed="version.taskId === selected" @click="inspect(version.taskId)">
            {{ t('team.version', { n: version.assignment?.attempt }) }} · {{ teamStatusLabel(version, t) }}
          </Button>
        </div>
        <SubagentThread :key="task.taskId + '/' + replay" :state="thread" :task="task" :identity="identity(task)"
          :authorization="authorization"
          :session-id="live && latest(task) ? run.sessionId : undefined" :read-only="replay || !latest(task)"
          :reviewer="name(task.parentTaskId)" :affected="affected" :now="now"
          @add-to-context="draft($event, true)" @draft-subagent-retry="draft($event)" />
        <section v-if="todo?.length" class="grid gap-1 px-4 py-2 text-xs">
          <b>{{ t('team.todo') }}</b>
          <p v-for="(item, i) of todo" :key="i">{{ item.status === 'completed' ? '✓' : '○' }} {{ item.title }}</p>
        </section>
        <TeamFollowup v-if="!live && conversation" :key="selected + '/' + replay"
          :request="{ rootId: root, taskId: selected, conversationId: conversation }"
          :records="visible" :clock="clock" :busy="!!contact?.busy" :available="!replay && !!contact" @changed="refresh" />
        <div v-if="!replay" class="px-4 pb-4">
          <TeamDraft v-for="file of artifacts.filter(f => f.taskId === selected)" :key="file.taskId + file.file"
            :root="root" :artifact="file" :conversation="conversation!" :eligible="eligible(task)" @changed="refresh" />
          <Button v-if="!live && latest(task) && attention(task)" type="button" variant="ghost" size="xs" @click="resume(task)">
            {{ t('team.returnToChat') }}
          </Button>
        </div>
      </template>
      <template v-else-if="board">
        <section v-if="brief" class="map-note">
          <h3>{{ t('team.currentTurn') }} · {{ date(run.createdAt) }}</h3>
          <p>{{ stats }}</p>
          <p v-if="canResume || (!replay && run.status === 'interrupted')" class="needs">{{ gapHint }}</p>
          <p>{{ run.label }}</p>
          <p>{{ t('team.limit', { n: run.maxParallel }) }} · {{ t('team.leadNote') }}</p>
          <p v-if="run.sharedMaxParallel">{{ t('team.sharedStart', { n: run.sharedMaxParallel }) }}</p>
          <div class="map-key">
            <strong>{{ t('team.linkLegend') }}</strong>
            <span v-for="kind in ['working', 'returning', 'accepted', 'approval', 'rework', 'issue']" :key="kind" :data-signal="kind">
              {{ t('team.link' + kind.charAt(0).toUpperCase() + kind.slice(1)) }}
            </span>
          </div>
          <p>{{ t('team.linkExplain') }}</p>
          <Button type="button" variant="outline" size="xs" class="motion" @click="paused = !paused">{{ t(paused ? 'team.motionOn' : 'team.motionOff') }}</Button>
        </section>
        <p v-if="!filtered.length" class="p-5 text-center text-ui-muted">{{ t(roster.length ? 'chatUi.subagents.noMatches' : 'team.noMembers') }}</p>
        <TeamGraph v-else-if="page === 'roster'" :groups="filtered" :overview="overview" @focus="focusLane" :compact="compact" :collapsed="collapsed"
          :filtering="filtering" :trace="trace" @inspect="inspect" @toggle="toggle" @trace="toggleTrace">
          <Button type="button" variant="ghost" size="row" class="team-root" :aria-expanded="brief"
            :title="run.label" @click="brief = !brief">
            <span class="root-icon"><Bot class="size-4" /></span>
            <span class="min-w-0 flex-1">
              <b>WorldBase · {{ t('team.main') }}</b>
              <span class="root-subtitle">{{ turnLabel(run.label) }}</span>
            </span>
            <span class="root-state" :class="{ accepted: !replay && run.status === 'completed', needs: !replay && (run.status === 'partial' || run.status === 'failed') }">
              <Check v-if="!replay && run.status === 'completed'" /><Clock3 v-else />{{ t('team.' + rootStatus) }}
            </span>
          </Button>
        </TeamGraph>
        <TeamOffice v-else :groups="filtered" :overview="overview" @focus="focusLane" :trace="trace" :status="t('team.' + rootStatus)" :summary="rootDetail"
          @inspect="inspect" @trace="toggleTrace" @brief="brief = !brief" />
      </template>
      <TeamTimeline v-else-if="page === 'timeline'" :records="records" :attempts="attempts" :through="through" :now="now"
        :name="name" :clock="clock" @seek="seek" @inspect="inspect" />
      <div v-else class="deliveries">
        <TeamDeliveryTools :key="root + '/' + through" :label="run.label" :attempts="attempts" :name="name"
          :filtered="deliveries"
          :open-draft="!isBotWorkspaceId(conversation) && !replay && !live && run.mode === 'team' && roster.length ? workspace.openBotDraft : undefined"
          @inspect="inspect" />
        <section v-if="!replay && run.report" class="delivery">
          <b>WorldBase · {{ t('team.report') }}</b>
          <p>{{ run.report }}</p>
        </section>
        <p v-if="!slice.length && attempts.length" class="p-4 text-center text-ui-muted">{{ t('chatUi.subagents.noMatches') }}</p>
        <section v-for="item in slice" :key="item.taskId" class="delivery">
          <Button variant="ghost" size="row" type="button" class="delivery-link" :data-attempt="item.taskId" @click="inspect(item.taskId)">
            <SubagentAvatar :identity="identity(item)" size="sm" />
            <span class="flex-1">
              <strong>{{ name(item.taskId) }} · {{ item.description }}</strong>
              <span class="block text-xs text-ui-muted">
                <TeamExecutorTag :kind="item.assignment?.executor" />
                <template v-if="item.assignment">{{ t('team.version', { n: item.assignment.attempt }) }} · </template>
                {{ teamStatusLabel(item, t) }} <template v-if="!latest(item)">· {{ t('team.earlier') }}</template>
              </span>
            </span>
            <ChevronRight class="size-3.5" />
          </Button>
          <p v-if="item.error || item.result && item.result !== item.assignment?.review?.evidence">{{ item.error || materialIssue(item, t) || item.result?.slice(0, 500) }}</p>
          <p v-if="item.assignment?.review" class="verification">
            <b>{{ name(item.parentTaskId) }} · {{ t('team.' + item.assignment.review.decision) }}</b>
            {{ item.assignment.review.evidence }}
          </p>
          <p v-for="entry in item.activity.filter(s => s.artifact)" :key="entry.seq" class="text-xs text-ui-muted">{{ entry.artifact }}</p>
          <template v-if="!replay">
            <TeamDraft v-for="file of filesByTask.get(item.taskId)" :key="file.taskId + file.file"
              :root="root" :artifact="file" :conversation="conversation!" :eligible="eligible(item)" @changed="refresh" />
          </template>
        </section>
        <section v-if="!replay && !live" class="flex flex-wrap items-center gap-2 py-2 text-xs text-ui-muted">
          <span>{{ retainedTasks.length ? t('team.contactCount', { n: retainedTasks.length }) : t(run.retained ? 'team.retained' : 'team.archived') }}</span>
          <template v-if="run.retained">
            <p v-if="confirming" class="w-full">{{ t('team.releaseQuestion') }}</p>
            <Button v-if="confirming" type="button" variant="ghost" size="xs" @click="confirming = false">{{ t('team.cancel') }}</Button>
            <Button type="button" :disabled="retainedTasks.some(item => item.busy)" :variant="confirming ? 'destructive' : 'ghost'" size="xs" @click="confirming ? release() : (confirming = true)">
              {{ t('team.release') }}
            </Button>
          </template>
        </section>
      </div>
    </div>
    <template v-if="run && !error && !problem && !task && board">
      <TeamHandoff v-if="traced" :key="traced.id" :member="traced" :records="visible" :clock="clock"
        @inspect="inspect" @close="closeTrace" @seek="replayLink" />
      <TeamPlayback ref="player" :key="root" :records="records" :through="through" @seek="seek" />
    </template>
  </section>
  </component>
  </Dialog>
</template>

<style scoped>
@reference '../../../../tailwind.css';
.team-panel {
  @apply flex h-full min-h-0 min-w-0 flex-col;
  --team-border: color-mix(in srgb,var(--ui-check-border) 25%,var(--ui-surface));
  --team-track: color-mix(in srgb,var(--ui-check-border) 48%,var(--ui-surface));
  --team-paper: var(--ui-canvas);
  --team-dot: color-mix(in srgb,var(--ui-check-border) 25%,transparent);
  --team-tint: color-mix(in srgb,var(--ui-accent-ink) 11%,var(--ui-surface));
  --team-ok: #69d8b4;
  --team-amber: #ffc16e;
  --team-shadow: 0 2px 5px rgb(15 32 63 / 6%);
  --signal: var(--ui-muted);
  container: task-workspace / inline-size;
  color: var(--ui-ink); background: var(--ui-surface);
  font-size: 13px; line-height: 20px; font-variant-numeric: tabular-nums;
}
.team-panel:where(:root[data-theme=light] *) { --team-ok: #147259; --team-amber: #995704; }
.team-panel :deep([data-signal]) { --signal: var(--ui-muted); }
.team-panel :deep(:is([data-signal=working],[data-signal=checking])) { --signal: var(--ui-accent-ink); }
.team-panel :deep(:is([data-signal=returning],[data-signal=handoff])) { --signal: var(--ui-handoff-ink); }
.team-panel :deep([data-signal=accepted]) { --signal: var(--team-ok); }
.team-panel :deep(:is([data-signal=approval],[data-signal=unverified])) { --signal: var(--team-amber); }
.team-panel :deep([data-signal=rework]) { --signal: color-mix(in srgb,#9365ec 70%,var(--ui-ink)); }
.team-panel :deep([data-signal=issue]) { --signal: var(--app-danger); }
.team-panel :deep(.person[aria-current=step]) { outline:2px solid var(--ui-accent-ink); outline-offset:1px; }
.team-panel.reduce-motion :deep(*) { animation: none !important; transition: none !important; }
.team-panel.reduce-motion :deep(.packet) { display: none; }
@media (prefers-reduced-motion: reduce) {
  .team-panel :deep(*) { animation: none !important; transition: none !important; }
  .team-panel :deep(.packet) { display: none; }
}
.team-head { @apply grid min-w-0 shrink-0; grid-template-columns: minmax(0,1fr); }
.team-tabs { display: flex; gap: 3px; min-width: 0; align-items: center; padding: 6px 10px; background: color-mix(in srgb,var(--ui-field) 77%, var(--ui-surface)); border-bottom: 1px solid var(--team-border); }
.team-tabs button { font-size: 12px; height: 30px; border-radius: 8px; padding-inline: 9px; }
.team-tabs button:is(.expand-map,.bot-team-close,.bot-team-settings) { padding-inline:5px; }
@container task-workspace (max-width:365px) {
  .team-tabs:has(.bot-team-close) button[data-page]:not([aria-pressed=true]) span { @apply sr-only; }
  .team-panel .team-tabs:has(.bot-team-close) button[data-page] svg { display:inline; }
}
.team-tabs svg, .team-tabs button svg, .team-main button svg { width: 15px; height: 15px; }
.team-head button[aria-pressed=true], .team-scroll button[aria-pressed=true]:not(.team-wire) { color: var(--ui-accent-ink); background: var(--team-tint); }
.team-tabs button[aria-pressed=true] { color: var(--ui-ink); font-weight: 600; background: var(--ui-surface); box-shadow: 0 1px 3px rgb(31 41 59 / 7%); }
.team-main { display:flex; align-items:center; min-width:0; gap:8px; padding:5px 10px; border-bottom:1px solid var(--team-border); }
.team-batches { display:flex; min-width:0; align-items:center; gap:3px; }
.team-batches > button { height:27px; gap:6px; padding-inline:9px; font-size:12px; color:var(--ui-muted); }
.team-batches :deep(:is([role=combobox],.choice-trigger)) { height:28px; font-size:12px; flex:1 1 auto; min-width:0; max-width:280px; gap:4px; padding-inline:7px; }
.team-batches i { width:5px; height:5px; border-radius:50%; background:var(--ui-accent-ink); }
.team-batches i.pending { background:var(--team-amber); }
.run-overview { display:flex; align-items:baseline; gap:8px; min-width:0; font-size:12px; color:var(--ui-muted); }
.run-overview strong { font-weight:550; flex:none; color:var(--ui-ink); }
.run-stats, .run-summary { @apply truncate; }
.run-summary { flex-shrink:0; max-width:60%; }
.board-actions { display:flex; align-items:center; flex:none; margin-left:auto; gap:2px; }
.board-actions button { font-size:12px; }
.board-actions .issues, .board-actions .resume-checks { color:var(--team-amber); padding-inline:7px; gap:4px; }
.board-actions .issues.handoffs { color: var(--ui-handoff-ink); }
.board-actions .issues[aria-pressed=true], .board-actions .resume-checks { background:color-mix(in srgb,currentColor 10%,var(--ui-surface)); }
.board-actions .resume-checks { margin-inline:2px 6px; }
.board-actions .resume-checks:hover { background:color-mix(in srgb,var(--team-amber) 18%,var(--ui-surface)); }
.board-actions .brief[aria-expanded=true] { color:var(--ui-accent-ink); background:var(--team-tint); }
.executor-filters { display:flex; grid-column:1/-1; flex-wrap:wrap; gap:6px; }
.executor-filters button { padding:0; height:22px; border-radius:5px; }
.executor-filters button:is(:hover,[aria-pressed=true]) { box-shadow:0 0 0 1px currentColor; }
.roster-tools { display:flex; min-width:0; align-items:center; padding:4px 10px; gap:6px; font-variant-numeric:tabular-nums;
  font-size:11.5px; border-bottom:1px solid var(--team-border); }
.roster-tools button { height:25px; padding:0 7px; font-size:11.5px; gap:4px; color:var(--ui-muted); flex:none; }
.roster-tools b { font-weight:550; }
.roster-tools .back-all { color:var(--ui-accent-ink); }
.state-filter { display:flex; min-width:0; gap:2px; flex-wrap:wrap; }
.state-filter span { font-variant-numeric:tabular-nums; font-weight:600; color:var(--ui-ink); }
@container task-workspace (max-width: 490px) {
  .roster-tools { padding:3px 5px; gap:3px; }
  .roster-tools button { font-size:11px; padding-inline:5px; }
  .board-pager :deep(button:not(.jump-button)) { width:20px; }
}
.team-search { display:grid; grid-template-columns:minmax(0,1fr) auto; align-items:center; gap:6px; padding:7px 10px; border-bottom:1px solid var(--team-border); }
@media (max-height:680px) {
  .team-tabs { padding-block:3px; }
  .team-tabs button { height:26px; }
  .team-head .team-main { padding-block:4px; }
  .team-search { padding-block:3px; }
  .roster-tools .state-filter { max-height:52px; overflow-y:auto; overscroll-behavior:contain; }
}
.replay-row { @apply flex flex-wrap items-center text-xs; padding: 4px 12px; color: var(--ui-accent-ink); background: var(--team-tint); gap: 8px; }
.cursor-label { @apply min-w-0 flex-1 truncate; }
@container task-workspace (max-width: 485px) { .replay-row .later { @apply sr-only; } }
.team-scroll { min-height: 0; flex: 1; overflow-y: auto; overflow-x: hidden; overscroll-behavior: contain; }
.team-scroll:has(.team-map) { container: roster-space / size; }
.team-scroll:has(.office) { container: office-space / size; }
.team-root { @apply relative flex w-full min-w-0 items-center text-left; padding: 9px 11px; gap: 9px; line-height: 18px; font-size: 12.5px; color: var(--ui-ink); border: 1px solid color-mix(in srgb, var(--ui-accent-ink) 38%, var(--team-border)); box-shadow: var(--team-shadow); border-radius: 11px; background: var(--ui-surface); }
.team-root:hover { border-color: var(--ui-accent-ink); }
.team-root b { font-weight: 600; }
.root-icon { @apply inline-grid shrink-0 place-items-center; width: 27px; height: 27px; border-radius: 8px; background: var(--team-tint); color: var(--ui-accent-ink); }
.root-icon svg { width: 17px; height: 17px; }
.root-subtitle { @apply block truncate; color: var(--ui-muted); font-size: 11.5px; }
.root-state { display:flex; align-items:center; gap: 4px; font-size: 11.5px; font-weight: 550; color: var(--ui-muted); }
.root-state svg { width: 13px; height: 13px; }
.accepted { color: var(--team-ok); }
.needs { color: var(--team-amber); }
.map-note { padding: 12px 16px; font-size: 12px; color: var(--ui-muted); border-bottom: 1px solid var(--team-border); }
.map-note h3, .map-note b { font-weight: 550; color: var(--ui-ink); }
.map-note p { padding-top: 4px; overflow-wrap: anywhere; user-select: text; }
.map-key { display:flex; flex-wrap:wrap; align-items:center; gap: 2px 10px; margin-top: 8px; }
.map-key span { color: var(--signal); }
.map-key span::before { content:''; width: 12px; height: 2px; background: currentColor; display: inline-block; margin-right: 4px; vertical-align: middle; }
.motion { margin-top: 6px; font-size: 12px; }
@container task-workspace (max-width: 430px) {
  .team-tabs { padding-inline:5px; gap:1px; }
  .team-tabs button { padding-inline:6px; gap:4px; }
  .team-tabs button[data-page]:not([aria-pressed=true]) svg { display:none; }
  .team-main { padding-inline:6px; gap:4px; }
  .board-actions { gap:0; }
  .board-actions .issues, .board-actions .resume-checks { padding-inline:5px; margin-inline:0; }
  .run-overview { gap:4px; }
  .run-overview:has(.run-summary) strong { display:none; }
  .root-state { font-size:11px; }
}
@container task-workspace (max-width: 365px) {
  .team-tabs button[data-page] svg { display:none; }
  .board-actions button { width:26px; }
  .board-actions .issues, .board-actions .resume-checks { width:auto; }
  .board-actions .resume-checks svg { display:none; }
  .board-actions .resume-checks { margin-right:3px; }
  .team-batches > button { padding-inline:4px; }
  .run-overview:has(.run-summary) .run-stats { @apply sr-only; }
  .run-overview .run-summary { max-width:100%; }
}
@container task-workspace (max-width: 300px) {
  .team-tabs button[data-page]:not([aria-pressed=true]) span { @apply sr-only; }
  .team-panel .team-tabs button[data-page]:not([aria-pressed=true]) svg { display:inline; }
  .board-actions .resume-checks span { @apply sr-only; }
  .board-actions .resume-checks svg { display:inline; }
}
.delivery-search { display:grid; grid-template-columns:minmax(0,1fr); padding:7px 12px; gap:5px; border-bottom:1px solid var(--team-border); }
.delivery-search button { font-size:11.5px; padding-inline:6px; }
@container task-workspace (min-width:610px) {
  .delivery-search { grid-template-columns:minmax(145px,1fr) auto; align-items:center; gap:12px; }
}
.deliveries { display: grid; gap: 12px; grid-template-columns: minmax(0,1fr); padding: 12px; }
.delivery { min-width: 0; border-radius: var(--ui-radius-control); background: var(--ui-field); padding: 12px; display: grid; gap: 7px; grid-template-columns: minmax(0,1fr); }
.delivery-link { white-space: normal; text-align: left; overflow-wrap: anywhere; padding: 4px 0; height: auto; }
.delivery p { white-space: pre-wrap; overflow-wrap: anywhere; user-select: text; max-height: 220px; overflow: auto; }
.verification { font-size: 12px; }
.verification b { padding-right: 6px; font-weight: 600; }
</style>
