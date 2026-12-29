import type { TeamGroup, TeamMember } from './team-connections'

export type TeamFilter = 'all' | 'busy' | 'queue' | 'waiting' | 'returned' | 'accepted' | 'silent' | 'attention'

export function memberFilter (member: TeamMember): TeamFilter {
  switch (member.state.kind) {
    case 'working': case 'checking': case 'rework': return 'busy'
    case 'waiting': return 'waiting'
    case 'dispatch': return 'queue'
    case 'returning': return 'returned'
    case 'accepted': return 'accepted'
    case 'silent': return member.task.interrupted ? 'attention' : 'silent'
    default: return 'attention'
  }
}

/** Keep context for a matched leaf. A matched supervisor should not bring all
 * their unrelated workers into a status filter. A text search can find a team. */
export function matchingGroups (groups: TeamGroup[], query: string, filter: TeamFilter,
  needsAttention: (member: TeamMember) => boolean, focus = '', executor = ''): TeamGroup[] {
  const q = query.trim().toLocaleLowerCase()
  const alias = q.replace(/[\s_-]+/g, '')
  const text = (m: TeamMember) => !q || (alias && m.executor?.toLowerCase().replace(/ /g, '').includes(alias)) || [
    m.title, m.identity.name, m.executor, m.task.model, m.status, m.task.toolSummary, m.task.result
  ].some(value => value?.toLocaleLowerCase().includes(q))
  const state = (m: TeamMember) => {
    if (executor && m.task.assignment?.executor !== executor) return false
    if (filter === 'all') return true
    if (filter === 'attention') return needsAttention(m)
    const group = memberFilter(m)
    return group === filter || filter === 'busy' && group === 'silent'
  }
  return groups.flatMap(({ lead, workers }, i) => {
    if (focus && lead.id !== focus) return []
    const leadMatch = text(lead)
    const reports = workers.filter(w => state(w) && (leadMatch || text(w)))
    return reports.length || (leadMatch && state(lead))
      ? [{ lead, workers: reports, number: i + 1, totalReports: workers.length }] : []
  })
}

/** Bound rendered cards, not the agent tree. Avoid splitting groups across
 * pages unless a single branch exceeds the view. Repeat its owner for context. */
export function teamPages (groups: TeamGroup[], pageSize = 48): TeamGroup[][] {
  const capacity = Math.max(2, pageSize)
  const pages: TeamGroup[][] = []
  let used = capacity
  for (const group of groups) {
    const oversized = group.workers.length >= capacity
    let start = 0
    do {
      if (used + (oversized ? 2 : group.workers.length + 1) > capacity) {
        pages.push([])
        used = 0
      }
      const workers = group.workers.slice(start, start + capacity - used - 1)
      pages[pages.length - 1].push({ ...group, workers })
      used += workers.length + 1
      start += workers.length
    } while (start < group.workers.length)
  }
  return pages
}

export function matrixRows (groups: TeamGroup[]) {
  // Consecutive direct reports occupy a shared lane. Preserve task order as
  // groups grow instead of sorting a busy worker into a different location.
  const rows: Array<{ lead?: TeamMember; workers: TeamMember[]; number: number; total: number }> = []
  groups.forEach(({ lead, workers, number, totalReports }, i) => {
    const total = totalReports ?? workers.length
    const last = rows.at(-1)
    if (!total && last && !last.lead) {
      last.workers.push(lead)
      last.total++
    } else {
      rows.push({ lead: total ? lead : undefined, workers: total ? workers : [lead], number: number ?? i + 1, total: total || 1 })
    }
  })
  return rows
}

