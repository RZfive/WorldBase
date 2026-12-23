<script setup lang="ts">
import { computed, inject, onBeforeUnmount, ref, shallowRef, watch } from 'vue'
import { useI18n } from 'vue-i18n'
import type { BotWorkspaceInfo } from '../../../../shared/bot-workspace'
import type { LongTermGoalRun, LongTermGoalConversationTurn } from '../../../../shared/long-term-goal-types'
import { openWorkspaceFileKey } from '../../workspace/workspace-file'
import UiButton from '../../ui/button/Button.vue'
import UiButtonGroup from '../../ui/button-group/ButtonGroup.vue'
import UiIcon from '../../ui/icon/UiIcon.vue'
import UiInput from '../../ui/input/Input.vue'
import { formatFileSize } from '../panel/attachment-utils'
import { copyTextToClipboard } from '../export-utils'
import { botRunReferences, type BotProject } from '../panel/bot-workspace'
import BotOutputFiles from './BotOutputFiles.vue'
import BotProjects from './BotProjects.vue'

const props = defineProps<{
  goal: LongTermGoalDefinition
  projects: BotProject[]
  runs: LongTermGoalRun[]
  turns: LongTermGoalConversationTurn[]
}>()
const emit = defineEmits<{ report: [id: string]; history: []; close: []; openLink: [url: string] }>()
const { t, locale } = useI18n()
const preferences = 'chatUi.bot.preferences.'
const host = inject(openWorkspaceFileKey, null)
const info = shallowRef<BotWorkspaceInfo>()
const loading = ref(false)
const error = ref('')
const copied = ref(false)
const mode = ref<'files' | 'outputs'>('files')
const query = ref('')
const needle = computed(() => query.value.trim().toLocaleLowerCase())
const expanded = ref(new Set<string>())
let version = 0
let timer: ReturnType<typeof setTimeout>
onBeforeUnmount(() => {
  version++
  clearTimeout(timer)
})

async function refresh () {
  const token = ++version
  loading.value = true
  error.value = ''
  try {
    const result = await window.electronAPI?.getBotWorkspaceInfo(props.goal.id)
    if (!result || result.goalId !== props.goal.id) throw new Error()
    if (token === version) info.value = result
  } catch {
    if (token === version) error.value = t(preferences + 'workspaceLoadFailed')
  } finally {
    if (token === version) loading.value = false
  }
}

watch(() => props.goal.id, () => {
  expanded.value.clear()
  info.value = undefined
  query.value = ''
  void refresh()
}, { immediate: true })
watch(() => [props.runs[0]?.finishedAt, props.turns[0]?.id].join(':'), () => { void refresh() })

async function openFolder (path?: string) {
  error.value = ''
  try {
    if (path) {
      if (!window.electronAPI?.openProjectDirectory) throw new Error()
      await window.electronAPI.openProjectDirectory(path, 'file-manager')
    } else {
      const result = await window.electronAPI?.openBotWorkspaceFolder(props.goal.id)
      if (!result?.ok) throw new Error(result?.error)
    }
  } catch (e) {
    error.value = t(preferences + 'workspaceOpenFailed', { error: e instanceof Error ? e.message : '' })
  }
}
async function copyPath () {
  if (!info.value) return
  try {
    await copyTextToClipboard(info.value.rootPath)
    copied.value = true
    clearTimeout(timer)
    timer = setTimeout(() => { copied.value = false }, 1600)
  } catch { error.value = t('chatUi.docCopyFailed') }
}

type Entry = BotWorkspaceInfo['entries'][number]
const rows = computed(() => {
  const list: Array<{ entry: Entry; depth: number }> = []
  const search = needle.value
  function walk (entries: Entry[], depth: number) {
    for (const entry of entries) {
      if (!search || (entry.type === 'file' && entry.path.toLocaleLowerCase().includes(search))) list.push({ entry, depth })
      if (entry.children && (search || expanded.value.has(entry.path))) walk(entry.children, depth + 1)
    }
  }
  walk(info.value?.entries || [], 0)
  return list
})
function activate (entry: Entry) {
  if (entry.type === 'file') return host?.follow(entry.path, { exact: true })
  if (expanded.value.has(entry.path)) expanded.value.delete(entry.path)
  else expanded.value.add(entry.path)
}

