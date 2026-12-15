<script setup lang="ts">
import { nextTick, onBeforeUnmount, onDeactivated, ref, shallowRef, watch } from 'vue'
import { useI18n } from 'vue-i18n'
import { ArrowUp, Check, Copy, LoaderCircle, Quote, RefreshCw, Sparkles, X } from '@lucide/vue'
import UiButton from '../../ui/button/Button.vue'
import UiTextarea from '../../ui/textarea/Textarea.vue'
import type OfficeWorkbench from './OfficeWorkbench.vue'
import type DocumentRenderHost from '../../chat/blocks/DocumentRenderHost.vue'

interface Target {
  text: string
  pdf?: boolean
  append?: boolean
  apply?: (text: string) => boolean | Promise<boolean>
}
const props = defineProps<{
  root?: HTMLElement
  office?: InstanceType<typeof OfficeWorkbench> | null
  host?: InstanceType<typeof DocumentRenderHost> | null
  fileType: string
}>()
const emit = defineEmits<{ (event: 'quote', value: { text: string }): void }>()
const { t } = useI18n()
const options = [
  ['polish', 'writingPolish'], ['shorten', 'writingShorten'], ['expand', 'writingExpand'], ['continue', 'writingContinue']
] as const
const panel = ref<HTMLElement>()
const prompt = ref<HTMLTextAreaElement>()
const target = shallowRef<Target>()
const detail = ref(false)
const busy = ref(false)
const instruction = ref('')
const answer = ref('')
const error = ref('')
const copied = ref(false)
const action = ref<DocumentRewriteRequest['action']>('polish')
const coords = ref({ left: '8px', top: '46px' })
let request = 0
let anchor = { x: 0, y: 0, bottom: 0 }

function place () {
  const root = props.root, box = panel.value
  if (!root || !box) return
  const { offsetWidth: w, offsetHeight: h } = box
  const below = anchor.bottom + 8
  const above = anchor.y - h - 8
  const top = below + h <= root.clientHeight - 8 || above < 8 ? below : above
  coords.value = {
    left: Math.max(8, Math.min(root.clientWidth - w - 8, anchor.x - w / 2)) + 'px',
    top: Math.max(8, Math.min(root.clientHeight - h - 8, top)) + 'px'
  }
}
watch(panel, (el, _, cleanup) => {
  if (!el || !props.root) return
  const observer = new ResizeObserver(place)
  observer.observe(el)
  observer.observe(props.root)
  cleanup(() => observer.disconnect())
})

function close () {
  request++
  target.value = undefined
  busy.value = detail.value = copied.value = false
  answer.value = instruction.value = error.value = ''
}
onBeforeUnmount(close)
onDeactivated(() => { if (!detail.value) close() })

function putText (field: HTMLTextAreaElement, before: string, start: number, end: number, value: string) {
  if (!field.isConnected || field.readOnly || field.value !== before) return false
  field.focus({ preventScroll: true })
  field.setSelectionRange(start, end)
  // In Chromium, insertText groups the whole suggestion into a single native undo.
  if (!document.execCommand('insertText', false, value)) {
    field.setRangeText(value, start, end, 'end')
    field.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'insertReplacementText', data: value }))
  }
  return true
}

function fromField (field: HTMLTextAreaElement, explicit: boolean): Target | undefined {
  let { value, selectionStart: start, selectionEnd: end } = field
  if (start === end) {
    if (!explicit) return
    start = value.slice(0, start).lastIndexOf('\n') + 1
    const next = value.indexOf('\n', end)
    end = next === -1 ? value.length : next
  }
  return { text: value.slice(start, end), append: true, apply: next => putText(field, value, start, end, next) }
}

