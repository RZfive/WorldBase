<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, onMounted, ref, shallowRef, watch } from 'vue'
import { useI18n } from 'vue-i18n'
import { caretOffsets, placeCaret, renderParagraph, writingReplacement, type OfficeWritingSnapshot } from './office-inline'
import OfficeSlideshow from './OfficeSlideshow.vue'
import { ChevronDown, ChevronUp, Eye, FileText, LoaderCircle, PanelLeft, Sparkles, Play, Plus, Presentation, Redo2, Ruler, Search, Sheet, Undo2, X } from '@lucide/vue'
import UiButton from '../../ui/button/Button.vue'
import UiInput from '../../ui/input/Input.vue'
import UiTextarea from '../../ui/textarea/Textarea.vue'
import UiNativeSelect from '../../ui/native-select/NativeSelect.vue'
import { buildOfficeOperations, offsetCell, parseOfficeClipboard, type OfficeChange, type OfficeTarget } from '../../../../shared/office-edits.js'
import { openOfficeSession, revealOfficeItem, sheetTable, type OfficeChanges } from './office-session'

const props = defineProps<{
  surface: HTMLElement
  artifactId: string
  sourceSha256: string
  tabId: string
  sessionKey: string
  previousDraftPath?: string
  selectedIndex: number
  navVisible: boolean
  canNavigate: boolean
  showRuler: boolean
}>()
const emit = defineEmits<{
  (event: 'staged', payload: DocumentDraftPayloadDTO): void
  (event: 'editing', value: boolean): void
  (event: 'returnToDraft'): void
  (event: 'navigate', index: number): void
  (event: 'toggleNav'): void
  (event: 'toggleRuler'): void
  (event: 'pending', count: number): void
}>()
const { t } = useI18n()
const root = ref<HTMLElement>()
const surface = props.surface
const kind = surface.dataset.previewKind
const isSheet = kind === 'workbook'
const isDeck = kind === 'slides'
const isWord = kind === 'word'
const session = openOfficeSession(props.tabId, props.sessionKey, props.previousDraftPath)
const changes = shallowRef<OfficeChanges>(session.initial)
const editing = ref(changes.value.size > 0)
const busy = ref(false)
const error = ref('')
const confirmReset = ref(false)
const selected = shallowRef<{ key: string; target: OfficeTarget; before: string }>()
const selectionText = computed(() => selected.value ? (changes.value.get(selected.value.key)?.text ?? selected.value.before) : '')
const current = computed(() => selected.value?.target)
const anchors = '[data-office-paragraph],[data-office-cell],[data-office-add]'
const added = new Map<string, { el: HTMLElement; target: Extract<OfficeTarget, { kind: 'addParagraph' }> }>()
let cellEntry: { el: HTMLElement; text: string } | undefined
const originals = new Map<HTMLElement, Node[]>()
const undoStack = shallowRef<OfficeChanges[]>([])
const redoStack = shallowRef<OfficeChanges[]>([])
const navLabel = computed(() => t(isDeck ? 'chatUi.officeNavSlides' : 'chatUi.officeNavOutline'))
const staticCell = shallowRef<HTMLElement>()
const address = computed(() => current.value?.kind === 'workbook' ? current.value.address : '')
const cellSelector = '[data-office-cell],[data-office-static-cell]'
const firstCell = () => Array.from(surface.querySelectorAll<HTMLElement>('.wb-xlsx-pane')).find(el => el.getClientRects().length)?.querySelector<HTMLElement>('[data-office-cell]')
const sections = isDeck ? Array.from(surface.querySelectorAll<HTMLElement>('[data-office-slide]')) : []
const presenting = ref(false)
const findOpen = ref(false)
const query = ref('')
const replacement = ref('')
const matches = shallowRef<HTMLElement[]>([])
const matchIndex = ref(-1)
let lastInput = 0
let lastKey = ''
const sheetCells = new Map<string, Map<string, HTMLElement>>()

function findCell (sheet: string, address: string) {
  let cells = sheetCells.get(sheet)
  if (!cells) {
    cells = new Map()
    for (const cell of sheetTable(surface, sheet)?.querySelectorAll<HTMLElement>('[data-office-cell]') ?? []) {
      cells.set(cell.dataset.officeCell!, cell)
    }
    sheetCells.set(sheet, cells)
  }
  return cells.get(address) ?? null
}

function targetOf (el: HTMLElement): OfficeTarget {
  if (isSheet) return {
    kind: 'workbook', sheet: el.closest<HTMLElement>('[data-office-sheet]')!.dataset.officeSheet!, address: el.dataset.officeCell!
  }
  const paragraph = Number(el.dataset.officeParagraph)
  if (isDeck) return { kind: 'slides', slide: Number(el.closest<HTMLElement>('[data-office-slide]')?.dataset.officeSlide), paragraph }
  return { kind: 'word', paragraph }
}

function locate (target: OfficeTarget, key = ''): HTMLElement | null {
  if (target.kind === 'addParagraph') return added.get(key)?.el ?? null
  if (target.kind === 'workbook') return findCell(target.sheet, target.address)
  if (target.kind === 'addSlide') return null
  const area = target.kind === 'slides' ? surface.querySelector(`[data-office-slide="${target.slide}"]`) : surface
  return area?.querySelector(`[data-office-paragraph="${target.paragraph}"]`) ?? null
}

function describe (target: OfficeTarget): string {
  if (target.kind === 'workbook') return target.sheet + ' · ' + target.address
  if (target.kind === 'slides') return t('chatUi.officeSlide', { n: target.slide }) + ' · ' + (target.paragraph + 1)
  if (target.kind === 'word') return t('chatUi.officeParagraph', { n: target.paragraph + 1 })
  if (target.kind === 'addSlide') return t('chatUi.officeAfterSlide', { n: target.slide })
  return t('chatUi.officeAppend')
}

