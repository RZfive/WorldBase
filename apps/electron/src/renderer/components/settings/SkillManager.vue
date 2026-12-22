<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import { useI18n } from 'vue-i18n'
import UiIcon from '../ui/icon/UiIcon.vue'
import UiButton from '../ui/button/Button.vue'
import UiButtonGroup from '../ui/button-group/ButtonGroup.vue'
import UiInput from '../ui/input/Input.vue'
import ConfirmDialog from '../launchpad/ConfirmDialog.vue'
import SkillFileTree from './SkillFileTree.vue'

const props = defineProps<{ initialSkillId?: string }>()
const emit = defineEmits<{ (event: 'open-mcp', serverId: string): void }>()
const { t, locale } = useI18n()
const skills = ref<SkillInfo[]>([])
const library = ref<HTMLElement>()
const expanded = ref('')
const source = ref<'all' | 'local' | 'mcp'>('all')
const search = ref('')
const showHelp = ref(false)
const loading = ref(false)
const loadError = ref(false)
const installing = ref<'file' | 'folder' | null>(null)
const deleting = ref(false)
const pendingRemoval = ref<SkillInfo>()
const busy = computed(() => !!installing.value || deleting.value)
const status = ref('')
let refreshPending = false
const errors = ref<string[]>([])
let unsubscribe: (() => void) | undefined
let request = 0
let pendingTarget = props.initialSkillId

const matches = computed(() => {
  const query = search.value.trim().toLowerCase()
  if (!query) return skills.value
  return skills.value.filter(skill =>
    [skill.name, skill.description, skill.mcp?.serverName, skill.mcp?.serverId, skill.mcp?.uri, ...skill.tools]
      .some(value => value?.toLowerCase().includes(query)) ||
    skill.files.some(file => file.relativePath.toLowerCase().includes(query))
  )
})

// A server may publish the same name from several different directories.
const repeatedNames = computed(() => {
  const seen = new Set<string>()
  const repeated = new Set<string>()
  for (const skill of skills.value) {
    if (seen.has(skill.name)) repeated.add(skill.name)
    seen.add(skill.name)
  }
  return repeated
})

const sources = computed(() => {
  const total = matches.value.length
  const remote = matches.value.filter(skill => skill.mcp).length
  return [
    { id: 'all', count: total },
    { id: 'local', count: total - remote },
    { id: 'mcp', count: remote }
  ] as const
})
const filteredSkills = computed(() => source.value === 'all'
  ? matches.value
  : matches.value.filter(skill => skill.mcp ? source.value === 'mcp' : source.value === 'local'))

function resetFilters () {
  source.value = 'all'
  search.value = ''
}

async function loadSkills () {
  if (!window.electronAPI) return
  refreshPending = false
  const current = ++request
  loading.value = true
  try {
    const next = await window.electronAPI.listSkills()
    if (current !== request) return
    skills.value = next
    loadError.value = false
    if (!next.some(skill => skill.id === expanded.value)) expanded.value = ''
    if (pendingTarget) {
      const id = pendingTarget
      pendingTarget = undefined
      resetFilters()
      if (next.some(skill => skill.id === id)) {
        expanded.value = id
        await nextTick()
        library.value?.querySelector('.is-expanded')?.scrollIntoView({ block: 'nearest' })
      } else {
        errors.value = [t('settings.skills.unavailable')]
      }
    }
  } catch {
    if (current === request) loadError.value = true
  } finally {
    if (current === request) loading.value = false
  }
}

function clearFeedback () {
  status.value = ''
  errors.value = []
}

async function install (kind: 'file' | 'folder') {
  if (busy.value || !window.electronAPI) return
  installing.value = kind
  clearFeedback()
  try {
    const { imported, errors: failed } = await window.electronAPI.importSkills(kind)
    errors.value = failed.map(item => item.source + ' · ' + item.message)
    if (imported.length) {
      status.value = t('settings.skills.importSuccess', imported.length)
      resetFilters()
      expanded.value = imported.length === 1 ? imported[0].id : ''
      await loadSkills()
    }
  } catch (error) {
    errors.value = [error instanceof Error ? error.message : t('settings.skills.importError')]
  } finally {
    installing.value = null
    if (refreshPending) void loadSkills()
  }
}

async function removeSkill () {
  const skill = pendingRemoval.value
  if (!skill || skill.readOnly || skill.mcp || busy.value || !window.electronAPI) return
  pendingRemoval.value = undefined
  deleting.value = true
  clearFeedback()
  try {
    if (!await window.electronAPI.deleteSkill(skill.id)) throw new Error()
    status.value = t('settings.skills.deleteSuccess', { name: skill.name })
    await loadSkills()
  } catch {
    errors.value = [t('settings.skills.deleteError')]
  } finally {
    deleting.value = false
    if (refreshPending) void loadSkills()
  }
}