function selectedTarget (explicit: boolean, selected: string, field: HTMLTextAreaElement | null): Target | undefined {
  if (props.office) {
    const office = props.office
    const snapshot = office.captureWriting()
    if (snapshot && (!selected || selected === snapshot.text)) {
      return { text: snapshot.text, append: snapshot.kind === 'word', apply: next => office.applyWriting(snapshot, next) }
    }
  }
  if (field?.matches('.source-editor')) return fromField(field, explicit)
  if (!selected.trim()) return
  const source = props.root?.querySelector<HTMLTextAreaElement>('.source-editor')
  if (source && source.value.includes(selected) && source.value.indexOf(selected) === source.value.lastIndexOf(selected)) {
    const before = source.value
    return { text: selected, append: true, apply: async next => {
      if (!source.isConnected || source.value !== before) return false
      const input = await props.host?.editSelection(selected)
      return !!input && putText(input, before, input.selectionStart, input.selectionEnd, next)
    } }
  }
  return { text: selected }
}

async function capture (event: Event, explicit = false) {
  const root = props.root
  const el = event.target as HTMLElement
  if (!root || panel.value?.contains(el) || (detail.value && !explicit)) return
  if (explicit && detail.value && target.value) { prompt.value?.focus(); return }
  if (event instanceof KeyboardEvent && !explicit && !event.shiftKey && !event.ctrlKey && !event.metaKey) return
  const overlay = (event as CustomEvent<Target>).detail
  const pdf = explicit && overlay?.pdf ? overlay : undefined
  if (!pdf && props.fileType === 'pdf') return
  if (!explicit && !el.closest('.document-render-host, .office-field')) return
  if (props.fileType === 'image') return
  const selection = window.getSelection()
  const inside = selection && !selection.isCollapsed && root.contains(selection.anchorNode) && root.contains(selection.focusNode)
  const range = inside ? selection.getRangeAt(0) : null
  let field = document.activeElement instanceof HTMLTextAreaElement && root.contains(document.activeElement)
    && document.activeElement.matches('.source-editor, .office-field') ? document.activeElement : null
  let selected = field ? field.value.slice(field.selectionStart, field.selectionEnd) : range?.toString() || ''
  if (!explicit && !selected.trim()) { close(); return }
  if (explicit && !selected && !field && ['md', 'txt'].includes(props.fileType)) {
    field = await props.host?.editSelection('') || null
    if (field) selected = field.value.slice(field.selectionStart, field.selectionEnd)
  }
  const next = pdf || selectedTarget(explicit, selected, field)
  close()
  if (!next && !explicit) return
  target.value = next ?? { text: '' }
  if (!next) error.value = t('chatUi.writingMissing')
  const bounds = root.getBoundingClientRect()
  const rect = range?.getBoundingClientRect() ?? (explicit && props.office
    ? root.querySelector('.office-selected')?.getBoundingClientRect() : undefined)
  const pointer = !explicit && event instanceof MouseEvent
  const y = rect?.height ? rect.top - bounds.top : pointer ? event.clientY - bounds.top : 54
  anchor = { x: rect?.width ? rect.left + rect.width / 2 - bounds.left : pointer ? event.clientX - bounds.left : bounds.width / 2,
    y, bottom: y + (rect?.height || 12) }
  if (explicit) expand()
  await nextTick()
  place()
}

function expand () {
  detail.value = true
  void nextTick(() => prompt.value?.focus())
}

async function run (choice: DocumentRewriteRequest['action']) {
  const current = target.value
  if (!current || busy.value || (choice === 'custom' && !instruction.value.trim())) return
  const id = ++request
  detail.value = true
  action.value = choice
  error.value = ''
  copied.value = false
  if (current.text.length > 12000) { error.value = t('chatUi.writingLimit'); return }
  busy.value = true
  answer.value = ''
  try {
    const result = await window.electronAPI?.rewriteDocumentText({
      action: choice, selection: current.text, ...(choice === 'custom' ? { instruction: instruction.value.trim() } : {})
    })
    if (request !== id) return
    if (result?.ok && result.text.trim()) answer.value = result.text
    else error.value = result && !result.ok ? result.error : t('chatUi.writingRunFailed')
  } catch {
    if (request === id) error.value = t('chatUi.writingRunFailed')
  } finally {
    if (request === id) busy.value = false
  }
}

