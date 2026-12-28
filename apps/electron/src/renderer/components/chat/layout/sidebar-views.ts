import type {
  AgentSidebarItem, ConversationSidebarItem, GroupSidebarItem, LongTermGoalSidebarItem
} from './ConversationSidebar.types'
import { activityFilter } from './conversation-activity'

export const sidebarViews = ['all', 'agents', 'groups', 'longTermGoals'] as const
export type SidebarView = typeof sidebarViews[number]
export const commonSections = ['pinned', 'agents', 'groups', 'longTermGoals'] as const
export const viewStorageKey = 'conversation-sidebar-views-v1'
const visitsKey = 'conversation-sidebar-visits-v1'

// These are shortcuts, never folder members. A chat ID and an Agent/group ID
// can be equal. The old project, folder and pin records stay exclusively with
// useConversationSidebarGrouping / useConversationSidebarFolders.
export interface SidebarPreferences {
  hidden: SidebarView[]
  sections: Array<typeof commonSections[number]>
  shortcuts: string[]
  foldedPins: boolean
}

function read (key: string): unknown {
  try { return JSON.parse(window.localStorage.getItem(key) || 'null') } catch { return null }
}

function write (key: string, value: unknown): void {
  try { window.localStorage.setItem(key, JSON.stringify(value)) } catch { /* Private mode or full disk. */ }
}

function ids (value: unknown): string[] {
  return Array.isArray(value) ? Array.from(new Set(value.filter((id): id is string =>
    typeof id === 'string' && id.length <= 512 && /^(agent|chat|group|online|bot):.+/.test(id)
  ))) : []
}

export function loadSidebarPreferences (): SidebarPreferences {
  const source = read(viewStorageKey) as Partial<SidebarPreferences> | null
  return {
    hidden: sidebarViews.filter(view => view !== 'all' && Array.isArray(source?.hidden) && source.hidden.includes(view)),
    sections: Array.isArray(source?.sections) ? commonSections.filter(key => source.sections?.includes(key)) : ['pinned'],
    shortcuts: ids(source?.shortcuts).filter(key => !key.startsWith('chat:')),
    foldedPins: source?.foldedPins === true
  }
}

export function saveSidebarPreferences (value: SidebarPreferences): void {
  write(viewStorageKey, value)
}

export function lastVisits (): string[] {
  return ids(read(visitsKey)).slice(0, 32)
}

export function recordVisit (key: string): void {
  const existing = lastVisits()
  if (existing[0] !== key) write(visitsKey, [key, ...existing.filter(item => item !== key)].slice(0, 32))
}

export interface SidebarSources {
  conversationItems: ConversationSidebarItem[]
  agentItems: AgentSidebarItem[]
  groupItems: GroupSidebarItem[]
  longTermGoalItems: LongTermGoalSidebarItem[]
}

export type SidebarTarget = {
  kind: 'agent' | 'chat' | 'group' | 'online' | 'bot'
  item: AgentSidebarItem | ConversationSidebarItem | GroupSidebarItem | LongTermGoalSidebarItem
  key: string
}

export function shortcuts (source: SidebarSources, online: GroupSidebarItem[]): SidebarTarget[] {
  return [
    ...source.agentItems.map(item => ({ kind: 'agent' as const, item, key: 'agent:' + item.id })),
    ...source.groupItems.map(item => ({ kind: 'group' as const, item, key: 'group:' + item.id })),
    ...online.map(item => ({ kind: 'online' as const, item, key: 'online:' + item.id })),
    ...source.longTermGoalItems.map(item => ({ kind: 'bot' as const, item, key: 'bot:' + item.id }))
  ]
}

export function normalizeQuery (value: string): string {
  return value.toLowerCase().replace(/\s+/g, ' ').trim()
}

// Build only while the popover is open. In particular do not read the lazy
// searchText of thousands of conversations to show an empty search field.
export function quickRows (
  targets: SidebarTarget[], visits: string[], search: string,
  labels: Map<string, string> = new Map()
): SidebarTarget[] {
  const query = normalizeQuery(search)
  const visitIndex = new Map(visits.map((key, index) => [key, index]))
  const ranked: { target: SidebarTarget; rank: number; visit: number; date: number }[] = []
  for (const target of targets) {
    const { key, item } = target
    const visit = visitIndex.get(key) ?? Number.MAX_SAFE_INTEGER
    const date = 'updatedAt' in item ? Date.parse(item.updatedAt || '') || 0 : 0
    let rank = 0
    if (query) {
      const title = normalizeQuery(item.title)
      if (title === query) rank = 0
      else if (title.startsWith(query)) rank = 1
      else if (title.includes(query)) rank = 2
      else if (normalizeQuery([item.subtitle, item.searchText, labels.get(key)].join(' ')).includes(query)) rank = 3
      else continue
    } else if (visit === Number.MAX_SAFE_INTEGER && !item.isActive && !date) continue
    ranked.push({ target, rank, visit, date })
  }
  ranked.sort((a, b) => a.rank - b.rank || a.visit - b.visit ||
    Number(b.target.item.isActive) - Number(a.target.item.isActive) || b.date - a.date)
  return ranked.slice(0, query ? undefined : 7).map(row => row.target)
}

export const botBuckets = ['waiting', 'running', 'paused', 'done'] as const
export type BotBucket = typeof botBuckets[number]

export function botBucket (item: LongTermGoalSidebarItem): BotBucket {
  if (item.needsUserInput || item.status === 'draft' || item.confirmingCreation || activityFilter(item) === 'attention') return 'waiting'
  if (item.isRunning || item.isStreaming) return 'running'
  if (item.status === 'paused') return 'paused'
  if (item.status === 'archived' || item.status === 'completed') return 'done'
  return 'running'
}
