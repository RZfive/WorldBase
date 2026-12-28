<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, onMounted, ref, useId, watch } from 'vue'
import { useI18n } from 'vue-i18n'
import { CornerDownLeft, Globe, Search } from '@lucide/vue'
import { Popover, PopoverAnchor, PopoverContent } from '../../ui/popover'
import UiButton from '../../ui/button/Button.vue'
import UiInput from '../../ui/input/Input.vue'
import SidebarIcon from './SidebarIcon.vue'
import { isMacPlatform } from './online-group-discovery'
import { lastVisits, quickRows, shortcuts, type SidebarSources, type SidebarTarget } from './sidebar-views'
import { useSidebarAccountGroups } from './sidebar-groups'

const props = defineProps<SidebarSources & {
  compact?: boolean
  showOnlineGroups?: boolean
  labels?: () => Map<string, string>
}>()
const emit = defineEmits<{
  choose: [target: SidebarTarget]
  filter: [query: string]
}>()
const { t } = useI18n()
const { items: online } = useSidebarAccountGroups()
const id = useId()
const trigger = ref<HTMLButtonElement>()
const field = ref<HTMLInputElement>()
const results = ref<HTMLElement>()
const open = ref(false)
const query = ref('')
const current = ref(0)
const visits = ref<string[]>([])
const shortcut = isMacPlatform(navigator.platform) ? '⌘K' : 'Ctrl+K'
const glyphs = { chat: 'bubble', agent: 'robot', group: 'people', bot: 'target', online: 'people' } as const
let restore: HTMLElement | undefined
let suppressFocus = false
const targets = computed<SidebarTarget[]>(() => open.value ? [
  ...shortcuts(props, props.showOnlineGroups === false ? [] : online.value),
  ...props.conversationItems.map(item => ({ kind: 'chat' as const, item, key: 'chat:' + item.id }))
] : [])
const searchLabels = computed(() => open.value ? props.labels?.() : undefined)
const matches = computed(() => quickRows(targets.value, visits.value, query.value, query.value ? searchLabels.value : undefined))
const limit = ref(40)
const rows = computed(() => matches.value.slice(0, limit.value))
// A fresh or upgraded profile only has edit dates. Don't call those entries
// visits until the user has actually opened them here.
const visitedCount = computed(() => {
  if (query.value.trim()) return 0
  const firstUnvisited = rows.value.findIndex(row => !visits.value.includes(row.key))
  return firstUnvisited < 0 ? rows.value.length : firstUnvisited
})
const activeId = computed(() => rows.value.length ? id + '-' + current.value : undefined)
watch(query, () => {
  current.value = 0
  limit.value = 40
  if (results.value) results.value.scrollTop = 0
})
watch(rows, value => { current.value = Math.max(0, Math.min(current.value, value.length - 1)) })

function show (previous?: HTMLElement) {
  if (suppressFocus) return
  if (!open.value) {
    restore = previous || trigger.value
    visits.value = lastVisits()
    query.value = ''
    current.value = 0
    open.value = true
  }
  void nextTick(() => field.value?.select())
}
function dismiss () {
  open.value = false
  restore = undefined
}
function returnFocus (event: Event) {
  event.preventDefault()
  if (open.value || !restore?.isConnected) return
  suppressFocus = true
  restore.focus({ preventScroll: true })
  suppressFocus = false
  restore = undefined
}
function choose (target: SidebarTarget) {
  dismiss()
  emit('choose', target)
}
function inList () {
  dismiss()
  emit('filter', query.value.trim())
}
function expand () {
  limit.value = Math.min(limit.value + 40, matches.value.length)
}
function navigate (event: KeyboardEvent) {
  if (event.isComposing || event.keyCode === 229 || event.altKey || event.metaKey || event.ctrlKey) return
  if (event.key === 'Escape') {
    event.preventDefault()
    event.stopPropagation()
    open.value = false
    return
  }
  const count = matches.value.length
  if (!count || !['ArrowDown', 'ArrowUp', 'Enter'].includes(event.key)) return
  event.preventDefault()
  event.stopPropagation()
  if (event.key === 'Enter') {
    const target = rows.value[current.value]
    if (target) choose(target)
    return
  }
  const delta = event.key === 'ArrowUp' ? -1 : 1
  const next = (current.value + delta + count) % count
  if (next >= limit.value) limit.value = Math.min(count, next + 40)
  current.value = next
  void nextTick(() => document.getElementById(id + '-' + next)?.scrollIntoView({ block: 'nearest' }))
}

