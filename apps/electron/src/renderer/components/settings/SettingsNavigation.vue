<script setup lang="ts">
import { computed, nextTick, ref, useId, watch } from 'vue'
import { useI18n } from 'vue-i18n'
import UiButton from '../ui/button/Button.vue'
import UiIcon from '../ui/icon/UiIcon.vue'
import UiInput from '../ui/input/Input.vue'
import { expandableGroups, searchSettings, settingsGroups, type SettingsDestination } from './settings-navigation'

const props = defineProps<{
  current: SettingsDestination
  hasUpdate: boolean
  compact: boolean
}>()
const expanded = defineModel<string[]>('expanded', { required: true })
const emit = defineEmits<{ navigate: [target: SettingsDestination, fromSearch?: boolean] }>()
const { t, locale } = useI18n()
const id = useId()
const shortcut = /Mac/i.test(navigator.platform) ? '⌘K' : 'Ctrl K'
const search = ref<HTMLInputElement>()
const list = ref<HTMLElement>()
const query = ref('')
const searching = computed(() => Boolean(query.value.trim()))
const results = computed(() => searchSettings(query.value, t))
const cursor = ref(0)
const highlighted = computed(() => results.value[cursor.value])
const currentGroup = computed(() => expandableGroups.find(group => group.pages.some(selected))?.key)
const hideCurrent = ref(false)
const animateGroups = ref(false)
const allOpen = computed(() => expandableGroups.every(group => isOpen(group.key)))

function selected (item: SettingsDestination) {
  return item.id === props.current.id && (!item.section || item.section === props.current.section)
}

function isOpen (key: string) {
  return expanded.value.includes(key) || (key === currentGroup.value && !hideCurrent.value)
}

function toggleGroup (key: string) {
  animateGroups.value = true
  const closing = isOpen(key)
  if (key === currentGroup.value) hideCurrent.value = closing
  expanded.value = closing ? expanded.value.filter(item => item !== key) : [...expanded.value, key]
}

function toggleAll () {
  animateGroups.value = true
  const closing = allOpen.value
  hideCurrent.value = closing
  expanded.value = closing ? [] : expandableGroups.map(group => group.key)
}

function onGroupKey (event: KeyboardEvent, key: string) {
  if (event.isComposing || event.altKey || event.metaKey || event.ctrlKey) return
  const heading = (event.currentTarget as HTMLElement).querySelector<HTMLButtonElement>('.group-heading')
  if (event.key === 'ArrowRight' && event.target === heading) {
    event.preventDefault()
    if (!isOpen(key)) toggleGroup(key)
    else (event.currentTarget as HTMLElement).querySelector<HTMLButtonElement>('.cat-item')?.focus()
  } else if (event.key === 'ArrowLeft' && isOpen(key)) {
    event.preventDefault()
    if (event.target === heading) toggleGroup(key)
    else heading?.focus()
  }
}

function revealCurrent () {
  // Search and deep links need the final layout before scrollIntoView runs.
  animateGroups.value = false
  query.value = ''
  hideCurrent.value = false
  void nextTick(() => list.value?.querySelector('[aria-current="page"]')?.scrollIntoView({ block: 'nearest' }))
}

function focusSearch () {
  search.value?.focus()
  search.value?.select()
}

let priorScroll = 0
function resetSearch () {
  query.value = ''
  focusSearch()
}

function onKeydown (event: KeyboardEvent) {
  if (event.isComposing || event.keyCode === 229) return
  if (event.key === 'Escape' && query.value) {
    event.preventDefault()
    event.stopPropagation()
    resetSearch()
    return
  }
  if (!highlighted.value) return
  if (event.key === 'Enter') {
    event.preventDefault()
    emit('navigate', highlighted.value, true)
  } else if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
    event.preventDefault()
    const direction = event.key === 'ArrowDown' ? 1 : -1
    cursor.value = (cursor.value + direction + results.value.length) % results.value.length
    void nextTick(() => list.value?.querySelector('.highlighted')?.scrollIntoView({ block: 'nearest' }))
  }
}

watch(searching, value => {
  if (value) priorScroll = list.value?.scrollTop ?? 0
})
watch(query, value => {
  cursor.value = 0
  if (list.value) list.value.scrollTop = value.trim() ? 0 : priorScroll
}, { flush: 'post' })
watch(() => props.current.id, revealCurrent, { immediate: true })
defineExpose({ focusSearch, revealCurrent, resetSearch, searching })
</script>

