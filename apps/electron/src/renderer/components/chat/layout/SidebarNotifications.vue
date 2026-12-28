<script setup lang="ts">
import { AtSign, ArrowRight, Bell, CheckCheck, CircleAlert, ListFilter, Settings, X } from '@lucide/vue'
import { computed, nextTick, ref, useId, watch } from 'vue'
import { useI18n } from 'vue-i18n'
import UiButton from '../../ui/button/Button.vue'
import UiPageTeleport from '../../ui/PageTeleport.vue'
import { usePageInteraction } from '../../ui/page-interaction'
import { onlineGroupCatalog } from '../panel/online-group-catalog'
import type { AgentSidebarItem, ConversationSidebarItem, GroupSidebarItem, LongTermGoalSidebarItem } from './ConversationSidebar.types'
import type { ActivityFilter } from './conversation-activity'
import { useSidebarAccountGroups, type SidebarGroupAction } from './sidebar-groups'
import { requestNotificationFocus } from './sidebar-notification-focus'
import { notificationMessages } from './sidebar-notification-messages'
import { buildSidebarNotifications, type SidebarNotification } from './sidebar-notifications'

const props = defineProps<{
  agentItems: AgentSidebarItem[]
  groupItems: GroupSidebarItem[]
  longTermGoalItems: LongTermGoalSidebarItem[]
  conversationItems: ConversationSidebarItem[]
  selectedActivity?: ActivityFilter | null
  collapsed?: boolean
}>()
const emit = defineEmits<{
  selectConversation: [id: string]
  openAgent: [id: string]
  openGroup: [id: string, revealMembers?: boolean]
  openLongTermGoal: [id: string]
  groupAction: [action: SidebarGroupAction, groupId?: string, itemId?: string]
  openSettings: []
  filter: [value: ActivityFilter | null]
}>()

const account = useSidebarAccountGroups()
const expiryClock = ref(0)
const lists = computed(() => buildSidebarNotifications({
  agentItems: props.agentItems,
  groupItems: props.groupItems,
  longTermGoalItems: props.longTermGoalItems,
  conversationItems: props.conversationItems,
  lan: onlineGroupCatalog.state.value,
  accountGroups: account.items.value,
  directory: account.directory.value,
  invitations: account.invitations.value
}, Math.max(expiryClock.value, Date.now())))

// Schedule a local invalidation for the next expiry only. The shared account
// directory handles changes and switching accounts without polling on open.
watch(() => lists.value.expires, (at, _, cleanup) => {
  if (!Number.isFinite(at)) return
  const timer = setTimeout(() => { expiryClock.value = Date.now() }, Math.max(1, at - Date.now()))
  cleanup(() => clearTimeout(timer))
}, { immediate: true })

const { locale } = useI18n()
const lang = computed(() => locale.value.startsWith('en') ? 'en' : 'zh')
const copy = computed(() => notificationMessages[lang.value])
const relative = computed(() => new Intl.RelativeTimeFormat(lang.value, { style: 'short' }))
const tabs: ActivityFilter[] = ['attention', 'unread', 'running']
const tab = ref<ActivityFilter>('attention')
const selected = computed(() => props.selectedActivity === tab.value)
const filterLabel = computed(() => selected.value ? copy.value.reset : copy.value.filter[tab.value])
const badge = computed(() => lists.value.attention.length)
const summary = computed(() => [copy.value.title, ...tabs.map(t => copy.value.tabs[t] + ' ' + lists.value[t].length)].join(' · '))
const now = ref(Date.now())
const pageSize = 40
const limit = ref(pageSize)
const rows = computed(() => lists.value[tab.value].slice(0, limit.value))

function when (at: number) {
  const minutes = Math.floor((now.value - at) / 60_000)
  if (minutes < 1) return copy.value.justNow
  if (minutes < 60) return relative.value.format(-minutes, 'minute')
  if (minutes < 1440) return relative.value.format(-Math.floor(minutes / 60), 'hour')
  return relative.value.format(-Math.floor(minutes / 1440), 'day')
}

function detail (item: SidebarNotification) {
  if (item.preview) return item.preview
  const target = item.target
  const source = target.type === 'groupAction'
    ? target.action === 'inbox-lan' ? 'lan' : target.groupId ? 'online' : 'account'
    : target.type
  return 'WorldBase · ' + copy.value.source[source]
}