function readAnchor (el: HTMLElement) {
  const keyOfAddition = el.dataset.officeAdd
  const addition = keyOfAddition && added.get(keyOfAddition)
  if (addition) return { target: addition.target, key: keyOfAddition, before: '' }
  const target = targetOf(el)
  const key = JSON.stringify(target)
  const before = changes.value.get(key)?.before ?? el.dataset.officeText ?? el.textContent ?? ''
  return { target, key, before }
}

function focusEditor (selectAll = false) {
  void nextTick(() => {
    const field = root.value?.querySelector<HTMLTextAreaElement | HTMLInputElement>('.office-field')
    field?.focus({ preventScroll: true })
    if (selectAll) field?.select()
  })
}

function select (item: NonNullable<typeof selected.value>, el = locate(item.target, item.key), scroll = true, focus = true) {
  lastKey = ''
  confirmReset.value = false
  error.value = ''
  if (item.key !== selected.value?.key) removeEmptyParagraph()
  const previous = surface.querySelector<HTMLElement>('.office-selected')
  previous?.classList.remove('office-selected')
  if (isSheet) previous?.removeAttribute('tabindex')
  selected.value = item
  staticCell.value = undefined
  if (isSheet) {
    surface.querySelector('[data-active-column]')?.removeAttribute('data-active-column')
    if (item.target.kind === 'workbook') el?.closest('table')?.setAttribute('data-active-column', item.target.address.replace(/\d+$/, ''))
  }
  if (scroll && item.target.kind === 'addSlide') emit('navigate', item.target.slide - 1)
  if (el) {
    el.classList.add('office-selected')
    if (isSheet) el.tabIndex = 0
    if (scroll) revealOfficeItem(surface, el)
  }
  if (!focus) return
  if (isSheet || item.target.kind === 'addSlide') focusEditor(isSheet)
  else if (el) placeCaret(el, selectionText.value.length)
}

function preview (el: HTMLElement, text?: string) {
  if (text == null) {
    const original = originals.get(el)
    if (cellEntry?.el === el && el.dataset.officeText != null) {
      el.textContent = el.dataset.officeText
    } else {
      if (original) el.replaceChildren(...original)
      originals.delete(el)
    }
    el.classList.remove('office-changed')
    return
  }
  preserve(el)
  if (isSheet) el.textContent = text
  else renderParagraph(el, originals.get(el)!, text)
  el.classList.add('office-changed')
}

function paint (previous: OfficeChanges, next: OfficeChanges) {
  for (const [key, change] of new Map([...previous, ...next])) {
    if (previous.get(key) === next.get(key)) continue
    const el = change.target.kind === 'addParagraph' && next.has(key)
      ? appendParagraph(key, change.target)
      : locate(change.target, key)
    if (!el) continue
    if (change.target.kind === 'addParagraph' && !next.has(key)) {
      el.remove()
      originals.delete(el)
      added.delete(key)
      if (selected.value?.key === key) selected.value = undefined
    } else preview(el, next.get(key)?.text)
  }
}

function commit (items: Array<{ key: string; change: OfficeChange }>, typing?: HTMLElement) {
  if (busy.value || !items.length) return
  const now = Date.now()
  const key = items.length === 1 ? items[0].key : ''
  const previous = changes.value
  const next = new Map(previous)
  for (const { key, change } of items) {
    if (change.text === change.before) next.delete(key)
    else next.set(key, change)
  }
  if (next.size > 2000) {
    error.value = t('chatUi.officeLimit')
    return
  }
  if (!key || key !== lastKey || now - lastInput > 800) undoStack.value = [...undoStack.value.slice(-49), previous]
  lastKey = key
  lastInput = now
  redoStack.value = []
  activate()
  changes.value = next
  emit('pending', next.size)
  if (typing) typing.classList.toggle('office-changed', next.has(key))
  else paint(previous, next)
  confirmReset.value = false
  error.value = ''
}

function update (text: string, typing?: HTMLElement) {
  const item = selected.value
  if (item) commit([{ key: item.key, change: { target: item.target, before: item.before, text } }], typing)
}

function history (redo: boolean) {
  const [from, to] = redo ? [redoStack, undoStack] : [undoStack, redoStack]
  const next = from.value.at(-1)
  if (!next) return
  from.value = from.value.slice(0, -1)
  to.value = [...to.value, changes.value]
  const active = document.activeElement
  const caret = active instanceof HTMLElement && active.isContentEditable && surface.contains(active) ? caretOffsets(active) : undefined
  paint(changes.value, next)
  changes.value = next
  emit('pending', next.size)
  lastKey = ''
  if (caret && active instanceof HTMLElement && active.isConnected) {
    placeCaret(active, Math.min(caret.start, active.textContent?.length ?? 0))
  }
  if (selected.value && next.has(selected.value.key)) {
    selected.value = { key: selected.value.key, ...next.get(selected.value.key)! }
  }
}

// Never turn the surrounding page or slide into an editing host. Restrict
// native typing, paste and IME composition to an OOXML-backed text anchor.
function activate () {
  if (editing.value) return
  editing.value = true
  emit('editing', true)
}

function editable (el: HTMLElement) {
  el.setAttribute('contenteditable', 'plaintext-only')
  el.setAttribute('spellcheck', 'false')
}

function appendParagraph (key: string, target: Extract<OfficeTarget, { kind: 'addParagraph' }>) {
  const el = added.get(key)?.el ?? document.createElement('p')
  el.dataset.officeAdd = key
  el.dataset.officeStyle = target.style
  el.setAttribute('aria-label', t('chatUi.officeWriteHint'))
  editable(el)
  added.set(key, { el, target })
  if (!el.parentElement) (surface.querySelector('.wb-docx-page:last-of-type') ?? surface).append(el)
  return el
}

function removeEmptyParagraph () {
  const item = selected.value
  if (item?.target.kind !== 'addParagraph' || changes.value.has(item.key)) return
  const el = added.get(item.key)?.el
  if (el) {
    originals.delete(el)
    el.remove()
  }
  added.delete(item.key)
  selected.value = undefined
}

