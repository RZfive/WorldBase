<script setup lang="ts">
import { computed, onMounted, ref, shallowRef } from 'vue'
import { useI18n } from 'vue-i18n'
import {
  CLEANUP_TARGETS, LOG_RETENTION_DAYS,
  type CleanupTarget, type ConversationStorageSize, type StorageCleanupResult, type StorageUsage
} from '../../../shared/storage-management'
import {
  AlertDialog, AlertDialogAction, AlertDialogCancel, AlertDialogContent,
  AlertDialogDescription, AlertDialogFooter, AlertDialogHeader, AlertDialogTitle
} from '../ui/alert-dialog'
import type { Project } from '../launchpad/types'
import StorageConversations from './StorageConversations.vue'
import ApplicationMark from '../ui/icon/ApplicationMark.vue'
import UiInput from '../ui/input/Input.vue'
import UiButton from '../ui/button/Button.vue'
import UiCheckbox from '../ui/checkbox/Checkbox.vue'
import UiIcon from '../ui/icon/UiIcon.vue'

const { t, locale } = useI18n()
const usage = shallowRef<StorageUsage>()
const views = ['clearSpace', 'apps', 'chats'] as const
const view = ref<typeof views[number]>('clearSpace')
const projects = shallowRef<Project[]>([])
const summaries = shallowRef<ConversationSummary[]>([])
const appsError = ref(false)
const chatsError = ref(false)
const appQuery = ref('')
const pendingTargets = ref<CleanupTarget[]>([])
const uninstalling = ref(false)
const deletingChat = ref(false)
const uninstallDialog = ref(false)
const uninstallId = ref('')
const removed = ref('')
const selected = ref<CleanupTarget[]>([])
const confirming = ref(false)
const showFolders = ref(false)
const scanning = ref(false)
const cleaning = ref(false)
const result = ref<StorageCleanupResult>()
const error = ref('')
const busy = computed(() => scanning.value || cleaning.value || deletingChat.value || uninstalling.value)

function storageApi () {
  if (!window.electronAPI) throw new Error('Desktop storage unavailable')
  return window.electronAPI
}

const groups = [
  ['projects', '#6378cf'], ['snapshots', '#a086d9'], ['media', '#3d9db8'],
  ['conversations', '#d89a51'], ['other', '#96a2b6'], ['reclaimable', '#36a581']
] as const

function sum (ids: readonly CleanupTarget[]) {
  return ids.reduce((total, key) => total + (usage.value?.bytes[key] ?? 0), 0)
}

const applications = computed(() => {
  const sizes = new Map(usage.value?.projectSizes.map(({ id, bytes }) => [id, bytes]))
  return projects.value.filter(project => project.kind !== 'web' && sizes.has(project.id))
    .map(project => ({ ...project, name: project.name || project.id, bytes: sizes.get(project.id)! }))
    .sort((a, b) => b.bytes - a.bytes)
})
const appBytes = computed(() => applications.value.reduce((sum, item) => sum + item.bytes, 0))
const matchingApps = computed(() => {
  const term = appQuery.value.trim().toLowerCase()
  return applications.value.filter(item => !term || item.name.toLowerCase().includes(term) || item.id.toLowerCase().includes(term))
})
const uninstallApp = computed(() => applications.value.find(item => item.id === uninstallId.value))
function conversationBytes (row: ConversationStorageSize) {
  return row.historyBytes + row.metadataBytes + row.logBytes
}
const conversations = computed(() => {
  const catalog = new Map(summaries.value.map(item => [item.id, item]))
  return (usage.value?.conversationSizes ?? []).flatMap(size => {
    const item = catalog.get(size.id)
    return item ? [{ ...item, ...size }] : []
  }).sort((a, b) => conversationBytes(b) - conversationBytes(a))
})
const folders = computed(() => (usage.value?.largestFolders ?? []).map(folder => {
  const target: CleanupTarget | undefined = folder.name === 'updates' ? 'installers' : folder.name === 'hot' ? 'hot' : undefined
  const projectId = /^projects[\\/](.+)$/.exec(folder.name)?.[1]
  const app = projectId && applications.value.find(item => item.id === projectId)
  return { ...folder, target, app }
}))

