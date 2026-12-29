<script setup lang="ts">
import { computed, nextTick, ref } from 'vue'
import { onClickOutside } from '@vueuse/core'
import { AtSign, Bot, Globe, Network, Pin, PinOff, Plus, QrCode, ScanLine, Trash2, UserPlus } from '@lucide/vue'
import { useI18n } from 'vue-i18n'
import UiButton from '../../ui/button/Button.vue'
import type { GroupSidebarItem } from './ConversationSidebar.types'
import { pendingDecisionCount } from './conversation-activity'
import { onlineGroupCatalog, rawOnlineGroupId } from '../panel/online-group-catalog'
import { useSidebarAccountGroups, type AccountGroupItem, type SidebarGroupAction } from './sidebar-groups'

const props = withDefaults(defineProps<{
  groupItems: GroupSidebarItem[]
  pinnedIds?: string[]
  search?: string
  showOnlineGroups?: boolean
}>(), { search: '', showOnlineGroups: true })
const emit = defineEmits<{
  groupAction: [action: SidebarGroupAction, groupId?: string, itemId?: string]
  openGroup: [groupId: string]
  deleteConversation: [id: string]
  pin: [key: string]
}>()
const { t } = useI18n()
const { items } = useSidebarAccountGroups()
const menu = ref<'create' | 'join'>()
const tools = ref<HTMLElement>()
const actions = computed(() => menu.value === 'create' ? [
  ...(props.showOnlineGroups ? [
    { action: 'create-online', key: 'newOnline', icon: Globe },
    { action: 'create-lan', key: 'newLan', icon: Network }
  ] as const : []),
  { action: 'create-ai', key: 'newAi', icon: Bot }
] as const : [
  { action: 'join-online', key: 'joinInvite', icon: QrCode },
  { action: 'join-lan', key: 'joinNearby', icon: Network }
] as const)
type Row = GroupSidebarItem | AccountGroupItem
function official (row: Row): row is AccountGroupItem { return 'official' in row && row.official === true }
const rows = computed(() => {
  const query = props.search.trim().toLowerCase()
  const account = props.showOnlineGroups
    ? items.value.filter(row => !query || row.searchText.includes(query) || t('connect.groups').toLowerCase().includes(query))
    : []
  const lan = onlineGroupCatalog.state.value
  return [...account, ...props.groupItems].map((row: Row) => {
    const id = rawOnlineGroupId(row.id)
    const group = id ? lan?.groups.find(g => g.id === id) : undefined
    const canInvite = official(row)
      ? row.owner
      : group && !group.hosted && (group.ownerPeerId === lan?.identity.instanceId || group.accessRole === 'admin')
    const type = official(row) ? 'official' : row.groupType === 'online' ? 'lan' : 'ai'
    const key = (official(row) ? 'online:' : 'group:') + row.id
    const pinned = props.pinnedIds?.includes(key)
    const kind = official(row) ? t('connect.groups') : type === 'lan'
      ? t(group?.hosted ? 'connect.privateGroup' : 'connect.lanGroups')
      : t('connect.aiGroup')
    return { row, key, id, pinned, kind, type, canInvite, waiting: pendingDecisionCount(row) }
  })
})

function close (restore = false) {
  const previous = menu.value
  menu.value = undefined
  if (restore && previous) tools.value?.querySelector<HTMLElement>('[data-menu="' + previous + '"]')?.focus()
}
async function toggle (target: 'create' | 'join', keyboard = false) {
  if (menu.value === target && !keyboard) { close(); return }
  menu.value = target
  if (keyboard) {
    await nextTick()
    tools.value?.querySelector<HTMLElement>('[role="menuitem"]')?.focus()
  }
}
function choose (action: SidebarGroupAction) {
  close(true)
  emit('groupAction', action)
}
function move (event: KeyboardEvent) {
  if (!menu.value || !tools.value) return
  const entries = [...tools.value.querySelectorAll<HTMLElement>('[role="menuitem"]')]
  const index = entries.indexOf(document.activeElement as HTMLElement)
  const next = event.key === 'Home' ? 0 : event.key === 'End' ? entries.length - 1
    : event.key === 'ArrowUp' ? (index <= 0 ? entries.length - 1 : index - 1)
      : event.key === 'ArrowDown' ? (index + 1) % entries.length : -1
  if (next < 0) return
  event.preventDefault()
  entries[next]?.focus()
}
function onBlur (event: FocusEvent) {
  if (event.relatedTarget instanceof Node && !tools.value?.contains(event.relatedTarget)) close()
}
onClickOutside(tools, () => close())
</script>

