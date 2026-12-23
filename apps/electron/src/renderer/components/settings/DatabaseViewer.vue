<script setup lang="ts">
import { computed, nextTick, reactive, ref, shallowRef, watch } from 'vue'
import { useResizeObserver } from '@vueuse/core'
import { useI18n } from 'vue-i18n'
import type { AppDatabaseOverview, DatabaseInfo, DatabaseTable } from '../../../shared/database-viewer'
import UiButton from '../ui/button/Button.vue'
import UiIcon from '../ui/icon/UiIcon.vue'
import ApplicationMark from '../ui/icon/ApplicationMark.vue'
import UiInput from '../ui/input/Input.vue'
import { usePageInteraction } from '../ui/page-interaction'
import DatabaseLightApp from './DatabaseLightApp.vue'
import DatabaseTableView from './DatabaseTableView.vue'

const props = defineProps<{ active: boolean }>()
const { t, te } = useI18n()
const interactive = usePageInteraction()
const local = shallowRef<AppDatabaseOverview | null>(null)
const projects = shallowRef<DatabaseInfo[]>([])
const localError = ref(false)
const projectError = ref(false)
const folderError = ref(false)
const loadingLocal = ref(false)
const loadingProjects = ref(false)
const busy = computed(() => loadingLocal.value || loadingProjects.value)

async function refresh () {
  if (busy.value) return
  folderError.value = false
  loadingLocal.value = loadingProjects.value = true
  // A project service failure must not hide the local store.
  async function loadLocal (projectsReady: Promise<void>) {
    try {
      const api = window.electronAPI!.appDatabase
      let overview = await api.overview()
      if (!overview) {
        // On first launch the project RPC can start Rust and initialize app.sqlite.
        await projectsReady
        if (!projectError.value) overview = await api.overview()
      }
      local.value = overview
      localError.value = false
    } catch {
      local.value = null
      localError.value = true
    } finally {
      loadingLocal.value = false
    }
  }
  async function loadProjects () {
    try {
      projects.value = await window.electronAPI!.listAllDatabases()
      projectError.value = false
    } catch {
      projects.value = []
      projectError.value = true
    } finally {
      loadingProjects.value = false
    }
  }
  const projectsReady = loadProjects()
  await Promise.all([loadLocal(projectsReady), projectsReady])
}

watch(() => props.active && interactive.value, active => {
  if (active) void refresh()
}, { immediate: true })

async function openFolder () {
  try {
    await window.electronAPI!.openStorageFolder()
    folderError.value = false
  } catch {
    folderError.value = true
  }
}

const sections = ['apps', 'tables', 'projects'] as const
type Section = typeof sections[number]
const section = ref<Section>('apps')
const queries = reactive({ apps: '', tables: '', projects: '' })
const selections = reactive({ apps: '', tables: '', projects: '' })
const counts = computed(() => ({
  apps: local.value?.lightApps.length,
  tables: local.value?.tables.length,
  projects: projectError.value || loadingProjects.value ? undefined : projects.value.length
}))

type Entry = {
  id: string
  title: string
  subtitle: string
  count?: number
  app?: AppDatabaseOverview['lightApps'][number]
  table?: DatabaseTable
  project?: DatabaseInfo
}

const entries = computed<Entry[]>(() => {
  const query = queries[section.value].trim().toLowerCase()
  const matches = (text: string) => text.toLowerCase().includes(query)
  if (section.value === 'apps') {
    return (local.value?.lightApps ?? []).filter(app => matches(app.name) || matches(app.id) || matches(app.description ?? ''))
      .map(app => {
        const format = app.format === 'headless' ? t('settings.database.headless') : app.format.toUpperCase()
        return { id: app.id, title: app.name, app, subtitle: app.description || format }
      })
  }
  if (section.value === 'tables') {
    return (local.value?.tables ?? []).map(table => {
      const key = 'settings.database.names.' + table.name
      return {
        id: table.name, title: te(key) ? t(key) : table.name, subtitle: table.name,
        count: table.rowCount, table
      }
    }).filter(entry => matches(entry.title) || matches(entry.id))
  }
  return projects.value.flatMap(project => {
    const matchingTable = query ? project.tables.find(table => matches(table.name)) : undefined
    if (!matchingTable && ![project.projectName, project.projectId, project.dbPath].some(matches)) return []
    return [{
      id: project.projectId, title: project.projectName,
      subtitle: t('settings.database.tableCount', project.tables.length) + ' · ' + project.dbPath,
      project, table: matchingTable
    }]
  })
})
const current = computed(() => entries.value.find(entry => entry.id === selections[section.value]) ?? entries.value[0])
const isProject = computed(() => section.value === 'projects')
const path = computed(() => isProject.value
  ? current.value?.project?.fullPath || current.value?.project?.dbPath
  : local.value?.fullPath)