const reclaimable = computed(() => sum(CLEANUP_TARGETS))
const selectedBytes = computed(() => sum(selected.value))
const breakdown = computed(() => groups.map(([id, color]) => ({
  id, color, bytes: id === 'reclaimable' ? reclaimable.value : usage.value?.bytes[id] ?? 0
})))
const total = computed(() => breakdown.value.reduce((value, entry) => value + entry.bytes, 0))
const diskShare = computed(() => {
  const capacity = usage.value?.disk?.totalBytes
  if (!capacity) return ''
  const fraction = total.value / capacity
  if (fraction > 0 && fraction < 0.0001) return '<0.01%'
  return fraction.toLocaleString(locale.value, { style: 'percent', maximumFractionDigits: 2 })
})

function formatBytes (bytes: number) {
  const units = ['B', 'KB', 'MB', 'GB', 'TB', 'PB']
  let unit = 0
  while (bytes >= 1024 && unit < units.length - 1) {
    bytes /= 1024
    unit++
  }
  return `${bytes.toLocaleString(locale.value, { maximumFractionDigits: 2 })} ${units[unit]}`
}

async function scan () {
  if (busy.value) return
  scanning.value = true
  error.value = ''
  result.value = undefined
  removed.value = ''
  selected.value = []
  try {
    const api = storageApi()
    const [stats, apps, chats] = await Promise.allSettled([
      api.getStorageUsage(), api.listProjects(), api.listConversations()
    ])
    if (stats.status === 'rejected') throw stats.reason
    usage.value = stats.value
    appsError.value = apps.status === 'rejected'
    chatsError.value = chats.status === 'rejected'
    projects.value = apps.status === 'fulfilled' ? apps.value as Project[] : []
    summaries.value = chats.status === 'fulfilled' ? chats.value : []
  } catch {
    usage.value = undefined
    error.value = 'scanFailed'
  } finally {
    scanning.value = false
  }
}

function askToClean (targets: CleanupTarget[]) {
  pendingTargets.value = [...targets]
  confirming.value = true
}

async function clean () {
  const targets = pendingTargets.value
  if (busy.value || !sum(targets)) return
  cleaning.value = true
  let outcome: StorageCleanupResult | undefined
  try {
    outcome = await storageApi().cleanStorage(targets)
  } catch {
    // Even a failed request may have removed some files. Always recheck usage.
  } finally {
    cleaning.value = false
  }
  await scan()
  result.value = outcome
  if (!outcome) error.value = 'cleanupFailed'
}

function askToUninstall (id: string) {
  uninstallId.value = id
  uninstallDialog.value = true
}

async function uninstall () {
  const app = uninstallApp.value
  if (!app || busy.value) return
  uninstalling.value = true
  let success = false
  try {
    success = (await storageApi().deleteProject(app.id, 'storage')).success
  } catch {
    // Refresh even if the runtime failed partway through the uninstall.
  } finally {
    uninstalling.value = false
  }
  await scan()
  if (success) removed.value = app.name
  else error.value = 'uninstallFailed'
}

async function openFolder (folder?: string) {
  error.value = ''
  try {
    await storageApi().openStorageFolder(folder)
  } catch {
    error.value = 'openFailed'
  }
}

onMounted(scan)
</script>