<template>
  <section class="sidebar-groups" :aria-label="t('chatUi.groups')">
    <div ref="tools" class="room-tools" @focusout="onBlur" @keydown.esc.stop.prevent="close(true)">
      <div class="room-actions">
        <UiButton type="button" class="start-room" size="sm" variant="secondary" data-menu="create"
          aria-haspopup="menu" :aria-expanded="menu === 'create'" @keydown.down.prevent="toggle('create', true)" @click="toggle('create', $event.detail === 0)">
          <Plus aria-hidden="true" />{{ t('connect.startChat') }}
        </UiButton>
        <UiButton v-if="showOnlineGroups" type="button" class="join-room" size="sm" variant="ghost" data-menu="join"
          aria-haspopup="menu" :aria-expanded="menu === 'join'" @keydown.down.prevent="toggle('join', true)" @click="toggle('join', $event.detail === 0)">
          <ScanLine aria-hidden="true" />{{ t('connect.joinShort') }}
        </UiButton>
      </div>
      <div v-if="menu" role="menu" class="room-menu" :class="menu" :aria-label="t(menu === 'create' ? 'connect.startChat' : 'connect.joinShort')" @keydown="move">
        <UiButton v-for="item in actions" :key="item.action" role="menuitem" type="button" variant="ghost" size="row" :data-action="item.action" @click="choose(item.action)">
          <component :is="item.icon" class="size-5" aria-hidden="true" />
          <span><strong>{{ t('connect.' + item.key) }}</strong><small>{{ t('connect.' + item.key + 'Hint') }}</small></span>
        </UiButton>
      </div>
    </div>
    <div v-if="!rows.length" class="room-empty">{{ t(search ? 'connect.noRoomMatch' : 'connect.noRooms') }}</div>
    <div v-for="{ row, id, key, pinned, type, kind, canInvite, waiting } in rows" :key="key" class="room-row" :class="{ active: row.isActive }" :data-room-type="type">
      <UiButton type="button" variant="ghost" size="row" class="room-name" :title="[row.title, kind, row.subtitle].filter(Boolean).join(' · ')"
        :aria-current="row.isActive || undefined" @click="official(row) ? emit('groupAction', 'open-online', row.id) : emit('openGroup', row.id)">
        <component :is="type === 'official' ? Globe : type === 'lan' ? Network : Bot" class="size-[18px]" aria-hidden="true" />
        <span class="room-title">{{ row.title }}</span>
        <span class="sr-only">{{ kind }}</span>
        <AtSign v-if="row.mentioned" class="mention" :aria-label="t('connect.mention')" />
        <span v-if="waiting" class="room-count pending" :title="t('connect.waiting')">{{ waiting }}</span>
        <span v-else-if="row.unreadCount" class="room-count">{{ row.unreadCount > 99 ? '99+' : row.unreadCount }}</span>
        <span v-else-if="row.isStreaming" class="working" aria-hidden="true" />
      </UiButton>
      <UiButton v-if="canInvite" variant="ghost" type="button" size="icon-xs" class="room-invite"
        :title="t('connect.invite')" :aria-label="t('connect.inviteRoom', { name: row.title })"
        @click="official(row) ? emit('groupAction', 'invite-online', row.id) : emit('groupAction', 'invite-lan', id)">
        <UserPlus class="size-4" aria-hidden="true" />
      </UiButton>
      <div class="room-more">
        <UiButton v-if="pinnedIds" variant="ghost" type="button" size="icon-xs" :aria-pressed="!!pinned"
          :title="t(pinned ? 'chatUi.unpin' : 'chatUi.pin')" :aria-label="t(pinned ? 'chatUi.unpin' : 'chatUi.pin')" @click="emit('pin', key)">
          <component :is="pinned ? PinOff : Pin" class="size-3.5" aria-hidden="true" />
        </UiButton>
        <UiButton v-if="row.conversationId" variant="ghost" type="button" size="icon-xs" class="room-delete"
          :title="t('chatUi.deleteGroupConversation')" :aria-label="t('chatUi.deleteGroupConversation')" @click="emit('deleteConversation', row.conversationId)">
          <Trash2 class="size-3.5" aria-hidden="true" />
        </UiButton>
      </div>
    </div>
  </section>