async function reveal (skill: SkillInfo) {
  if (skill.mcp || !skill.entryFile) return
  clearFeedback()
  try {
    if (!await window.electronAPI?.revealSkill(skill.id)) throw new Error()
  } catch {
    errors.value = [t('settings.skills.revealError')]
  }
}

function formattedDate (date: string) {
  if (!Number.isFinite(Date.parse(date))) return ''
  return new Date(date).toLocaleDateString(locale.value, { year: 'numeric', month: 'short', day: 'numeric' })
}

function fileSize (bytes: number) {
  if (bytes < 1024) return bytes + ' B'
  if (bytes < 1024 * 1024) return (bytes / 1024).toFixed(1) + ' KB'
  return (bytes / (1024 * 1024)).toFixed(1) + ' MB'
}

watch(() => props.initialSkillId, id => {
  pendingTarget = id
  if (id) {
    clearFeedback()
    void loadSkills()
  }
})

onMounted(() => {
  void loadSkills()
  unsubscribe = window.electronAPI?.onSkillsChanged?.(() => {
    if (busy.value) refreshPending = true
    else void loadSkills()
  })
})
onBeforeUnmount(() => {
  request++
  unsubscribe?.()
})
</script>

<template>
  <section class="skill-panel">
    <div class="skill-content">
      <header class="heading">
        <div>
          <h2>{{ t('settings.skills.title') }}</h2>
          <p>{{ t('settings.skills.description') }}</p>
        </div>
        <div class="actions">
          <UiButton size="sm" :disabled="busy" :title="t('settings.skills.folderHint')" @click="install('folder')">
            <UiIcon :name="installing === 'folder' ? 'hourglass' : 'folder-open'" />
            {{ t(installing === 'folder' ? 'settings.skills.installing' : 'settings.skills.installFolder') }}
          </UiButton>
          <UiButton variant="secondary" size="sm" :disabled="busy" :title="t('settings.skills.fileHint')" @click="install('file')">
            <UiIcon :name="installing === 'file' ? 'hourglass' : 'file'" />
            {{ t(installing === 'file' ? 'settings.skills.installing' : 'settings.skills.installFile') }}
          </UiButton>
          <UiButton variant="ghost" size="icon-sm" :aria-expanded="showHelp"
            :title="t('settings.skills.help')" :aria-label="t('settings.skills.help')" @click="showHelp = !showHelp">
            <UiIcon name="help" />
          </UiButton>
        </div>
      </header>

      <div v-if="showHelp" class="help">
        <p><UiIcon name="folder-open" />{{ t('settings.skills.folderHint') }}</p>
        <p><UiIcon name="file" />{{ t('settings.skills.fileHint') }}</p>
        <p><UiIcon name="plug" />{{ t('settings.skills.mcpHint') }}</p>
      </div>

      <div v-if="status || errors.length" class="feedback" role="status">
        <div class="min-w-0 flex-1">
          <div v-if="status" class="success"><UiIcon name="success" />{{ status }}</div>
          <ul v-if="errors.length" class="errors" role="alert">
            <li v-for="(error, index) in errors" :key="index"><UiIcon name="alert" />{{ error }}</li>
          </ul>
        </div>
        <UiButton variant="ghost" size="icon-xs" :aria-label="t('common.close')" @click="clearFeedback"><UiIcon name="x" /></UiButton>
      </div>

      <div class="toolbar">
        <UiButtonGroup variant="segmented" class="filters" :aria-label="t('settings.skills.source')">
          <UiButton v-for="filter in sources" :key="filter.id" variant="ghost"
            :aria-pressed="source === filter.id" @click="source = filter.id">
            {{ t('settings.skills.sources.' + filter.id) }}
            <span class="count">{{ filter.count }}</span>
          </UiButton>
        </UiButtonGroup>
        <div class="search-actions">
          <UiInput v-model="search" variant="search" class="skill-search"
            :placeholder="t('settings.skills.search')" :aria-label="t('settings.skills.search')"
            @keydown.esc.stop="search = ''">
            <template #trailing>
              <UiButton v-if="search" variant="ghost" size="icon-xs" :aria-label="t('common.clear')" @click="search = ''">
                <UiIcon name="x" />
              </UiButton>
            </template>
          </UiInput>
          <UiButton variant="ghost" size="icon" :disabled="busy || loading"
            :title="t('common.refresh')" :aria-label="t('common.refresh')" @click="loadSkills">
            <UiIcon name="refresh" :class="{ 'animate-spin': loading }" />
          </UiButton>
        </div>
      </div>

      <div v-if="loadError" class="load-error" role="alert">
        {{ t('settings.skills.loadError') }}
        <UiButton size="xs" variant="secondary" :disabled="loading" @click="loadSkills">{{ t('common.retry') }}</UiButton>
      </div>
      <div v-if="loading && !skills.length" class="empty" role="status">{{ t('settings.skills.loading') }}</div>
      <div v-else-if="!filteredSkills.length && !loadError" class="empty">
        <template v-if="search.trim()">
          <UiIcon name="search" />
          <h3>{{ t('settings.skills.noResults') }}</h3>
          <UiButton variant="link" size="sm" @click="resetFilters">{{ t('settings.skills.reset') }}</UiButton>
        </template>
        <template v-else>
          <UiIcon :name="source === 'mcp' ? 'plug' : 'puzzle'" />
          <h3>{{ t(source === 'mcp' ? 'settings.skills.emptyMcp' : 'settings.skills.emptyTitle') }}</h3>
          <p>{{ t(source === 'mcp' ? 'settings.skills.mcpHint' : 'settings.skills.emptyHint') }}</p>
          <UiButton v-if="source !== 'local'" variant="secondary" size="sm" @click="emit('open-mcp', '')">
            {{ t('settings.skills.openMcp') }}<UiIcon name="arrow-right" />
          </UiButton>
        </template>
      </div>

      <div v-else-if="filteredSkills.length" ref="library" class="library">
        <article v-for="skill in filteredSkills" :key="skill.id" :class="{ 'is-expanded': expanded === skill.id }">
          <UiButton class="summary" variant="ghost" size="row" :aria-expanded="expanded === skill.id"
            @click="expanded = expanded === skill.id ? '' : skill.id">
            <span class="mark" :class="{ remote: skill.mcp }">
              <UiIcon :name="skill.mcp ? 'plug' : skill.fileCount > 1 ? 'package' : 'document'" />
            </span>
            <span class="summary-text">
              <span class="title-line">
                <strong>{{ skill.name }}</strong>
                <span v-if="skill.mcp" class="origin remote" :title="skill.mcp.uri">MCP · {{ skill.mcp.serverName }}</span>
                <span v-else class="origin">{{ t(skill.readOnly ? 'settings.skills.local' : 'settings.skills.installed') }}</span>
                <span v-if="skill.readOnly || skill.mcp">{{ t('settings.skills.readOnly') }}</span>
                <span v-if="skill.mcp?.dynamic" class="dynamic">{{ t('settings.skills.dynamic') }}</span>
              </span>
              <code v-if="skill.mcp && repeatedNames.has(skill.name) && expanded !== skill.id" class="truncate" :title="skill.mcp.uri">
                {{ skill.mcp.uri }}
              </code>
              <span v-if="skill.description" :class="{ 'line-clamp-2': expanded !== skill.id }">{{ skill.description }}</span>
            </span>
            <span v-if="skill.fileCount && !skill.mcp?.dynamic" class="count file-count">{{ t('settings.skills.fileCount', skill.fileCount) }}</span>
            <UiIcon name="chevron-right" class="arrow" :class="{ 'rotate-90': expanded === skill.id }" />
          </UiButton>

          <div v-if="expanded === skill.id" class="details">
            <div v-if="skill.mcp" class="remote-info">
              <code>{{ skill.mcp.uri }}</code>
              <UiButton variant="link" size="xs" @click="emit('open-mcp', skill.mcp.serverId)">
                {{ t('settings.skills.viewServer') }}<UiIcon name="arrow-up-right" />
              </UiButton>
            </div>
            <p v-if="skill.mcp?.dynamic" class="dynamic">{{ t('settings.skills.dynamicHint') }}</p>
            <p v-if="skill.tools.length">{{ t('settings.skills.tools') }} · {{ skill.tools.join(t('settings.skills.listDelimiter')) }}</p>
            <div v-if="skill.files.length" class="files-heading">
              <strong>{{ t('settings.skills.fileList') }}</strong>
              <span v-if="!skill.mcp?.dynamic" class="meta">
                <span>{{ t('settings.skills.fileCount', skill.fileCount) }}</span>
                <span v-if="skill.scripts.length">{{ t('settings.skills.scriptCount', skill.scripts.length) }}</span>
                <span>{{ fileSize(skill.files.reduce((sum, file) => sum + file.size, 0)) }}</span>
              </span>
              <UiButton v-if="!skill.mcp && skill.entryFile" size="xs" variant="ghost" @click="reveal(skill)">
                <UiIcon name="folder-open" />{{ t('settings.skills.reveal') }}
              </UiButton>
            </div>
            <SkillFileTree v-if="skill.files.length" :skill="skill" :format-size="fileSize" />
            <div v-if="!skill.mcp && !skill.readOnly" class="installed-info">
              <p v-if="formattedDate(skill.createdAt)">
                {{ t('settings.skills.installedOn', { date: formattedDate(skill.createdAt) }) }}
              </p>
              <UiButton variant="ghost" size="xs" class="uninstall" :disabled="busy"
                :aria-label="t('settings.skills.deleteTitle') + ' ' + skill.name" @click="pendingRemoval = skill">
                <UiIcon name="trash" />{{ t('settings.skills.deleteTitle') }}
              </UiButton>
            </div>
          </div>
        </article>
      </div>
    </div>
    <ConfirmDialog :visible="!!pendingRemoval"
      :message="t('settings.skills.deleteConfirm', { name: pendingRemoval?.name || '' })"
      @cancel="pendingRemoval = undefined" @confirm="removeSkill" />
  </section>