<template>
  <div class="storage-panel">
    <div class="storage-content">
      <header class="storage-line">
        <h2>{{ t('settings.storage.title') }}</h2>
        <div class="actions">
          <UiButton v-if="usage" size="sm" variant="ghost" :title="usage.dataPath" @click="openFolder()">
            <UiIcon name="folder-open" />{{ t('settings.storage.openFolder') }}
          </UiButton>
          <UiButton size="sm" variant="secondary" class="storage-refresh" :disabled="busy" @click="scan">
            <UiIcon name="refresh" :class="{ 'animate-spin': scanning }" />{{ t('settings.storage.refresh') }}
          </UiButton>
        </div>
      </header>

      <div role="status" class="feedback">
        <p v-if="error" class="warning">{{ t('settings.storage.' + error) }}</p>
        <p v-if="scanning && !usage">{{ t('settings.storage.scanning') }}</p>
        <p v-if="usage?.partial">{{ t('settings.storage.partial') }}</p>
        <p v-if="removed" class="storage-result">
          <UiIcon name="success" />{{ t('settings.storage.uninstalled', { name: removed }) }}
        </p>
        <p v-if="result" class="storage-result" :class="{ warning: result.failed.length }">
          <UiIcon :name="result.failed.length ? 'alert' : 'success'" />
          {{ t('settings.storage.freed', { size: formatBytes(result.freedBytes) }) }}
          <span v-if="result.failed.length">
            {{ t('settings.storage.skipped', { items: result.failed.map(id => t('settings.storage.' + id)).join(' / ') }) }}
          </span>
        </p>
      </div>

      <template v-if="usage">
        <section class="summary" :aria-label="t('settings.storage.usage')">
          <div class="storage-line">
            <div>
              <p>{{ t('settings.storage.usage') }}</p>
              <strong class="storage-total">{{ formatBytes(total) }}</strong>
            </div>
            <div v-if="usage.disk" class="disk">
              <div>{{ t('settings.storage.disk', { free: formatBytes(usage.disk.freeBytes), total: formatBytes(usage.disk.totalBytes) }) }}</div>
              <p v-if="diskShare">{{ t('settings.storage.share', { percent: diskShare }) }}</p>
            </div>
          </div>
          <div class="bar" aria-hidden="true">
            <span v-for="item in breakdown" v-show="item.bytes" :key="item.id"
              :style="{ background: item.color, flexGrow: item.bytes }" />
          </div>
          <dl class="legend">
            <div v-for="item in breakdown" :key="item.id">
              <dt><i :style="{ background: item.color }" />{{ t('settings.storage.' + item.id) }}</dt>
              <dd>{{ formatBytes(item.bytes) }}</dd>
            </div>
          </dl>
        </section>

        <nav class="storage-views" :aria-label="t('settings.storage.title')">
          <UiButton v-for="tab in views" :key="tab" :data-storage-view="tab" size="sm"
            :aria-pressed="tab === view" :variant="tab === view ? 'card' : 'ghost'"
            :disabled="busy" @click="view = tab">
            {{ t('settings.storage.' + tab) }}
            <span v-if="tab === 'apps' && !appsError">{{ applications.length }}</span>
            <span v-if="tab === 'chats' && !chatsError">{{ conversations.length }}</span>
          </UiButton>
        </nav>

        <section v-if="view === 'clearSpace'" class="cleanup">
          <div class="storage-line">
            <div>
              <h3>{{ t('settings.storage.cleanup') }}</h3>
              <p>{{ t(reclaimable || usage.partial ? 'settings.storage.protection' : 'settings.storage.empty') }}</p>
            </div>
            <UiButton class="storage-clean" :disabled="busy || !selectedBytes" @click="askToClean(selected)">
              <UiIcon name="brush" />
              {{ t(cleaning ? 'settings.storage.cleaning' : 'settings.storage.clean') }}
              <span v-if="selectedBytes">{{ formatBytes(selectedBytes) }}</span>
            </UiButton>
          </div>
          <div class="choices">
            <label v-for="id in CLEANUP_TARGETS" :key="id" :class="{ available: usage.bytes[id] && !busy }">
              <UiCheckbox as-child>
                <input type="checkbox" :value="id" v-model="selected" :disabled="busy || !usage.bytes[id]" />
              </UiCheckbox>
              <span class="choice-text">
                <strong>{{ t('settings.storage.' + id) }}</strong>
                <span>{{ t('settings.storage.' + id + 'Hint', { days: LOG_RETENTION_DAYS }) }}</span>
              </span>
              <span class="size">{{ formatBytes(usage.bytes[id]) }}</span>
            </label>
          </div>
        </section>

        <section v-if="view === 'clearSpace' && folders.length" class="folders">
          <UiButton variant="ghost" size="row" class="folder-toggle" :aria-expanded="showFolders"
            aria-controls="storage-folders" @click="showFolders = !showFolders">
            <UiIcon name="chevron-right" :class="{ 'rotate-90': showFolders }" />
            {{ t('settings.storage.largestFolders') }}
          </UiButton>
          <div id="storage-folders" v-show="showFolders">
            <div v-for="folder in folders" :key="folder.name" class="folder-line">
              <UiButton variant="ghost" size="row" class="folder-row"
                :title="t('settings.storage.reveal', { name: folder.name })" @click="openFolder(folder.name)">
                <UiIcon name="folder" />
                <span class="min-w-0 flex-1 truncate">{{ folder.app ? folder.app.name : folder.name }}</span>
                <span class="size">{{ formatBytes(folder.bytes) }}</span>
                <UiIcon name="arrow-up-right" />
              </UiButton>
              <UiButton v-if="folder.target" size="xs" variant="secondary" :data-clean-target="folder.target"
                :title="t('settings.storage.' + folder.target + 'Hint')"
                :disabled="busy || !usage.bytes[folder.target]" @click="askToClean([folder.target])">
                {{ usage.bytes[folder.target] ? t('settings.storage.clearSize', { size: formatBytes(usage.bytes[folder.target]) }) : t('settings.storage.kept') }}
              </UiButton>
              <UiButton v-else-if="folder.app" size="xs" variant="ghost" :disabled="busy"
                @click="askToUninstall(folder.app.id)">{{ t('settings.storage.uninstall') }}</UiButton>
            </div>
          </div>
        </section>

        <section v-if="view === 'apps'" class="app-management">
          <div class="storage-line">
            <div>
              <h3>{{ t('settings.storage.apps') }}</h3>
              <p v-if="!appsError">{{ t('settings.storage.appSummary', { count: applications.length, size: formatBytes(appBytes) }) }}</p>
            </div>
            <UiInput v-model="appQuery" variant="search" class="app-search"
              :placeholder="t('settings.storage.appSearch')" :aria-label="t('settings.storage.appSearch')" />
          </div>
          <div class="app-list">
            <p v-if="appsError" class="empty">{{ t('settings.storage.listFailed') }}</p>
            <p v-else-if="!matchingApps.length" class="empty">
              {{ t(appQuery.trim() ? 'settings.storage.noMatchingApps' : 'settings.storage.noApps') }}
            </p>
            <article v-for="app in matchingApps" :key="app.id" class="storage-app">
              <ApplicationMark :app-id="app.id" :icon="app.icon" :type="app.type" :size="36" />
              <div class="min-w-0 flex-1">
                <div class="truncate font-medium" :title="app.name">{{ app.name }}</div>
                <p class="truncate" :title="app.id">
                  <span v-if="app.runtime?.status === 'running'" class="running">{{ t('settings.storage.running') }} · </span>{{ app.id }}
                </p>
              </div>
              <span class="size">{{ formatBytes(app.bytes) }}</span>
              <UiButton class="storage-uninstall" variant="ghost" size="sm" :disabled="busy" @click="askToUninstall(app.id)">
                <UiIcon name="trash" />{{ t('settings.storage.uninstall') }}
              </UiButton>
            </article>
          </div>
        </section>

        <template v-if="view === 'chats'">
          <p v-if="chatsError" class="empty">{{ t('settings.storage.listFailed') }}</p>
          <StorageConversations v-else :busy="busy" :conversations="conversations" :format-bytes="formatBytes"
            @busy="deletingChat = $event" @refresh="scan" />
        </template>

        <AlertDialog v-if="uninstallApp" v-model:open="uninstallDialog">
          <AlertDialogContent>
            <AlertDialogHeader>
              <AlertDialogTitle class="break-words">{{ t('settings.storage.uninstallTitle', { name: uninstallApp.name }) }}</AlertDialogTitle>
              <AlertDialogDescription>
                {{ t('settings.storage.uninstallHint', { size: formatBytes(uninstallApp.bytes) }) }}
              </AlertDialogDescription>
            </AlertDialogHeader>
            <div class="truncate text-ui-caption text-ui-muted" :title="uninstallApp.id">{{ uninstallApp.id }}</div>
            <AlertDialogFooter>
              <AlertDialogCancel class="uninstall-cancel">{{ t('common.cancel') }}</AlertDialogCancel>
              <AlertDialogAction class="uninstall-confirm" @click="uninstall">{{ t('settings.storage.uninstallConfirm') }}</AlertDialogAction>
            </AlertDialogFooter>
          </AlertDialogContent>
        </AlertDialog>

        <AlertDialog v-model:open="confirming">
          <AlertDialogContent>
            <AlertDialogHeader>
              <AlertDialogTitle>{{ t('settings.storage.confirm', { size: formatBytes(sum(pendingTargets)) }) }}</AlertDialogTitle>
              <AlertDialogDescription>{{ t('settings.storage.confirmHint') }}</AlertDialogDescription>
            </AlertDialogHeader>
            <div class="grid gap-2">
              <div v-for="id in pendingTargets" :key="id" class="storage-line">
                <span>{{ t('settings.storage.' + id) }}</span>
                <span class="size">{{ formatBytes(usage.bytes[id]) }}</span>
              </div>
            </div>
            <AlertDialogFooter>
              <AlertDialogCancel class="storage-cancel">{{ t('common.cancel') }}</AlertDialogCancel>
              <AlertDialogAction class="storage-confirm" @click="clean">{{ t('settings.storage.confirmAction') }}</AlertDialogAction>
            </AlertDialogFooter>
          </AlertDialogContent>
        </AlertDialog>
      </template>
    </div>
  </div>
