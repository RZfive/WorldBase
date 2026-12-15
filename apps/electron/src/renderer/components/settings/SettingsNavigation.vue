<script setup lang="ts">
import { computed, nextTick, ref, useId, watch } from 'vue'
import { useI18n } from 'vue-i18n'
import UiButton from '../ui/button/Button.vue'
import UiIcon from '../ui/icon/UiIcon.vue'
import UiInput from '../ui/input/Input.vue'
import { filterSettings, type SettingsDestination } from './settings-navigation'

const props = defineProps<{
  current: SettingsDestination
  hasUpdate: boolean
  compact: boolean
}>()
const emit = defineEmits<{ navigate: [target: SettingsDestination] }>()
const { t } = useI18n()
const id = useId()
const shortcut = /Mac/i.test(navigator.platform) ? '⌘K' : 'Ctrl K'
const search = ref<HTMLInputElement>()
const list = ref<HTMLElement>()
const query = ref('')
const searching = computed(() => Boolean(query.value.trim()))
const folded = ref(new Set<string>())
const groups = computed(() => filterSettings(query.value, t))
const results = computed(() => groups.value.flatMap(group => group.items))
const cursor = ref(0)
const highlighted = computed(() => searching.value ? results.value[cursor.value]?.key : undefined)

function selected (item: SettingsDestination) {
  return item.id === props.current.id && (!item.section || item.section === props.current.section)
}

function revealCurrent () {
  query.value = ''
  const group = groups.value.find(group => group.items.some(selected))
  if (group) folded.value.delete(group.key)
  void nextTick(() => list.value?.querySelector('[aria-current="page"]')?.scrollIntoView({ block: 'nearest' }))
}

function focusSearch () {
  search.value?.focus()
  search.value?.select()
}

function resetSearch () {
  revealCurrent()
  focusSearch()
}

function onKeydown (event: KeyboardEvent) {
  if (event.isComposing) return
  if (event.key === 'Escape' && query.value) {
    event.preventDefault()
    event.stopPropagation()
    resetSearch()
    return
  }
  const items = results.value
  if (!searching.value || !items.length) return
  if (event.key === 'Enter') {
    event.preventDefault()
    emit('navigate', items[cursor.value] || items[0])
  } else if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
    event.preventDefault()
    const direction = event.key === 'ArrowDown' ? 1 : -1
    cursor.value = (cursor.value + direction + items.length) % items.length
    void nextTick(() => list.value?.querySelector('.highlighted')?.scrollIntoView({ block: 'nearest' }))
  }
}

watch(query, () => {
  cursor.value = 0
  if (list.value) list.value.scrollTop = 0
})
watch(() => props.current.id, revealCurrent, { immediate: true })
defineExpose({ focusSearch, revealCurrent })
</script>

<template>
  <nav class="cat-nav" :class="{ compact }" :aria-label="$t('appShell.settings')">
    <header class="nav-header" :class="{ 'ui-window-drag': !compact }">
      <h2 v-if="!compact">{{ $t('appShell.settings') }}</h2>
      <UiInput as-child variant="search" class="nav-search">
        <input ref="search" v-model="query" type="search" autocomplete="off"
          :placeholder="$t('settings.navigation.search')" :aria-label="$t('settings.navigation.search')"
          :aria-controls="id" :aria-activedescendant="highlighted ? id + '-' + highlighted : undefined"
          @keydown="onKeydown">
        <template #trailing>
          <UiButton v-if="query" variant="ghost" size="icon-xs" class="clear-search"
            :aria-label="$t('common.clear')" @click="resetSearch"><UiIcon name="x" /></UiButton>
          <kbd v-else-if="!compact" aria-hidden="true">{{ shortcut }}</kbd>
        </template>
      </UiInput>
    </header>

    <div :id="id" ref="list" class="nav-scroll">
      <section v-for="group in groups" :key="group.key" class="nav-section">
        <h3 v-if="searching" class="group-heading">{{ group.label }}</h3>
        <h3 v-else>
          <UiButton variant="ghost" size="row" class="group-heading"
            :aria-expanded="!folded.has(group.key)"
            @click="folded.has(group.key) ? folded.delete(group.key) : folded.add(group.key)">
            {{ group.label }}
            <span v-if="hasUpdate && folded.has(group.key) && group.items.some(item => item.id === 'about')"
              class="cat-update-dot" :title="$t('appShell.updateAvailable')" />
            <UiIcon name="chevron-right" />
          </UiButton>
        </h3>
        <div v-if="searching || !folded.has(group.key)" class="nav-pages">
          <UiButton v-for="item in group.items" :key="item.key" variant="ghost" size="row"
            :id="id + '-' + item.key" :data-category="item.id" :data-section="item.section"
            class="cat-item" :class="{ active: selected(item), highlighted: highlighted === item.key }"
            :aria-current="selected(item) ? 'page' : undefined" @click="emit('navigate', item)">
            <UiIcon :name="item.icon" />
            <span class="cat-label">
              <small v-if="item.section">{{ $t('settings.nav.general') }}</small>
              {{ item.label }}
            </span>
            <span v-if="item.id === 'about' && hasUpdate" class="cat-update-dot"
              :title="$t('appShell.updateAvailable')" />
          </UiButton>
        </div>
      </section>
      <div v-if="groups.length === 0" class="no-results" role="status">
        <span>{{ $t('settings.navigation.empty') }}</span>
        <UiButton variant="link" size="sm" @click="resetSearch">{{ $t('settings.navigation.reset') }}</UiButton>
      </div>
    </div>
  </nav>