function onShortcut (event: KeyboardEvent) {
  if (event.defaultPrevented || event.isComposing || event.shiftKey || event.altKey ||
      !(event.ctrlKey || event.metaKey) || event.key.toLowerCase() !== 'k') return
  const button = trigger.value
  if (!button || button.closest('[inert]') || !button.checkVisibility({ visibilityProperty: true }) ||
      document.querySelector('[aria-modal="true"], [role="alertdialog"]')) return
  event.preventDefault()
  show(document.activeElement instanceof HTMLElement ? document.activeElement : undefined)
}
onMounted(() => window.addEventListener('keydown', onShortcut))
onBeforeUnmount(() => window.removeEventListener('keydown', onShortcut))
defineExpose({ show, dismiss })
</script>

<template>
  <Popover v-model:open="open">
    <PopoverAnchor as-child>
      <UiButton as-child variant="ghost" size="inline">
        <button ref="trigger" type="button" :class="compact ? 'capsule-search' : 'conv-search-shell'"
          :title="t('chatUi.sidebar.quick') + ' · ' + shortcut" :aria-label="t('chatUi.sidebar.quick')"
          aria-keyshortcuts="Meta+K Control+K" aria-haspopup="dialog" :aria-expanded="open"
          @focus="!compact && show()" @click="show()">
          <Search :size="16" aria-hidden="true" />
          <template v-if="!compact"><span>{{ t('chatUi.sidebar.quick') }}</span><kbd>{{ shortcut }}</kbd></template>
        </button>
      </UiButton>
    </PopoverAnchor>
    <PopoverContent class="sidebar-switcher" :side="compact ? 'right' : 'bottom'" align="start"
      :side-offset="compact ? 8 : -39" :align-offset="compact ? -8 : -7" :collision-padding="8"
      :aria-label="t('chatUi.sidebar.quick')" @interact-outside="restore = undefined"
      @open-auto-focus.prevent="field?.focus()" @close-auto-focus="returnFocus"
      @escape-key-down="(e: KeyboardEvent) => { if (e.isComposing || e.keyCode === 229) e.preventDefault() }">
      <div class="switch-search">
        <Search :size="16" aria-hidden="true" />
        <UiInput as-child><input ref="field" v-model="query" role="combobox" autocomplete="off" spellcheck="false" aria-expanded="true"
          :placeholder="t('chatUi.sidebar.search')" :aria-label="t('chatUi.sidebar.search')" :aria-controls="id"
          aria-autocomplete="list" :aria-activedescendant="activeId" @keydown="navigate"></UiInput>
        <UiButton size="inline" variant="ghost" type="button" :aria-label="t('chatUi.sidebar.back')" @click="open = false"><kbd>Esc</kbd></UiButton>
      </div>
      <div :id="id" ref="results" class="switch-results" role="listbox" :aria-label="t('chatUi.sidebar.found')">
        <p v-if="!rows.length" role="status">{{ query.trim() ? t('chatUi.sidebar.none') : t('chatUi.sidebar.noVisits') }}</p>
        <template v-for="(row, index) of rows" :key="row.key">
          <h4 v-if="query.trim() && index === 0">{{ t('chatUi.sidebar.found') }}</h4>
          <h4 v-else-if="!query.trim() && index === visitedCount">{{ t('chatUi.sidebar.recent') }}</h4>
          <h4 v-else-if="index === 0">{{ t('chatUi.sidebar.last') }}</h4>
          <h4 v-else-if="index === 1 && visitedCount > 1">{{ t('chatUi.sidebar.visits') }}</h4>
          <UiButton size="row" variant="ghost" :id="id + '-' + index" type="button" role="option" :aria-selected="index === current"
            :data-target="row.key" :title="row.item.title" tabindex="-1" @mousemove="current = index"
            @mousedown.prevent @click="choose(row)">
            <Globe v-if="row.kind === 'online'" :size="16" />
            <SidebarIcon v-else :name="glyphs[row.kind]" :size="17" />
            <strong>{{ row.item.title }}</strong>
            <span>{{ t('chatUi.sidebar.' + row.kind) }}</span>
            <CornerDownLeft v-if="index === current" :size="16" />
          </UiButton>
        </template>
      </div>
      <div v-if="query.trim()" class="switch-actions">
        <UiButton v-if="matches.length > rows.length" variant="ghost" size="xs" @click="expand">{{ t('chatUi.sidebar.more') }}</UiButton>
        <UiButton variant="ghost" size="xs" @click="inList">{{ t('chatUi.sidebar.listSearch') }}</UiButton>
      </div>
      <footer aria-hidden="true">
        <span><kbd>↑</kbd><kbd>↓</kbd> {{ t('chatUi.sidebar.choose') }}</span>
        <span><kbd>↵</kbd> {{ t('chatUi.sidebar.open') }}</span>
        <span><kbd>Esc</kbd> {{ t('chatUi.sidebar.back') }}</span>
      </footer>
    </PopoverContent>
  </Popover>
