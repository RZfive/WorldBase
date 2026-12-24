<script setup lang="ts">
import { computed, onMounted, onUnmounted, reactive, ref, shallowRef, watch } from 'vue'
import { useI18n } from 'vue-i18n'
import UiButton from '../ui/button/Button.vue'
import UiIcon from '../ui/icon/UiIcon.vue'
import UiInput from '../ui/input/Input.vue'
import UiNativeSelect from '../ui/native-select/NativeSelect.vue'
import UiTabs from '../ui/tabs/Tabs.vue'
import UiTabsList from '../ui/tabs/TabsList.vue'
import UiTabsTrigger from '../ui/tabs/TabsTrigger.vue'
import UiTabsContent from '../ui/tabs/TabsContent.vue'
import { renderMarkdown } from '../chat/markdown'
import { hasAdditionalMemoryDetails, memoryState, memoryTypes, memoryScopes } from '../../utils/memory-card-content.js'
import MemoryEditorDialog from './MemoryEditorDialog.vue'
import MemoryModelSettings from './MemoryModelSettings.vue'

defineEmits<{ navigate: [id: 'agent-workspace' | 'providers'] }>()
const { t, locale } = useI18n()
const tab = ref('entries')
const modelSettings = ref<InstanceType<typeof MemoryModelSettings>>()
const compacting = ref(false)
const catalog = shallowRef<MemoryEntry[]>([])
const editor = shallowRef<MemoryEntry | null | undefined>()
const loading = ref(false)
const loadError = ref('')
const saving = ref(false)
const feedback = ref('')
const failed = ref(false)
let noticeTimer: ReturnType<typeof setTimeout> | undefined
watch([tab, locale], () => { feedback.value = '' })
onUnmounted(() => { if (noticeTimer) clearTimeout(noticeTimer) })
const busy = computed(() => compacting.value || saving.value)
const query = ref('')
const showFilters = ref(false)
const defaults = { type: '', scope: '', scopeId: '', origin: '', sort: 'pinned' }
const filters = reactive({ ...defaults })
const active = ref('all')
const hasFilters = computed(() => !!(filters.type || filters.scope || filters.origin || filters.scopeId))
const filtered = computed(() => !!query.value.trim() || active.value !== 'all' || hasFilters.value)
const details = reactive(new Set<string>())
const scroller = ref<HTMLElement>()
const names = reactive(new Map<string, string>())
const typeIcons = { knowledge: 'book', user_trait: 'person', agent_skill: 'sparkles', step: 'clipboard' }

