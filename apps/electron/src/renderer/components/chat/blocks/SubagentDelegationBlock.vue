<script setup lang="ts">
import { computed, inject, ref, watch } from 'vue'
import { useI18n } from 'vue-i18n'
import { Building2, ChartGantt, ChevronDown, ChevronRight, Files, Network } from '@lucide/vue'
import { subagentActive, subagentRoot, type SubagentTask } from '../../../../shared/subagents.js'
import { assignmentKey, avatarState, currentAssignments, executorName, localTeamCounts, quietWorker, teamBusy, teamCounts, teamStatusLabel } from '../../../../shared/team.js'
import TeamExecutorTag from '../../workspace/tabs/TeamExecutorTag.vue'
import TeamPager from '../../workspace/tabs/TeamPager.vue'
import TeamInlineLink from '../../workspace/tabs/TeamInlineLink.vue'
import { progressStripes } from '../../workspace/team-connections'
import { subagentWorkspaceKey, type TeamTab } from '../../workspace/subagent-workspace'
import { useTeamPage } from '../../workspace/team-archive'
import { materialIssue, workerActivity } from '../../subagents/activity'
import ToolRunBlock from './ToolRunBlock.vue'
import { formatElapsedDuration } from '../message-utils'
import { orderedSubagents, summarizeSubagents } from '../subagent-progress'
import type { ToolRun } from '../types'
import UiButton from '../../ui/button/Button.vue'
import SubagentAvatar from '../../subagents/SubagentAvatar.vue'
import { subagentIdentities, subagentIdentity, type SubagentIdentity } from '../../subagents/identity'

const props = defineProps<{ run: ToolRun }>()
const emit = defineEmits<{
  openSubagent: [taskId: string, keyboard: boolean, page?: TeamTab]
  openSubagents: [keyboard: boolean]
}>()
const { t, locale } = useI18n()

const expanded = ref(false)
const archive = inject(subagentWorkspaceKey, undefined)?.archive
const stored = computed(() => props.run.subagents ?? [])
const root = computed(() => subagentRoot(stored.value[0]?.taskId ?? ''))
const history = computed(() => archive?.runs.value.find(r => r.rootId === root.value))
// The normal transcript is authoritative for a streaming turn. Only fetch
// missing frames for a detached renderer or a restored partial transcript.
const recoveredRoot = computed(() => {
  const entry = history.value
  if (!entry || entry.mode !== 'team') return ''
  const incomplete = stored.value.some(task => subagentActive(task.status) || !task.assignment?.review ||
    task.assignment.review.decision === 'retry' && !stored.value.some(next =>
      next.assignment?.id === task.assignment?.id && next.assignment!.attempt > task.assignment!.attempt))
  return (entry.backgroundReport || entry.status !== 'live' && incomplete || archive?.observing.value.has(entry.rootId)) ? entry.rootId : ''
})
// Host-side CLI updates (material chunks, progress, retries) arrive
// between native snapshots. Share the board cursor while a worker runs.
const pageRoot = computed(() => recoveredRoot.value || (history.value?.status === 'live' &&
  stored.value.some(task => teamBusy(task) && task.assignment && task.assignment.executor !== 'worldbase')
  ? history.value.rootId : ''))