function preserve (el: HTMLElement) {
  if (!originals.has(el)) originals.set(el, Array.from(el.childNodes, node => node.cloneNode(true)))
}

function activateAnchor (event: FocusEvent) {
  const el = event.target
  if (busy.value || !(el instanceof HTMLElement) || !el.matches(anchors) || !el.isContentEditable) return
  const item = readAnchor(el)
  if (selected.value?.key !== item.key) select(item, el, false, false)
  activate()
  preserve(el)
}

function editCell (el: HTMLElement) {
  if (busy.value || !el.dataset.officeCell || el.isContentEditable) return
  const item = readAnchor(el)
  select(item, el, false, false)
  activate()
  preserve(el)
  cellEntry = { el, text: selectionText.value }
  el.textContent = selectionText.value
  editable(el)
  placeCaret(el, selectionText.value.length)
}

function doubleClick (event: MouseEvent) {
  const cell = event.target instanceof Element && event.target.closest<HTMLElement>('[data-office-cell]')
  if (cell) editCell(cell)
}

function endInline (event: FocusEvent) {
  const el = event.target
  if (!(el instanceof HTMLElement) || !el.matches(anchors) || !el.isContentEditable) return
  if (cellEntry?.el === el) {
    el.removeAttribute('contenteditable')
    el.removeAttribute('spellcheck')
    cellEntry = undefined
    // An unedited formatted date, percentage or cached formula result should
    // go back to its display value when the user leaves the cell.
    preview(el, changes.value.get(readAnchor(el).key)?.text)
  } else if (!changes.value.has(readAnchor(el).key)) originals.delete(el)
  if (!changes.value.size && !props.previousDraftPath) {
    editing.value = false
    emit('editing', false)
  }
}

function insertText (el: HTMLElement, value: string) {
  const range = caretOffsets(el)
  if (!range) return
  const text = selectionText.value
  const insert = value.replace(/\r\n?|\n/g, isDeck ? ' ' : '\n')
  update(text.slice(0, range.start) + insert + text.slice(range.end))
  placeCaret(el, range.start + insert.length)
}

function beforeInput (event: InputEvent) {
  const el = event.target
  if (!(el instanceof HTMLElement) || !el.matches(anchors) || !el.isContentEditable) return
  if (busy.value || selected.value?.key !== readAnchor(el).key) {
    event.preventDefault()
    return
  }
  if (changes.value.size >= 2000 && !changes.value.has(selected.value.key)) {
    event.preventDefault()
    error.value = t('chatUi.officeLimit')
    return
  }
  preserve(el)
  if (event.isComposing) return
  if (event.inputType === 'historyUndo' || event.inputType === 'historyRedo') {
    event.preventDefault()
    history(event.inputType === 'historyRedo')
  } else if (event.inputType === 'insertParagraph' || event.inputType === 'insertLineBreak') {
    event.preventDefault()
    if (isWord) insertText(el, '\n')
    else el.blur()
  } else if (event.inputType === 'insertFromDrop' || event.inputType === 'deleteByDrag') {
    event.preventDefault()
  }
}

function inlineInput (event: Event) {
  const el = event.target
  if (!(el instanceof HTMLElement) || !el.matches(anchors) || !el.isContentEditable) return
  const item = selected.value
  if (!item || item.key !== readAnchor(el).key) return
  // Replacing DOM nodes here would detach the active composition and move the
  // caret. Store the change synchronously, but leave native typing untouched.
  update(el.textContent ?? '', el)
}

function inlinePaste (event: ClipboardEvent) {
  const el = event.target
  if (!(el instanceof HTMLElement) || !el.matches(anchors)) return
  if (busy.value) { event.preventDefault(); return }
  if (event.defaultPrevented || !event.clipboardData) return
  event.preventDefault()
  const text = event.clipboardData.getData('text/plain')
  if (!text) return
  if (isSheet && /[\t\r\n]/.test(text)) return paste(event)
  if (el.isContentEditable) insertText(el, text)
  else if (el.dataset.officeCell) update(text)
}

function inlineKeydown (event: KeyboardEvent) {
  const el = event.target
  if (!(el instanceof HTMLElement) || !el.matches(anchors) || event.isComposing || busy.value) return
  if (event.key === 'Escape') {
    event.preventDefault()
    event.stopPropagation()
    if (cellEntry?.el === el) update(cellEntry.text)
    el.blur()
    removeEmptyParagraph()
    return
  }
  if (isSheet && !el.isContentEditable && !event.metaKey && !event.ctrlKey && !event.altKey) {
    const target = current.value
    if (target?.kind === 'workbook' && ['ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown'].includes(event.key)) {
      const row = event.key === 'ArrowUp' ? -1 : event.key === 'ArrowDown' ? 1 : 0
      const col = event.key === 'ArrowLeft' ? -1 : event.key === 'ArrowRight' ? 1 : 0
      const cell = findCell(target.sheet, offsetCell(target.address, row, col))
      if (cell?.getClientRects().length) {
        event.preventDefault()
        select(readAnchor(cell), cell, false, false)
        cell.scrollIntoView({ block: 'nearest', inline: 'nearest' })
        cell.focus({ preventScroll: true })
      }
      return
    }
    if (event.key.length === 1) {
      event.preventDefault()
      editCell(el)
      update(event.key)
      placeCaret(el, event.key.length)
      return
    }
  }
  if (isSheet && !el.isContentEditable && (event.key === 'F2' || event.key === 'Enter')) {
    event.preventDefault()
    editCell(el)
    return
  }
  if (isWord && !event.shiftKey && !event.altKey && !event.metaKey && !event.ctrlKey &&
      (event.key === 'ArrowLeft' || event.key === 'ArrowRight')) {
    const previous = event.key === 'ArrowLeft'
    const range = caretOffsets(el)
    if (range && range.start === range.end && range.start === (previous ? 0 : el.textContent?.length)) {
      const paragraphs = Array.from(surface.querySelectorAll<HTMLElement>(anchors))
      const adjacent = paragraphs[paragraphs.indexOf(el) + (previous ? -1 : 1)]
      if (adjacent) {
        event.preventDefault()
        placeCaret(adjacent, previous ? adjacent.textContent?.length ?? 0 : 0)
        adjacent.scrollIntoView({ block: 'nearest', inline: 'nearest' })
      }
    }
    return
  }
  if (event.key === 'Enter' && !isSheet) {
    event.preventDefault()
    if (isWord) insertText(el, '\n')
    else el.blur()
    return
  }
  keydown(event)
}