<template>
  <nav class="cat-nav" :class="{ compact }" :lang="locale" :aria-label="$t('appShell.settings')">
    <header class="nav-header" :class="{ 'ui-window-drag': !compact }">
      <h2 v-if="!compact">{{ $t('appShell.settings') }}</h2>
      <UiInput as-child variant="search" class="nav-search">
        <input ref="search" v-model="query" type="search" autocomplete="off" role="combobox" aria-autocomplete="list"
          :placeholder="$t('settings.navigation.search')" :aria-label="$t('settings.navigation.search')"
          :aria-controls="searching ? id + '-results' : undefined" :aria-expanded="searching"
          :aria-activedescendant="highlighted ? id + '-' + highlighted.key : undefined"
          @keydown="onKeydown">
        <template #trailing>
          <UiButton v-if="query" variant="ghost" size="icon-xs" class="clear-search"
            :aria-label="$t('common.clear')" @click="resetSearch"><UiIcon name="x" /></UiButton>
          <kbd v-else-if="!compact" aria-hidden="true">{{ shortcut }}</kbd>
        </template>
      </UiInput>
    </header>

    <div ref="list" class="nav-scroll" :class="{ 'animate-groups': animateGroups }">
      <template v-if="searching">
        <div v-if="results.length" class="results-count" role="status">{{ $t('settings.navigation.results', { count: results.length }) }}</div>
        <div :id="id + '-results'" role="listbox" :aria-label="$t('settings.navigation.search')">
          <UiButton v-for="(item, index) in results" :key="item.key" variant="ghost" size="row" role="option" tabindex="-1"
            :id="id + '-' + item.key" :data-category="item.id" :data-section="item.section"
            class="cat-item" :class="{ highlighted: cursor === index }" :aria-selected="cursor === index"
            @click="emit('navigate', item, true)">
            <UiIcon :name="item.icon" />
            <span class="cat-label">{{ item.label }}<small>{{ item.path }}</small></span>
            <span v-if="item.section === 'about' && hasUpdate" class="cat-update-dot" :title="$t('appShell.updateAvailable')" />
          </UiButton>
        </div>
        <div v-if="!results.length" class="no-results" role="status">
          <strong>{{ $t('settings.navigation.empty') }}</strong>
          <span>{{ $t('settings.navigation.trySearch') }}</span>
          <UiButton variant="link" size="sm" @click="resetSearch">{{ $t('settings.navigation.reset') }}</UiButton>
        </div>
      </template>
      <template v-else>
        <section v-for="group in settingsGroups" :key="group.key" class="nav-section" :data-group="group.key"
          :aria-label="$t('settings.navigation.' + group.key)" @keydown="onGroupKey($event, group.key)">
          <h3 v-if="group.key !== 'common'">
            <UiButton variant="ghost" size="row" class="group-heading"
              :class="{ active: currentGroup === group.key && !isOpen(group.key) }"
              :title="isOpen(group.key) ? undefined : $t('settings.navigation.preview.' + group.key)"
              :aria-description="isOpen(group.key) ? undefined : $t('settings.navigation.preview.' + group.key)"
              :aria-controls="id + '-' + group.key" :aria-expanded="isOpen(group.key)" @click="toggleGroup(group.key)">
              <UiIcon :name="group.icon" />
              <span class="cat-label">{{ $t('settings.navigation.' + group.key) }}</span>
              <UiIcon name="chevron-right" class="group-chevron" />
            </UiButton>
          </h3>
          <div :id="id + '-' + group.key" class="nav-pages" :inert="group.key !== 'common' && !isOpen(group.key)">
            <div class="nav-items">
              <UiButton v-for="item in group.pages" :key="item.id" variant="ghost" size="row"
                :data-category="item.id" class="cat-item" :class="{ active: selected(item) }"
                :aria-current="selected(item) ? 'page' : undefined" @click="emit('navigate', item)">
                <UiIcon :name="item.icon" />
                <span class="cat-label">{{ $t(item.label) }}</span>
                <span v-if="item.id === 'general' && hasUpdate" class="cat-update-dot"
                  :title="$t('appShell.updateAvailable')" />
              </UiButton>
            </div>
          </div>
          <div v-if="group.key === 'common'" class="nav-more">
            <span>{{ $t('settings.navigation.more') }}</span>
            <UiButton variant="ghost" size="xs" class="toggle-all" @click="toggleAll">
              {{ $t(allOpen ? 'settings.navigation.collapseAll' : 'settings.navigation.expandAll') }}
            </UiButton>
          </div>
        </section>
      </template>
    </div>
  </nav>
