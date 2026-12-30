import { computed, onBeforeUnmount, shallowRef, watch } from 'vue'
import {
  desktopTargetKey, mergeDesktopActivities, type DesktopActivity, type DesktopOpenRequest, type DesktopTarget
} from '../../../../shared/desktop-notifications.js'
import type { ConversationActivity } from '../layout/conversation-activity'
import { rawOnlineGroupId } from './online-group-catalog'
import type { SidebarAgentItem, SidebarConversationItem, SidebarGroupItem, SidebarLongTermGoalItem } from './types'

// The shell can receive a click before the first conversation list has loaded.
export const desktopChatOpenRequest = shallowRef<DesktopOpenRequest | null>(null)

// Panel replies and scheduled Bot reports have a host-owned receipt. Only
// decorate the rendered rows, leaving the source passed to publish untouched.
const hostResults = shallowRef(new Map<string, DesktopActivity>())

export function syncDesktopResults (rows: DesktopActivity[]): void {
  const next = new Map<string, DesktopActivity>()
  for (const row of rows) {
    if (!row.unread) continue
    const { kind, refresh, reportId } = row.target
    if ((kind === 'conversation' && refresh) || (kind === 'bot' && reportId)) {
      next.set(desktopTargetKey(row.target), row)
    }
  }
  if (next.size || hostResults.value.size) hostResults.value = next
}

export function unreadBotReport (goalId: string): string | undefined {
  return hostResults.value.get('bot:' + goalId)?.target.reportId
}

export function withDesktopResults<T extends SidebarConversationItem | SidebarLongTermGoalItem> (
  rows: T[], kind: 'conversation' | 'bot'
): T[] {
  if (!hostResults.value.size) return rows
  return rows.map(row => {
    const result = hostResults.value.get(kind + ':' + row.id)
    if (!result || row.unreadCount) return row
    return { ...row, unreadCount: 1, outcome: result.failed ? 'failed' : 'completed' }
  })
}

interface ChatActivitySource {
  agents: SidebarAgentItem[]
  groups: SidebarGroupItem[]
  goals: SidebarLongTermGoalItem[]
  conversations: SidebarConversationItem[]
  companions?: (ConversationActivity & { id: string; title: string; updatedAt?: string })[]
  mentions: ReadonlySet<string>
  teams?: import('../../../../shared/team.js').TeamActive[]
}

/** Project existing sidebar state without transferring messages, questions, commands or files. */
export function desktopChatRows (source: ChatActivitySource): DesktopActivity[] {
  const rows: DesktopActivity[] = []
  function add (
    item: ConversationActivity & { title: string },
    kind: DesktopTarget['kind'], id: string | null, updatedAt?: string
  ) {
    if (!id) return
    const pending = item.pending
    const attention = pending?.auth ? 'auth' : pending?.password ? 'password' : pending?.ask ? 'ask'
      : pending?.intervention ? 'intervention' : undefined
    // The sidebar hides @ while its group is selected, even if the window is
    // in the background. Use the actual read marks and let the host apply mutes.
    const mentioned = kind === 'group' && source.mentions.has(id)
    const unread = item.unreadCount > 0 && item.outcome !== 'stopped'
    const running = item.isStreaming || Boolean(pending?.reviewing)
    if (!attention && !mentioned && !unread && !running) return
    rows.push({
      target: { kind, id }, title: item.title, attention, mentioned, unread, running,
      failed: unread && item.outcome === 'failed',
      updatedAt: updatedAt ? Date.parse(updatedAt) || undefined : undefined
    })
  }
  for (const item of source.agents) add(item, 'conversation', item.conversationId)
  for (const item of source.groups) {
    const groupId = rawOnlineGroupId(item.id)
    if (groupId) add(item, 'group', groupId)
    else add(item, 'conversation', item.conversationId)
  }
  for (const item of source.goals) add(item, 'bot', item.id)
  for (const item of source.companions ?? []) add(item, 'conversation', item.id, item.updatedAt)
  for (const item of source.conversations) {
    if (!item.pendingAuthCount && !item.unreadCount && !item.isStreaming) continue
    const groupId = rawOnlineGroupId(item.groupId || '')
    if (groupId) add(item, 'group', groupId, item.updatedAt)
    else add(item, 'conversation', item.id, item.updatedAt)
  }
  for (const team of source.teams ?? []) {
    const id = team.conversationId
    const chat = source.conversations.find(item => item.id === id)
    if (!chat) continue
    rows.push({ target: { kind: 'conversation', id }, title: chat.title, running: true })
  }
  return mergeDesktopActivities(rows)
}

export function useDesktopChatActivity (
  source: () => ChatActivitySource | null,
  reading: () => DesktopTarget | null
): void {
  const api = window.electronAPI?.desktopNotifications
  if (!api) return
  const rows = computed(() => {
    const snapshot = source()
    return snapshot && desktopChatRows(snapshot)
  })
  const visible = computed(() => {
    const target = !desktopChatOpenRequest.value && reading()
    return target ? desktopTargetKey(target) : null
  })
  let previous = ''
  let lastRows: DesktopActivity[] | null = null
  watch([rows, visible], ([next, target]) => {
    if (!next) return
    const signature = JSON.stringify([next, target])
    if (signature === previous) return
    previous = signature
    lastRows = next
    api.publish(next, target)
  }, { immediate: true, flush: 'post' })
  // Unmounting a view only revokes its visibility. The underlying approvals,
  // running jobs and unread results still exist until a fresh snapshot arrives.
  onBeforeUnmount(() => { if (lastRows) api.publish(lastRows, null) })
}