function captureWriting (): OfficeWritingSnapshot | null {
  const item = selected.value
  if (!item || item.target.kind === 'addSlide' || busy.value) return null
  const el = locate(item.target, item.key)
  if (!el) return null
  const before = selectionText.value
  const selection = window.getSelection()
  let range = caretOffsets(el)
  if (selection && !selection.isCollapsed && !range &&
      (surface.contains(selection.anchorNode) || surface.contains(selection.focusNode))) return null
  if (isSheet) {
    const input = root.value?.querySelector<HTMLTextAreaElement>('.office-field')
    if (input && document.activeElement === input && input.selectionStart !== input.selectionEnd && !el.isContentEditable) {
      range = { start: input.selectionStart, end: input.selectionEnd }
    }
  }
  const { start, end } = range && range.start !== range.end ? range : { start: 0, end: before.length }
  return { key: item.key, kind: isSheet ? 'workbook' : isDeck ? 'slides' : 'word', before, start, end, text: before.slice(start, end) }
}

function applyWriting (snapshot: OfficeWritingSnapshot, value: string): boolean {
  const item = selected.value
  if (!item || busy.value || item.key !== snapshot.key) return false
  const el = locate(item.target, item.key)
  const text = writingReplacement(snapshot, selectionText.value, value)
  if (text === null || !el) return false
  lastKey = ''
  update(text)
  lastKey = ''
  if (selectionText.value !== text) return false
  revealOfficeItem(surface, el)
  if (el.isContentEditable) placeCaret(el, text.length - snapshot.before.length + snapshot.end)
  return true
}

defineExpose({ captureWriting, applyWriting })

function writing () {
  if (!selected.value && isWord) add()
  root.value?.dispatchEvent(new CustomEvent('document-writing', { bubbles: true }))
}

function close () {
  if (changes.value.size && !confirmReset.value) {
    confirmReset.value = true
    return
  }
  paint(changes.value, new Map())
  changes.value = new Map()
  undoStack.value = []
  redoStack.value = []
  editing.value = false
  emit('editing', false)
  emit('pending', 0)
  error.value = ''
  selected.value = undefined
  confirmReset.value = false
  surface.querySelector('.office-selected')?.classList.remove('office-selected')
  for (const { el } of added.values()) el.remove()
  added.clear()
  if (isSheet) {
    const cell = firstCell()
    if (cell) select(readAnchor(cell), cell, false, false)
  }
  if (props.previousDraftPath) {
    emit('returnToDraft')
  }
}

function showStaticCell (cell: HTMLElement) {
  selected.value = undefined
  staticCell.value = cell
  surface.querySelector('.office-selected')?.removeAttribute('tabindex')
  surface.querySelector('.office-selected')?.classList.remove('office-selected')
  surface.querySelector('[data-active-column]')?.removeAttribute('data-active-column')
  cell.classList.add('office-selected')
  cell.closest('table')?.setAttribute('data-active-column', cell.dataset.officeStaticCell!.replace(/\d+$/, ''))
  error.value = ''
}

function onClick (event: MouseEvent) {
  if (!(event.target instanceof Element) || busy.value) return
  const el = event.target.closest<HTMLElement>(isSheet ? cellSelector : anchors)
  if (el?.dataset.officeStaticCell) showStaticCell(el)
  else if (el) {
    if (selected.value?.key !== readAnchor(el).key) select(readAnchor(el), el, false, false)
    if (document.activeElement !== el) el.focus({ preventScroll: true })
  } else if (isWord && event.target.matches('.wb-docx-page:last-of-type') &&
    event.clientY > (event.target.lastElementChild?.getBoundingClientRect().bottom ?? 0) &&
    window.getSelection()?.isCollapsed) {
    add()
  } else if (event.target.closest('td:not(.wb-xlsx-gutter),p,h1,h2,h3,h4,h5,h6,.wb-pptx-p')) {
    removeEmptyParagraph()
    selected.value = undefined
    surface.querySelector('.office-selected')?.classList.remove('office-selected')
    surface.querySelector('[data-active-column]')?.removeAttribute('data-active-column')
    error.value = t('chatUi.officeReadOnly')
  }
}

function onSheetChange (event: Event) {
  if (!(event.target instanceof HTMLInputElement)) return
  const i = Array.from(surface.querySelectorAll('.wb-xlsx-radio')).indexOf(event.target)
  const el = surface.querySelectorAll('.wb-xlsx-pane')[i]?.querySelector<HTMLElement>('[data-office-cell]')
  surface.querySelectorAll('.wb-xlsx-tab')[i]?.scrollIntoView({ block: 'nearest', inline: 'nearest' })
  if (el) select(readAnchor(el), el, false, false)
  else selected.value = undefined
}

function add () {
  const target: OfficeTarget = isDeck
    ? { kind: 'addSlide', slide: props.selectedIndex + 1 }
    : { kind: 'addParagraph', paragraph: -1, style: 'plain' }
  const key = crypto.randomUUID()
  if (target.kind === 'addParagraph') {
    for (const [key, { el }] of added) {
      if (!changes.value.has(key)) {
        select(readAnchor(el), el)
        return
      }
    }
    appendParagraph(key, target)
  }
  activate()
  select({ key, target, before: '' })
}

function changeStyle (value: string) {
  const item = selected.value
  if (item?.target.kind !== 'addParagraph' || !(value === 'heading' || value === 'bold' || value === 'plain')) return
  const target = { ...item.target, style: value } as const
  selected.value = { ...item, target }
  appendParagraph(item.key, target)
  lastKey = ''
  if (selectionText.value) update(selectionText.value)
  placeCaret(added.get(item.key)!.el, selectionText.value.length)
}