</template>

<style scoped>
@reference '../../../tailwind.css';

.storage-panel {
  container-type: inline-size;
  @apply h-full overflow-auto text-left text-ui-body text-ui-ink;
  font-variant-numeric: tabular-nums;
}
.storage-content { @apply mx-auto max-w-[880px] p-6; }
.storage-line { @apply flex flex-wrap items-center justify-between gap-3; }
.actions { @apply flex items-center gap-2; }
h2, h3, p, dl, dd { margin: 0; }
h2 { @apply text-ui-title font-semibold text-(--app-text-strong); }
h3 { @apply text-ui-section font-semibold; }
p, .choice-text > span { @apply text-ui-caption text-ui-muted; }
.feedback p { @apply mt-3; }
.feedback .warning { color: var(--app-danger); }
.storage-result { @apply flex items-center gap-1.5 text-ui-ink; }
.storage-result :deep(svg) { @apply size-4; color: var(--app-success); }
.storage-result.warning :deep(svg) { color: inherit; }
.summary, .choices { @apply rounded-[var(--ui-radius-card)] bg-ui-surface; }
.summary { @apply mt-5 p-6; }
.storage-total { @apply mt-1 block text-[28px] leading-8 font-semibold; }
.disk { @apply text-right; }
.disk p, h3 + p { @apply mt-1; }
.bar { @apply my-5 flex h-3 gap-0.5 overflow-hidden rounded-full bg-ui-field; }
.bar span { min-width: 2px; }
.legend { @apply grid grid-cols-3 gap-x-7 gap-y-3; }
.legend > div, dt { @apply flex items-center gap-2; }
.legend > div { @apply justify-between; }
dt { @apply text-ui-caption text-ui-muted; }
dt i { @apply size-2.5 shrink-0 rounded-full; }
dd, .size { @apply whitespace-nowrap font-medium; }
.storage-views { @apply my-5 flex w-fit max-w-full flex-wrap gap-1 rounded-[var(--ui-radius-control)] bg-ui-field p-1; }
.storage-views span { @apply text-ui-caption text-ui-muted; }
.storage-views [aria-pressed=true] { @apply text-ui-accent; }
.storage-line > div:first-child, h3 { text-align: left; }
.app-search { @apply w-[240px] max-w-full; }
.app-list { @apply mt-3 overflow-hidden rounded-[var(--ui-radius-card)] bg-ui-surface; }
.storage-app { @apply flex items-center gap-3 px-5 py-3; }
.storage-app + .storage-app { border-top: 1px solid var(--ui-stroke); }
.storage-uninstall { color: var(--app-danger); }
.running { color: var(--app-success); }
.empty { @apply p-6 text-center; }
.choices { @apply mt-3 overflow-hidden; }
.choices label { @apply flex min-h-8 items-center gap-3 px-6 py-3; }
.choices label + label { border-top: 1px solid var(--ui-stroke); }
.choices label.available { @apply cursor-pointer hover:bg-ui-field; }
.choice-text { @apply grid flex-1 gap-0.5; }
.choice-text strong { @apply font-medium; }
.folders { @apply mt-4; }
.folder-toggle { @apply w-full; }
.folder-line { @apply flex items-center gap-1; }
.folder-row { @apply min-w-0 flex-1 flex-nowrap; }
.folder-line > :last-child:not(.folder-row) { @apply min-w-20; }
@container (max-width: 760px) {
  .legend { grid-template-columns: repeat(2, minmax(0, 1fr)); }
}
@container (max-width: 480px) {
  .storage-content, .summary { padding: 16px; }
  .legend { grid-template-columns: 1fr; }
  .disk { text-align: left; }
  .choices label { padding-inline: 16px; }
  .storage-app { gap: 6px; padding-inline: 10px; }
  .storage-views button { padding-inline: 8px; }
}
</style>
