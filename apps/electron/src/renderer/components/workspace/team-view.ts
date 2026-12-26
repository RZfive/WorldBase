import { computed, ref, toRefs, watch } from 'vue'
import { useI18n } from 'vue-i18n'
import { subagentActive, type SubagentTask } from '../../../shared/subagents.js'
import {
  acceptedTask, assignmentKey, createTeamProjection, currentAssignments, needsAttention, teamCounts
} from '../../../shared/team.js'
import { subagentIdentities, subagentIdentity } from '../subagents/identity'
import { orderedSubagents } from '../chat/subagent-progress'
import { useTeamPage, type TeamArchive } from './team-archive'
import type { subagentReader } from './subagent-workspace'

export type TeamReader = ReturnType<typeof subagentReader>

export function useTeamView (reader: TeamReader, archive: TeamArchive) {
  const { t, locale } = useI18n()
  const { root, selected, through, page } = toRefs(reader.team)
  const { runs, conversation } = archive
  function choose (id: string) {
    Object.assign(reader.team, { root: id, selected: '', through: Infinity, page: 'roster' })
  }
  watch(runs, (list, previous) => {
    if (!root.value && !selected.value) root.value = list[0]?.rootId ?? ''
    else if (!list.some(run => run.rootId === root.value)) choose(list[0]?.rootId ?? '')
    // An open board that was following the latest run should follow the
    // next dispatch in place. Never pull someone out of history or detail.
    else if (list[0]?.rootId !== root.value && previous?.[0]?.rootId === root.value &&
      !previous.some(r => r.rootId === list[0].rootId) && !selected.value && through.value === Infinity &&
      (page.value === 'office' || page.value === 'roster')) root.value = list[0].rootId
  }, { immediate: true })
  const { run, records, artifacts, retainedTasks, loading, error, refresh } = useTeamPage(archive, root)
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
  const attempts = computed(() => project(records.value, run.value?.status ?? 'interrupted', through.value))
  const all = computed(() => new Map(attempts.value.map(task => [task.taskId, task])))
  const roster = computed(() => orderedSubagents(currentAssignments(attempts.value)))
  const counts = computed(() => teamCounts(attempts.value))
  const identities = computed(() => subagentIdentities(attempts.value.map(assignmentKey), locale.value))
  const identity = (task: SubagentTask) => identities.value.get(assignmentKey(task)) ?? subagentIdentity(assignmentKey(task), locale.value)
  function name (taskId?: string) {
    const task = all.value.get(taskId ?? '')
    return task ? identity(task).name : 'WorldBase'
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
  const assigned = computed(() => new Set(roster.value.map(t => t.taskId)))
  const reports = computed(() => {
    const index = new Map<string, SubagentTask[]>()
    for (const item of roster.value) {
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
    replay, live, through, now, clock, date, visible, attempts, all, roster, counts,
    identity, name, selected, task, thread, latest, revisions, children, attention, gaps,
    newRecords, lastSeen, eligible, seek
  }
}
