<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref } from 'vue'
import { useI18n } from 'vue-i18n'
import UiIcon from '../ui/icon/UiIcon.vue'
import UiButton from '../ui/button/Button.vue'
import UiInput from '../ui/input/Input.vue'
import ConfirmDialog from '../launchpad/ConfirmDialog.vue'
import SkillFileTree from './SkillFileTree.vue'

const { t, locale } = useI18n()
const skills = ref<SkillInfo[]>([])
const expanded = ref('')
const search = ref('')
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

const filteredSkills = computed(() => {
  const query = search.value.trim().toLowerCase()
  if (!query) return skills.value
  return skills.value.filter(skill =>
    [skill.name, skill.description, ...skill.tools].some(value => value.toLowerCase().includes(query)) ||
    skill.files.some(file => file.relativePath.toLowerCase().includes(query))
  )
})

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
      search.value = ''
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
  if (!skill || busy.value || !window.electronAPI) return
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

async function reveal (id: string) {
  clearFeedback()
  try {
    if (!await window.electronAPI?.revealSkill(id)) throw new Error()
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

onMounted(() => {
  void loadSkills()
  unsubscribe = window.electronAPI?.onSkillsChanged?.(() => {
    if (busy.value) refreshPending = true
    else void loadSkills()
  })
})
onBeforeUnmount(() => unsubscribe?.())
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
          <UiButton size="sm" :disabled="busy" @click="install('folder')">
            <UiIcon name="folder-open" />
            {{ t(installing === 'folder' ? 'settings.skills.installing' : 'settings.skills.installFolder') }}
          </UiButton>
          <UiButton variant="secondary" size="sm" :disabled="busy" @click="install('file')">
            <UiIcon name="file" />
            {{ t(installing === 'file' ? 'settings.skills.installing' : 'settings.skills.installFile') }}
          </UiButton>
        </div>
      </header>

      <div class="hint">
        <UiIcon name="info" />
        <div>
          <p>{{ t('settings.skills.folderHint') }}</p>
          <p>{{ t('settings.skills.fileHint') }}</p>
        </div>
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
        <h3>{{ t('settings.skills.installed') }} <span>{{ skills.length }}</span></h3>
        <UiInput v-if="skills.length || search" v-model="search" variant="search" class="skill-search"
          :placeholder="t('settings.skills.search')" :aria-label="t('settings.skills.search')">
          <template #trailing>
            <UiButton v-if="search" variant="ghost" size="icon-xs" :aria-label="t('common.clear')" @click="search = ''">
              <UiIcon name="x" />
            </UiButton>
          </template>
        </UiInput>
        <UiButton variant="ghost" size="icon-sm" :disabled="busy || loading"
          :title="t('common.refresh')" :aria-label="t('common.refresh')" @click="loadSkills">
          <UiIcon name="refresh" :class="{ 'animate-spin': loading }" />
        </UiButton>
      </div>

      <div v-if="loadError" class="load-error" role="alert">
        {{ t('settings.skills.loadError') }}
        <UiButton size="xs" variant="secondary" :disabled="loading" @click="loadSkills">{{ t('common.retry') }}</UiButton>
      </div>
      <div v-if="loading && !skills.length" class="empty">{{ t('settings.skills.loading') }}</div>
      <div v-else-if="!skills.length && !loadError" class="empty">
        <UiIcon name="puzzle" />
        <h3>{{ t('settings.skills.emptyTitle') }}</h3>
        <p>{{ t('settings.skills.emptyHint') }}</p>
      </div>
      <div v-else-if="skills.length && !filteredSkills.length" class="empty">
        <UiIcon name="search" />
        <h3>{{ t('settings.skills.noResults') }}</h3>
        <UiButton variant="link" size="sm" @click="search = ''">{{ t('common.clear') }}</UiButton>
      </div>

      <div v-else class="library">
        <article v-for="skill in filteredSkills" :key="skill.id">
          <div class="skill-row">
            <UiButton class="summary" variant="ghost" size="row" :aria-expanded="expanded === skill.id"
              @click="expanded = expanded === skill.id ? '' : skill.id">
              <span class="mark"><UiIcon :name="skill.fileCount > 1 ? 'package' : 'document'" /></span>
              <span class="summary-text">
                <strong>{{ skill.name }}</strong>
                <span v-if="skill.description" :class="{ 'line-clamp-2': expanded !== skill.id }">{{ skill.description }}</span>
                <span class="meta">
                  <span v-if="skill.readOnly">{{ t('settings.skills.local') }}</span>
                  <span v-if="skill.fileCount">{{ t('settings.skills.fileCount', skill.fileCount) }}</span>
                  <span v-if="skill.scripts.length">{{ t('settings.skills.scriptCount', skill.scripts.length) }}</span>
                  <span v-if="skill.fileCount">{{ fileSize(skill.files.reduce((sum, file) => sum + file.size, 0)) }}</span>
                </span>
              </span>
              <UiIcon name="chevron-right" class="arrow" :class="{ 'rotate-90': expanded === skill.id }" />
            </UiButton>
            <UiButton v-if="!skill.readOnly" variant="ghost" size="icon-sm" class="uninstall" :disabled="busy"
              :title="t('settings.skills.deleteTitle')" :aria-label="t('settings.skills.deleteTitle') + ' ' + skill.name"
              @click="pendingRemoval = skill"><UiIcon name="trash" /></UiButton>
          </div>

          <div v-if="expanded === skill.id" class="details">
            <p v-if="skill.tools.length">{{ t('settings.skills.tools') }} · {{ skill.tools.join(t('settings.skills.listDelimiter')) }}</p>
            <div v-if="skill.files.length" class="files-heading">
              <strong>{{ t('settings.skills.fileList') }}</strong>
              <UiButton v-if="skill.entryFile" size="xs" variant="ghost" @click="reveal(skill.id)">
                <UiIcon name="folder-open" />{{ t('settings.skills.reveal') }}
              </UiButton>
            </div>
            <SkillFileTree v-if="skill.files.length" :skill="skill" :format-size="fileSize" />
            <p v-if="formattedDate(skill.createdAt)" class="installed-date">
              {{ t('settings.skills.installedOn', { date: formattedDate(skill.createdAt) }) }}
            </p>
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
.skill-content { @apply mx-auto max-w-[880px] p-6; overflow-wrap: anywhere; }
.heading, .toolbar, .skill-row, .files-heading, .load-error { @apply flex items-center justify-between gap-3; }
.heading { @apply flex-wrap; }
h2 { @apply text-ui-title font-semibold text-(--app-text-strong); }
h3 { @apply text-ui-section font-semibold; }
p, .hint, .summary-text, .toolbar span, .feedback { @apply text-ui-caption text-ui-muted; }
h2 + p, h3 + p { @apply mt-1; }
.actions { @apply flex flex-wrap gap-2; }
.hint { @apply mt-4 flex items-start gap-2; }
.hint > svg { @apply mt-0.5 size-4; }
.feedback, .load-error { @apply mt-3 rounded-[var(--ui-radius-control)] bg-ui-surface py-2 pr-2 pl-4; }
.feedback { @apply flex items-start gap-2; }
.success, .errors li { @apply flex min-h-7 items-center gap-2; }
.success svg { color: var(--app-success); }
.errors { @apply max-h-28 list-none overflow-auto; }
.errors svg, .uninstall:hover { color: var(--app-danger); }
.toolbar { @apply mt-6 mb-3 min-h-9 gap-2; }
.toolbar h3 { @apply mr-auto shrink-0; }
.toolbar span { @apply ml-1 font-medium tabular-nums; }
.skill-search { @apply w-[260px]; }
.empty, .library { @apply rounded-[var(--ui-radius-card)] bg-ui-surface; }
.empty { @apply px-6 py-12 text-center; }
.empty > svg { @apply mb-3 size-8 text-ui-accent; }
article + article { border-top: 1px solid var(--ui-stroke); }
.skill-row { @apply gap-1 p-2 pr-4; }
.summary { @apply min-w-0 flex-1 gap-3 py-3; }
.mark { @apply grid size-9 shrink-0 place-items-center rounded-[var(--ui-radius-sm)] bg-(--app-accent-soft) text-ui-accent; }
.mark :deep(svg) { @apply size-5; }
.summary-text { @apply flex min-w-0 flex-1 flex-col gap-1; }
.summary-text strong { @apply text-ui-body font-semibold text-ui-ink; }
.meta { @apply flex flex-wrap gap-x-2 tabular-nums; }
.meta span + span::before { content: '·'; margin-right: 8px; }
.arrow { @apply transition-transform motion-reduce:transition-none; }
.details { @apply px-5 pb-4 pl-[68px]; }
.files-heading { @apply my-1 text-ui-caption; }
.installed-date { @apply mt-2; }
@container settings-content (width < 540px) {
  .skill-content { @apply p-4; }
  .skill-row { @apply pr-2; }
  .summary { @apply gap-2 px-2; }
  .details { @apply px-4; }
  .mark { display: none; }
}
</style>