</template>

<style scoped>
@reference '../../../../tailwind.css';
.sidebar-groups { @apply min-w-0; }
.room-actions { @apply flex gap-2 mb-2.5; }
.room-actions > button { min-width:0; padding-inline:8px; border-radius:var(--ui-radius-control); font-weight:600; }
.start-room { flex:1 1 auto; background:color-mix(in srgb,var(--app-accent-strong) 12%,transparent); color:var(--app-accent-strong); }
.start-room:hover,.start-room[aria-expanded=true] { background:color-mix(in srgb,var(--app-accent-strong) 18%,transparent); }
.join-room { flex:0 1 34%; border:1px solid var(--ui-stroke); color:var(--ui-ink); }
.join-room[aria-expanded=true] { background:var(--ui-field-hover); }
.room-menu { position:relative; isolation:isolate; display:grid; margin:2px 3px 15px; padding:5px; border:1px solid var(--ui-stroke); border-radius:var(--ui-radius-panel); background:var(--ui-floating); box-shadow:var(--ui-shadow-floating); }
.room-menu::before { content:''; position:absolute; top:-6px; left:31%; z-index:-1; width:10px; height:10px; background:inherit; transform:rotate(45deg); border:1px solid var(--ui-stroke); border-width:1px 0 0 1px; }
.room-menu.join::before { left:81%; }
.room-menu button { gap:12px; padding-inline:11px; line-height:1.45; color:var(--ui-ink); }
.room-menu strong,.room-menu small { @apply block; overflow-wrap:anywhere; }
.room-menu strong { @apply text-ui-body font-semibold; }
.room-menu small { @apply text-(--ui-muted) text-ui-caption; }
.room-row { display:flex; align-items:center; min-width:0; border-radius:var(--ui-radius-control); padding-right:3px; }
.room-row:hover,.room-row:focus-within { background:var(--ui-field-hover); }
.room-row.active { background:var(--app-accent-soft); }
.room-name { min-width:0; flex:1 1 auto; height:36px; padding:0 7px; color:var(--ui-ink); gap:9px; font-weight:500; }
.room-name:hover { background:transparent; }
.room-title { @apply flex-1 min-w-0 truncate text-left; }
.room-name svg,.room-menu svg { color:color-mix(in srgb, var(--ui-ink) 82%,var(--ui-muted)); }
.room-invite { order:2; }
.room-invite:hover,.room-row.active .room-name,.room-name .mention { color:var(--app-accent-strong); }
.room-count { display:grid; place-items:center; min-width:17px; height:17px; padding-inline:4px; border-radius:9999px; font-size:11px; line-height:1; color:var(--ui-primary-foreground, white); background:var(--ui-primary); }
.room-count.pending { background:var(--app-danger); }
.working { width:7px; height:7px; border-radius:100%; background:var(--app-accent-strong); }
.room-more { display:flex; overflow:hidden; max-width:0; }
.room-row:hover .room-more,.room-row:focus-within .room-more { max-width:none; }
.room-delete:hover { color:var(--app-danger); }
.room-empty { text-align:center; color:var(--ui-muted); font-size:12px; padding:18px 8px; line-height:1.6; }
@media (hover:none) { .room-more { max-width:none; } }
</style>