async function accept (below = false) {
  const current = target.value
  if (!current?.apply || !answer.value || busy.value) return
  const value = below ? current.text + '\n' + answer.value : action.value === 'continue' ? current.text + answer.value : answer.value
  if (await current.apply(value)) close()
  else error.value = t('chatUi.writingStale')
}
async function copy () {
  try { await navigator.clipboard.writeText(answer.value); copied.value = true }
  catch { error.value = t('chatUi.docCopyFailed') }
}

function hotkey (event: KeyboardEvent) {
  if (event.isComposing) return
  if (event.key === 'Escape' && target.value) close()
  else if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === 'j' && !['pdf', 'image'].includes(props.fileType)) void capture(event, true)
  else return
  event.stopPropagation()
  event.preventDefault()
}

watch(() => props.root, (root, _, cleanup) => {
  if (!root) return
  const start = (event: Event) => { void capture(event, true) }
  const dismiss = (event: Event) => {
    if (panel.value?.contains(event.target as Node) || !target.value) return
    if (!detail.value || (event.type === 'pointerdown' && !busy.value && !answer.value && !instruction.value)) close()
  }
  root.addEventListener('document-writing', start)
  root.addEventListener('mouseup', capture)
  root.addEventListener('keyup', capture)
  root.addEventListener('keydown', hotkey, true)
  for (const name of ['scroll', 'pointerdown', 'input']) root.addEventListener(name, dismiss, true)
  cleanup(() => {
    root.removeEventListener('document-writing', start)
    root.removeEventListener('mouseup', capture)
    root.removeEventListener('keyup', capture)
    root.removeEventListener('keydown', hotkey, true)
    for (const name of ['scroll', 'pointerdown', 'input']) root.removeEventListener(name, dismiss, true)
  })
}, { immediate: true })
</script>

<template>
  <aside v-if="target" ref="panel" class="writing" :class="{ detail }" :style="coords" :aria-label="t('chatUi.docWriting')" @keydown.stop>
    <div class="actions">
      <UiButton v-if="!detail" size="xs" variant="ghost" class="ai" @mousedown.prevent @click="expand"><Sparkles />{{ t('chatUi.docWriting') }}</UiButton>
      <strong v-else class="ai"><Sparkles />{{ t('chatUi.docWriting') }}</strong>
      <template v-if="!detail">
        <UiButton v-for="[key, label] in options.slice(0, 2)" :key="key" size="xs" variant="ghost" @mousedown.prevent @click="run(key)">{{ t('chatUi.' + label) }}</UiButton>
        <i />
        <UiButton size="xs" variant="ghost" :title="t('chatUi.writingQuote')" @mousedown.prevent @click="emit('quote', { text: target.text }); close()"><Quote />{{ t('chatUi.docQuote') }}</UiButton>
      </template>
      <span v-else class="ml-auto" :title="t('chatUi.writingScope')">{{ target.text ? t('chatUi.writingChars', { n: target.text.length }) : '' }}</span>
      <UiButton variant="ghost" size="icon-xs" :aria-label="t('chatUi.officeDismiss')" @mousedown.prevent @click="close"><X /></UiButton>
    </div>
    <template v-if="detail">
      <blockquote v-if="target.text">{{ target.text }}</blockquote>
      <div v-if="target.text" class="actions options">
        <UiButton v-for="[key, label] in options" :key="key" variant="ghost" size="xs" :aria-pressed="action === key && !!answer" :disabled="busy" @click="run(key)">{{ t('chatUi.' + label) }}</UiButton>
      </div>
      <div v-if="busy" role="status" class="actions"><LoaderCircle class="animate-spin" />{{ t('chatUi.writingPending') }}</div>
      <div v-if="error" role="alert">{{ error }}</div>
      <template v-if="answer && !busy">
        <div class="suggestion" :aria-label="t('chatUi.writingSuggestion')">{{ answer }}</div>
        <div class="actions">
          <UiButton v-if="target.apply" size="xs" class="use" @click="accept()"><Check />{{ t(target.pdf ? 'chatUi.writingUsePdf' : !target.text || action === 'continue' ? 'chatUi.writingInsert' : 'chatUi.writingApply') }}</UiButton>
          <UiButton v-if="target.append && target.text" size="xs" variant="ghost" @click="accept(true)">{{ t('chatUi.writingAppend') }}</UiButton>
          <UiButton size="xs" variant="ghost" @click="copy"><Copy />{{ t(copied ? 'chatUi.writingCopied' : 'chatUi.docCopy') }}</UiButton>
          <UiButton class="ml-auto" size="icon-xs" variant="ghost" :aria-label="t('chatUi.writingAgain')" :title="t('chatUi.writingAgain')" @click="run(action)"><RefreshCw /></UiButton>
        </div>
        <small v-if="!target.apply">{{ t('chatUi.writingCopyOnly') }}</small>
      </template>
      <div v-if="target.apply || target.text" class="prompt">
        <UiTextarea as-child class="h-auto min-h-8 max-h-32 resize-none border-0 bg-transparent px-1 py-1.5 shadow-none flex-1">
          <textarea ref="prompt" v-model="instruction" maxlength="1000" :disabled="busy" rows="1"
            :placeholder="t(target.text ? 'chatUi.writingInstruction' : 'chatUi.writingDraft')" :aria-label="t('chatUi.writingInstruction')"
            @keydown.enter="!$event.shiftKey && !$event.isComposing && ($event.preventDefault(), run('custom'))" />
        </UiTextarea>
        <UiButton size="icon-xs" :disabled="busy || !instruction.trim()" :aria-label="t('chatUi.writingGenerate')" @click="run('custom')"><ArrowUp /></UiButton>
      </div>
    </template>
  </aside>