const recovered = archive && useTeamPage(archive, pageRoot)
// Recover only when the original writer disappeared. A run can span several
// cards. Show its report once, on the first dispatch, without editing history.
const backgroundReport = computed(() => {
  if (!recovered?.run.value?.backgroundReport) return ''
  const first = recovered.records.value.find(record => record.task)?.task
  return first && stored.value.some(task => task.taskId === first.taskId) ? recovered.run.value.report : ''
})
const allTasks = computed(() => {
  const journal = recovered?.byTask.value
  if (journal && recoveredRoot.value) {
    const dispatch = journal.get(stored.value[0]?.taskId)?.dispatchId
    if (dispatch) return recovered!.attempts.value.filter(task => task.dispatchId === dispatch)
  }
  if (journal && history.value?.status === 'live') {
    return stored.value.map(task => {
      const update = journal.get(task.taskId)
      // The chat can be ahead of the journal or vice versa. Never
      // overwrite a newer step, a stopped task or a different attempt.
      if (!teamBusy(task) || update?.seq !== task.seq || !teamBusy(update) || !update.toolSummary) return task
      return { ...task, updatedAt: update.updatedAt, elapsedMs: update.elapsedMs, toolSummary: update.toolSummary }
    })
  }
  if (history.value && history.value.status !== 'live') {
    return stored.value.map(task => subagentActive(task.status)
      ? { ...task, status: 'cancelled' as const, phase: undefined, interrupted: history.value?.status !== 'stopped' }
      : task)
  }
  return stored.value
})
function openWorkspace (keyboard: boolean, page?: TeamTab) {
  if (!history.value) return emit('openSubagents', keyboard)
  // A run may own several cards. A board destination plus a member ID
  // selects this card's dispatch, while a member ID alone opens details.
  const destination = page ?? (history.value.backgroundReport ? 'deliveries' : 'roster')
  const anchor = destination === 'office' || destination === 'roster' ? stored.value[0]?.taskId : undefined
  emit('openSubagent', anchor ?? history.value.rootId, keyboard, destination)
}
const tasks = computed(() => orderedSubagents(currentAssignments(allTasks.value)))
const locals = computed(() => localTeamCounts(tasks.value))
const live = computed(() => history.value ? history.value.status === 'live' : props.run.status === 'running')
const managed = computed(() => tasks.value.some(task => task.assignment) ? teamCounts(tasks.value, live.value ? now.value : undefined) : undefined)
const running = computed(() => managed.value ? managed.value.busy + managed.value.quiet : 0)
const summary = computed(() => summarizeSubagents(tasks.value))
const identities = computed(() => subagentIdentities(allTasks.value.map(assignmentKey), locale.value))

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

function taskHint (task: SubagentTask, activity = workerActivity(task, t)): string {
  const quiet = live.value && quietWorker(task, now.value)
  let text = quiet ? t('team.stale') : teamStatusLabel(task, t)
  const kind = task.assignment?.executor
  if (kind && kind !== 'worldbase') text = executorName(kind) + ' · ' + text
  if (quiet) text += ' · ' + t('team.lastReportAt', { time: timeOf(task.updatedAt) })
  if (activity) {
    text += ' · ' + activity
  } else if (task.status === 'handoff') {
    const issue = materialIssue(task, t)
    if (issue) text += ' · ' + issue
  } else if (task.status === 'failed' && task.error) {
    text += ' · ' + task.error.slice(0, 120)
  }
  return text
}

const index = computed(() => new Map(tasks.value.map(task => [task.taskId, identityFor(assignmentKey(task))])))
const stack = computed(() => (managed.value ? tasks.value.filter(t => !t.parentTaskId) : tasks.value)
  .slice(0, 4).map(task => ({ key: task.taskId, task, identity: index.value.get(task.taskId)! })))
const pageSize = 12
const page = ref(0)
const pages = computed(() => Math.ceil(tasks.value.length / pageSize))
watch(pages, n => { if (!expanded.value) page.value = Math.max(0, Math.min(page.value, n - 1)) })
watch(root, () => { page.value = 0 })
function describe (task: SubagentTask) {
  const parent = task.parentTaskId && index.value.get(task.parentTaskId)
  const activity = workerActivity(task, t)
  return { key: task.taskId, task, identity: index.value.get(task.taskId)!, hint: taskHint(task, activity), activity, elapsed: elapsed(task), parent }
}
const rows = computed(() => tasks.value.slice(page.value * pageSize, (page.value + 1) * pageSize).map(describe))
const progress = computed(() => progressStripes(tasks.value, now.value, live.value))
const recentTasks = computed(() => [...tasks.value].sort((a,b) =>
  Number(teamBusy(b)) - Number(teamBusy(a)) || b.updatedAt - a.updatedAt || b.seq - a.seq
).slice(0, 2))
const recent = computed(() => recentTasks.value.map(describe))
const finished = computed(() => !!history.value && history.value.status !== 'live')
const timeOf = (at: number) => new Date(at).toLocaleTimeString(locale.value, { hour12: false, hour: '2-digit', minute: '2-digit' })
const overflow = computed(() => Math.max(0, tasks.value.length - stack.value.length))
const state = computed(() => {
  if (tasks.value.length) return summary.value.status
  if (props.run.status === 'running') return 'running'
  if (props.run.status === 'failed') return 'failed'
  return 'completed'
})
const title = computed(() => managed.value
  ? t(managed.value.groups === tasks.value.length ? 'team.directTotal' : 'team.total', { passed: managed.value.accepted, groups: managed.value.groups })
  : tasks.value.length
  ? t('chatUi.subagents.batch.dispatched', { count: tasks.value.length })
  : t('chatUi.subagents.batch.preparing'))
