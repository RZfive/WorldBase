<script setup lang="ts">
import { computed, nextTick, onMounted, onUnmounted, ref, watch } from 'vue'
import { useI18n } from 'vue-i18n'
import type { LightAppSummary } from '../../../shared/lightapps'
import UiButton from '../ui/button/Button.vue'
import UiIcon from '../ui/icon/UiIcon.vue'
import UiInput from '../ui/input/Input.vue'
import Dialog from '../ui/dialog/Dialog.vue'
import DialogTitle from '../ui/dialog/DialogTitle.vue'
import DialogDescription from '../ui/dialog/DialogDescription.vue'
import DialogContent from '../ui/dialog/DialogContent.vue'
import ApplicationInfo from '../launchpad/ApplicationInfo.vue'
import ApplicationFilters from '../launchpad/ApplicationFilters.vue'
import {
  libraryCounts, libraryKind, libraryMatches, lightAppEntry, loadProjectEntries, type LibraryFilter
} from '../launchpad/library'
import type { Project } from '../launchpad/types'
import { authorLightApp } from '../lightapps/links'
import { supportsLightAppSurface, type LightAppFileContext } from '../lightapps/file-context'
import type { WorkspaceTabInstance } from './tab-registry'

const props = defineProps<{
  surface: 'files' | 'workspace' | 'coding'
  context?: LightAppFileContext
  tabs?: WorkspaceTabInstance[]
  initialFilter?: 'light'
}>()
const emit = defineEmits<{ close: []; select: [app: LightAppSummary]; project: [entry: Project] }>()
const { t } = useI18n()
const apps = ref<LightAppSummary[]>([])
const projects = ref<Project[]>([])
const filter = ref<LibraryFilter>(props.initialFilter || 'all')
const query = ref('')
const search = ref<HTMLInputElement>()
const list = ref<HTMLElement>()
const loading = ref(true)
const errors = ref<string[]>([])
const title = computed(() => props.surface === 'files' ? 'lightAppUi.openWith'
  : props.surface === 'coding' ? 'chatUi.projectPickerCodingTitle' : 'appLibrary.open')
const searchLabel = computed(() => t(props.surface === 'coding' ? 'appLibrary.projectSearch' : 'appLibrary.search'))
const openIds = computed(() => {
  const ids = new Set<string>()
  for (const tab of props.tabs ?? []) {
    if (tab.kind === 'project' && tab.state?.projectId) ids.add(String(tab.state.projectId))
    if (tab.kind === 'lightapp' && tab.state?.appId && !tab.state.context) ids.add('lightapp:' + tab.state.appId)
  }
  return ids
})
const entries = computed(() => {
  const combined = [...apps.value.map(lightAppEntry), ...projects.value]
  return combined.sort((a, b) => Number(openIds.value.has(b.id)) - Number(openIds.value.has(a.id)))
})
const matches = computed(() => entries.value.filter(entry => libraryMatches(entry, query.value, t)))
const counts = computed(() => libraryCounts(matches.value))
const results = computed(() => filter.value === 'all' ? matches.value
  : matches.value.filter(entry => libraryKind(entry) === filter.value))
const emptyLabel = computed(() => {
  if (query.value.trim()) return t('appLibrary.noMatch')
  if (props.surface === 'files') return t('lightAppUi.noFileApps')
  if (filter.value !== 'all') return t('appLibrary.noKind', { kind: t('appLibrary.kind.' + filter.value) })
  return t(props.surface === 'coding' ? 'chatUi.projectPickerEmpty' : 'appLibrary.noApps')
})
let request = 0
let unsubscribe: (() => void) | undefined

async function refresh () {
  const current = ++request
  const surface = props.surface
  loading.value = true
  errors.value = []
  const [light, managed] = await Promise.allSettled([
    surface === 'coding' ? undefined : window.electronAPI?.lightapps?.list(),
    surface === 'files' ? [] : loadProjectEntries()
  ])
  if (current !== request) return
  if (surface !== 'coding' && light.status === 'fulfilled') {
    apps.value = (light.value?.apps ?? []).filter(app => supportsLightAppSurface(app, surface))
  } else {
    apps.value = []
    if (light.status === 'rejected') errors.value.push('lightAppUi.loadError')
  }
  if (managed.status === 'fulfilled') projects.value = managed.value
  else {
    projects.value = []
    errors.value.push('appLibrary.loadProjectsError')
  }
  loading.value = false
}