// The catalog RPC has a limit but no offset. Keep the initial IPC payload bounded,
// using one lookahead row so partial counts are never presented as library totals.
const FETCH_SIZE = 500
const RPC_MAX = 50_000
const PAGE_SIZE = 24
const limit = ref(FETCH_SIZE)
const shown = ref(PAGE_SIZE)
const partial = ref(false)
let sequence = 0
const now = ref(Date.now())
async function loadMemory (size = limit.value) {
  if (!window.electronAPI?.listMemory) return
  const request = ++sequence
  loading.value = true
  try {
    const result = await window.electronAPI.listMemory({ limit: Math.min(size + 1, RPC_MAX) })
    if (sequence !== request) return
    limit.value = size
    partial.value = result.length > size || result.length === RPC_MAX
    catalog.value = result.slice(0, size)
    now.value = Date.now()
    loadError.value = ''
  } catch (error) {
    if (request === sequence) loadError.value = t('settings.memory.loadFailed', { message: (error as Error).message })
  } finally {
    if (request === sequence) loading.value = false
  }
}
async function loadNames () {
  // Keep only display names. These optional lookups must never block the list.
  const api = window.electronAPI
  if (!api) return
  await Promise.allSettled([
    api.listAgents?.().then(items => items.forEach(item => names.set('agent/' + item.id, item.name))),
    api.listAgentGroups?.().then(items => items.forEach(item => names.set('group/' + item.id, item.name))),
    api.listProjects?.().then(items => items.forEach(item => {
      if (typeof item.id === 'string' && typeof item.name === 'string') names.set('project/' + item.id, item.name)
    }))
  ])
}
function scopeLabel (entry: MemoryEntry) {
  const key = 'settings.memory.scopes.' + entry.scopeType
  if (entry.scopeType === 'user' && entry.scopeId === 'local-user') return t('settings.memory.localUser')
  return t(key) + ' · ' + (names.get(entry.scopeType + '/' + entry.scopeId) || entry.scopeId)
}
const scopeOptions = computed(() => {
  const options = new Map<string, string>()
  for (const entry of catalog.value) {
    if (entry.scopeType === filters.scope) options.set(entry.scopeId, scopeLabel(entry))
  }
  return options
})
const dateFormat = computed(() => new Intl.DateTimeFormat(locale.value, { dateStyle: 'medium' }))
const dateTimeFormat = computed(() => new Intl.DateTimeFormat(locale.value, { dateStyle: 'medium', timeStyle: 'short' }))
function formatDate (value?: string, full = false) {
  if (!value || !Number.isFinite(Date.parse(value))) return ''
  return (full ? dateTimeFormat : dateFormat).value.format(new Date(value))
}
const rows = computed(() => catalog.value.map(entry => {
  const scope = scopeLabel(entry)
  const type = t('settings.memory.types.' + entry.memoryType)
  const origin = t('settings.memory.origins.' + (entry.origin || 'legacy'))
  return {
    entry, scope, type, origin,
    state: memoryState(entry, now.value),
    updated: Date.parse(entry.updatedAt) || 0,
    used: Date.parse(entry.lastUsedAt || '') || 0,
    text: [entry.title, entry.summary, entry.details, entry.sourceText, ...entry.tags, type,
      scope, entry.scopeId, origin].join('\n').normalize('NFKC').toLowerCase()
  }
}))
const groups = computed(() => [
  { key: 'all', count: rows.value.length },
  { key: 'preferences', count: rows.value.filter(row => row.entry.memoryType === 'user_trait').length },
  { key: 'pinned', count: rows.value.filter(row => row.entry.pinned).length },
  { key: 'inactive', count: rows.value.filter(row => row.state !== 'active').length }
])
const matches = computed(() => {
  const terms = query.value.normalize('NFKC').toLowerCase().trim().split(/\s+/).filter(Boolean)
  const items = rows.value.filter(({ entry, text, state }) =>
    (active.value !== 'preferences' || entry.memoryType === 'user_trait') &&
    (active.value !== 'pinned' || entry.pinned) &&
    (active.value !== 'inactive' || state !== 'active') &&
    (!filters.type || entry.memoryType === filters.type) &&
    (!filters.scope || entry.scopeType === filters.scope) &&
    (!filters.scopeId || entry.scopeId === filters.scopeId) &&
    (!filters.origin || (entry.origin || 'legacy') === filters.origin) &&
    terms.every(term => text.includes(term)))
  return items.sort((a, b) => {
    if (filters.sort === 'used') return b.used - a.used || b.updated - a.updated
    if (filters.sort === 'recent') return b.updated - a.updated
    return Number(a.state !== 'active') - Number(b.state !== 'active') ||
      Number(b.entry.pinned) - Number(a.entry.pinned) || b.updated - a.updated
  })
})
watch([query, active, filters], () => {
  shown.value = PAGE_SIZE
  scroller.value?.scrollTo({ top: 0 })
})
function resetFilters () {
  query.value = ''
  active.value = 'all'
  Object.assign(filters, defaults)
}
function onDetailsToggle (entry: MemoryEntry, event: Event) {
  if ((event.target as HTMLDetailsElement).open) details.add(entry.id)
  else details.delete(entry.id)
}
function notice (message: string, error = false) {
  if (noticeTimer) clearTimeout(noticeTimer)
  feedback.value = message
  failed.value = error
  if (!error) noticeTimer = setTimeout(() => { feedback.value = '' }, 3200)
}
async function mutate (entry: MemoryEntry, remove = false) {
  if (busy.value || !window.electronAPI) return
  if (remove && !window.confirm(t('settings.memory.deleteConfirm', { title: entry.title, scope: scopeLabel(entry) }))) return
  saving.value = true
  try {
    const changed = remove ? await window.electronAPI.deleteMemory(entry.id) : await window.electronAPI.pinMemory(entry.id, !entry.pinned)
    if (remove) details.delete(entry.id)
    if (!changed) notice(t('settings.memory.stale'), true)
    else notice(t('settings.memory.' + (remove ? 'deleted' : entry.pinned ? 'entryUnpinned' : 'entryPinned')))
    await loadMemory()
  } catch (error) {
    notice(t(remove ? 'settings.memory.deleteFailed' : 'settings.memory.pinFailed', { message: (error as Error).message }), true)
  } finally {
    saving.value = false
  }
}
async function saved () {
  const created = !editor.value
  editor.value = undefined
  if (created) {
    tab.value = 'entries'
    resetFilters()
    filters.sort = 'recent'
    scroller.value?.scrollTo({ top: 0 })
  }
  notice(t('settings.memory.memoryAdded'))
  await loadMemory()
}
function canLeave () { return modelSettings.value?.canLeave() !== false }
defineExpose({ canLeave })
onMounted(() => {
  void loadMemory()
  void loadNames()
})
</script>