</template>

<style scoped>
@reference '../../../../tailwind.css';
.writing {
  @apply absolute text-ui-caption;
  width: max-content;
  max-width: calc(100% - 16px);
  max-height: calc(100% - 16px);
  overflow: auto;
  z-index: 35;
  padding: 4px;
  background: var(--app-panel);
  color: var(--app-text);
  border: 1px solid var(--office-border);
  border-radius: 10px;
  box-shadow: 0 2px 6px #0e203211, 0 12px 34px #1026371c;
}
.writing.detail { width: 395px; padding: 10px 13px; border-radius: 12px; }
.actions, .ai, .prompt { display: flex; align-items: center; gap: 3px; flex-wrap: wrap; }
.actions i { height: 15px; width: 1px; background: var(--office-border); margin: 0 3px; }
.actions :deep(button) { border-radius: 6px; padding-inline: 6px; }
.actions :deep(svg), .prompt :deep(svg) { width: 14px; height: 14px; }
.actions span, small { color: var(--app-text-muted); font-size: 11px; }
.ai, .actions :deep(button[aria-pressed=true]) { color: var(--office-ink); font-weight: 600; gap: 5px; }
.actions :deep(button[aria-pressed=true]) { background: var(--office-tint); }
.actions .use { color: white; background: var(--office-accent); }
blockquote, .suggestion { overflow-y: auto; overflow-wrap: anywhere; white-space: pre-wrap; font-size: 13px; line-height: 1.65; user-select: text; }
blockquote { margin: 8px 0; max-height: 66px; padding-inline-start: 10px; border-left: 2px solid var(--office-ink); color: var(--app-text-muted); }
.options { margin: 8px 0; }
.suggestion { padding: 12px 0; margin-bottom: 8px; max-height: 175px; border-block: 1px solid var(--office-border); font-size: 14px; }
.prompt { margin-top: 8px; gap: 5px; padding: 4px; background: var(--ui-field); border-radius: 8px; border: 1px solid var(--office-border); }
.prompt:focus-within { border-color: var(--office-ink); }
.prompt :deep(textarea) { field-sizing: content; box-shadow: none; outline: none; }
[role=alert] { color: var(--app-danger); padding: 6px 2px; }
</style>