function choose (entry?: Project) {
  if (!entry) return
  if (entry.lightApp) emit('select', entry.lightApp)
  else emit('project', entry)
}

function create () {
  if (props.surface === 'workspace' && filter.value === 'all') return launchpad(true)
  // Never include a file name, path or the selected text in a chat draft.
  const key = props.surface === 'files' ? 'lightAppUi.filePrompt'
    : filter.value === 'service' || filter.value === 'fullstack' ? 'appLibrary.prompt.' + filter.value
      : 'lightAppUi.workspacePrompt'
  emit('close')
  authorLightApp(t(key))
}

function launchpad (create = false) {
  emit('close')
  window.dispatchEvent(new CustomEvent('worldbase:open-launchpad', { detail: { create } }))
}

function focusSearch () {
  void nextTick(() => search.value?.focus())
}

function navigate (event: KeyboardEvent) {
  if (event.isComposing || event.ctrlKey || event.metaKey || event.altKey) return
  const target = event.target
  if (!(target instanceof HTMLElement)) return
  const fromSearch = target === search.value
  const buttons = Array.from(list.value?.querySelectorAll<HTMLButtonElement>('.app-choice') ?? [])
  const index = buttons.findIndex(button => button === target)
  if (!fromSearch && index === -1) return
  if (fromSearch && event.key === 'Enter') {
    event.preventDefault()
    choose(results.value[0])
    return
  }
  if (!buttons.length || !['ArrowDown', 'ArrowUp', 'ArrowLeft', 'ArrowRight'].includes(event.key)) return
  const vertical = event.key === 'ArrowDown' || event.key === 'ArrowUp'
  if (fromSearch && !vertical) return
  event.preventDefault()
  const step = vertical && buttons.length > 1 && buttons[0].offsetTop === buttons[1].offsetTop ? 2 : 1
  const forwards = event.key === 'ArrowDown' || event.key === 'ArrowRight'
  const next = fromSearch ? (forwards ? 0 : buttons.length - 1) : index + (forwards ? step : -step)
  if (next < 0) focusSearch()
  else buttons[Math.min(next, buttons.length - 1)]?.focus()
}

watch([query, filter], () => { if (list.value) list.value.scrollTop = 0 })
onMounted(() => {
  if (props.surface !== 'coding') window.addEventListener('worldbase:lightapps-changed', refresh)
  if (props.surface !== 'files') unsubscribe = window.electronAPI?.onProjectChanged?.(() => { void refresh() })
  void refresh()
})
onUnmounted(() => {
  request++
  unsubscribe?.()
  window.removeEventListener('worldbase:lightapps-changed', refresh)
})
</script>