function actionText (item: SidebarNotification) {
  if (item.kind === 'mention') return copy.value.message
  if (item.kind === 'invite') return copy.value.invite
  if (item.kind === 'partial' || item.kind === 'failed') return copy.value.result
  return copy.value.request
}

const id = 'sidebar-notifications-' + useId()
const interactive = usePageInteraction()
const opened = ref(false)
const bell = ref<HTMLButtonElement>()
const popup = ref<HTMLElement>()
const list = ref<HTMLElement>()
const style = ref<Record<string, string>>({})
const placement = ref<'above' | 'below' | 'right' | 'full'>('below')
const moreBelow = ref(false)
function updateOverflow () {
  const body = list.value
  moreBelow.value = !!body && body.scrollHeight - body.scrollTop > body.clientHeight + 1
}
watch([list, rows, style, lang], updateOverflow, { flush: 'post' })

function position () {
  if (!bell.value) return
  const box = bell.value.getBoundingClientRect()
  const width = Math.min(300, window.innerWidth - 16)
  const center = box.left + box.width / 2
  const middle = (box.top + box.bottom) / 2
  const sideHeight = Math.min(495, Math.min(middle, window.innerHeight - middle) * 2 - 16)
  if (props.collapsed && sideHeight > 180 && box.right + width + 18 <= window.innerWidth) {
    placement.value = 'right'
    style.value = {
      left: box.right + 10 + 'px', top: middle + 'px', width: width + 'px', maxHeight: sideHeight + 'px'
    }
    return
  }
  const left = Math.max(8, Math.min(center - width * .35, window.innerWidth - width - 8))
  const below = window.innerHeight - box.bottom - 18
  const above = box.top - 18
  const full = Math.max(below, above) < 183
  const up = above > below
  placement.value = full ? 'full' : up ? 'above' : 'below'
  style.value = {
    left: left + 'px', width: width + 'px',
    maxHeight: Math.min(495, full ? window.innerHeight - 16 : Math.max(above, below)) + 'px',
    '--pointer-x': Math.max(14, Math.min(width - 14, center - left)) + 'px',
    ...(full ? { top: '8px' } : up ? { bottom: window.innerHeight - box.top + 10 + 'px' } : { top: box.bottom + 10 + 'px' })
  }
}

function choose (value: ActivityFilter) {
  tab.value = value
  limit.value = pageSize
  void nextTick(() => {
    if (list.value) list.value.scrollTop = 0
    updateOverflow()
    popup.value?.querySelector<HTMLElement>('[aria-selected="true"]')?.focus({ preventScroll: true })
  })
}
async function showMore () {
  const previousTab = tab.value
  const start = limit.value
  limit.value += pageSize
  await nextTick()
  // The trailing button moves or disappears as the next page is inserted.
  // Keep keyboard focus on the first new row instead of skipping that page.
  if (opened.value && previousTab === tab.value) {
    list.value?.querySelectorAll<HTMLElement>('[data-notification-kind]')[start]?.focus()
  }
}
function open () {
  if (!interactive.value || opened.value) return
  now.value = Date.now()
  if (lists.value.expires <= now.value) expiryClock.value = now.value
  position()
  opened.value = true
  choose(tabs.find(t => lists.value[t].length) ?? 'attention')
}
function close (restore = false) {
  opened.value = false
  if (restore) bell.value?.focus({ preventScroll: true })
}
function toggle () {
  if (opened.value) close(true)
  else open()
}
defineExpose({ open, close, toggle })