</template>

<style scoped>
@reference '../../../tailwind.css';

.cat-nav {
  container: navigation / size;
  display: flex;
  flex-direction: column;
  flex: 0 0 clamp(206px, 17vw, 226px);
  min-height: 0;
  height: 100%;
  background: var(--ui-surface);
  border-inline-end: 1px solid var(--ui-stroke);
  user-select: none;
}

.cat-nav:lang(en):not(.compact) { flex-basis: 234px; }

.cat-nav.compact {
  height: min(620px, calc(var(--reka-popover-content-available-height, 80vh) - 4px));
  background: transparent;
  border: none;
}

.nav-header { padding: 20px 14px 12px; }
.compact .nav-header { padding-top: 12px; }
.nav-header h2 { @apply text-ui-title font-semibold; margin: 0 6px 15px; }
.nav-search { gap: 7px; padding-inline: 10px; }
.clear-search { margin-inline-end: -6px; }
.nav-search kbd { @apply text-ui-caption text-ui-muted; white-space: nowrap; font-family: inherit; }

.nav-scroll {
  flex: 1;
  min-height: 0;
  overflow-y: auto;
  overscroll-behavior: contain;
  scrollbar-width: thin;
  scrollbar-gutter: stable;
  padding: 0 10px 14px;
  scroll-padding-block: 8px;
}

.nav-more, .results-count {
  @apply text-ui-caption text-ui-muted font-medium;
  display: flex;
  align-items: center;
  justify-content: space-between;
  padding: 8px 3px 2px 10px;
}
.nav-more { border-top: 1px solid var(--ui-stroke); margin-top: 14px; }
.toggle-all { padding-inline: 7px; font-weight: 400; }
.results-count { padding-block: 4px 8px; }

.nav-section h3 { display: flex; margin: 0; }
.group-heading, .cat-item {
  @apply text-ui-body text-ui-ink;
  width: 100%;
  min-height: 38px;
  padding: 8px 10px;
  gap: 10px;
  border-radius: var(--ui-radius-sm);
}
.group-heading .ui-icon, .cat-item .ui-icon { font-size: 16px; color: var(--ui-muted); }
.group-heading { font-weight: 500; }
.group-heading .cat-label { @apply truncate; }
.group-heading .group-chevron { margin-inline-start: auto; opacity: .7; font-size: 13px; }
.group-heading[aria-expanded="true"] .group-chevron { transform: rotate(90deg); }
.cat-label { min-width: 0; overflow-wrap: anywhere; }
.cat-label small { @apply block text-ui-caption text-ui-muted font-normal; margin-top: 2px; }
.nav-pages { display: grid; grid-template-rows: 1fr; }
.nav-pages[inert] { grid-template-rows: 0fr; opacity: 0; }
.nav-items { min-height: 0; overflow: clip; overflow-clip-margin: 3px; }
.nav-section:not([data-group="common"]) .nav-items {
  margin-inline-start: 17px;
  padding-inline-start: 6px;
  border-inline-start: 1px solid var(--ui-stroke);
}
.nav-section:not([data-group="common"]) .cat-item { min-height: 34px; padding-block: 6px; }
.nav-section:not([data-group="common"]) .cat-item:last-child { margin-bottom: 5px; }
@media (prefers-reduced-motion: no-preference) {
  .animate-groups .nav-pages { transition: grid-template-rows var(--duration-base) ease, opacity var(--duration-fast) ease; }
  .animate-groups .group-chevron { transition: transform var(--duration-base) ease; }
}
.cat-item.active, .group-heading.active {
  color: var(--ui-accent-ink);
  background: color-mix(in srgb, var(--ui-accent-ink) 12%, transparent);
}
.cat-item.active { font-weight: 600; }
.active .ui-icon { color: inherit; }
.cat-item.highlighted {
  background: var(--ui-field);
  box-shadow: inset 0 0 0 1px color-mix(in srgb, var(--ui-accent-ink) 42%, transparent);
}
.cat-update-dot { @apply size-2 shrink-0 rounded-full; background: var(--app-success); margin-inline-start: auto; }
.no-results {
  @apply text-ui-body text-ui-muted;
  display: grid;
  justify-items: center;
  text-align: center;
  padding: 28px 10px;
  gap: 6px;
}

@container navigation (max-height: 680px) {
  .nav-header h2 { margin-bottom: 10px; }
  .group-heading, .cat-item { min-height: 34px; padding-block: 6px; }
  .nav-more { margin-top: 8px; padding-top: 4px; }
}
</style>