function toggleSearch () {
  findOpen.value = !findOpen.value
  find('')
  if (findOpen.value) void nextTick(() => root.value?.querySelector<HTMLInputElement>('input[type=search]')?.focus())
}

function jumpToChange (event: Event) {
  const key = (event.target as HTMLSelectElement).value
  const change = changes.value.get(key)
  if (change) select({ key, ...change })
}

function find (text: string) {
  surface.querySelector('.office-match')?.classList.remove('office-match')
  query.value = text
  const term = text.trim().toLocaleLowerCase()
  matches.value = []
  matchIndex.value = -1
  if (!term) return
  const hits: HTMLElement[] = []
  const selector = isSheet ? cellSelector : isDeck ? '.wb-pptx-p' : 'p,h1,h2,h3,h4,h5,h6'
  for (const el of surface.querySelectorAll<HTMLElement>(selector)) {
    if (el.textContent?.toLocaleLowerCase().includes(term) ||
      (!el.classList.contains('office-changed') && el.dataset.officeText?.toLocaleLowerCase().includes(term))) hits.push(el)
  }
  matches.value = hits
  nextMatch(1)
}

function nextMatch (step: number) {
  const n = matches.value.length
  if (!n) return
  matches.value[matchIndex.value]?.classList.remove('office-match')
  matchIndex.value = (matchIndex.value + n + step) % n
  const el = matches.value[matchIndex.value]
  el.classList.add('office-match')
  revealOfficeItem(surface, el)
  if (el.matches(anchors)) select(readAnchor(el), el, false, false)
  else if (el.dataset.officeStaticCell) showStaticCell(el)
  else {
    surface.querySelector('.office-selected')?.classList.remove('office-selected')
    selected.value = undefined
  }
}

function replaceMatches () {
  const term = query.value.trim().replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  if (!term || isSheet) return
  const pattern = new RegExp(term, 'giu')
  const updates = []
  for (const el of matches.value) {
    if (!el.matches(anchors)) continue
    const { key, target, before } = readAnchor(el)
    const source = changes.value.get(key)?.text ?? before
    const text = source.replace(pattern, () => replacement.value)
    if (source !== text) updates.push({ key, change: { target, before, text } })
  }
  lastKey = ''
  commit(updates)
  find(query.value)
}

function paste (event: ClipboardEvent) {
  const value = event.clipboardData?.getData('text/plain') ?? ''
  const target = current.value
  if (target?.kind !== 'workbook' || !/[\t\r\n]/.test(value)) return
  event.preventDefault()
  const updates = []
  const rows = parseOfficeClipboard(value)
  if (!rows) {
    error.value = t('chatUi.officePasteError')
    return
  }
  for (const [r, row] of rows.entries()) {
    for (const [c, text] of row.entries()) {
      const address = offsetCell(target.address, r, c)
      const cell = findCell(target.sheet, address)
      if (!cell) {
        error.value = t('chatUi.officePasteError')
        return
      }
      const { key, target: cellTarget, before } = readAnchor(cell)
      updates.push({ key, change: { target: cellTarget, before, text } })
    }
  }
  commit(updates)
}

function keydown (event: KeyboardEvent) {
  if (event.isComposing || busy.value) return
  const combo = event.ctrlKey || event.metaKey
  if (combo && event.key.toLowerCase() === 'f') {
    event.preventDefault()
    event.stopPropagation()
    if (!findOpen.value) toggleSearch()
    else root.value?.querySelector<HTMLInputElement>('input[type=search]')?.select()
    return
  }
  if (combo && event.key.toLowerCase() === 's') {
    event.stopPropagation()
    event.preventDefault()
    void stage()
    return
  }
  if (combo && ['z', 'y'].includes(event.key.toLowerCase())) {
    event.preventDefault()
    event.stopPropagation()
    history(event.shiftKey || event.key.toLowerCase() === 'y')
    return
  }
  const target = current.value
  if (target?.kind === 'workbook' && ['Enter', 'Tab'].includes(event.key)) {
    const step = event.shiftKey ? -1 : 1
    const address = offsetCell(target.address, event.key === 'Enter' ? step : 0, event.key === 'Tab' ? step : 0)
    const cell = findCell(target.sheet, address)
    if (event.key === 'Enter') event.preventDefault()
    if (cell && cell.getClientRects().length) {
      event.preventDefault()
      const inline = event.target instanceof HTMLElement && event.target.matches(anchors)
      select(readAnchor(cell), cell, true, !inline)
      if (inline) cell.focus({ preventScroll: true })
    }
  }
}

async function stage () {
  if (busy.value || !changes.value.size) return
  const ops = buildOfficeOperations(Array.from(changes.value.values()))
  if (ops.length > 2000) {
    error.value = t('chatUi.officeLimit')
    return
  }
  busy.value = true
  error.value = ''
  try {
    if (!window.electronAPI?.stageOfficeEdits) throw new Error(t('chatUi.documentDraftActionFailed'))
    const draft = await window.electronAPI.stageOfficeEdits({
      artifactId: props.artifactId, sourceSha256: props.sourceSha256, previousDraftPath: props.previousDraftPath, ops
    })
    session.stage(changes.value, draft.draftPath)
    emit('staged', draft)
  } catch (e) {
    error.value = (e as Error).message
  } finally {
    busy.value = false
  }
}

// Leaving a slide must not leave an editor bound to a hidden slide.
watch(() => props.selectedIndex, index => {
  const target = current.value
  if (target && (target.kind === 'slides' || target.kind === 'addSlide') && target.slide !== index + 1) {
    selected.value = undefined
    surface.querySelector('.office-selected')?.classList.remove('office-selected')
  }
})