const groups = computed(() => [
  ...props.runs.map(run => ({ at: run.startedAt, source: run, run })),
  ...props.turns.filter(turn => turn.role === 'assistant' && turn.outputFiles?.length)
    .map(turn => ({ at: turn.createdAt, source: turn, run: undefined }))
].sort((a, b) => b.at.localeCompare(a.at)))
const matchingGroups = computed(() => groups.value.filter(({ source, run }) => {
  if (!needle.value) return true
  const paths = source.outputFiles?.length ? source.outputFiles.map(file => file.path) : run ? botRunReferences(run) : []
  return paths.some(path => path.toLocaleLowerCase().includes(needle.value))
}))
const limit = ref(10)
watch(needle, () => { limit.value = 10 })
const date = computed(() => new Intl.DateTimeFormat(locale.value, {
  month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23'
}))
</script>

<template>
  <div class="bot-workspace">
    <div class="tools">
      <h3>{{ t(preferences + 'workspace') }}</h3>
      <UiButton type="button" size="icon-xs" variant="ghost" :disabled="loading"
        :title="t(preferences + 'workspaceRefresh')" :aria-label="t(preferences + 'workspaceRefresh')" @click="refresh"><UiIcon name="refresh" /></UiButton>
      <UiButton type="button" size="icon-xs" variant="ghost" :title="t('chatUi.closeWorkspace')" :aria-label="t('chatUi.closeWorkspace')" @click="emit('close')"><UiIcon name="x" /></UiButton>
    </div>
    <div class="top">
      <UiButtonGroup variant="segmented" size="sm" :aria-label="t(preferences + 'workspace')">
        <UiButton v-for="key in (['files', 'outputs'] as const)" :key="key" type="button" size="xs" variant="ghost"
          :data-bot-view="key" :aria-pressed="mode === key" @click="mode = key">
          {{ t(key === 'files' ? 'chatUi.botHistory.files' : 'chatUi.botHistory.byRun') }}
        </UiButton>
      </UiButtonGroup>
      <UiInput v-model="query" type="search" variant="search" :placeholder="t('chatUi.botHistory.findFile')" :aria-label="t('chatUi.botHistory.findFile')" />
      <p v-if="error" role="alert">{{ error }}</p>
    </div>
    <div class="body">
      <template v-if="mode === 'files'">
        <BotProjects v-if="!needle" :projects="projects" @open-link="emit('openLink', $event)" />
        <section v-if="!needle && goal.extraWorkspaceFolders?.length">
          <h3>{{ t(preferences + 'extraFolders') }}</h3>
          <UiButton v-for="folder in goal.extraWorkspaceFolders" :key="folder.path" variant="ghost" size="row" class="directory"
            :title="folder.path" @click="openFolder(folder.path)"><UiIcon name="folder-open" />{{ folder.path }}</UiButton>
        </section>
        <section>
          <div class="tools">
            <h3>{{ t(preferences + 'workspaceFiles') }}</h3>
            <UiButton v-if="info" size="icon-xs" variant="ghost" :title="t('chatUi.docCopyPath')" :aria-label="t('chatUi.docCopyPath')" @click="copyPath">
              <UiIcon :name="copied ? 'check' : 'copy'" />
            </UiButton>
            <UiButton size="icon-xs" variant="ghost" :title="t(preferences + 'workspaceOpen')" :aria-label="t(preferences + 'workspaceOpen')" @click="openFolder()"><UiIcon name="folder-open" /></UiButton>
          </div>
          <UiButton v-if="info" size="inline" variant="ghost" class="directory" :title="info.rootPath" @click="openFolder()">{{ info.rootPath }}</UiButton>
          <p v-if="loading && !info" role="status">{{ t('common.loading') }}</p>
          <p v-else-if="!rows.length && info" role="status">{{ t(needle ? preferences + 'noMatches' : 'chatUi.botHistory.emptyFiles') }}</p>
          <UiButton v-for="{ entry, depth } in rows" :key="entry.path" class="file" variant="ghost" size="row"
            :style="{ paddingLeft: (needle ? 3 : depth * 14 + 3) + 'px' }" :title="entry.path" :data-bot-file="entry.path"
            :aria-expanded="entry.type === 'directory' ? expanded.has(entry.path) : undefined" @click="activate(entry)"
            @contextmenu.prevent="host?.follow(entry.path, { menu: true, exact: true })">
            <UiIcon v-if="entry.type === 'directory'" name="chevron-right" class="caret" />
            <UiIcon :name="entry.type === 'directory' ? expanded.has(entry.path) ? 'folder-open' : 'folder' : 'document'" />
            <span>{{ needle ? entry.path : entry.name }}</span>
            <small v-if="entry.size != null && entry.type === 'file'">{{ formatFileSize(entry.size) }}</small>
          </UiButton>
          <p v-if="info?.truncated">{{ t(preferences + 'workspaceTruncated', { count: info.totalEntries }) }}</p>
        </section>
      </template>
      <template v-else>
        <p v-if="!matchingGroups.length">{{ t(needle ? preferences + 'noMatches' : 'chatUi.botHistory.empty') }}</p>
        <section v-for="{ source, run, at } in matchingGroups.slice(0, limit)" :key="source.id">
          <div class="tools">
            <time :datetime="at">{{ Number.isFinite(Date.parse(at)) ? date.format(new Date(at)) : at }}</time>
            <UiButton v-if="run" size="xs" variant="ghost" @click="emit('report', run.id)">{{ t('chatUi.botDesk.report') }}<UiIcon name="arrow-up-right" /></UiButton>
            <small v-else>{{ t('chatUi.botHistory.chat') }}</small>
          </div>
          <BotOutputFiles :source="source" :run="run" :query="needle" :limit="4" />
          <p v-if="run && !run.outputFiles?.length && !botRunReferences(run).length">{{ t(run.finishedAt || run.status === 'completed' || run.status === 'failed' ? 'chatUi.botHistory.noFiles' : 'chatUi.longTermGoalRunningNow') }}</p>
        </section>
        <UiButton v-if="matchingGroups.length > limit" size="sm" variant="ghost" @click="limit += 10">{{ t('chatUi.botDesk.moreRuns') }}</UiButton>
        <UiButton size="sm" variant="link" @click="emit('history')"><UiIcon name="clock" />{{ t('chatUi.botHistory.allRuns') }}</UiButton>
      </template>
    </div>
  </div>