const statusText = computed(() => {
  const info = managed.value
  if (info) return [
    t('team.people', { n: info.people }),
    history.value && ['partial', 'stopped', 'interrupted', 'failed'].includes(history.value.status) && t('team.' + history.value.status),
    running.value && t('team.inProgress', { n: running.value }),
    info.quiet && t('team.quietCount', { n: info.quiet }),
    info.reviewing && t('team.reviewCount', { n: info.reviewing }),
    info.attention && t('team.attention', { n: info.attention }),
    info.waiting && t('team.waiting', { n: info.waiting }),
    info.queued && t('team.queued', { n: info.queued })
  ].filter(Boolean).join(' · ')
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
const names = computed(() => {
  const names = [...index.value.values()].slice(0, 12).map(row => row.name)
  if (names.length < tasks.value.length) names.push(t('team.otherMembers', { n: tasks.value.length }))
  return names.join(locale.value.startsWith('zh') ? '、' : ', ')
})
const summaryTitle = computed(() => [title.value, ...locals.value.map(item => item.name + ' ×' + item.count), statusText.value, names.value].filter(Boolean).join(' · '))
</script>

<template>
  <section v-if="tasks.length || run.status === 'running'" class="subagent-delegation" :class="{ managed }" :data-state="state">
    <UiButton type="button" variant="ghost" size="row" class="delegation-summary"
      :aria-expanded="tasks.length ? expanded : undefined" :title="summaryTitle"
      @click="expanded = tasks.length ? !expanded : false">
      <span v-if="stack.length && !managed" class="delegation-avatars" aria-hidden="true">
        <SubagentAvatar v-for="row in stack" :key="row.key" :identity="row.identity" :status="avatarState(row.task, now)" size="sm" />
        <span v-if="overflow" class="delegation-more">+{{ overflow }}</span>
      </span>
      <span v-if="managed" class="group-brief">
        <span class="delegation-title">{{ t('team.teamName') }} · {{ t('team.people', { n: managed.people }) }}</span>
        <span class="delegation-status">
          {{ title }}
          <template v-if="finished"> · {{ t('team.' + history!.status) }}</template>
          <template v-else-if="running"> · {{ t('team.inProgress', { n: running }) }}</template>
          <template v-if="managed.quiet"> · {{ t('team.quietCount', { n: managed.quiet }) }}</template>
          <template v-if="managed.reviewing"> · {{ t('team.reviewCount', { n: managed.reviewing }) }}</template>
          <template v-if="managed.queued"> · {{ t('team.queued', { n: managed.queued }) }}</template>
          <template v-if="managed.attention"> · {{ t('team.attention', { n: managed.attention }) }}</template>
        </span>
        <span class="delegation-avatars" aria-hidden="true">
          <SubagentAvatar v-for="row in stack" :key="row.key" :identity="row.identity" size="sm" />
          <ChevronDown v-if="tasks.length" class="delegation-chevron" />
        </span>
        <span v-if="locals.length" class="delegation-executors">
          <TeamExecutorTag v-for="item in locals" :key="item.kind" :kind="item.kind" :count="item.count" />
        </span>
        <span class="group-progress" aria-hidden="true">
          <i v-for="group in progress" :key="group.task?.taskId ?? group.tone" :data-signal="group.tone"
            :style="{ flexGrow: group.weight }" :title="group.task ? group.task.description + ' · ' + taskHint(group.task) : statusText" />
        </span>
      </span>
      <span v-else class="delegation-copy">
        <span class="delegation-headline">
          <span class="delegation-title">{{ title }}</span>
          <span v-if="statusText" class="delegation-status">{{ statusText }}</span>
        </span>
        <span v-if="names" class="delegation-names" :title="names">{{ names }}</span>
      </span>
      <ChevronDown v-if="tasks.length && !managed" class="delegation-chevron" aria-hidden="true" />
    </UiButton>
    <div v-if="backgroundReport" class="delegation-report px-3 pt-1 pb-2 text-[13px]">
      <strong class="font-medium">{{ t('team.backgroundReport') }}</strong>
      <p class="mt-1 max-h-48 select-text overflow-auto whitespace-pre-wrap [overflow-wrap:anywhere]">{{ backgroundReport }}</p>
    </div>
    <div v-if="managed && !expanded" class="delegation-footer">
      <UiButton type="button" size="xs" variant="ghost" @click="openWorkspace($event.detail === 0)">
        <Network />{{ t('team.' + (history?.backgroundReport ? 'openProof' : 'map')) }}
      </UiButton>
      <UiButton type="button" size="xs" variant="ghost" @click="openWorkspace($event.detail === 0, 'office')">
        <Building2 />{{ t('team.office') }}
      </UiButton>
      <UiButton type="button" size="xs" variant="ghost" @click="openWorkspace($event.detail === 0, finished ? 'deliveries' : 'timeline')">
        <Files v-if="finished" /><ChartGantt v-else />{{ t(finished ? 'team.deliveries' : 'team.timeline') }}
      </UiButton>
      <span v-if="history?.contactCount" class="contact-count">{{ t('team.contactCount', { n: history.contactCount }) }}</span>
    </div>
    <div v-if="managed && !expanded && !finished && recent.length" class="delegation-recent">
      <UiButton v-for="row in recent" :key="row.key" type="button" size="row" variant="ghost" class="activity-link"
        :title="row.hint + ' · ' + row.task.description" @click="emit('openSubagent', row.task.taskId, $event.detail === 0)">
        <time>{{ timeOf(row.task.updatedAt) }}</time>
        <span v-if="row.activity" class="activity-summary">
          <b>{{ row.identity.name }} · {{ quietWorker(row.task, now) ? t('team.stale') : row.task.description }}</b>
          <span><template v-if="quietWorker(row.task, now)">{{ t('team.lastReport') }} · </template>{{ row.activity }}</span>
        </span>
        <span v-else>{{ row.identity.name }} · {{ row.hint }} · {{ row.task.description }}</span>
      </UiButton>
    </div>
    <div v-if="expanded && tasks.length" class="delegation-body">
      <div v-if="pages > 1" class="delegation-pager">
        <span>{{ t('team.boardMembers', { n: tasks.length }) }}</span>
        <TeamPager v-model="page" :pages="pages" />
      </div>
      <UiButton v-for="row in rows" :key="row.key" variant="ghost" size="row" type="button" class="delegation-task"
        :class="{ nested: row.parent }" :data-task-id="row.task.taskId" :data-status="row.task.status"
        @click="emit('openSubagent', row.task.taskId, $event.detail === 0)">
        <TeamInlineLink v-if="row.parent" class="delegation-indent" :task="row.task" :now="now"
          :parent="row.parent.name" :name="row.identity.name" />
        <SubagentAvatar :identity="row.identity" :status="avatarState(row.task, now)" size="md" />
        <span class="delegation-task-copy">
          <span class="delegation-task-heading">
            <span class="delegation-task-name">{{ row.identity.name }}</span>
            <span class="delegation-task-desc" :title="row.task.description">{{ row.task.description }}</span>
          </span>
          <span class="delegation-task-hint" :title="row.hint">{{ row.hint }}</span>
        </span>
        <span class="delegation-task-time">{{ row.elapsed }}</span>
        <ChevronRight class="delegation-task-chevron" aria-hidden="true" />
      </UiButton>
      <div class="delegation-footer">
        <UiButton class="delegation-open-workspace" variant="ghost" size="xs" type="button"
          @click="openWorkspace($event.detail === 0)">
          {{ t('chatUi.subagents.batch.openWorkspace') }}
          <ChevronRight aria-hidden="true" />
        </UiButton>
      </div>
    </div>
  </section>
  <!-- A rejected delegation can fail before there is a member to render. -->
  <ToolRunBlock v-else-if="run.status === 'failed'" :block="{ id: run.id, kind: 'tool', toolRun: run }" />
</template>

<style scoped>
@reference '../../../../tailwind.css';
.subagent-delegation {
  width: min(100%, 700px);
  @apply box-border min-w-0 max-w-full overflow-hidden;
  border: 1px solid var(--ui-stroke);
  border-radius: var(--ui-radius-control);
  background: var(--ui-surface);
  color: var(--ui-ink);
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
.subagent-delegation[data-state=handoff] .delegation-status { color: var(--ui-handoff-ink); }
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
.delegation-indent { flex: none; margin-left: 3px; }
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
.delegation-task:is([data-status=running], [data-status=reviewing]) .delegation-task-hint {
  color: var(--ui-accent-ink);
}
.delegation-task[data-status=handoff] .delegation-task-hint { color: var(--ui-handoff-ink); }
.managed .delegation-task[data-status=running] .delegation-task-hint {
  @apply line-clamp-2;
  white-space: normal;
  overflow-wrap: anywhere;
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
.delegation-pager { @apply flex items-center gap-1 text-xs tabular-nums; color:var(--ui-muted); padding-inline:6px; }
.delegation-pager span:first-child { margin-right:auto; }
.subagent-delegation { container: subagent-delegation / inline-size; }
.managed { box-shadow: 0 2px 7px rgb(30 41 59 / 5%); border-color: color-mix(in srgb, var(--ui-check-border) 24%, var(--ui-surface)); border-radius: 13px; }
.managed .delegation-summary { padding-bottom: 6px; }
.group-brief { @apply grid w-full min-w-0; grid-template-columns: minmax(0,1fr) auto; gap: 2px 6px; }
.group-brief .delegation-avatars { grid-row: 1 / span 2; grid-column: 2; align-self: center; }
.group-brief :deep(.subagent-avatar) { height: 23px; width: 23px; box-shadow: 0 0 0 2px var(--ui-surface); corner-shape: round; }
.group-brief .delegation-chevron { margin-left: 3px; width: 14px; }
.group-brief .delegation-status { font-size: 11.5px; color: var(--ui-muted) !important; line-height: 17px; }
.delegation-executors { grid-column:1/-1; display:flex; gap:5px; flex-wrap:wrap; margin-top:3px; }
.group-progress { grid-column: 1/-1; display: flex; gap: 3px; height: 4px; margin-top: 6px; }
.group-progress :is([data-signal=returning],[data-signal=handoff]) { background: var(--ui-handoff-ink); }
.group-progress i { flex: 1; min-width: 2px; background: var(--ui-field-hover); border-radius: 3px; }
.group-progress [data-signal=accepted] { background: var(--ui-online-badge-text); }
.group-progress [data-signal=silent] { background: color-mix(in srgb,var(--ui-accent-ink) 32%,var(--ui-surface)); }
.group-progress :is([data-signal=working],[data-signal=checking],[data-signal=rework]) { background: color-mix(in srgb,var(--ui-accent-ink) 63%,var(--ui-surface)); }
.group-progress [data-signal=issue] { background: var(--app-danger); }
.group-progress :is([data-signal=unverified],[data-signal=approval]) { background: var(--app-warning); }
.managed .delegation-footer { align-items: center; flex-wrap: wrap; justify-content: flex-start; gap: 2px; padding: 1px 6px 5px; }
.managed .delegation-footer button { font-weight: 500; font-size: 12px; padding-inline: 6px; gap: 5px; color: var(--ui-accent-ink); }
.contact-count { font-size: 11px; margin-left: auto; padding-inline: 5px; color: var(--ui-muted); }
.delegation-recent { padding: 5px 6px; border-top: 1px solid var(--ui-stroke); }
.activity-link { display: grid; width: 100%; grid-template-columns: auto minmax(0,1fr); padding: 2px 6px; gap: 8px; min-height: 23px; font-size: 11.5px; line-height: 17px; }
.activity-link span { @apply truncate; }
.activity-summary { display: flex; gap: 7px; }
.activity-summary b { @apply truncate; max-width: 45%; flex: none; font-weight: 500; color: var(--ui-accent-ink); }
.activity-summary span { color: var(--ui-ink); }
.activity-link time { font-size: 11px; font-variant-numeric: tabular-nums; }
@container subagent-delegation (max-width: 320px) {
  .group-brief .delegation-status { grid-column: 1/-1; }
  .group-brief .delegation-avatars { grid-row: 1; }
  .group-brief :deep(.subagent-avatar) { height: 19px; width: 19px; }
  .managed .delegation-footer { gap:0; }
  .managed .delegation-footer button { padding-inline: 5px; }
}
@container subagent-delegation (max-width: 380px) {
  .delegation-task-time { display: none; }
  .delegation-summary { gap: 8px; padding-inline: 10px; }
}
@media (prefers-reduced-motion: reduce) {
  .delegation-chevron { transition: none; }
}
</style>