const message = computed(() => {
  if (isProject.value) {
    if (loadingProjects.value && !projects.value.length) return 'loading'
    if (projectError.value) return 'projectsFailed'
    if (!projects.value.length) return 'noProjects'
  } else {
    if (loadingLocal.value && !local.value) return 'loading'
    if (localError.value) return 'localFailed'
    if (!local.value) return 'noDatabase'
    if (!counts.value[section.value]) return section.value === 'apps' ? 'noApps' : 'noTables'
  }
  return ''
})

const root = ref<HTMLElement>()
const detail = ref<HTMLElement>()
const compact = ref(false)
const showDetail = ref(false)
useResizeObserver(root, ([entry]) => { compact.value = entry.borderBoxSize[0].inlineSize < 650 })
function switchSection (next: Section) {
  section.value = next
  showDetail.value = false
}
async function select (id: string) {
  selections[section.value] = id
  showDetail.value = true
  if (compact.value) {
    await nextTick()
    detail.value?.focus()
  }
}
async function back () {
  showDetail.value = false
  await nextTick()
  root.value?.querySelector<HTMLElement>('.entry[aria-current=true]')?.focus()
}
</script>

<template>
  <div ref="root" class="database-viewer">
    <header class="heading">
      <h2>{{ t('settings.database.title') }}</h2>
      <span class="read-only"><UiIcon name="shield" />{{ t('settings.database.readOnly') }}</span>
      <UiButton variant="secondary" size="sm" :disabled="busy" @click="refresh">
        <UiIcon name="refresh" :class="{ 'animate-spin': busy }" />{{ t('settings.database.refresh') }}
      </UiButton>
    </header>
    <div class="location">
      <UiIcon name="database" />
      <span v-if="path" class="file-path" :title="path"><bdi>{{ path }}</bdi></span>
      <span v-else>{{ isProject ? t('settings.database.projects') : 'app.sqlite' }}</span>
      <UiButton v-if="!isProject && path" variant="ghost" size="xs"
        :title="t('settings.storage.openFolder')" :aria-label="t('settings.storage.openFolder')" @click="openFolder">
        <UiIcon name="folder-open" /><span v-if="!compact">{{ t('settings.storage.openFolder') }}</span>
      </UiButton>
    </div>
    <p v-if="folderError && !isProject" role="alert">{{ t('settings.storage.openFailed') }}</p>
    <nav :aria-label="t('settings.database.title')">
      <UiButton v-for="item in sections" :key="item" :data-view="item" variant="ghost" size="sm"
        :aria-pressed="section === item" @click="switchSection(item)">
        {{ t('settings.database.' + item) }}
        <span v-if="counts[item] != null">{{ counts[item] }}</span>
      </UiButton>
    </nav>
    <div v-if="message" class="empty" role="status">
      <UiIcon v-if="message !== 'loading'" :name="message === 'noApps' ? 'puzzle' : 'database'" />
      {{ t('settings.database.' + message) }}
    </div>
    <div v-else class="browser">
      <aside v-show="!compact || !showDetail || !current" :class="{ 'no-results': !current }">
        <UiInput v-model="queries[section]" variant="search" :aria-label="t('settings.database.search.' + section)"
          :placeholder="t('settings.database.search.' + section)">
          <template #trailing>
            <UiButton v-if="queries[section]" variant="ghost" size="icon-xs"
              :aria-label="t('common.clear')" @click="queries[section] = ''"><UiIcon name="x" /></UiButton>
          </template>
        </UiInput>
        <div :key="section" class="entries">
          <UiButton v-for="entry in entries" :key="entry.id" size="row" variant="ghost" class="entry"
            :aria-current="current?.id === entry.id" :title="entry.title + ' · ' + entry.id" @click="select(entry.id)">
            <ApplicationMark v-if="entry.app" :app-id="entry.id" :size="32"
              :icon="entry.app.format === 'headless' ? 'svg:zap' : 'svg:puzzle'" />
            <UiIcon v-else :name="entry.project ? 'database' : 'table'" />
            <span class="entry-text">
              <strong>{{ entry.title }}</strong>
              <small v-if="entry.subtitle !== entry.title">{{ entry.subtitle }}</small>
            </span>
            <span v-if="entry.count != null && entry.count >= 0" class="count">{{ entry.count }}</span>
            <UiIcon v-if="compact" name="chevron-right" />
          </UiButton>
          <p v-if="!entries.length" class="empty" role="status">{{ t('settings.database.noMatches') }}</p>
        </div>
      </aside>
      <section v-if="current && (!compact || showDetail)" ref="detail" class="detail" tabindex="-1"
        :aria-label="current.title" @keydown.esc="compact && back()">
        <UiButton v-if="compact" class="back" size="xs" variant="ghost" @click="back">
          <UiIcon name="arrow-left" />{{ t('settings.database.' + section) }}
        </UiButton>
        <DatabaseLightApp v-if="current.app" :key="current.id" :app="current.app" />
        <DatabaseTableView v-else :key="section + current.id" :title="current.title"
          :table="current.table" :project="current.project" />
      </section>
    </div>
  </div>
