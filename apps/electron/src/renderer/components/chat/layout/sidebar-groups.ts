import { createSharedComposable } from '@vueuse/core'
import { computed, onScopeDispose, ref, shallowRef, watch } from 'vue'
import { useConnectAccount } from '../../../utils/connect-account'
import type { Directory } from '../../../../shared/connect'
import type { OnlineGroupInboxItem, OnlineGroupState } from '../../../../shared/online-group-types'
import type { GroupSidebarItem } from './ConversationSidebar.types'

export type SidebarGroupAction =
  | 'create-online' | 'create-lan' | 'create-ai' | 'join-online' | 'join-lan'
  | 'open-online' | 'invite-online' | 'invite-lan' | 'inbox-online' | 'inbox-lan'

export interface GroupEntry {
  action: SidebarGroupAction
  groupId?: string
  itemId?: string
}

export interface AccountGroupItem extends GroupSidebarItem {
  official: true
  owner: boolean
  notificationMention?: { messageId: string, text: string, senderName: string, createdAt: string }
}

type Summary = {
  id: string
  name: string
  unreadCount: number
  mentioned: boolean
  notificationMention?: AccountGroupItem['notificationMention'] | null
}

// The sidebar, quick switcher, notification center and open account panels
// consume the same snapshot. Only a directory event or explicit action can
// request the network. Chat activity reads a compact local summary by ID.
export const useSidebarAccountGroups = createSharedComposable(() => {
  const { binding, updateAccount } = useConnectAccount()
  const api = window.electronAPI
  const directory = shallowRef<Directory>()
  const problem = shallowRef<unknown>()
  const summaries = shallowRef(new Map<string, Summary>())
  const legacyInbox = shallowRef<OnlineGroupInboxItem[]>([])
  const clock = ref(Date.now())
  const requests = computed(() => directory.value?.requests?.filter(
    row => row.purpose === 'group' && row.expiresAt * 1000 > clock.value
  ) ?? [])
  const invitations = computed(() => legacyInbox.value.filter(
    row => row.type === 'invitation' && row.direction === 'incoming' && row.status === 'pending'
  ))
  const items = computed<AccountGroupItem[]>(() => {
    const d = directory.value
    if (!d) return []
    const rooms = d.officialGroups ?? [...summaries.value.values()].map(row => ({
      groupId: row.id, name: row.name, members: [],
      role: d.members.some(m => m.groupId === row.id && m.owner === d.device.id) ? 'owner' : 'member'
    }))
    return rooms.map(room => {
      const local = summaries.value.get(room.groupId)
      const title = room.name || local?.name || room.groupId.slice(-6)
      return {
        id: room.groupId, title, groupType: 'online', official: true, owner: room.role === 'owner',
        humanCount: room.members.length, agentCount: 0, conversationId: null, isActive: false,
        subtitle: '', icon: 'svg:globe', isStreaming: false, unreadCount: local?.unreadCount || 0,
        mentioned: local?.mentioned, notificationMention: local?.notificationMention ?? undefined,
        pendingAuthCount: requests.value.filter(r => r.groupId === room.groupId).length,
        searchText: [title, ...room.members.map(m => m.accountName)].join(' ').toLowerCase()
      }
    })
  })

  let active = true
  let epoch = 0
  let summaryEpoch = 0
  let reading: Promise<void> | undefined
  let expiry: ReturnType<typeof setTimeout> | undefined
  let reload: ReturnType<typeof setTimeout> | undefined
  let messages: ReturnType<typeof setTimeout> | undefined
  let changed = new Set<string>()
  let readAll = false

  function expire () {
    clearTimeout(expiry)
    clock.value = Date.now()
    const next = Math.min(...requests.value.map(r => r.expiresAt * 1000))
    if (Number.isFinite(next)) expiry = setTimeout(expire, Math.max(1, next - clock.value))
  }

  async function localSummary (id?: string) {
    const d = directory.value
    if (!api || !d?.connected) return
    const token = ++summaryEpoch
    const spaceId = d.spaceId
    const current = () => active && token === summaryEpoch && d === directory.value
    try {
      if (!d.officialGroups) {
        const state = await api.connect({ op: 'groups', spaceId, action: 'state' }) as OnlineGroupState
        if (!current()) return
        const mine = new Set(d.members.filter(m => m.peerId === d.device.id).map(m => m.groupId))
        legacyInbox.value = state.inbox.filter(row => mine.has(row.groupId))
        summaries.value = new Map(state.groups.filter(g => mine.has(g.id)).map(g => [g.id, {
          id: g.id, name: g.name, unreadCount: 0, mentioned: state.mentionGroupIds?.includes(g.id) ?? false
        }]))
        return
      }
      if (!d.officialGroups.length) {
        summaries.value = new Map()
        return
      }
      const rows = await api.connect({ op: 'groups', action: 'sidebar', spaceId, args: id ? [id] : [] }) as Summary[]
      if (!current() || !Array.isArray(rows)) return
      const map = id ? new Map(summaries.value) : new Map<string, Summary>()
      if (id) map.delete(id)
      for (const row of rows) map.set(row.id, row)
      summaries.value = map
    } catch {
      // The relay may still be reconnecting. The next directory event
      // repopulates local marks without polling or replaying a mutation.
    }
  }

  function refresh (force = false): Promise<void> {
    const spaceId = binding.value?.spaceId
    if (!spaceId || !api?.connect || !active) return Promise.resolve()
    if (reading && !force) return reading
    const token = ++epoch
    const current = () => active && token === epoch && spaceId === binding.value?.spaceId
    clearTimeout(reload)
    reading = api.connect({ op: 'directory', spaceId }).then(next => {
      if (!current() || next.spaceId !== spaceId || next.account.id !== binding.value?.account.id) return
      updateAccount(spaceId, next.account)
      directory.value = next
      problem.value = undefined
      if (next.officialGroups) legacyInbox.value = []
      expire()
      void localSummary()
    }).catch(error => {
      if (!current()) return
      directory.value = undefined
      problem.value = error
      legacyInbox.value = []
      summaries.value = new Map()
    }).finally(() => { if (current()) reading = undefined })
    return reading
  }

  function clear () {
    epoch++
    summaryEpoch++
    clearTimeout(expiry)
    clearTimeout(reload)
    clearTimeout(messages)
    messages = undefined
    changed.clear()
    readAll = false
    reading = undefined
    directory.value = undefined
    problem.value = undefined
    summaries.value = new Map()
    legacyInbox.value = []
  }
  watch(() => binding.value?.spaceId, id => {
    clear()
    if (id) void refresh()
  }, { immediate: true, flush: 'sync' })

  const remove = api?.onConnectChanged?.(event => {
    if (!event.spaceId || event.spaceId !== binding.value?.spaceId) return
    if (event.directory) {
      clearTimeout(reload)
      reload = setTimeout(() => { void refresh(true) }, 300)
      return
    }
    if (event.groupId) changed.add(event.groupId)
    else readAll = true
    if (messages) return
    messages = setTimeout(() => {
      messages = undefined
      const only = !readAll && changed.size === 1 ? [...changed][0] : undefined
      changed = new Set()
      readAll = false
      void localSummary(only)
    }, 180)
  })
  onScopeDispose(() => { active = false; clear(); remove?.() })
  return { items, requests, invitations, directory, problem, refresh }
})