onMounted(() => {
  surface.addEventListener('click', onClick)
  surface.addEventListener('change', onSheetChange)
  surface.classList.add('office-live')
  if (!isSheet) surface.querySelectorAll<HTMLElement>('[data-office-paragraph]').forEach(editable)
  surface.addEventListener('focusin', activateAnchor)
  surface.addEventListener('focusout', endInline)
  surface.addEventListener('beforeinput', beforeInput)
  surface.addEventListener('input', inlineInput)
  surface.addEventListener('keydown', inlineKeydown)
  surface.addEventListener('paste', inlinePaste)
  if (isSheet) surface.addEventListener('dblclick', doubleClick)
  if (editing.value) {
    emit('editing', true)
    emit('pending', changes.value.size)
    paint(new Map(), changes.value)
    const [key, change] = Array.from(changes.value).at(-1)!
    select({ key, ...change })
  } else if (isSheet) {
    const cell = firstCell()
    if (cell) select(readAnchor(cell), cell, false, false)
  }
})

onBeforeUnmount(() => {
  session.suspend(changes.value)
  surface.removeEventListener('click', onClick)
  surface.removeEventListener('change', onSheetChange)
  surface.removeEventListener('focusin', activateAnchor)
  surface.removeEventListener('focusout', endInline)
  surface.removeEventListener('beforeinput', beforeInput)
  surface.removeEventListener('input', inlineInput)
  surface.removeEventListener('keydown', inlineKeydown)
  surface.removeEventListener('paste', inlinePaste)
  surface.removeEventListener('dblclick', doubleClick)
  surface.classList.remove('office-live')
  surface.querySelectorAll<HTMLElement>('[contenteditable],.office-selected,.office-match').forEach(el => {
    el.removeAttribute('contenteditable')
    el.removeAttribute('spellcheck')
    el.removeAttribute('tabindex')
    el.classList.remove('office-selected', 'office-changed', 'office-match')
  })
  for (const [el, original] of originals) el.replaceChildren(...original)
  for (const { el } of added.values()) el.remove()
  emit('editing', false)
  emit('pending', 0)
})
</script>