function outside (event: Event) {
  const target = event.target as Node
  if (!bell.value?.contains(target) && !popup.value?.contains(target)) close()
}
function escape (event: KeyboardEvent) {
  if (!opened.value || event.key !== 'Escape' || event.isComposing) return
  event.preventDefault()
  event.stopPropagation()
  close(true)
}
function navigate (event: KeyboardEvent) {
  if (event.altKey || event.metaKey || event.ctrlKey || event.isComposing) return
  const target = event.target as HTMLElement
  const key = event.key
  if (target.matches('[role="tab"]') && ['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(key)) {
    const index = tabs.indexOf(tab.value)
    const offset = key === 'ArrowLeft' ? -1 : 1
    choose(key === 'Home' ? tabs[0] : key === 'End' ? tabs[tabs.length - 1] : tabs[(index + offset + tabs.length) % tabs.length])
  } else if ((key === 'ArrowUp' || key === 'ArrowDown') && target.matches('[role="tab"],[data-notification-kind],.notification-more')) {
    const elements = Array.from(list.value?.querySelectorAll<HTMLElement>('button') || [])
    const current = elements.indexOf(target)
    if (key === 'ArrowUp' && current === 0) choose(tab.value)
    else elements[current < 0 && key === 'ArrowUp' ? elements.length - 1 : current + (key === 'ArrowDown' ? 1 : -1)]?.focus()
  } else return
  event.preventDefault()
  event.stopPropagation()
}
watch(interactive, active => { if (!active) close() })
watch(() => props.collapsed, () => { if (opened.value) close() })
watch(opened, (visible, _, cleanup) => {
  if (!visible) return
  window.addEventListener('resize', position)
  window.addEventListener('keydown', escape, true)
  document.addEventListener('pointerdown', outside, true)
  document.addEventListener('focusin', outside, true)
  const timer = setInterval(() => { now.value = Date.now() }, 60_000)
  cleanup(() => {
    clearInterval(timer)
    window.removeEventListener('resize', position)
    window.removeEventListener('keydown', escape, true)
    document.removeEventListener('pointerdown', outside, true)
    document.removeEventListener('focusin', outside, true)
  })
})

function visit (item: SidebarNotification) {
  // A queued click may outlive its account, request or displayed message.
  if (lists.value.expires <= Date.now()) expiryClock.value = Date.now()
  if (!lists.value[tab.value].includes(item)) return
  close()
  // Even two visits to the same item have distinct lifetimes. A delayed
  // cancellation from the first visit cannot consume the second locator.
  requestNotificationFocus(item.focus && { ...item.focus })
  const target = item.target
  switch (target.type) {
    case 'conversation': emit('selectConversation', target.id); break
    case 'agent': emit('openAgent', target.id); break
    case 'group': emit('openGroup', target.id, target.revealMembers); break
    case 'goal': emit('openLongTermGoal', target.id); break
    case 'groupAction': emit('groupAction', target.action, target.groupId, target.itemId); break
  }
}
function filter () {
  close(true)
  emit('filter', selected.value ? null : tab.value)
}
function settings () {
  close()
  emit('openSettings')
}
</script>

<template>
  <UiButton variant="ghost" size="icon-sm" as-child>
    <button
      ref="bell" type="button" class="sidebar-bell" :class="{ 'is-collapsed': collapsed }"
      :aria-label="summary" :title="summary" aria-haspopup="dialog" :aria-expanded="opened"
      :aria-controls="opened ? id : undefined" @click="toggle"
    >
      <Bell class="size-[18px]" aria-hidden="true" />
      <span v-if="badge" class="sidebar-bell-badge" aria-hidden="true">{{ badge > 99 ? '99+' : badge }}</span>
    </button>
  </UiButton>
  <UiPageTeleport>
    <section
      v-if="opened" :id="id" ref="popup" class="sidebar-notifications"
      :style="style" :data-placement="placement" role="dialog" :aria-label="copy.title" @keydown="navigate"
    >
      <header>
        <h2>{{ copy.title }}</h2>
        <UiButton v-if="selected || lists.filterable[tab]" variant="ghost" size="icon-sm" type="button" class="notification-filter"
          :aria-pressed="selected" :title="filterLabel" :aria-label="filterLabel" @click="filter">
          <ListFilter :size="16" aria-hidden="true" />
        </UiButton>
        <UiButton type="button" variant="ghost" size="icon-sm" class="notification-settings" :title="copy.settings" :aria-label="copy.settings" @click="settings">
          <Settings class="size-[17px]" aria-hidden="true" />
        </UiButton>
        <UiButton v-if="placement === 'full'" type="button" variant="ghost" size="icon-sm" :aria-label="$t('common.close')" @click="close(true)">
          <X :size="16" aria-hidden="true" />
        </UiButton>
      </header>
      <div class="notification-tabs" role="tablist" :aria-label="copy.title">
        <UiButton v-for="t in tabs" :id="id + '-' + t" :key="t" variant="ghost" size="inline" type="button" role="tab"
          :data-notification-tab="t" :aria-selected="t === tab" :aria-controls="id + '-list'"
          :tabindex="t === tab ? 0 : -1" @click="choose(t)">
          <span>{{ copy.tabs[t] }}</span>
          <span class="notification-count">{{ lists[t].length }}</span>
        </UiButton>
      </div>
      <div :id="id + '-list'" ref="list" class="notification-list" :class="{ 'has-more': moreBelow }"
        role="tabpanel" :aria-labelledby="id + '-' + tab" @scroll.passive="updateOverflow">
        <UiButton v-for="item in rows" :key="item.key" variant="ghost" size="row" type="button" class="notification-item"
          :data-notification-kind="item.kind" @click="visit(item)">
          <span class="notification-meta">
            <AtSign v-if="item.kind === 'mention'" class="size-3.5" aria-hidden="true" />
            <CircleAlert v-else-if="item.kind === 'failed' || item.kind === 'partial'" class="size-3.5" aria-hidden="true" />
            <span v-else class="notification-dot" aria-hidden="true" />
            {{ copy.kinds[item.kind] }}{{ item.count && item.count > 1 ? ' · ' + item.count : '' }}
            <time v-if="item.at" :datetime="new Date(item.at).toISOString()">{{ when(item.at) }}</time>
          </span>
          <strong>{{ item.title || (item.kind === 'control' ? copy.control : copy.kinds[item.kind]) }}</strong>
          <span class="notification-detail">{{ detail(item) }}</span>
          <span v-if="tab === 'attention'" class="notification-action">
            {{ actionText(item) }}<ArrowRight v-if="item.kind === 'mention'" class="size-3.5" aria-hidden="true" />
          </span>
        </UiButton>
        <UiButton v-if="lists[tab].length > limit" type="button" variant="ghost" size="sm" class="notification-more" @click="showMore">{{ copy.more }}</UiButton>
        <p v-if="!rows.length" class="notification-empty"><CheckCheck :size="22" aria-hidden="true" />{{ copy.empty[tab] }}</p>
      </div>
    </section>
  </UiPageTeleport>
</template>

<style scoped>
@reference '../../../../tailwind.css';

.sidebar-bell, .sidebar-notifications button {
  @apply inline-flex items-center justify-center border-0 p-0 bg-transparent text-inherit;
  font: inherit;
  -webkit-app-region: no-drag;
}
.sidebar-bell, .sidebar-notifications header button {
  position: relative;
  flex: 0 0 auto;
  width: 30px;
  height: 30px;
  border-radius: var(--ui-radius-control);
  color: var(--app-text);
}
.sidebar-bell:hover, .sidebar-bell[aria-expanded="true"], .sidebar-notifications header button:hover {
  background: var(--ui-hover);
}
.sidebar-bell:focus-visible, .sidebar-notifications button:focus-visible {
  outline: 2px solid var(--ui-accent-ink);
  outline-offset: -2px;
}
.sidebar-bell-badge {
  position: absolute;
  top: -3px;
  right: -3px;
  min-width: 16px;
  height: 16px;
  padding: 0 4px;
  color: white;
  background: #e64038;
  border-radius: 99px;
  corner-shape: round;
  box-shadow: 0 0 0 1.5px var(--app-chat-list-surface);
  font: 650 10px/16px var(--font-ui);
  font-variant-numeric: tabular-nums;
  pointer-events: none;
}
.sidebar-notifications {
  position: fixed;
  z-index: 120;
  display: flex;
  flex-direction: column;
  background: var(--ui-floating);
  color: var(--ui-ink);
  border: 1px solid var(--ui-stroke);
  border-radius: 13px;
  box-shadow: var(--ui-shadow-floating), 0 2px 8px rgb(0 0 0 / .05);
  padding: 10px 0 6px;
  font: 13px/1.5 var(--font-ui);
  -webkit-app-region: no-drag;
}
.sidebar-notifications:not([data-placement="full"])::before {
  content: '';
  position: absolute;
  left: var(--pointer-x);
  width: 13px;
  height: 13px;
  top: -7px;
  transform: translateX(-50%) rotate(45deg);
  border: 1px solid var(--ui-stroke);
  border-width: 1px 0 0 1px;
  border-top-left-radius: 3px;
  background: var(--ui-floating);
  pointer-events: none;
}
.sidebar-notifications[data-placement="above"]::before {
  top: auto;
  bottom: -7px;
  transform: translateX(-50%) rotate(225deg);
}
.sidebar-notifications[data-placement="right"] { transform: translateY(-50%); }
.sidebar-notifications[data-placement="right"]::before {
  left: -7px;
  top: 50%;
  transform: translateY(-50%) rotate(-45deg);
}
.sidebar-notifications header {
  display: flex;
  align-items: center;
  padding: 0 10px 4px 17px;
}
.sidebar-notifications h2 {
  margin-right: auto;
  font-size: 16px;
  font-weight: 650;
  letter-spacing: -.02em;
}
.sidebar-notifications header button { color: var(--ui-muted); }
.sidebar-notifications header [aria-pressed="true"] {
  color: var(--ui-accent-ink);
  background: var(--app-accent-soft);
}
.notification-tabs {
  display: flex;
  justify-content: space-between;
  border-bottom: 1px solid var(--ui-stroke);
  margin: 0 15px;
}
.notification-tabs button {
  position: relative;
  height: 36px;
  min-width: 0;
  padding: 0 4px;
  gap: 4px;
  color: var(--ui-muted);
  font-weight: 550;
  border-radius: 6px;
  white-space: nowrap;
}
.notification-tabs button span:first-child {
  overflow: hidden;
  text-overflow: ellipsis;
}
.notification-tabs button:hover, .notification-tabs button[aria-selected="true"] { color: var(--ui-accent-ink); }
.notification-tabs button[aria-selected="true"]::after {
  content: '';
  position: absolute;
  bottom: -1px;
  left: 0;
  right: 0;
  height: 2px;
  background: var(--ui-primary);
  border-radius: 3px;
}
.notification-count, .notification-meta time { font-variant-numeric: tabular-nums; }
.notification-list {
  @apply min-h-0 overscroll-contain overflow-auto;
  scrollbar-width: thin;
  padding: 4px 6px 0;
}
.notification-list.has-more {
  mask-image: linear-gradient(black calc(100% - 24px), transparent);
}
.notification-list .notification-item {
  display: flex;
  flex-direction: column;
  align-items: flex-start;
  position: relative;
  width: 100%;
  gap: 3px;
  padding: 12px 11px;
  text-align: left;
  border-radius: 9px;
}
.notification-item:hover, .notification-item:focus-visible { background: var(--ui-hover); }
.notification-item + .notification-item::before {
  content: '';
  position: absolute;
  inset: 0 11px auto;
  border-top: 1px solid var(--ui-stroke);
}
.notification-item:hover::before, .notification-item:hover + .notification-item::before { visibility: hidden; }
.notification-meta {
  display: flex;
  width: 100%;
  align-items: center;
  gap: 6px;
  font-size: 12px;
  font-weight: 550;
  color: var(--app-warning);
}
.notification-dot {
  width: 8px;
  height: 8px;
  border-radius: 50%;
  corner-shape: round;
  background: currentColor;
}
.notification-meta time { margin-left: auto; font-weight: 400; color: var(--ui-muted); }
[data-notification-kind="failed"] .notification-meta, [data-notification-kind="partial"] .notification-meta { color: var(--app-danger); }
[data-notification-kind="unread"] .notification-meta { color: var(--app-success); }
[data-notification-kind="mention"] .notification-meta, [data-notification-kind="running"] .notification-meta,
[data-notification-kind="reviewing"] .notification-meta { color: var(--ui-accent-ink); }
.notification-item strong, .notification-detail {
  display: -webkit-box;
  max-width: 100%;
  -webkit-box-orient: vertical;
  -webkit-line-clamp: 2;
  overflow: hidden;
  overflow-wrap: anywhere;
}
.notification-item strong { font-size: 14px; font-weight: 600; }
.notification-detail { color: var(--ui-muted); font-size: 12px; }
.notification-action {
  margin-top: 5px;
  display: inline-flex;
  align-items: center;
  gap: 5px;
  padding: 4px 12px;
  border-radius: 7px;
  background: var(--app-accent-soft);
  color: var(--ui-accent-ink);
  font-weight: 550;
  font-size: 12px;
}
[data-notification-kind="mention"] .notification-action { padding-inline: 0; background: transparent; }
.notification-empty {
  @apply flex flex-col items-center gap-2;
  padding: 30px 0;
  color: var(--ui-muted);
}
.notification-list .notification-more { width: 100%; padding: 9px; color: var(--ui-accent-ink); }
@media (max-height: 360px) {
  .sidebar-notifications { padding-block: 4px; }
  .sidebar-notifications header { padding-bottom: 0; }
  .notification-tabs button { height: 30px; }
  .notification-list .notification-item { padding-block: 8px; }
  .notification-empty { padding-block: 12px; }
}
</style>