<template>
  <Dialog :open="true" @update:open="value => { if (!value) emit('close') }">
    <DialogContent
      class="workspace-app-picker @container flex max-h-[88vh] flex-col gap-0 overflow-hidden p-0 sm:max-w-[600px]" @open-auto-focus.prevent="focusSearch" @keydown="navigate"
    >
      <header>
        <DialogTitle class="m-0 pr-6">{{ t(title) }}</DialogTitle>
        <DialogDescription :class="context ? 'file-privacy' : 'sr-only'">
          <template v-if="context">
            <strong class="mb-1 flex items-center gap-2 text-ui-ink"><UiIcon name="file" /><span class="truncate">{{ context.fileName }}</span></strong>
            {{ t(context.text ? 'lightAppUi.withSelection' : 'lightAppUi.filePrivacy') }}
            <span v-if="context.truncated">{{ t('lightAppUi.truncated') }}</span>
          </template>
          <template v-else>{{ t(surface === 'coding' ? 'appLibrary.codingHint' : 'appLibrary.workspace') }}</template>
        </DialogDescription>
        <UiInput variant="search" class="mt-4 w-full" as-child>
          <input ref="search" v-model="query" type="text" :placeholder="searchLabel" :aria-label="searchLabel" />
          <template #trailing>
            <UiButton v-if="query" variant="ghost" size="icon-xs" :aria-label="t('common.clear')" @click="query = ''; focusSearch()">
              <UiIcon name="x" />
            </UiButton>
          </template>
        </UiInput>
        <ApplicationFilters v-if="surface !== 'files'" v-model="filter" class="mt-3" :counts="counts" :projects-only="surface === 'coding'" />
      </header>
      <div ref="list" class="picker-list" :class="{ compact: entries.length <= 2, medium: entries.length > 2 && entries.length <= 4 }">
        <div v-if="errors.length" class="flex items-center justify-between gap-2 px-3 py-2 text-ui-caption text-(--app-danger)" role="alert">
          {{ errors.map(key => t(key)).join(' · ') }}
          <UiButton variant="secondary" size="xs" @click="refresh">{{ t('common.retry') }}</UiButton>
        </div>
        <div v-if="loading && !entries.length" role="status" class="picker-empty">{{ t('common.loading') }}</div>
        <div v-else-if="!results.length && !errors.length" class="picker-empty" role="status">
          <UiIcon :name="query ? 'search' : 'box'" />
          <span>{{ emptyLabel }}</span>
          <UiButton v-if="query || filter !== 'all'" variant="secondary" size="xs" @click="query = ''; filter = 'all'; focusSearch()">
            {{ t('appLibrary.clear') }}
          </UiButton>
        </div>
        <div v-else class="app-options">
          <UiButton
            v-for="entry in results" :key="entry.id" variant="ghost" size="row"
            type="button" class="app-choice" :data-kind="libraryKind(entry)" @click="choose(entry)"
          >
            <ApplicationInfo :app="entry" :size="40" />
            <span v-if="!context && openIds.has(entry.id)" class="open-status">{{ t('appLibrary.inWorkspace') }}</span>
            <UiIcon v-else name="arrow-up-right" class="arrow" />
          </UiButton>
        </div>
      </div>
      <footer>
        <UiButton variant="ghost" size="sm" @click="launchpad()"><UiIcon name="layers" />{{ t('appLibrary.launchpad') }}</UiButton>
        <UiButton v-if="surface !== 'coding'" variant="secondary" size="sm" class="create" @click="create">
          <UiIcon name="sparkles" />{{ t('lightAppUi.create') }}
        </UiButton>
      </footer>
    </DialogContent>
  </Dialog>
</template>

<style scoped>
@reference '../../../tailwind.css';
header { @apply shrink-0 px-5 pb-3 pt-5; }
.file-privacy { @apply mb-0 mt-3 rounded-[var(--ui-radius-control)] bg-ui-field px-3 py-2 text-ui-caption text-ui-muted; }
.picker-list {
  @apply min-h-0 overflow-y-auto overscroll-contain px-3 py-2;
  border-block: 1px solid var(--ui-stroke);
  height: min(320px, 44vh);
}
.picker-list.compact { height: min(160px, 44vh); }
.picker-list.medium { height: min(194px, 44vh); }
.app-options { @apply grid grid-cols-2 gap-1; }
.app-choice { @apply min-h-[72px] min-w-0 gap-3 rounded-[var(--ui-radius-control)] p-3; }
.app-choice:is(:hover, :focus-visible) { @apply bg-ui-field; }
.app-choice .arrow { @apply opacity-0; }
.app-choice:is(:hover, :focus-visible) .arrow { @apply text-ui-accent opacity-100; }
.open-status { @apply shrink-0 text-ui-caption text-ui-accent; }
.picker-empty { @apply flex h-full flex-col items-center justify-center gap-3 px-6 text-center text-ui-body text-ui-muted; }
.picker-empty > svg { @apply text-2xl; }
footer { @apply flex shrink-0 flex-wrap items-center justify-between gap-1 px-4 py-3; }
.create { @apply text-ui-accent; }
@container (max-width: 535px) {
  .app-options { grid-template-columns: 1fr; }
  .picker-list.medium { height: min(288px, 44vh); }
  .app-choice { min-height: 62px; }
  header { padding-inline: 14px; }
  footer { padding-inline: 10px; }
}
</style>
