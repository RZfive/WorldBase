import { computed, ref, toRefs, watch } from 'vue'
import { useI18n } from 'vue-i18n'
import { subagentActive, type SubagentTask } from '../../../shared/subagents.js'
import {
  acceptedTask, assignmentKey, createTeamProjection, currentAssignments, needsAttention, teamCounts, type TeamAttempt
} from '../../../shared/team.js'
import { subagentIdentities, subagentIdentity } from '../subagents/identity'
import { orderedSubagents } from '../chat/subagent-progress'
import { useTeamPage, type TeamArchive } from './team-archive'
import { operatorOf } from './team-timeline'
import type { subagentReader } from './subagent-workspace'

export type TeamReader = ReturnType<typeof subagentReader>

export function useTeamView (reader: TeamReader, archive: TeamArchive) {
  const { t, locale } = useI18n()
  const { root, batchAnchor, selected, through, page } = toRefs(reader.team)
  const { runs, conversation } = archive
  function choose (id: string) {
    Object.assign(reader.team, { root: id, batchAnchor: '', selected: '', through: Infinity, page: 'roster' })
  }
  watch(runs, (list, previous) => {
    if (!root.value && !selected.value) root.value = list[0]?.rootId ?? ''
    else if (!list.some(run => run.rootId === root.value)) choose(list[0]?.rootId ?? '')
    // An open board that was following the latest run should follow the
    // next dispatch in place. Never pull someone out of history or detail.
    else if (list[0]?.rootId !== root.value && previous?.[0]?.rootId === root.value &&
      !previous.some(r => r.rootId === list[0].rootId) && !selected.value && !batchAnchor.value && through.value === Infinity &&
      (page.value === 'office' || page.value === 'roster')) root.value = list[0].rootId
  }, { immediate: true })
  const { run, records, attempts: latestAttempts, artifacts, retainedTasks, loading, error, refresh } = useTeamPage(archive, root)
  const replay = computed(() => through.value !== Infinity)
  const live = computed(() => !replay.value && run.value?.status === 'live' && !error.value)
  const clockFormat = computed(() => new Intl.DateTimeFormat(locale.value, {
    hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false
  }))
  const dateFormat = computed(() => new Intl.DateTimeFormat(locale.value, {
    month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit', hour12: false
  }))
  const clock = (at: number) => clockFormat.value.format(at)
  const date = (at: number) => dateFormat.value.format(at)
  const time = ref(Date.now())
  watch(live, (enabled, _, cleanup) => {
    if (!enabled) return
    time.value = Date.now()
    const timer = window.setInterval(() => { time.value = Date.now() }, 1000)
    cleanup(() => window.clearInterval(timer))
  }, { immediate: true })
  const visible = computed(() => replay.value ? records.value.filter(r => r.order <= through.value) : records.value)
  const now = computed(() => live.value ? time.value : visible.value.at(-1)?.at ?? 0)
  const project = createTeamProjection()
  const attempts = computed(() => replay.value ? project(records.value, run.value?.status ?? 'interrupted', through.value) : latestAttempts.value)
  const all = computed(() => new Map(attempts.value.map(task => [task.taskId, task])))
  // Only the boards are scoped. Keep the complete run available to the
  // timeline, evidence comparison and checks for the latest valid attempt.
  const board = computed(() => page.value === 'roster' || page.value === 'office')
  const batches = computed(() => {
    const byCall = new Map<string, TeamAttempt[]>()
    for (const task of attempts.value) {
      if (!byCall.has(task.dispatchId)) byCall.set(task.dispatchId, [])
      byCall.get(task.dispatchId)!.push(task)
    }
    return [...byCall.values()].map((tasks, index) => ({
      id: tasks[0].dispatchId, anchor: tasks[0].taskId, number: index + 1, attempts: tasks, members: currentAssignments(tasks)
    }))
  })
  const byDispatch = computed(() => new Map(batches.value.map(item => [item.id, item])))
  const current = computed(() => batches.value.flatMap(item => item.members))
  const replayAnchor = ref('')
  watch([through, root], () => { replayAnchor.value = '' }, { flush: 'sync' })
  // Opening the latest card follows future batches. Picking an older
  // card pins it until the reader switches back to the latest one.
  watch([batchAnchor, batches], ([id, list]) => {
    if (!replay.value && id && list.length && all.value.get(id)?.dispatchId === list.at(-1)?.id) batchAnchor.value = ''
  }, { immediate: true })
  const batch = computed(() => {
    const cursor = replay.value && visible.value.at(-1)
    const id = selected.value || (cursor ? replayAnchor.value || operatorOf(cursor) : batchAnchor.value)
    const dispatch = all.value.get(id)?.dispatchId
    return (dispatch && byDispatch.value.get(dispatch)) || batches.value.at(-1)
  })
  function pickBatch (anchor: string) {
    if (replay.value) replayAnchor.value = anchor
    else batchAnchor.value = anchor
  }
  const roster = computed(() => orderedSubagents(board.value ? batch.value?.members ?? [] : current.value))
  const counts = computed(() => teamCounts(roster.value))
  // Allocate names and faces in the same order and scope as the chat card.
  const identities = computed(() => new Map(batches.value.flatMap(group =>
    [...subagentIdentities(group.attempts.map(assignmentKey), locale.value)])))
  const identity = (task: SubagentTask) => identities.value.get(assignmentKey(task)) ?? subagentIdentity(assignmentKey(task), locale.value)
  function name (taskId?: string) {
    const task = all.value.get(taskId ?? '')
    if (!task) return 'WorldBase'
    const label = identity(task).name
    if (board.value || byDispatch.value.size < 2) return label
    return label + ' · ' + t('team.batchNumber', { n: byDispatch.value.get(task.dispatchId)?.number })
  }
  const task = computed(() => all.value.get(selected.value))
  const thread = computed(() => {
    if (!task.value) return
    const id = selected.value
    if (!reader.threads.has(id)) reader.threads.set(id, {
      draft: '', pending: undefined, editing: undefined, busy: false, stopping: false, error: ''
    })
    return reader.threads.get(id)
  })
  const assigned = computed(() => new Set(current.value.map(t => t.taskId)))
  const reports = computed(() => {
    const index = new Map<string, SubagentTask[]>()
    for (const item of current.value) {
      const id = item.parentTaskId
      if (!id) continue
      if (!index.has(id)) index.set(id, [])
      index.get(id)!.push(item)
    }
    return index
  })
  const latest = (item: SubagentTask) => assigned.value.has(item.taskId)
  const revisions = (item: SubagentTask) => attempts.value.filter(t => assignmentKey(t) === assignmentKey(item))
  const children = (item: SubagentTask) => reports.value.get(item.taskId) ?? []
  const attention = (item: SubagentTask) => needsAttention(item) || !!item.interrupted ||
    (!live.value && !replay.value && !acceptedTask(item) && !!item.assignment)
  const newRecords = computed(() => replay.value ? records.value.length - visible.value.length : 0)
  const gaps = computed(() => roster.value.filter(t => t.assignment && !acceptedTask(t)))
  function lastSeen (item: SubagentTask) {
    if (!live.value || !subagentActive(item.status)) return clock(item.updatedAt)
    const seconds = Math.max(0, Math.floor((now.value - item.updatedAt) / 1000))
    if (seconds < 5) return t('team.lastNow')
    if (seconds < 60) return t('team.lastSeconds', { n: seconds })
    if (seconds < 3600) return t('team.lastMinutes', { n: Math.floor(seconds / 60) })
    return clock(item.updatedAt)
  }
  function eligible (item: SubagentTask) {
    const parent = item.parentTaskId && all.value.get(item.parentTaskId)
    return (run.value?.status === 'completed' || run.value?.status === 'partial') && latest(item) && acceptedTask(item) && (!item.parentTaskId || !!parent && acceptedTask(parent))
  }
  function seek (order: number) {
    through.value = order
    if (selected.value && !all.value.has(selected.value)) selected.value = ''
  }
  return {
    root, runs, conversation, choose, page, run, records, artifacts, retainedTasks, loading, error, refresh,
    replay, live, through, now, clock, date, visible, attempts, all, board, batches, batch, pickBatch, roster, counts,
    identity, name, selected, task, thread, latest, revisions, children, attention, gaps,
    newRecords, lastSeen, eligible, seek
  }
}