</template>

<style scoped>
@reference '../../../tailwind.css';

.database-viewer {
  @apply mx-auto flex h-full min-h-0 max-w-[1240px] flex-col px-6 py-5 text-left text-ui-body text-ui-ink;
  font-variant-numeric: tabular-nums;
}
.heading, .read-only, .location, nav { @apply flex items-center gap-2; }
h2 { @apply m-0 text-ui-title font-semibold; }
.read-only { @apply mr-auto gap-1 text-ui-caption text-ui-muted; }
.location { @apply mt-1 min-h-7 text-ui-caption text-ui-muted; }
.location > svg { @apply text-ui-body; }
.file-path { @apply min-w-0 truncate select-text; direction: rtl; text-align: left; }
p[role=alert] { @apply m-0 text-ui-caption text-(--app-danger); }
nav { @apply mb-4 mt-3 flex-wrap gap-5 border-b border-ui-stroke; }
nav button { @apply relative h-10 rounded-none px-0 hover:bg-transparent; }
nav button[aria-pressed=true] { @apply text-ui-accent; background-color: transparent; }
nav button[aria-pressed=true]::after {
  content: '';
  @apply absolute inset-x-0 -bottom-px h-0.5 rounded-full bg-current;
}
nav span, .count { @apply text-ui-caption font-normal text-ui-muted; }
.browser { @apply flex min-h-0 flex-1 gap-4; }
aside { @apply flex w-[clamp(202px,26%,284px)] min-w-0 flex-col gap-2; }
aside.no-results { @apply flex-1; }
aside.no-results :deep([data-slot=search-field]) { width: clamp(202px, 26%, 284px); }
.entries { @apply flex flex-1 flex-col gap-1 overflow-y-auto; }
.entry { @apply w-full gap-2.5 px-3 py-2.5; }
.entry[aria-current=true] { @apply bg-ui-field text-ui-accent; }
.entry-text { @apply flex min-w-0 flex-1 flex-col gap-0.5; }
.entry-text strong { @apply truncate font-medium text-ui-ink; }
.entry[aria-current=true] strong { @apply text-ui-accent; }
.entry-text small { @apply truncate text-ui-caption text-ui-muted; }
.detail { @apply flex min-w-0 flex-1 flex-col overflow-hidden rounded-[var(--ui-radius-panel)] bg-ui-surface outline-none; }
.back { @apply ml-2 mt-2 self-start; }
.empty { @apply m-0 flex flex-1 flex-col items-center justify-center gap-3 p-5 text-center text-ui-caption text-ui-muted; }
.empty svg { @apply text-2xl; }
@container settings-content (max-width: 649px) {
  .database-viewer { @apply p-4; }
  aside, aside.no-results :deep([data-slot=search-field]) { @apply w-full; }
  nav { @apply gap-3; }
}
@container settings-content (max-width: 420px) {
  nav { @apply justify-between gap-1; }
  nav button { @apply gap-1 text-ui-caption; }
}
</style>