</template>

<style scoped>
@reference '../../../tailwind.css';

.skill-panel { @apply h-full overflow-auto text-left text-ui-body text-ui-ink; }
.skill-content { @apply mx-auto max-w-[1000px] p-6; overflow-wrap: anywhere; }
.heading, .toolbar, .files-heading, .load-error, .remote-info, .installed-info { @apply flex flex-wrap items-center justify-between gap-3; }
h2 { @apply text-ui-title font-semibold text-(--app-text-strong); }
h3 { @apply text-ui-section font-semibold; }
p, .summary-text, .count, .feedback, .files-heading, .remote-info { @apply text-ui-caption text-ui-muted; }
h2 + p, h3 + p { @apply mt-1; }
.actions { @apply flex flex-wrap items-center gap-2; }
.feedback, .load-error, .help { @apply mt-3 rounded-[var(--ui-radius-control)] bg-ui-surface py-2 pr-2 pl-4; }
.help p { @apply flex items-start gap-2 py-1; }
.help svg { @apply mt-0.5; }
.feedback { @apply flex items-start gap-2; }
.success, .errors li { @apply flex min-h-7 items-center gap-2; }
.success svg { color: var(--app-success); }
.errors { @apply max-h-28 list-none overflow-auto; }
.errors svg, .uninstall:hover { color: var(--app-danger); }
.toolbar { @apply mt-6 mb-3 gap-2; }
.filters { @apply max-w-full flex-wrap; }
.search-actions { @apply flex min-w-0 flex-1 items-center justify-end gap-2; flex-basis: 260px; }
.count { @apply tabular-nums; }
.skill-search { @apply min-w-0 flex-1 max-w-[280px]; }
.empty, .library { @apply rounded-[var(--ui-radius-card)] bg-ui-surface; }
.empty { @apply px-6 py-12 text-center; }
.empty > svg { @apply mb-3 size-8 text-ui-accent; }
.empty > button { @apply mt-3; }
article { @apply scroll-my-4 p-2; }
article + article { border-top: 1px solid var(--ui-stroke); }
.summary { @apply w-full min-w-0 gap-3 py-3; }
.mark { @apply grid size-9 shrink-0 place-items-center rounded-[var(--ui-radius-sm)] bg-ui-field text-ui-muted; }
.mark :deep(svg) { @apply size-5; }
.summary-text { @apply flex min-w-0 flex-1 flex-col gap-1; }
.title-line { @apply flex flex-wrap items-center gap-x-2 gap-y-1; }
.title-line strong { @apply text-ui-body font-semibold text-ui-ink; }
.origin { @apply rounded-[var(--ui-radius-xs)] bg-ui-field px-1.5 py-0.5; }
.remote { @apply bg-(--app-accent-soft) text-ui-accent; }
.dynamic { color: var(--app-warning, var(--app-text-strong)); }
.file-count { @apply shrink-0; }
.arrow { @apply transition-transform motion-reduce:transition-none; }
.details { @apply px-3 pb-2 pl-[60px]; }
.remote-info { @apply mb-1 gap-1; }
.remote-info code { @apply min-w-0 flex-1 select-text; }
.files-heading { @apply my-1 min-h-7 justify-start gap-x-2 gap-y-1; }
.files-heading strong { @apply font-medium text-ui-ink; }
.meta { @apply mr-auto flex flex-wrap gap-x-2 tabular-nums; }
.meta span + span::before { content: '·'; margin-right: 8px; }
.installed-info { @apply mt-2; }
.uninstall { @apply ml-auto; }
@container settings-content (width < 740px) {
  .search-actions { @apply basis-full; }
  .skill-search { @apply max-w-full; }
  .details { @apply pl-3; }
}
@container settings-content (width < 540px) {
  .skill-content { @apply p-4; }
  .summary { @apply gap-2 px-2; }
  .file-count, .mark { display: none; }
  .details { @apply px-2; }
}
@container settings-content (width < 380px) {
  .actions { @apply gap-1; }
  .actions button[data-size="sm"] { @apply px-2; }
}
</style>