</template>

<style scoped>
@reference '../../../tailwind.css';

.cat-nav {
  container: navigation / size;
  display: flex;
  flex-direction: column;
  flex: 0 0 clamp(194px, 17vw, 226px);
  min-height: 0;
  height: 100%;
  background: var(--ui-surface);
  border-inline-end: 1px solid var(--ui-stroke);
  user-select: none;
}

.cat-nav.compact {
  height: min(748px, calc(var(--reka-popover-content-available-height, 80vh) - 4px));
  background: transparent;
  border: none;
}

.nav-header { padding: 20px 14px 8px; }
.compact .nav-header { padding-top: 12px; }
.nav-header h2 { @apply text-ui-title font-semibold; margin: 0 6px 15px; }

.nav-search { gap: 7px; padding-inline: 10px; }
.nav-search input::-webkit-search-cancel-button { display: none; }
.clear-search { margin-inline-end: -6px; }
.nav-search kbd {
  @apply text-ui-caption text-ui-muted;
  white-space: nowrap;
  font-family: inherit;
}

.nav-scroll {
  flex: 1;
  min-height: 0;
  overflow-y: auto;
  overscroll-behavior: contain;
  scrollbar-width: thin;
  padding: 0 10px 14px;
  scroll-padding-block: 8px;
}

.nav-section + .nav-section { margin-block-start: 10px; }
.nav-section h3 { margin: 0; }

.group-heading {
  @apply text-ui-caption text-ui-muted font-medium;
  display: flex;
  align-items: center;
  width: 100%;
  padding: 4px 10px;
  min-height: 28px;
  gap: 6px;
}

.group-heading .ui-icon { margin-inline-start: auto; opacity: .6; }
.group-heading[aria-expanded="true"] .ui-icon { transform: rotate(90deg); }
.group-heading:hover .ui-icon { opacity: 1; }
.cat-item {
  @apply text-ui-body text-ui-ink;
  position: relative;
  width: 100%;
  gap: 10px;
  padding: 7px 10px;
  min-height: 35px;
  border-radius: var(--ui-radius-sm);
}
.cat-item .ui-icon { font-size: 16px; color: var(--ui-muted); }
.cat-label { min-width: 0; overflow-wrap: anywhere; }
.cat-label small { @apply block text-ui-caption text-ui-muted; }
.cat-item.active {
  color: var(--ui-accent-ink);
  background: color-mix(in srgb, var(--ui-accent-ink) 12%, transparent);
  font-weight: 600;
}
.cat-item.active .ui-icon { color: inherit; }
.cat-item.highlighted {
  background: var(--ui-field);
  box-shadow: inset 0 0 0 1px color-mix(in srgb, var(--ui-accent-ink) 42%, transparent);
}
.cat-update-dot {
  @apply size-2 shrink-0 rounded-full;
  background: var(--app-success);
  margin-inline-start: auto;
}
.no-results {
  @apply text-ui-body text-ui-muted;
  display: grid;
  justify-items: center;
  padding: 32px 0;
}

@container navigation (max-height: 855px) {
  .nav-header h2 { margin-bottom: 10px; }
  .cat-item { min-height: 32px; padding-block: 5px; }
  .nav-section + .nav-section { margin-block-start: 6px; }
  .group-heading { min-height: 25px; padding-block: 3px; }
}
</style>
