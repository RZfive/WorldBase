import type { Directory } from '../../../../shared/connect'
import { onlineGroupMessageMentions } from '../../../../shared/online-group-mentions'
import type { OnlineGroup, OnlineGroupInboxItem, OnlineGroupState } from '../../../../shared/online-group-types'
import { rawOnlineGroupId } from '../panel/online-group-catalog'
import type { AgentSidebarItem, ConversationSidebarItem, GroupSidebarItem, LongTermGoalSidebarItem } from './ConversationSidebar.types'
import { activityFilter, type ActivityFilter, type RequestKind } from './conversation-activity'
import type { AccountGroupItem } from './sidebar-groups'
import type { NotificationFocus } from './sidebar-notification-focus'

type Row = AgentSidebarItem | ConversationSidebarItem | GroupSidebarItem | LongTermGoalSidebarItem
type Destination =
  | { type: 'conversation' | 'agent' | 'goal', id: string }
  | { type: 'group', id: string, revealMembers?: boolean }
  | { type: 'groupAction', action: 'open-online' | 'inbox-online' | 'inbox-lan', groupId?: string, itemId?: string }

export type NotificationKind = RequestKind | 'join' | 'invite' | 'mention' | 'failed' | 'partial'
  | 'device' | 'browser' | 'control' | 'delegation' | 'unread' | 'running'

export interface SidebarNotification {
  key: string
  kind: NotificationKind
  title: string
  preview?: string
  at?: number
  count?: number
  target: Destination
  focus?: NotificationFocus
}

export interface NotificationSources {
  agentItems: readonly AgentSidebarItem[]
  conversationItems: readonly ConversationSidebarItem[]
  groupItems: readonly GroupSidebarItem[]
  longTermGoalItems: readonly LongTermGoalSidebarItem[]
  lan?: OnlineGroupState | null
  accountGroups?: readonly AccountGroupItem[]
  invitations?: readonly OnlineGroupInboxItem[]
  directory?: Pick<Directory, 'requests' | 'webControls'>
}

function line (text?: string): string {
  return text?.slice(0, 240).replace(/[\s\p{Cc}\p{Cf}]+/gu, ' ').trim() ?? ''
}

function time (at?: string): number | undefined {
  return at && Date.parse(at) || undefined
}

function lastMention (group: OnlineGroup, peerId: string) {
  const humans = group.members.filter(m => m.kind === 'human')
  const self = humans.find(m => m.peerId === peerId)
  if (!self) return
  for (let i = group.messages.length - 1; i >= 0; i--) {
    const message = group.messages[i]
    if (onlineGroupMessageMentions(message, self, humans)) return message
  }
}

function decisionKind (row: Row): RequestKind {
  if (row.notificationRequest?.panel === 'sudo') return 'password'
  if (row.notificationRequest?.panel) return row.notificationRequest.panel
  return (['auth', 'password', 'ask', 'intervention'] as const).find(k => row.pending?.[k]) ?? 'auth'
}