</template>

<style scoped>
@reference '../../../../tailwind.css';
button.conv-search-shell,button.capsule-search,.switch-search {
  -webkit-app-region:no-drag; display:flex; align-items:center; gap:8px; min-width:0; width:100%;
  height:33px; padding:0 9px; border-radius:var(--ui-radius-control);
  background:color-mix(in srgb, var(--ui-muted) 9%,transparent); color:var(--ui-muted); border:none; box-shadow:none;
  font-size:13px; font-weight:500; cursor:text;
}
button.conv-search-shell:hover,button.capsule-search:hover { color:var(--ui-ink); background:var(--ui-field-hover); }
.conv-search-shell span { flex:1; text-align:left; overflow:hidden; text-overflow:ellipsis; white-space:nowrap; }
button.capsule-search { width:30px; height:30px; justify-content:center; padding:0; cursor:pointer; }
kbd { font:inherit; font-size:11px; padding:1px 4px; border:1px solid var(--app-border); border-radius:5px; background:var(--ui-surface); }
:global(.sidebar-switcher[data-slot="popover-content"]) {
  -webkit-app-region:no-drag; display:flex; flex-direction:column; width:min(340px, calc(100vw - 16px));
  max-height:min(480px, var(--reka-popover-content-available-height)); padding:7px; font-size:13px;
  background:var(--ui-surface); color:var(--ui-ink); border:1px solid var(--app-border); border-radius:var(--ui-radius-panel);
  box-shadow:0 10px 36px rgb(16 23 52 / .14), 0 1px 5px rgb(16 23 52 / .08);
}
/* The popup covers the view tabs. Release them on selection so the next
   click never lands on a disappearing search result. */
:global(.sidebar-switcher[data-state="closed"]) { animation:none; pointer-events:none; }
.switch-search { flex-shrink:0; height:34px; outline:1.5px solid var(--app-accent); background:var(--ui-field); color:var(--ui-ink); }
.switch-search input[data-slot="input"] { height:29px; box-shadow:none; width:0; min-width:0; flex:1; font-size:13px; outline:none; border:none; background:none; padding:0; }
.switch-search input::placeholder { color:var(--ui-muted); }
.switch-search button { cursor:pointer; }
.switch-results { min-height:0; overflow:auto; overscroll-behavior:contain; }
.switch-results p { margin:22px 8px; color:var(--ui-muted); text-align:center; }
.switch-results h4 { color:var(--ui-muted); font-size:12px; font-weight:600; margin:12px 8px 4px; }
.switch-results button { @apply w-full flex items-center justify-start text-ui-ink; gap:9px; height:35px; text-align:left; cursor:pointer; padding:0 10px; border-radius:var(--ui-radius-control); }
.switch-results button[aria-selected=true] { color:var(--ui-ink); background:color-mix(in srgb,var(--app-accent) 11%, transparent); }
.switch-results strong { font-weight:550; white-space:nowrap; text-overflow:ellipsis; overflow:hidden; flex:1; }
.switch-results button span { font-size:12px; color:var(--ui-muted); }
.switch-actions { display:flex; justify-content:flex-end; margin-top:5px; }
footer { display:flex; align-items:center; justify-content:space-between; margin:9px 3px 0; border-top:1px solid var(--app-border); font-size:12px; padding:9px 6px 4px; color:var(--ui-muted); }
footer kbd + kbd { margin-left:2px; }
</style>
