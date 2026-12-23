<script setup lang="ts">
import UiPageTeleport from '../../ui/PageTeleport.vue'
import { computed, inject, nextTick, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import { openWorkspaceFileKey } from '../../workspace/workspace-file'
import { localFileHref } from '../../../../shared/local-file-link.js'
import { useI18n } from 'vue-i18n'
import {
  BookOpen, Check, ChevronDown, ChevronUp, Columns2, Copy, FileCode2, Minus, Plus,
  RotateCcw, Save, Search, Sparkles, X
} from '@lucide/vue'
import { MAX_RICH_MARKDOWN_LENGTH, textDocumentType } from '../../../../shared/text-document.js'
import { copyTextToClipboard } from '../export-utils'
import { splitMarkdownWithMermaid } from '../mermaid'
import MermaidDiagram from '../media/MermaidDiagram.vue'
import MermaidPreviewDialog from '../media/MermaidPreviewDialog.vue'
import UiButton from '../../ui/button/Button.vue'
import UiInput from '../../ui/input/Input.vue'
import UiTextarea from '../../ui/textarea/Textarea.vue'
import MarkdownBody from './MarkdownBody.vue'
import {
  columnName, countLines, delimitedPreview, editableText, MAX_TEXT_MATCHES,
  readTextDraft, rememberTextDraft, textForCopy
} from './text-document-model.js'
import { revealSourceMatch, useTextDocumentFind } from './use-text-document-find.js'

const props = defineProps<{
  artifactId: string
  filePath?: string
  tabId?: string
  fileName: string
  markdownSource: string
  readOnly?: boolean
  selections: DocumentSelectionDTO[]
}>()

const emit = defineEmits<{
  (e: 'highlightSelection', payload: { text: string }): void
  (e: 'dirty', value: boolean): void
}>()

const { t } = useI18n()
const root = ref<HTMLElement>()
const editor = ref<HTMLTextAreaElement>()
const preview = ref<HTMLElement>()
const activeDiagram = ref<{ code: string } | null>(null)
const kind = textDocumentType(props.fileName) ?? 'md'
const format = kind === 'md' ? 'Markdown' : kind.toUpperCase()
const original = editableText(props.markdownSource)
const saved = ref(original)
const draftKey = props.tabId || props.artifactId
const body = ref(props.readOnly ? original : readTextDraft(draftKey, props.markdownSource) ?? original)
const dirty = computed(() => body.value !== saved.value)
const view = ref<'read' | 'edit' | 'split'>(!props.readOnly && (kind === 'txt' || dirty.value || !body.value) ? 'edit' : 'read')
const editing = computed(() => view.value !== 'read')
let visitedEditor = editing.value
watch(editing, active => { if (active) visitedEditor = true })
const font = ref(15)
const busy = ref(false)
const error = ref('')
const copyPath = ref('')
const copied = ref(false)
const confirming = ref(false)
const lines = computed(() => countLines(body.value))
const {
  findInput, findOpen, query, current, matches, move, toggleFind
} = useTextDocumentFind(body, editor, preview, editing)

// Keep native typing immediate while a long side-by-side preview settles.
const reading = ref(body.value)
watch([body, view], ([text, mode], _, cleanup) => {
  if (mode === 'split' && (text.length > 4000 || kind === 'csv' || kind === 'tsv')) {
    const timer = setTimeout(() => { reading.value = text }, 120)
    cleanup(() => clearTimeout(timer))
  } else {
    reading.value = text
  }
})
const rawMarkdown = computed(() => kind === 'md' && reading.value.length > MAX_RICH_MARKDOWN_LENGTH)
const table = computed(() => kind === 'csv' || kind === 'tsv'
  ? delimitedPreview(reading.value, kind === 'csv' ? ',' : '\t')
  : undefined)
const segments = computed(() => splitMarkdownWithMermaid(reading.value))
const warning = computed(() => {
  if (view.value === 'edit') return ''
  if (rawMarkdown.value) return t('chatUi.textDocLarge')
  if (kind === 'csv' || kind === 'tsv') {
    if (!table.value) return t('chatUi.textDocMalformed')
    if (table.value.truncated) return t('chatUi.textDocPartial')
  }
  return ''
})

watch(dirty, value => emit('dirty', value), { immediate: true })
watch([body, saved], () => {
  confirming.value = false
  rememberTextDraft(draftKey, props.markdownSource, dirty.value ? body.value : undefined)
})

let resize: ResizeObserver
onMounted(() => {
  resize = new ResizeObserver(([entry]) => {
    if (entry.contentRect.width > 0 && entry.contentRect.width < 680 && view.value === 'split') view.value = 'edit'
  })
  resize.observe(root.value!)
})
let copyTimer: ReturnType<typeof setTimeout>
onBeforeUnmount(() => {
  resize.disconnect()
  clearTimeout(copyTimer)
})

function changeView (next: typeof view.value) {
  const previous = editing.value ? editor.value : preview.value
  const progress = previous ? previous.scrollTop / Math.max(1, previous.scrollHeight - previous.clientHeight) : 0
  view.value = next
  void nextTick(() => {
    const target = editing.value ? editor.value : preview.value
    target?.focus({ preventScroll: true })
    if (target && target !== previous && !findOpen.value) {
      target.scrollTop = progress * (target.scrollHeight - target.clientHeight)
    }
  })
}

function startWriting () {
  root.value?.dispatchEvent(new CustomEvent('document-writing', { bubbles: true }))
}

async function copySource () {
  try {
    await copyTextToClipboard(body.value)
    copied.value = true
    clearTimeout(copyTimer)
    copyTimer = setTimeout(() => { copied.value = false }, 1500)
  } catch (e) {
    error.value = (e as Error).message
  }
}

async function saveCopy () {
  if (busy.value || !window.electronAPI?.saveMarkdownToFile) return
  const snapshot = body.value
  busy.value = true
  error.value = ''
  try {
    const result = await window.electronAPI.saveMarkdownToFile(
      textForCopy(props.markdownSource, snapshot), props.fileName, props.artifactId
    )
    if (result.canceled) return
    if (!result.success || !result.filePath) throw new Error(t('chatUi.textDocNotSaved'))
    saved.value = snapshot
    copyPath.value = result.filePath
  } catch (e) {
    error.value = (e as Error).message.replace(/^Error invoking remote method '[^']+': (?:Error: )?/, '')
  } finally {
    busy.value = false
  }
}

function keydown (event: KeyboardEvent) {
  if (event.isComposing) return
  const key = event.key.toLowerCase()
  const modifier = event.ctrlKey || event.metaKey
  if (modifier && key === 'f') toggleFind(true)
  else if (modifier && key === 's' && !props.readOnly) void saveCopy()
  else if (findOpen.value && (event.key === 'F3' || (modifier && key === 'g'))) move(event.shiftKey ? -1 : 1)
  else if (findOpen.value && key === 'escape') toggleFind(false)
  else return
  event.preventDefault()
  event.stopPropagation()
}

function submitFind (event: KeyboardEvent) {
  if (event.isComposing) return
  event.preventDefault()
  move(event.shiftKey ? -1 : 1)
}

// A preview selection may span Markdown syntax or match multiple source lines.
// Only offer an in-place replacement when the exact source span is unambiguous.
async function editSelection (text: string): Promise<HTMLTextAreaElement | null> {
  if (props.readOnly) return null
  const previous = visitedEditor ? editor.value : undefined
  const start = text ? body.value.indexOf(text) : previous?.selectionStart ?? body.value.length
  const end = text ? start + text.length : previous?.selectionEnd ?? start
  if (text && (start === -1 || start !== body.value.lastIndexOf(text))) return null
  if (!editing.value) view.value = 'edit'
  await nextTick()
  const input = editor.value
  if (!input || (text && input.value.slice(start, end) !== text)) return null
  input.focus({ preventScroll: true })
  revealSourceMatch(input, start, end)
  return input
}

defineExpose({ editSelection })

const fileHost = inject(openWorkspaceFileKey, null)
function handleLink (event: MouseEvent) {
  const anchor = (event.target as Element).closest('a')
  if (!anchor) return
  const href = anchor.getAttribute('href')
  const path = href && localFileHref(href)
  if (path && fileHost) {
    event.preventDefault()
    void fileHost.follow(path, { menu: event.type === 'contextmenu', relativeTo: props.filePath })
    return
  }
  if (event.type === 'contextmenu') return
  event.preventDefault()
  if (!href?.startsWith('#') || href.length < 2) return
  const target = preview.value?.querySelector<HTMLElement>('#' + CSS.escape(href.slice(1)))
  target?.scrollIntoView({ block: 'nearest' })
}
</script>

<template>
  <div ref="root" class="document-markdown-preview" :style="{ '--reader-size': font + 'px' }" @keydown="keydown">
    <div class="text-tools">
      <div v-if="!readOnly" class="modes">
        <UiButton variant="ghost" size="xs" :aria-pressed="view === 'read'" @click="changeView('read')">
          <BookOpen />{{ t('chatUi.textDocPreview') }}
        </UiButton>
        <UiButton variant="ghost" size="xs" :aria-pressed="view === 'edit'" @click="changeView('edit')">
          <FileCode2 />{{ t('chatUi.officeEdit') }}
        </UiButton>
        <UiButton variant="ghost" size="xs" class="split" :aria-pressed="view === 'split'" @click="changeView('split')">
          <Columns2 />{{ t('chatUi.textDocSplit') }}
        </UiButton>
      </div>
      <span class="flex-1" />
      <UiButton v-if="!readOnly && (kind === 'txt' || kind === 'md')" variant="ghost" size="xs" class="ai-writing"
        :title="t('chatUi.docWriting')" :aria-label="t('chatUi.docWriting')" @mousedown.prevent @click="startWriting">
        <Sparkles /><span>{{ t('chatUi.docWriting') }}</span>
      </UiButton>
      <UiButton variant="ghost" size="icon-xs" :aria-pressed="findOpen"
        :title="t('chatUi.textDocFind')" :aria-label="t('chatUi.textDocFind')" @click="toggleFind()">
        <Search />
      </UiButton>
      <UiButton variant="ghost" size="icon-xs" :title="t('chatUi.textDocCopy')" :aria-label="t('chatUi.textDocCopy')" @click="copySource">
        <Check v-if="copied" /><Copy v-else />
      </UiButton>
      <UiButton v-if="!readOnly" variant="default" size="xs" :disabled="busy" :aria-label="t('chatUi.textDocSave')"
        :title="t('chatUi.textDocSave')" @click="saveCopy">
        <Save /><span class="save-label">{{ t('chatUi.textDocSave') }}</span>
      </UiButton>
    </div>

    <div v-if="findOpen" class="find-row">
      <UiInput variant="search" as-child class="find-field">
        <input ref="findInput" v-model="query" type="search" :placeholder="t('chatUi.textDocFind')" :aria-label="t('chatUi.textDocFind')"
          @keydown.enter="submitFind">
      </UiInput>
      <span v-if="query" class="text-counter" role="status">{{ matches.length ? current + 1 : 0 }} / {{ matches.length }}{{ matches.length === MAX_TEXT_MATCHES ? '+' : '' }}</span>
      <UiButton variant="ghost" size="icon-xs" :disabled="!matches.length" :title="t('chatUi.officePrev')" :aria-label="t('chatUi.officePrev')" @click="move(-1)"><ChevronUp /></UiButton>
      <UiButton variant="ghost" size="icon-xs" :disabled="!matches.length" :title="t('chatUi.officeNext')" :aria-label="t('chatUi.officeNext')" @click="move(1)"><ChevronDown /></UiButton>
      <UiButton variant="ghost" size="icon-xs" :title="t('common.close')" :aria-label="t('common.close')" @click="toggleFind(false)"><X /></UiButton>
    </div>
    <div v-if="error" class="text-error" role="alert">
      <span>{{ error }}</span>
      <UiButton variant="ghost" size="icon-xs" :aria-label="t('common.close')" @click="error = ''"><X /></UiButton>
    </div>
    <div v-if="confirming" class="reset-row">
      <span>{{ t('chatUi.officeReset') }}</span>
      <UiButton variant="ghost" size="xs" @click="confirming = false">{{ t('chatUi.officeCancel') }}</UiButton>
      <UiButton variant="destructive" size="xs" @click="body = saved">{{ t('chatUi.textDocDiscard') }}</UiButton>
    </div>
    <div v-if="warning" class="text-warning">{{ warning }}</div>

    <div class="text-panes" :class="{ divided: view === 'split' }">
      <div v-show="editing" class="source-pane" :class="{ plain: kind === 'txt' }">
        <UiTextarea as-child>
          <textarea ref="editor" v-model="body" class="source-editor" :aria-label="t('chatUi.textDocSource')"
            :placeholder="t('chatUi.textDocStart')" spellcheck="false" autocapitalize="off" autocorrect="off" />
        </UiTextarea>
      </div>
      <div v-if="view !== 'edit'" ref="preview" class="read-pane" tabindex="0"
        :aria-label="t('chatUi.textDocPreview')" @click.capture="handleLink" @contextmenu="handleLink">
        <div v-if="!reading" class="empty-text">{{ t('chatUi.textDocEmpty') }}</div>
        <table v-else-if="table" class="text-grid">
          <thead><tr>
            <th aria-hidden="true"></th>
            <th v-for="col in table.columns" :key="col" scope="col">{{ columnName(col) }}</th>
          </tr></thead>
          <tbody>
            <tr v-for="(row, index) in table.rows" :key="index">
              <th scope="row" aria-hidden="true">{{ index + 1 }}</th>
              <td v-for="col in table.columns" :key="col">{{ row[col - 1] }}</td>
            </tr>
          </tbody>
        </table>
        <article v-else-if="kind === 'md' && !rawMarkdown" class="markdown-page-surface">
          <template v-for="(segment, index) in segments" :key="index">
            <MarkdownBody v-if="segment.type === 'markdown'" :text="segment.text" />
            <MermaidDiagram v-else class="document-mermaid-card" :code="segment.text" previewable
              @open-preview="activeDiagram = { code: segment.text }" />
          </template>
        </article>
        <div v-else class="plain-text">{{ reading }}</div>
      </div>
    </div>

    <footer class="text-status">
      <span class="file-format">{{ format }}</span>
      <span v-if="dirty" class="dirty-state">{{ t('chatUi.officeUnsaved') }}</span>
      <UiButton v-if="dirty" variant="ghost" size="icon-xs" :title="t('chatUi.textDocDiscard')" :aria-label="t('chatUi.textDocDiscard')"
        :disabled="busy" @click="confirming = !confirming"><RotateCcw /></UiButton>
      <span v-else-if="copyPath" class="saved-state" role="status" :title="copyPath">{{ t('chatUi.textDocSaved', { name: copyPath.split(/[\\/]/).pop() }) }}</span>
      <span v-else-if="!editing && table" class="line-count">{{ t('chatUi.textDocGridDimensions', { rows: table.rows.length, columns: table.columns }) }}</span>
      <span v-else class="line-count">{{ t('chatUi.textDocLines', { count: lines.toLocaleString() }) }}</span>
      <span v-if="!dirty && !copyPath && (editing || !table)" class="chars">{{ t('chatUi.officeChars', { count: body.length.toLocaleString() }) }}</span>
      <span class="flex-1" />
      <UiButton variant="ghost" size="icon-xs" :disabled="font <= 11" :title="t('chatUi.textDocSmaller')" :aria-label="t('chatUi.textDocSmaller')" @click="font--"><Minus /></UiButton>
      <UiButton variant="ghost" size="xs" class="font-size" :title="t('chatUi.textDocResetSize')" @click="font = 15">{{ font }} px</UiButton>
      <UiButton variant="ghost" size="icon-xs" :disabled="font >= 28" :title="t('chatUi.textDocLarger')" :aria-label="t('chatUi.textDocLarger')" @click="font++"><Plus /></UiButton>
    </footer>

    <UiPageTeleport>
      <MermaidPreviewDialog :diagram="activeDiagram" @close="activeDiagram = null" />
    </UiPageTeleport>
  </div>
</template>

<style scoped>
@reference '../../../../tailwind.css';

.document-markdown-preview {
  @apply flex h-full min-h-0 min-w-0 flex-1 flex-col overflow-hidden bg-ui-surface font-ui text-ui-body text-ui-ink;
  container: text-document / inline-size;
  --text-rule: color-mix(in srgb, var(--ui-muted) 17%, transparent);
  --text-accent: var(--app-accent-strong);
}

.text-tools, .find-row, .text-status, .reset-row, .text-error {
  @apply flex min-w-0 shrink-0 items-center;
  padding-inline: 12px;
  gap: 4px;
  border-bottom: 1px solid var(--text-rule);
}
.text-tools { height: 43px; }
.ai-writing { color: var(--text-accent); }
.text-tools :deep(button), .find-row :deep(button), .text-status :deep(button) {
  border-radius: var(--ui-radius-xs);
}
.text-tools :deep(svg), .find-row :deep(svg) { width: 15px; height: 15px; }
.modes { @apply flex h-full items-stretch gap-1; }
.modes :deep(button) {
  @apply relative h-full px-2;
  color: var(--ui-muted);
  border-radius: 0;
  background: transparent;
}
.modes :deep(button[aria-pressed='true']), .modes :deep(button:hover) { color: var(--text-accent); }
.modes :deep(button[aria-pressed='true']::after) {
  content: '';
  position: absolute;
  inset: auto 6px -1px;
  height: 2px;
  background: var(--text-accent);
}
.find-row { padding-block: 6px; }
.find-row .find-field {
  @apply min-w-0 flex-1;
  height: 30px;
  border-radius: var(--ui-radius-xs);
}
.text-counter, .text-status { @apply text-ui-caption tabular-nums text-ui-muted; }
.text-counter { margin: 0 4px; }
.text-error, .reset-row, .text-warning {
  @apply shrink-0 text-ui-caption;
  overflow-wrap: anywhere;
  background: var(--ui-content-surface);
  padding: 6px 14px;
}
.text-error { color: var(--app-danger-strong); }
.text-error > span, .reset-row > span { @apply flex-1; }

.text-panes {
  @apply grid min-h-0 min-w-0 flex-1;
  grid-template: minmax(0, 1fr) / minmax(0, 1fr);
}
.text-panes.divided { grid-template-columns: repeat(2, minmax(0, 1fr)); }
.divided .source-pane { border-inline-end: 1px solid var(--text-rule); }
.source-pane, .read-pane {
  @apply relative min-h-0 min-w-0;
  container: text-pane / inline-size;
  --page-inset: clamp(18px, 6cqi, 54px);
}
.read-pane {
  @apply overflow-auto select-text outline-none;
  overscroll-behavior: contain;
  scroll-padding: 16px;
}
.read-pane:focus-visible { box-shadow: inset 0 0 0 1px var(--ui-check-border); }
.source-pane :deep(.source-editor) {
  @apply block h-full min-h-0 w-full resize-none select-text rounded-none border-0 shadow-none;
  box-sizing: border-box;
  background: var(--ui-surface);
  padding: 24px var(--page-inset) 48px;
  font-family: 'SFMono-Regular', Consolas, 'Liberation Mono', 'PingFang SC', monospace;
  font-size: var(--reader-size);
  line-height: 1.75;
  outline: none;
  caret-color: var(--text-accent);
  tab-size: 4;
  overscroll-behavior: contain;
}
.source-pane.plain :deep(.source-editor) {
  font-family: var(--font-ui);
  line-height: 1.85;
  padding: var(--page-inset) max(var(--page-inset), calc((100% - 720px) / 2)) 64px;
}
.markdown-page-surface, .plain-text {
  @apply mx-auto;
  --chat-font-family: var(--font-ui);
  --chat-font-size: var(--reader-size);
  padding: var(--page-inset) var(--page-inset) 64px;
  max-width: calc(720px + 2 * var(--page-inset));
  box-sizing: border-box;
  font-size: var(--reader-size);
  line-height: 1.85;
}
.plain-text { white-space: pre-wrap; overflow-wrap: anywhere; tab-size: 4; }
.markdown-page-surface :deep(img) { @apply max-w-full; }
.markdown-page-surface :deep(h1) { font-size: 1.85em; line-height: 1.3; }
.markdown-page-surface :deep(h2) {
  border-bottom: 1px solid var(--text-rule);
  padding-bottom: .35em;
}
.document-mermaid-card { margin: 18px 0; }
.empty-text { @apply flex h-full items-center justify-center text-ui-muted; }

.text-grid {
  @apply min-w-full;
  border-spacing: 0;
  font-size: var(--reader-size);
  line-height: 1.6;
  font-variant-numeric: tabular-nums;
}
.text-grid :is(th,td) {
  padding: 6px 12px;
  border-right: 1px solid var(--text-rule);
  border-bottom: 1px solid var(--text-rule);
}
.text-grid th {
  @apply sticky text-ui-caption font-medium text-ui-muted;
  background: var(--ui-content-surface);
}
.text-grid thead th { top: 0; z-index: 2; }
.text-grid tbody th, .text-grid thead th:first-child { left: 0; width: 1%; }
.text-grid thead th:first-child { z-index: 3; }
.text-grid td {
  min-width: 6em;
  max-width: 24em;
  white-space: pre-wrap;
  overflow-wrap: anywhere;
}
.text-grid tr:hover td { background: color-mix(in srgb, var(--ui-primary) 5%, transparent); }
.read-pane ::highlight(text-doc-find) { background-color: rgb(238 185 36 / .36); }
.read-pane ::highlight(text-doc-current) { background-color: #ffbc4a; color: #281a09; }

.text-status {
  min-height: 32px;
  padding-inline: 14px 8px;
  gap: 2px;
  border-top: 1px solid var(--text-rule);
  border-bottom: none;
  background: color-mix(in srgb, var(--ui-surface) 70%, var(--ui-content-surface));
  white-space: nowrap;
}
.file-format { @apply font-medium text-ui-ink; margin-right: 10px; }
.chars { margin-left: 10px; }
.saved-state { @apply min-w-0 truncate; }
.dirty-state { color: var(--text-accent); }
.font-size { min-width: 40px; padding-inline: 0; }
@container text-document (width < 680px) {
  .modes .split { display: none; }
}
@container text-document (width < 500px) {
  .ai-writing span { display: none; }
  .ai-writing { width: 28px; padding-inline: 0; }
}
@container text-document (width < 415px) {
  .text-tools, .find-row { padding-inline: 6px; gap: 2px; }
  .save-label, .chars { display: none; }
  .text-status { padding-inline: 9px 5px; }
}
@container text-document (width < 315px) {
  .modes :deep(svg), .file-format { display: none; }
}
</style>
