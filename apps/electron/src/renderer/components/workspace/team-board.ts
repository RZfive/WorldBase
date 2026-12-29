import { computed, ref, watch } from 'vue'
import { useTeamMembers } from './team-members'
import { matchingGroups, memberFilter, teamPages, type TeamFilter } from './team-window'
import type { useTeamView } from './team-view'
import type { TeamMember } from './team-connections'

export function useTeamBoard (team: ReturnType<typeof useTeamView>) {
  const { groups, members } = useTeamMembers(team)
  const { root, roster, attention, page, batch } = team
  const dispatch = computed(() => batch.value?.id)
  const large = computed(() => roster.value.length > 12)
  const query = ref('')
  const executor = ref('')
  const filter = ref<TeamFilter>('all')
  const focus = ref('')
  const current = ref(0)
  const issue = (m: TeamMember) => attention(m.task)
  const issues = computed(() => members.value.filter(issue))
  const leads = computed(() => groups.value.filter(g => g.workers.length).length)
  const totals = computed(() => {
    const counts = { all: members.value.length, busy: 0, queue: 0, waiting: 0, returned: 0, accepted: 0, silent: 0, attention: 0 }
    for (const m of members.value) counts[memberFilter(m)]++
    // The quiet filter is a subset of running workers.
    counts.busy += counts.silent
    counts.attention = issues.value.length
    return counts
  })
  const entries = computed(() => (Object.keys(totals.value) as TeamFilter[]).filter(key =>
    key !== 'attention' && (key === 'all' || totals.value[key] || key === filter.value)))
  const focused = computed(() => groups.value.find(group => group.lead.id === focus.value)?.lead)
  const filtering = computed(() => !!executor.value || !!query.value.trim() || filter.value !== 'all')
  const matches = computed(() => matchingGroups(groups.value, query.value, filter.value, issue, focused.value?.id, executor.value))
  const slices = computed(() => teamPages(matches.value, focused.value ? 17 : 48))
  const filtered = computed(() => slices.value[current.value] ?? [])
  const pageCount = computed(() => slices.value.length)
  const overview = computed(() => !focused.value && large.value && (!filtering.value ||
    filtered.value.reduce((n, group) => n + group.workers.length + 1, 0) > 12))
  const targeted = computed({
    get: () => filter.value === 'attention',
    set: value => { filter.value = value ? 'attention' : 'all' }
  })
  // A replay stop can belong to a group on another page. Keep the
  // current filter and page whenever the target is already visible.
  function locate (id: string) {
    const has = (page: typeof filtered.value) => page.some(g => g.lead.id === id || g.workers.some(w => w.id === id))
    if (has(filtered.value)) return true
    if (!members.value.some(m => m.id === id)) return false
    if (!slices.value.some(has)) {
      focus.value = ''
      filter.value = 'all'
      query.value = ''
      executor.value = ''
    }
    const index = slices.value.findIndex(has)
    if (index < 0) return false
    current.value = index
    return true
  }
  let previous = 0
  function focusGroup (id: string) {
    if (id) previous = current.value
    focus.value = id
    current.value = id ? 0 : previous
  }
  watch([filter, query, root, executor], () => { focus.value = ''; current.value = 0 }, { flush: 'sync' })
  watch(dispatch, () => {
    filter.value = 'all'
    query.value = ''
    executor.value = ''
    focus.value = ''
    current.value = 0
  }, { flush: 'sync' })
  watch(members, list => {
    if (executor.value && !list.some(m => m.task.assignment?.executor === executor.value)) executor.value = ''
  })
  watch(pageCount, n => { current.value = Math.max(0, Math.min(current.value, n - 1)) }, { flush: 'sync' })
  watch([large, page, root], ([large, view, run], [, old, prev]) => {
    if (!large || run !== prev || view !== old && !['office', 'roster'].includes(view)) {
      filter.value = 'all'
      focus.value = ''
      current.value = 0
    }
  })
  watch(focused, member => { if (!member) focus.value = '' })
  watch(issues, list => { if (!list.length && targeted.value) targeted.value = false })
  return { members, issues, query, executor, target: targeted, filter, entries, totals, leads, focused, focusGroup, filtering, filtered, locate, dispatch,
    large, overview, current, pageCount }
}