<template>
  <div ref="root" class="office-bar" :class="{ editing }">
    <div class="office-tools office-actions">
      <div class="office-type" :title="isSheet ? 'Excel' : isDeck ? 'PowerPoint' : 'Word'">
        <span class="office-mark"><component :is="isSheet ? Sheet : isDeck ? Presentation : FileText" /></span>
        <strong>{{ isSheet ? 'Excel' : isDeck ? 'PowerPoint' : 'Word' }}</strong>
      </div>
      <span class="office-divider"></span>
      <UiButton v-if="canNavigate" class="office-icon" variant="ghost" size="icon-xs" :title="navLabel" :aria-label="navLabel" :aria-pressed="navVisible" @click="emit('toggleNav')"><PanelLeft /></UiButton>
      <UiButton v-if="isWord" class="office-icon ruler-toggle" variant="ghost" size="icon-xs" :aria-pressed="showRuler" :title="t('chatUi.officeRuler')" :aria-label="t('chatUi.officeRuler')" @click="emit('toggleRuler')"><Ruler /></UiButton>
      <UiButton class="office-icon" size="icon-xs" variant="ghost" :aria-pressed="findOpen" :title="t('chatUi.officeFind')" :aria-label="t('chatUi.officeFind')" @click="toggleSearch"><Search /></UiButton>
      <span class="office-divider"></span>
      <UiButton class="office-icon" size="icon-xs" variant="ghost" :title="t('chatUi.officeUndo')" :aria-label="t('chatUi.officeUndo')" :disabled="!undoStack.length || busy" @click="history(false)"><Undo2 /></UiButton>
      <UiButton class="office-icon" size="icon-xs" variant="ghost" :title="t('chatUi.officeRedo')" :aria-label="t('chatUi.officeRedo')" :disabled="!redoStack.length || busy" @click="history(true)"><Redo2 /></UiButton>
      <UiButton v-if="!isSheet" size="xs" variant="ghost" class="office-add" :title="t(isDeck ? 'chatUi.officeNewSlide' : 'chatUi.officeAppend')" :aria-label="t(isDeck ? 'chatUi.officeNewSlide' : 'chatUi.officeAppend')" :disabled="busy" @click="add"><Plus /><span>{{ t(isDeck ? 'chatUi.officeNewSlide' : 'chatUi.officeAppend') }}</span></UiButton>
      <span class="office-space"></span>
      <UiButton class="office-writing" size="xs" variant="ghost" :disabled="busy" :title="t('chatUi.docWriting')" :aria-label="t('chatUi.docWriting')" @mousedown.prevent @click="writing"><Sparkles /><span>{{ t('chatUi.docWriting') }}</span></UiButton>
      <UiButton v-if="isDeck && sections.length" size="xs" variant="ghost" class="office-present" :aria-label="t('chatUi.officePresent')" :title="t('chatUi.officePresent')" @click="presenting = true"><Play /><span>{{ t('chatUi.officePresent') }}</span></UiButton>
      <OfficeSlideshow v-if="presenting" :slides="sections" :start="selectedIndex" @close="presenting = false; emit('navigate', $event)" />
      <UiButton class="office-primary" size="xs" :disabled="!changes.size || busy" :title="t('chatUi.officePending')" @click="stage">
        <LoaderCircle v-if="busy" class="animate-spin" /><Eye v-else />{{ t('chatUi.officeReview') }}<span v-if="changes.size" class="office-count">{{ changes.size }}</span>
      </UiButton>
      <UiButton v-if="changes.size || previousDraftPath" class="office-icon" size="icon-xs" variant="ghost" :disabled="busy" :title="t('chatUi.officeExit')" :aria-label="t('chatUi.officeExit')" @click="close"><X /></UiButton>
    </div>
    <div v-if="findOpen" class="office-tools office-search" @keydown.esc.stop="toggleSearch">
      <div class="office-search-set">
        <UiInput as-child class="h-7 flex-1 min-w-0"><input type="search" :aria-label="t('chatUi.officeFind')" :placeholder="t('chatUi.officeFind')" :value="query" @input="find(($event.target as HTMLInputElement).value)" @keydown.enter="nextMatch($event.shiftKey ? -1 : 1)"></UiInput>
        <span class="tabular-nums">{{ matchIndex + 1 }} / {{ matches.length }}</span>
        <UiButton size="icon-xs" variant="ghost" :disabled="!matches.length" :aria-label="t('chatUi.officePrev')" @click="nextMatch(-1)"><ChevronUp /></UiButton>
        <UiButton size="icon-xs" variant="ghost" :disabled="!matches.length" :aria-label="t('chatUi.officeNext')" @click="nextMatch(1)"><ChevronDown /></UiButton>
      </div>
      <div v-if="!isSheet" class="office-search-set replace-set">
        <UiInput as-child class="h-7 flex-1 min-w-0"><input v-model="replacement" :aria-label="t('chatUi.officeReplacement')" :placeholder="t('chatUi.officeReplacement')"></UiInput>
        <UiButton size="xs" variant="secondary" :disabled="!matches.length || busy" @click="replaceMatches">{{ t('chatUi.officeReplace') }}</UiButton>
      </div>
      <UiButton size="icon-xs" variant="ghost" :aria-label="t('chatUi.officeDismiss')" @click="toggleSearch"><X /></UiButton>
    </div>
    <div v-if="staticCell" class="office-tools office-input-line">
      <span class="office-label">{{ staticCell.dataset.officeStaticCell }}</span>
      <span class="office-divider"></span>
      <span class="office-fx">fx</span>
      <span class="truncate flex-1 text-foreground select-text" :title="staticCell.textContent || ''">{{ staticCell.textContent }}</span>
      <span class="shrink-0" :title="t('chatUi.officeReadOnly')">{{ t('chatUi.officeViewOnly') }}</span>
    </div>
    <div v-else-if="selected && current && (isSheet || current.kind === 'addParagraph' || current.kind === 'addSlide')" class="office-tools office-input-line" :class="{ 'formula-line': isSheet }">
      <UiNativeSelect v-if="changes.size" as-child class="office-index">
        <select :value="changes.has(selected.key) ? selected.key : ''" :aria-label="t('chatUi.officeChanges')" @change="jumpToChange">
          <option v-if="!changes.has(selected.key)" value="">{{ address || describe(current) }}</option>
          <option v-for="[key, item] in changes" :key="key" :value="key">{{ selected.key === key ? address || describe(item.target) : describe(item.target) + ' · ' + item.text.slice(0, 20) }}</option>
        </select>
      </UiNativeSelect>
      <span v-else class="office-label" :title="describe(current)">{{ address || describe(current) }}</span>
      <UiNativeSelect v-if="current.kind === 'addParagraph'" as-child class="office-index style-picker">
        <select :value="current.style" :aria-label="t('chatUi.officeParagraphStyle')" :disabled="busy" @change="changeStyle(($event.target as HTMLSelectElement).value)">
          <option value="plain">{{ t('chatUi.officeBody') }}</option>
          <option value="heading">{{ t('chatUi.officeTitle') }}</option>
          <option value="bold">{{ t('chatUi.officeBold') }}</option>
        </select>
      </UiNativeSelect>
      <span v-if="current.kind !== 'addParagraph'" class="office-divider"></span>
      <span v-if="isSheet" class="office-fx" :title="t('chatUi.officeSheetHint')">fx</span>
      <UiTextarea v-if="isSheet" as-child class="office-field">
        <textarea :aria-label="describe(current)" :disabled="busy" :value="selectionText" :rows="Math.min(4, selectionText.split('\n').length)" :placeholder="t('chatUi.officeFormula')" @input="update(($event.target as HTMLTextAreaElement).value)" @paste="paste" @keydown="keydown"></textarea>
      </UiTextarea>
      <UiTextarea v-else-if="current.kind === 'addSlide'" as-child class="office-field prose-field">
        <textarea :aria-label="describe(current)" :disabled="busy" :value="selectionText" rows="2" :placeholder="t('chatUi.officeSlideHint')" @input="update(($event.target as HTMLTextAreaElement).value)" @keydown="keydown"></textarea>
      </UiTextarea>
    </div>
    <div v-if="confirmReset" class="office-tools office-message" role="alert">
      {{ t(previousDraftPath ? 'chatUi.officeResetToDraft' : 'chatUi.officeReset') }}
      <UiButton size="xs" variant="destructive" @click="close">{{ t('chatUi.documentDraftDiscard') }}</UiButton>
      <UiButton size="xs" variant="ghost" @click="confirmReset = false">{{ t('chatUi.officeResume') }}</UiButton>
    </div>
    <div v-else-if="error" class="office-message office-error" role="alert">{{ error }}</div>
  </div>
</template>