</template>

<style scoped>
.bot-workspace { display: flex; flex-direction: column; height: 100%; min-height: 0; }
.tools { display: flex; align-items: center; gap: 3px; }
.tools > :first-child { margin-right: auto; }
.bot-workspace > .tools { flex: none; padding: 10px 14px 8px 18px; }
.top { display: grid; gap: 12px; padding: 0 16px 12px; border-bottom: 1px solid var(--app-border); }
.top .ui-button-group[data-slot='button-group'] > button[data-bot-view] { flex: 1; }
.body { flex: 1; min-height: 0; overflow: auto; overscroll-behavior: contain; padding: 14px 16px; }
section + section { border-top: 1px solid var(--app-border); margin-top: 14px; padding-top: 14px; }
h3, time { margin: 0; font-weight: 600; font-size: 14px; color: var(--app-text-strong); }
time { font-size: 12px; font-variant-numeric: tabular-nums; }
.directory, p, small { font-size: 12px; font-weight: 400; line-height: 1.55; overflow-wrap: anywhere; color: var(--app-text-muted); }
.directory { display: flex; width: 100%; white-space: normal; justify-content: flex-start; text-align: left; margin: 4px 0 8px; padding: 2px 0; }
.directory:hover { color: var(--app-accent-strong); }
p { margin: 6px 0; }
p[role=alert] { color: var(--app-danger); }
.file { width: 100%; min-width: 0; gap: 6px; font-size: 13px; padding: 5px; color: var(--app-text); }
.file .caret { width: 12px; color: var(--app-text-muted); }
.file[aria-expanded=true] .caret { transform: rotate(90deg); }
.file[aria-expanded] { color: var(--app-text-strong); font-weight: 500; }
.file span { flex: 1; min-width: 0; overflow: hidden; white-space: nowrap; text-overflow: ellipsis; }
.file small { flex: none; font-variant-numeric: tabular-nums; }
</style>