<template>
  <UiTabs v-model="tab" class="memory-settings">
    <header class="heading ui-window-drag">
      <h2>{{ t('settings.memory.title') }}</h2>
      <UiButton v-if="tab === 'entries'" type="button" variant="ghost" size="icon-sm" :disabled="loading || busy"
        :title="t('settings.memory.refresh')" :aria-label="t('settings.memory.refresh')" @click="loadMemory()">
        <UiIcon name="refresh" />
      </UiButton>
      <UiButton type="button" size="sm" :disabled="busy" @click="editor = null">
        <UiIcon name="plus" />{{ t('settings.memory.manualAdd') }}
      </UiButton>
    </header>
    <p class="description">{{ t('settings.memory.description') }}</p>
    <div class="navigation">
      <UiTabsList :aria-label="t('settings.memory.title')">
        <UiTabsTrigger value="entries">{{ t('settings.memory.entryTitle') }}</UiTabsTrigger>
        <UiTabsTrigger value="models">{{ t('settings.memory.models') }}</UiTabsTrigger>
      </UiTabsList>
      <UiButton v-if="tab === 'entries' && modelSettings?.summary" type="button" size="xs" variant="ghost"
        class="semantic" :class="{ issue: modelSettings.hasIssue }" @click="tab = 'models'">
        <UiIcon :name="modelSettings.hasIssue ? 'alert' : 'search'" />{{ modelSettings.summary }}<UiIcon name="chevron-right" />
      </UiButton>
    </div>
    <div v-if="feedback" :role="failed ? 'alert' : 'status'" class="notice" :class="{ error: failed }">
      <UiIcon :name="failed ? 'alert' : 'success'" /><span>{{ feedback }}</span>
      <UiButton type="button" variant="ghost" size="icon-xs" :aria-label="t('common.close')" @click="feedback = ''"><UiIcon name="x" /></UiButton>
    </div>
    <UiTabsContent value="entries" class="catalog">
      <div ref="scroller" class="scroll-area">
        <div class="tools">
          <UiInput v-model="query" variant="search" class="search" :placeholder="t('settings.memory.searchPlaceholder')"
            :aria-label="t('settings.memory.searchPlaceholder')">
            <template #trailing>
              <UiButton v-if="query" type="button" variant="ghost" size="icon-xs" :aria-label="t('common.clear')" @click="query = ''"><UiIcon name="x" /></UiButton>
            </template>
          </UiInput>
          <UiButton type="button" :variant="showFilters || hasFilters ? 'secondary' : 'ghost'" size="sm"
            :aria-expanded="showFilters" @click="showFilters = !showFilters">
            <UiIcon name="settings" />{{ t('settings.memory.filter') }}<span v-if="hasFilters" class="active-dot" />
          </UiButton>
          <UiNativeSelect as-child>
            <select v-model="filters.sort" class="sort" :aria-label="t('settings.memory.sort')">
              <option v-for="key in ['pinned', 'recent', 'used']" :key="key" :value="key">{{ t('settings.memory.sorting.' + key) }}</option>
            </select>
          </UiNativeSelect>
        </div>
        <div v-if="showFilters" class="filters">
          <label>{{ t('settings.memory.type') }}
            <UiNativeSelect as-child><select v-model="filters.type">
              <option value="">{{ t('settings.memory.all') }}</option>
              <option v-for="kind in memoryTypes" :key="kind" :value="kind">{{ t('settings.memory.types.' + kind) }}</option>
            </select></UiNativeSelect>
          </label>
          <label>{{ t('settings.memory.origin') }}
            <UiNativeSelect as-child><select v-model="filters.origin">
              <option value="">{{ t('settings.memory.all') }}</option>
              <option v-for="key in ['manual', 'automatic', 'tool', 'legacy']" :key="key" :value="key">{{ t('settings.memory.origins.' + key) }}</option>
            </select></UiNativeSelect>
          </label>
          <label>{{ t('settings.memory.scope') }}
            <UiNativeSelect as-child><select v-model="filters.scope" @change="filters.scopeId = ''">
              <option value="">{{ t('settings.memory.all') }}</option>
              <option v-for="key in memoryScopes" :key="key" :value="key">{{ t('settings.memory.scopes.' + key) }}</option>
            </select></UiNativeSelect>
          </label>
          <label v-if="filters.scope">{{ t('settings.memory.scopeTarget') }}
            <UiNativeSelect as-child><select v-model="filters.scopeId">
              <option value="">{{ t('settings.memory.all') }}</option>
              <option v-for="[id, label] in scopeOptions" :key="id" :value="id">{{ label }}</option>
            </select></UiNativeSelect>
          </label>
        </div>
        <div class="quick" role="group" :aria-label="t('settings.memory.filter')">
          <UiButton v-for="group in groups" :key="group.key" type="button" size="xs" variant="ghost"
            :aria-pressed="active === group.key" @click="active = group.key">
            {{ t('settings.memory.groups.' + group.key) }}<span>{{ group.count }}</span>
          </UiButton>
        </div>
        <div v-if="loadError" role="alert" class="notice error">
          <span>{{ loadError }}</span>
          <UiButton type="button" size="xs" variant="outline" @click="loadMemory()">{{ t('common.retry') }}</UiButton>
        </div>
        <div v-if="partial" class="notice" role="status">
          <span>{{ t('settings.memory.partial', { count: catalog.length }) }}</span>
          <UiButton v-if="limit < RPC_MAX" type="button" variant="outline" size="xs" :disabled="loading" @click="loadMemory(Math.min(limit * 2, RPC_MAX))">
            {{ t('settings.memory.loadMore') }}
          </UiButton>
        </div>
        <div v-if="filtered" class="result" role="status">
          {{ t('settings.memory.matchCount', { count: matches.length }) }}
          <UiButton variant="link" size="xs" type="button" @click="resetFilters">{{ t('settings.memory.reset') }}</UiButton>
        </div>
        <div v-if="loading && !catalog.length" class="empty" role="status">{{ t('common.loading') }}</div>
        <div v-else-if="!matches.length && !loadError" class="empty">
          <UiIcon :name="filtered ? 'search' : 'brain'" />
          <h3>{{ t(filtered ? 'settings.memory.noMatches' : 'settings.memory.empty') }}</h3>
          <p>{{ t(filtered ? 'settings.memory.noMatchesHint' : 'settings.memory.emptyHint') }}</p>
        </div>
        <div v-else class="memory-list" :aria-busy="loading">
          <article v-for="{ entry, type, scope, origin, state } in matches.slice(0, shown)" :key="entry.id" class="memory-card">
            <span class="kind" :class="entry.memoryType"><UiIcon :name="typeIcons[entry.memoryType] || 'book'" /></span>
            <div class="title">
              <h3>{{ entry.title }}</h3>
              <span v-if="state !== 'active'" class="state">{{ t('settings.memory.states.' + state) }}</span>
            </div>
            <div class="actions">
              <UiButton type="button" variant="ghost" size="icon-sm" :disabled="busy || state !== 'active'" :aria-pressed="entry.pinned"
                :title="t(entry.pinned ? 'settings.memory.unpin' : 'settings.memory.pin')"
                :aria-label="t(entry.pinned ? 'settings.memory.unpin' : 'settings.memory.pin') + ' · ' + entry.title" @click="mutate(entry)">
                <UiIcon name="pin" />
              </UiButton>
              <UiButton v-if="state === 'active' || state === 'needs_repair'" type="button" variant="ghost" size="icon-sm" :disabled="busy" :title="t('settings.memory.edit')"
                :aria-label="t('settings.memory.edit') + ' · ' + entry.title" @click="editor = entry"><UiIcon name="pencil" /></UiButton>
              <UiButton type="button" variant="ghost" size="icon-sm" class="delete" :disabled="busy" :title="t('common.delete')"
                :aria-label="t('common.delete') + ' · ' + entry.title" @click="mutate(entry, true)"><UiIcon name="trash" /></UiButton>
            </div>
            <div class="body">
              <p v-if="state === 'needs_repair'" class="repair-hint">{{ t('settings.memory.repairHint') }}</p>
              <p v-if="entry.summary !== entry.title" class="summary">{{ entry.summary }}</p>
              <div class="meta">
                <span>{{ type }}</span><span :title="entry.scopeId">{{ scope }}</span>
                <span>{{ origin }}</span><time v-if="formatDate(entry.updatedAt)" :title="formatDate(entry.updatedAt, true)" :datetime="entry.updatedAt">{{ formatDate(entry.updatedAt) }}</time>
              </div>
              <details v-if="hasAdditionalMemoryDetails(entry)" class="memory-details" @toggle="onDetailsToggle(entry, $event)">
                <summary>{{ t('settings.memory.detailsLabel') }}</summary>
                <div v-if="details.has(entry.id)" class="markdown-body memory-details-body" tabindex="0" v-html="renderMarkdown(entry.details || '')"></div>
              </details>
              <details class="memory-source">
                <summary>{{ t('settings.memory.sourceInfo') }}</summary>
                <div class="provenance">
                  <strong v-if="entry.sourceText?.trim()">{{ t('settings.memory.sourceText') }}</strong>
                  <pre v-if="entry.sourceText?.trim()" tabindex="0">{{ entry.sourceText }}</pre>
                  <p v-else class="memory-source-missing">{{ t('settings.memory.sourceUnavailable') }}</p>
                  <dl>
                    <template v-if="entry.sourceConversationId"><dt>{{ t('settings.memory.sourceConversation') }}</dt><dd>{{ entry.sourceConversationId }}</dd></template>
                    <dt>{{ t('settings.memory.scopeId') }}</dt><dd>{{ entry.scopeId }}</dd>
                    <template v-if="entry.evidenceCount != null"><dt>{{ t('settings.memory.evidence') }}</dt><dd>{{ entry.evidenceCount }}</dd></template>
                    <template v-if="formatDate(entry.lastConfirmedAt)"><dt>{{ t('settings.memory.confirmed') }}</dt><dd>{{ formatDate(entry.lastConfirmedAt, true) }}</dd></template>
                    <dt>{{ t('settings.memory.used') }}</dt><dd>{{ formatDate(entry.lastUsedAt, true) || t('settings.memory.unrecorded') }}</dd>
                    <template v-if="formatDate(entry.expiresAt)"><dt>{{ t('settings.memory.expires') }}</dt><dd>{{ formatDate(entry.expiresAt, true) }}</dd></template>
                    <template v-if="entry.tags.length"><dt>{{ t('settings.memory.tags') }}</dt><dd>{{ entry.tags.join(' · ') }}</dd></template>
                  </dl>
                </div>
              </details>
            </div>
          </article>
        </div>
        <UiButton v-if="matches.length > shown" type="button" size="sm" variant="ghost" class="more" @click="shown += PAGE_SIZE">
          {{ t('settings.memory.more', { count: matches.length - shown }) }}
        </UiButton>
      </div>
    </UiTabsContent>
    <UiTabsContent force-mount value="models" class="catalog">
      <MemoryModelSettings ref="modelSettings" :visible="tab === 'models'" :busy="saving || editor !== undefined"
        :eligible="partial || catalog.some(entry => entry.scopeType !== 'user')"
        @busy="compacting = $event" @refresh="loadMemory()" @navigate="$emit('navigate', $event)" />
    </UiTabsContent>
    <MemoryEditorDialog v-if="editor !== undefined" :entry="editor" :names="names" :compacting="compacting"
      @close="editor = undefined" @saved="saved" />
  </UiTabs>