// One entry per action or queue. A question with several fields is still one
// visit to the question panel. Nothing here accepts a request or marks it read.
export function buildSidebarNotifications (sources: NotificationSources, now = Date.now()) {
  const lists: Record<ActivityFilter, SidebarNotification[]> = { attention: [], unread: [], running: [] }
  const filterable = { attention: false, unread: false, running: false }
  const seen = new Set<string>()
  function add (tab: ActivityFilter, item: SidebarNotification) {
    if (seen.has(item.key)) return
    seen.add(item.key)
    lists[tab].push(item)
  }

  const shortcuts = new Set<string>()
  function activity (row: Row, target: Destination, includedApprovals = 0) {
    const review = row.pending?.reviewing || 0
    const manual = Math.max(0, row.pendingAuthCount - review - includedApprovals)
    const needsInput = 'needsUserInput' in row && row.needsUserInput
    const active = row.isStreaming || ('isRunning' in row && row.isRunning)
    if (!(manual || needsInput || active || review || row.unreadCount || includedApprovals)) return
    // These shortcuts correspond only to rows covered by the existing
    // sidebar filters. Inbox items must not open an empty filtered sidebar.
    const filter = activityFilter(row)
    if (filter && target.type !== 'groupAction') filterable[filter] = true
    const key = target.type + '/' + row.id
    const base = { title: line(row.title), at: time(row.updatedAt || ('createdAt' in row && row.createdAt || undefined)), target }
    if (manual || (needsInput && !includedApprovals)) {
      add('attention', { ...base, key: 'request/' + key, kind: decisionKind(row),
        count: manual || 1, focus: row.notificationRequest })
    }
    if ((active || review) && !manual && !needsInput && !includedApprovals) {
      add('running', { ...base, key: 'running/' + key, kind: review ? 'reviewing' : 'running' })
    }
    if (!row.unreadCount) return
    if (row.outcome === 'failed' || row.outcome === 'partial') {
      add('attention', { ...base, key: 'error/' + key, kind: row.outcome })
    } else if (!('mentioned' in row && row.mentioned)) {
      add('unread', { ...base, key: 'unread/' + key, kind: 'unread', count: row.unreadCount })
    }
  }

  for (const row of sources.agentItems) {
    if (row.conversationId) shortcuts.add(row.conversationId)
    activity(row, { type: 'agent', id: row.id })
  }
  for (const row of sources.longTermGoalItems) {
    const target = { type: 'goal', id: row.id } as const
    let included = 0
    for (const item of row.notificationInterventions ?? []) {
      included += item.count
      add('attention', { key: 'intervention/' + row.id + '/' + item.id,
        kind: item.kind, title: line(row.title), preview: line(item.title), count: item.count, at: time(item.createdAt), target,
        focus: { kind: 'intervention', goalId: row.id, id: item.id } })
    }
    activity(row, target, included)
  }

  const self = sources.lan?.identity.instanceId
  const groups = new Map(sources.lan?.groups.map(group => [group.id, group]))
  const joins = new Map<string, number>()
  function inbox (row: OnlineGroupInboxItem, action: 'inbox-lan' | 'inbox-online') {
    if (row.direction !== 'incoming' || row.status !== 'pending') return
    const group = groups.get(row.groupId)
    if (row.type === 'join-request') {
      if (action !== 'inbox-lan' || !group || !self || (group.ownerPeerId !== self && group.accessRole !== 'admin')) return
      joins.set(row.groupId, (joins.get(row.groupId) || 0) + 1)
    }
    add('attention', {
      key: action + '/' + row.id, kind: row.type === 'join-request' ? 'join' : 'invite',
      title: line(row.groupName), preview: line(row.fromName), at: time(row.createdAt),
      target: { type: 'groupAction', action, groupId: row.groupId, itemId: row.id }
    })
  }
  for (const item of sources.lan?.inbox || []) inbox(item, 'inbox-lan')
  for (const item of sources.invitations || []) inbox(item, 'inbox-online')

  for (const row of sources.groupItems) {
    if ('official' in row && row.official) continue
    if (row.conversationId) shortcuts.add(row.conversationId)
    const id = rawOnlineGroupId(row.id)
    const group = groups.get(id)
    const target = { type: 'group', id: row.id } as const
    let approvals = joins.get(id) || 0
    if (group && self) {
      for (const task of group.delegations) {
        if (task.status !== 'pending_owner_approval' || task.toOwnerPeerId !== self) continue
        approvals++
        add('attention', { key: 'delegation/' + id + '/' + task.id, kind: 'delegation',
          title: line(row.title), preview: [line(task.fromName), line(task.toAgentName)].filter(Boolean).join(' → '),
          at: time(task.createdAt), target: { ...target, revealMembers: true },
          focus: { kind: 'delegation', groupId: id, id: task.id } })
      }
    }
    if (row.mentioned) {
      const message = group && self ? lastMention(group, self) : undefined
      add('attention', {
        key: 'mention/group/' + row.id, kind: 'mention', title: line(row.title), target,
        at: time(message?.createdAt || row.updatedAt),
        preview: [line(message?.senderName), line(message?.content)].filter(Boolean).join(' · '),
        focus: message && { kind: 'mention', groupId: id, id: message.id }
      })
    }
    activity(row, target, approvals)
  }
  for (const row of sources.conversationItems) {
    if (!row.pendingAuthCount && !row.isStreaming && !row.unreadCount) continue
    if (!shortcuts.has(row.id)) activity(row, { type: 'conversation', id: row.id })
  }

  // Official rooms have a compact summary and an independent inbox. Their
  // pendingAuthCount already includes join requests from this same directory.
  const accountGroups = new Map(sources.accountGroups?.map(row => [row.id, row]))
  for (const row of accountGroups.values()) {
    const target = { type: 'groupAction', action: 'open-online', groupId: row.id } as const
    const message = row.notificationMention
    if (row.mentioned) {
      add('attention', { key: 'mention/online/' + row.id, kind: 'mention', title: line(row.title),
        preview: [line(message?.senderName), line(message?.text)].filter(Boolean).join(' · '),
        at: time(message?.createdAt), target: { ...target, itemId: message?.messageId } })
    }
    activity(row, target, row.pendingAuthCount)
  }
  let expires = Infinity
  for (const row of sources.directory?.requests || []) {
    if (!(row.expiresAt * 1000 > now)) continue
    expires = Math.min(expires, row.expiresAt * 1000)
    const name = line(row.accountName || row.name)
    const room = row.groupId && accountGroups.get(row.groupId)
    const groupName = row.purpose === 'group' && (row.groupName || room && room.title)
    add('attention', { key: 'link/' + row.id, kind: row.purpose === 'group' ? 'join' : row.purpose === 'web' ? 'browser' : 'device',
      title: groupName ? line(groupName) : name, preview: groupName ? name : undefined,
      target: { type: 'groupAction', action: 'inbox-online', groupId: row.groupId || undefined, itemId: row.id } })
  }
  for (const row of sources.directory?.webControls || []) {
    if (row.approved || !(row.expiresAt * 1000 > now)) continue
    expires = Math.min(expires, row.expiresAt * 1000)
    add('attention', { key: 'control/' + row.id, kind: 'control', title: '',
      target: { type: 'groupAction', action: 'inbox-online', itemId: row.id } })
  }
  const byTime = (a: SidebarNotification, b: SidebarNotification) => (b.at ?? 0) - (a.at ?? 0)
  const priority = (kind: NotificationKind) => kind === 'mention' ? 1 : kind === 'failed' || kind === 'partial' ? 2 : 0
  lists.attention.sort((a, b) => priority(a.kind) - priority(b.kind) || byTime(a, b))
  lists.unread.sort(byTime)
  lists.running.sort(byTime)
  return { ...lists, filterable, expires }
}