<style scoped>
@reference '../../../../tailwind.css';
.office-bar {
  @apply shrink-0 min-w-0 text-ui-caption text-muted-foreground;
  background: var(--app-panel);
  box-shadow: 0 1px 0 var(--office-border);
  z-index: 2;
  font-variant-numeric: tabular-nums;
}
.office-tools, .office-type, .office-search-set, .office-message { @apply flex items-center; gap: 4px; }
.office-tools :deep(button) { border-radius: 7px; }
.office-tools :deep(button > svg) { width: 15px; height: 15px; }
.office-actions { padding: 8px 13px; min-height: 46px; }
.office-actions .office-icon { width: 29px; height: 29px; }
.office-actions [aria-pressed=true] { color: var(--office-ink); background: var(--office-tint); }
.office-type { gap: 8px; margin-right: 3px; color: var(--app-text); }
.office-type strong { font-size: 13px; font-weight: 620; letter-spacing: -.015em; }
.office-mark {
  @apply inline-flex items-center justify-center;
  width: 25px;
  height: 25px;
  color: white;
  background: linear-gradient(156deg, color-mix(in srgb, var(--office-accent) 79%, white), var(--office-accent) 80%);
  box-shadow: inset 0 0 0 1px #00000008;
  border-radius: 7px;
}
.office-mark svg { width: 16px; height: 16px; }
.office-space { flex: 1; }
.office-divider { flex: none; width: 1px; height: 16px; background: var(--office-border); margin: 0 6px; }
.office-actions .office-primary { background-color: var(--office-accent); color: white; padding-inline: 12px; height: 29px; font-weight: 570; }
.office-primary:disabled { background: var(--ui-field); color: var(--ui-muted); opacity: .78; }
.office-primary:enabled:hover { background-color: color-mix(in srgb, var(--office-accent) 86%, black); }
.office-count { padding-inline: 4px; min-width: 18px; color: white; background: #ffffff30; border-radius: 4px; font-size: 11px; }
.office-present { color: var(--office-ink); margin-inline-end: 3px; }
.office-search, .office-input-line, .office-message { border-top: 1px solid var(--office-border); }
.office-search { flex-wrap: wrap; gap: 6px; padding: 7px 12px; }
.office-search-set { flex: 1 1 278px; gap: 4px; min-width: 0; }
.office-search-set :deep(input) { background: var(--ui-canvas); border: 1px solid var(--office-border); font-size: 12px; border-radius: 6px; }
.office-input-line { padding: 4px 10px; gap: 5px; }
.office-input-line:focus-within { box-shadow: inset 0 -2px var(--office-accent); }
.office-input-line :deep(.office-field) {
  @apply text-ui-body;
  min-width: 0;
  flex: 1;
  line-height: 20px;
  font-size: 13px;
  height: auto;
  min-height: 26px;
  padding: 3px 6px;
  resize: none;
  border: 0;
  box-shadow: none;
  outline: 0;
  border-radius: 4px;
  background: transparent;
  color: var(--app-text);
}
.office-input-line :deep(.prose-field) { resize: vertical; min-height: 45px; max-height: 144px; field-sizing: content; }
.office-fx { font: italic 17px Georgia, serif; margin-inline: 3px; letter-spacing: -1px; color: var(--ui-muted); }
.office-label { text-align: center; min-width: 58px; max-width: 30%; color: var(--app-text); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.office-tools :deep(.office-index) { max-width: min(138px, 30%); width: auto; height: 26px; padding-inline: 7px; gap: 4px; font-size: 12px; border-radius: 6px; background-color: var(--ui-canvas); }
.office-tools :deep([data-native-select-trigger] > span) { white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.office-tools :deep([data-native-select-trigger] svg) { flex: none; }
.office-message { padding: 6px 14px; flex-wrap: wrap; gap: 7px; background: var(--ui-canvas); }
.office-message svg { width: 13px; height: 13px; color: var(--office-ink); }
.office-error { max-height: 80px; overflow: auto; color: var(--app-danger); overflow-wrap: anywhere; }
.office-writing { color: var(--office-ink); }
@container document (max-width: 760px) {
  .office-writing span { display: none; }
  .office-actions .office-writing { width: 29px; padding: 0; }
}
@container document (max-width: 680px) {
  .office-type strong, .office-add span { display: none; }
  .office-actions .office-add { padding: 0; width: 29px; }
  .office-search-set { flex-basis: 220px; }
}
@container document (max-width: 525px) {
  .office-actions { padding: 6px 9px; min-height: 42px; gap: 2px; }
  .ruler-toggle, .office-type, .office-type + .office-divider { display: none; }
  .office-divider { margin: 0 3px; }
  .office-input-line { padding-inline: 6px; gap: 2px; }
  .office-message { padding: 5px 9px; }
  .office-tools :deep(.style-picker) { max-width: 82px; }
  .office-input-line:has(.style-picker) { flex-wrap: wrap; }
}
@container document (max-width: 387px) {
  .office-type strong, .office-primary :deep(svg) { display: none; }
  .office-actions { gap: 1px; padding-inline: 6px; }
  .office-actions .office-primary { padding-inline: 7px; }
  .office-actions .office-icon, .office-actions .office-add { width: 26px; }
  .office-actions .office-divider { margin-inline: 2px; }
}
@container document (max-width: 700px) {
  .office-search .replace-set { flex-basis: 100%; order: 1; }
}
@container document (max-width: 450px) {
  .office-present span { display: none; }
  .office-actions .office-present { width: 26px; padding: 0; }
}
@container document (max-width: 360px) {
  .office-actions .office-divider { display: none; }
  .office-actions .office-icon, .office-actions .office-writing, .office-actions .office-add { width: 24px; }
  .office-actions { overflow-x: auto; }
}
:global(.office-live [contenteditable]) {
  cursor: text;
  scroll-margin: 12px;
  caret-color: currentColor;
  user-select: text;
  overflow-wrap: anywhere;
}
:global(.office-live [contenteditable].office-changed) { box-shadow: none; }
:global(.office-live.wb-docx [contenteditable].office-changed) { position: relative; }
:global(.office-live.wb-docx [contenteditable].office-changed::after) {
  content: "";
  position: absolute;
  inset: 2px auto 2px -12px;
  width: 2px;
  background: color-mix(in srgb, var(--office-accent) 55%, transparent);
  pointer-events: none;
}
:global(.office-live.wb-docx td [contenteditable].office-changed::after) { left: -4px; }
:global(.office-live [data-office-paragraph]:empty) { min-height: 1lh; }
:global(.office-live.wb-docx [contenteditable]:focus) { outline: none; }
:global(.office-live.wb-pptx [contenteditable]:focus) {
  outline: 1px dashed var(--office-accent);
  outline-offset: 3px;
}
:global(.office-live [data-office-add]:empty::before) {
  content: attr(aria-label);
  color: #8b96a8;
  pointer-events: none;
}
:global(.office-live [data-office-style="heading"]) { font-size: 1.85em; line-height: 1.3; font-weight: 700; }
:global(.office-live [data-office-style="bold"]) { font-weight: 700; }
:global(.office-live td[data-office-cell][contenteditable]) { white-space: pre-wrap; }
</style>