</template>

<style scoped>
@reference '../../../tailwind.css';
.memory-settings {
  @apply text-ui-body text-ui-ink;
  container: memories / inline-size;
  height: 100%; min-width: 0; max-width: 1028px;
  padding: 20px 24px 0; gap: 12px;
}
.heading, .navigation, .tools, .quick, .result, .title, .actions, .meta, .notice {
  display: flex; align-items: center; gap: 8px; min-width: 0;
}
h2, h3, p, dl, dd { margin: 0; }
h2 { @apply text-ui-title font-semibold; flex: 1; }
h3 { @apply text-ui-section font-semibold; }
.description, .meta, .result, .notice, .provenance, summary, .filters, .empty p { @apply text-ui-caption text-ui-muted; }
.description { margin-top: -7px; }
.navigation { justify-content: space-between; flex-wrap: wrap; }
.catalog { flex: 1; min-height: 0; overflow: auto; }
.catalog[data-state=inactive] { display: none; }
.repair-hint { font-size: 12px; margin: 2px 0 6px; line-height: 1.6; }
.scroll-area { height: 100%; overflow: auto; padding: 0 4px 24px 0; }
.tools { flex-wrap: wrap; padding: 3px 0; }
.tools .search { flex: 1 1 220px; }
.tools :deep(.sort) { width: auto; max-width: 175px; }
.quick { flex-wrap: wrap; gap: 4px; margin: 8px 0 12px; }
.quick span { font-variant-numeric: tabular-nums; opacity: .8; }
[aria-pressed=true] { color: var(--ui-accent-ink); background: color-mix(in srgb, var(--ui-accent-ink) 11%, transparent); }
.active-dot { width: 6px; height: 6px; background: var(--ui-accent-ink); border-radius: 50%; }
.filters { display: grid; grid-template-columns: repeat(auto-fit, minmax(min(100%, 140px), 1fr)); gap: 10px; margin: 10px 0; }
.filters label { display: grid; min-width: 0; gap: 6px; }
.result { justify-content: space-between; margin: -4px 0 6px; }
.notice { padding: 6px 10px; background: var(--ui-surface); border-radius: var(--ui-radius-sm); overflow-wrap: anywhere; }
.notice span { flex: 1; max-height: 84px; overflow: auto; }
.error, .issue, .delete:hover { color: var(--app-danger-strong); }
.empty { display: grid; justify-items: center; gap: 8px; padding: clamp(24px, 9vh, 96px) 16px; text-align: center; }
.empty .ui-icon { font-size: 28px; color: var(--ui-accent-ink); margin-bottom: 6px; }
.memory-list { border-radius: var(--ui-radius-panel); background: var(--ui-surface); padding: 0 18px; }
.memory-card {
  display: grid; grid-template-columns: auto minmax(0, 1fr) auto; align-items: start;
  column-gap: 12px; padding: 14px 0; overflow-wrap: anywhere;
}
.memory-card + .memory-card { border-top: 1px solid var(--ui-stroke); }
.kind {
  grid-row: span 2; display: grid; place-items: center; width: 34px; height: 34px;
  border-radius: var(--ui-radius-sm); font-size: 17px; background: var(--ui-field); color: var(--ui-muted);
}
.kind.user_trait { color: var(--ui-accent-ink); background: color-mix(in srgb, currentColor 12%, transparent); }
.kind.agent_skill { color: var(--ui-online-badge-text); background: color-mix(in srgb, currentColor 10%, transparent); }
.title { align-self: center; flex-wrap: wrap; }
.state { @apply text-ui-caption text-ui-muted; padding: 2px 6px; background: var(--ui-field); border-radius: var(--ui-radius-xs); }
.actions { gap: 2px; }
.body { grid-column: 2 / -1; min-width: 0; }
.summary { white-space: pre-wrap; line-height: 1.6; max-height: 12em; overflow: auto; }
.meta { margin-top: 6px; gap: 3px 10px; flex-wrap: wrap; }
.meta > * + *::before { content: '·'; margin-right: 10px; }
details { margin-top: 7px; }
summary { cursor: pointer; width: fit-content; }
summary:hover, details[open] summary { color: var(--ui-accent-ink); }
summary:focus-visible { outline: 2px solid var(--ui-focus); outline-offset: 2px; }
.provenance, .memory-details-body { margin-top: 6px; padding: 10px 14px; background: var(--ui-canvas); border-radius: var(--ui-radius-control); max-height: 280px; overflow: auto; }
.provenance pre { white-space: pre-wrap; font: inherit; margin: 4px 0; color: var(--ui-ink); }
dl { display: grid; grid-template-columns: auto minmax(0, 1fr); gap: 5px 14px; margin-top: 8px; }
dd { color: var(--ui-ink); }
.more { display: flex; margin: 10px auto; }
@container memories (max-width: 510px) {
  .navigation { gap: 4px; }
  .tools .search { flex-basis: 100%; }
  .kind { display: none; }
  .memory-list { padding: 0 12px; }
  .memory-card { grid-template-columns: minmax(0, 1fr) auto; column-gap: 6px; }
  .body { grid-column: 1 / -1; }
  .actions { gap: 0; }
  .quick { gap: 2px; }
}
@container settings-content (max-width: 540px) {
  .memory-settings { padding: 12px 14px 0; gap: 9px; }
}
@media (max-height: 520px) {
  .memory-settings { overflow: auto; }
  .catalog { flex: none; overflow: visible; }
  .scroll-area { overflow: visible; height: auto; }
}
</style>
