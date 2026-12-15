import { computed, onBeforeUnmount, ref, shallowRef, watch, type Ref } from 'vue'
import { useI18n } from 'vue-i18n'
import type { PDFPageView } from 'pdfjs-dist/types/web/pdf_page_view'
import type { DocumentEditImagePayload, NormalizedDocumentRect, PdfEditOperation } from '../../../../shared/document-edit-types'
import { PDF_EDIT_LIMIT, pdfTextLayout } from '../../../../shared/pdf-layout'

type Tool = 'select' | 'highlight' | 'frame' | 'text' | 'image'
type PageEdit = Exclude<PdfEditOperation, { type: 'pdf_rotate_page' }>
type Page = { index: number; width: number; height: number; bounds: DOMRect }
type Point = { x: number; y: number }
type Span = { pageIndex: number; text: string; rects: NormalizedDocumentRect[] }
const clamp = (n: number) => Math.max(0, Math.min(1, n))
const stamp = () => ({ id: crypto.randomUUID(), createdAt: new Date().toISOString() })

function point (bounds: DOMRect, x: number, y: number): Point {
  return { x: clamp((x - bounds.left) / bounds.width), y: clamp((y - bounds.top) / bounds.height) }
}

function between (a: Point, b: Point): NormalizedDocumentRect {
  return { x: Math.min(a.x, b.x), y: Math.min(a.y, b.y), width: Math.abs(b.x - a.x), height: Math.abs(b.y - a.y) }
}

export function usePdfEdits (
  container: Ref<HTMLElement | null>, view: (index: number) => PDFPageView | undefined,
  source: { artifactId: string; pdfBytes: Uint8Array },
  onSave: (path: string) => void
) {
  const { t } = useI18n()
  const history = shallowRef<PdfEditOperation[][]>([])
  const at = ref(0)
  const operations = computed(() => history.value.slice(0, at.value).flat())
  const canRedo = computed(() => at.value < history.value.length)
  const tool = ref<Tool>('select')
  const ink = ref('#b93b2e')
  const highlighter = ref('#ffcb27')
  const size = ref(16)
  const text = ref('')
  const span = shallowRef<Span>()
  const covering = shallowRef<Span>()
  const image = shallowRef<DocumentEditImagePayload>()
  const urls = new Map<string, string>()
  const preview = shallowRef<PageEdit>()
  const spot = shallowRef<{ page: number; start: Point }>()
  const typing = computed(() => !!(spot.value || covering.value) && !!text.value.trim())
  const message = ref('')
  const saving = ref(false)
  const saved = ref('')
  const dirty = computed(() => typing.value || (!!operations.value.length && operations.value.at(-1)?.id !== saved.value))
  const displayed = computed(() => preview.value ? [...operations.value, preview.value] : operations.value)
  const rotations = computed(() => {
    const angles = new Map<number, number>()
    for (const op of operations.value) {
      if (op.type === 'pdf_rotate_page') angles.set(op.pageIndex, ((angles.get(op.pageIndex) || 0) + 90) % 360)
    }
    return angles
  })

  const context = document.createElement('canvas').getContext('2d')!
  context.font = '100px Arial, sans-serif'
  const measure = (line: string) => context.measureText(line).width / 100

  function pageInfo (index: number): Page | undefined {
    const page = view(index)
    if (!page?.pdfPage || !page.div.clientWidth) return
    const dims = page.viewport.rawDims as { pageWidth: number; pageHeight: number }
    const swap = !!(page.viewport.rotation % 180)
    return {
      index, bounds: page.div.getBoundingClientRect(),
      width: swap ? dims.pageHeight : dims.pageWidth,
      height: swap ? dims.pageWidth : dims.pageHeight
    }
  }

  function layout (op: PageEdit, page: Page, angle: number) {
    const { width: w, height: h } = page
    const width = angle % 180 ? h : w
    const height = angle % 180 ? w : h
    const x = op.rect.x * width
    const y = op.rect.y * height
    const box = { x, y, width: op.rect.width * width, height: op.rect.height * height }
    const transform = ['','translate(' + w + ' 0) rotate(90)', 'translate(' + w + ' ' + h + ') rotate(180)', 'translate(0 ' + h + ') rotate(270)'][angle / 90]
    const label = op.type === 'pdf_replace_text' ? pdfTextLayout(op.afterText, op.fontSize, box.width, box.height, measure) : null
    let url: string | undefined
    if (op.type === 'pdf_insert_image') {
      url = urls.get(op.id)
      if (!url) {
        url = URL.createObjectURL(new Blob([new Uint8Array(op.image.bytes)], { type: op.image.mimeType }))
        urls.set(op.id, url)
      }
    }
    return { op, box, transform, label, url }
  }

  const geometry = ref(0)
  const refresh = () => { geometry.value++ }
  const layers = computed(() => {
    // A page may be rotated after it was marked. Its earlier edits rotate with it.
    const root = container.value
    if (!root || !displayed.value.length) return []
    void geometry.value
    const origin = root.getBoundingClientRect()
    const groups = new Map<number, PdfEditOperation[]>()
    for (const op of displayed.value) {
      if (!groups.has(op.pageIndex)) groups.set(op.pageIndex, [])
      groups.get(op.pageIndex)!.push(op)
    }
    return Array.from(groups).flatMap(([index, ops]) => {
      const page = pageInfo(index)
      if (!page) return []
      const marks = []
      let angle = 0
      for (const op of ops.reverse()) {
        if (op.type === 'pdf_rotate_page') angle = (angle + 90) % 360
        else marks.push(layout(op, page, angle))
      }
      const bounds = page.bounds
      const style = {
        left: (bounds.left - origin.left + root.scrollLeft) + 'px', top: (bounds.top - origin.top + root.scrollTop) + 'px',
        width: bounds.width + 'px', height: bounds.height + 'px'
      }
      return marks.length ? [{ index, style, viewBox: '0 0 ' + page.width + ' ' + page.height, marks: marks.reverse() }] : []
    })
  })

  let drag: { page: Page; start: Point; id: number; stamp: ReturnType<typeof stamp> } | undefined
  function cancelDrag () {
    drag = undefined
    preview.value = undefined
  }

  function choose (mode: Tool) {
    cancelDrag()
    spot.value = undefined
    span.value = covering.value = undefined
    tool.value = mode
    if (mode !== 'image') image.value = undefined
    text.value = ''
    message.value = ''
    if (mode !== 'select') window.getSelection()?.removeAllRanges()
  }

  function add (items: PdfEditOperation[]) {
    if (!items.length || saving.value) return
    if (operations.value.length + items.length > PDF_EDIT_LIMIT) {
      message.value = t('chatUi.pdfTooMany')
      return
    }
    history.value = [...history.value.slice(0, at.value), items]
    at.value++
    choose('select')
  }

  function step (delta: number) {
    if (saving.value || at.value + delta < 0 || at.value + delta > history.value.length) return
    choose('select')
    at.value += delta
  }

  function rotate (pageIndex: number) {
    if (pageInfo(pageIndex)) add([{ ...stamp(), type: 'pdf_rotate_page', pageIndex }])
  }

  async function pickImage () {
    try {
      const picked = await window.electronAPI!.pickDocumentEditImage()
      if (!picked.canceled && picked.image) {
        choose('image')
        image.value = picked.image
      }
    } catch (error) {
      message.value = String(error).includes('PDF_IMAGE_LIMIT') ? t('chatUi.pdfImageLimit') : (error as Error).message
    }
  }

  function captureSelection () {
    const selection = window.getSelection()
    span.value = undefined
    if (tool.value !== 'select' || !selection?.rangeCount || selection.isCollapsed) return
    const page = selection.anchorNode?.parentElement?.closest<HTMLElement>('.page[data-page-number]')
    if (!page || !container.value?.contains(page) || !page.contains(selection.focusNode)) return
    const value = selection.toString().trim()
    const bounds = page.getBoundingClientRect()
    const rects = Array.from(selection.getRangeAt(0).getClientRects())
      .map(r => between(point(bounds, r.left, r.top), point(bounds, r.right, r.bottom)))
      .filter(r => r.width > 0 && r.height > 0 && r.height < 0.5)
    if (value && rects.length) span.value = { text: value, pageIndex: Number(page.dataset.pageNumber), rects }
  }

  function markSelection () {
    const selected = span.value
    if (!selected) return
    add(selected.rects.map(rect => ({
      ...stamp(), type: 'pdf_mark', kind: 'highlight', color: highlighter.value, pageIndex: selected.pageIndex, rect
    })))
    window.getSelection()?.removeAllRanges()
  }

  function cover () {
    const selected = span.value
    if (!selected) return
    choose('text')
    text.value = selected.text
    covering.value = selected
  }

  function writeText (pageIndex: number, rect: NormalizedDocumentRect, beforeText: string): PageEdit {
    return { ...stamp(), pageIndex, rect, type: 'pdf_replace_text', beforeText, afterText: text.value,
      color: ink.value, fontSize: Math.max(6, Math.min(96, Number(size.value) || 16)),
      backgroundColor: beforeText ? '#ffffff' : 'transparent' }
  }

  function applyCover () {
    const selected = covering.value
    if (!selected || !text.value.trim() || text.value.length > 4000) return
    const { rects } = selected
    const x = Math.min(...rects.map(r => r.x))
    const y = Math.min(...rects.map(r => r.y))
    const width = Math.max(...rects.map(r => r.x + r.width)) - x
    const height = Math.max(...rects.map(r => r.y + r.height)) - y
    add([writeText(selected.pageIndex, { x, y, width, height }, selected.text)])
  }

  // A placed text box is anchored to the actual page, even across zoom
  // changes. Both the editor and exported text use the same bounds.
  const insertion = computed(() => {
    const current = spot.value, root = container.value
    if (!current || !root) return
    void geometry.value
    const page = pageInfo(current.page)
    if (!page) return
    const lines = text.value.replace(/\t/g, '    ').split('\n')
    const fontSize = Math.max(6, Math.min(96, Number(size.value) || 16))
    const width = clamp((Math.max(3, ...lines.map(measure)) + 0.2) * fontSize / page.width)
    const height = clamp(lines.length * fontSize * 1.2 / page.height)
    const x = Math.min(1 - width, current.start.x)
    const y = Math.min(1 - height, current.start.y)
    const origin = root.getBoundingClientRect()
    const { bounds } = page
    const fitted = pdfTextLayout(text.value, fontSize, width * page.width, height * page.height, measure)
    const style = {
      top: (bounds.top - origin.top + root.scrollTop + y * bounds.height) + 'px',
      left: (bounds.left - origin.left + root.scrollLeft + x * bounds.width) + 'px',
      width: width * bounds.width + 'px', height: height * bounds.height + 'px',
      fontSize: fitted.size * bounds.height / page.height + 'px', color: ink.value
    }
    return { style, rect: { x, y, width, height }, index: current.page, tiny: fitted.size < 2.2 }
  })

  function finishText () {
    if (covering.value) return applyCover()
    const place = insertion.value
    if (!place || !text.value.trim()) return
    if (place.tiny) { message.value = t('chatUi.pdfTooSmall'); return }
    add([writeText(place.index, place.rect, '')])
  }

  function startDrag (event: PointerEvent) {
    span.value = undefined
    if (event.button !== 0 || tool.value === 'select' || covering.value || saving.value) return
    const element = (event.target as HTMLElement).closest<HTMLElement>('.page[data-page-number]')
    const page = pageInfo(Number(element?.dataset.pageNumber))
    if (!element || !page) return
    event.preventDefault()
    event.stopPropagation()
    if (tool.value === 'text') {
      if (typing.value) finishText()
      else spot.value = { page: page.index, start: point(page.bounds, event.clientX, event.clientY) }
      return
    }
    message.value = ''
    container.value?.setPointerCapture(event.pointerId)
    drag = { page, id: event.pointerId, stamp: stamp(), start: point(page.bounds, event.clientX, event.clientY) }
    moveDrag(event)
  }

  function moveDrag (event: PointerEvent) {
    if (!drag || event.pointerId !== drag.id) return
    const { page, start } = drag
    const rect = between(start, point(page.bounds, event.clientX, event.clientY))
    const pageIndex = page.index
    const click = rect.width * page.bounds.width < 4 && rect.height * page.bounds.height < 4
    if (tool.value === 'highlight' || tool.value === 'frame') {
      preview.value = { ...drag.stamp, type: 'pdf_mark', pageIndex, rect, kind: tool.value,
        color: tool.value === 'highlight' ? highlighter.value : ink.value }
    } else if (image.value) {
      const ratio = image.value.height / image.value.width * page.width / page.height
      rect.width = Math.min(click ? 0.3 : Math.max(rect.width, rect.height / ratio), 1, 1 / ratio)
      rect.height = rect.width * ratio
      preview.value = { ...drag.stamp, type: 'pdf_insert_image', pageIndex, rect, image: image.value }
    }
    rect.x = Math.min(rect.x, 1 - rect.width)
    rect.y = Math.min(rect.y, 1 - rect.height)
  }

  function endDrag (event: PointerEvent) {
    if (!drag || event.pointerId !== drag.id) return
    moveDrag(event)
    const op = preview.value
    if (op && op.rect.width * drag.page.bounds.width > 1 && op.rect.height * drag.page.bounds.height > 1) add([op])
    cancelDrag()
  }

  async function save () {
    if (typing.value) finishText()
    if (typing.value || saving.value || !operations.value.length) return
    saving.value = true
    message.value = ''
    try {
      // Hash the exact bytes shown in this viewer, never the potentially newer file on disk.
      const digest = await crypto.subtle.digest('SHA-256', new Uint8Array(source.pdfBytes))
      const sourceSha256 = Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, '0')).join('')
      const result = await window.electronAPI!.exportDocumentEditCopy({
        artifactId: source.artifactId, sourceSha256, operations: operations.value
      })
      if (!result.canceled && result.filePath) {
        saved.value = operations.value.at(-1)!.id
        message.value = t('chatUi.documentDraftSavedAs')
        onSave(result.filePath)
      }
    } catch (error) {
      const detail = (error as Error).message
      message.value = detail.includes('PDF_FONT_UNAVAILABLE') ? t('chatUi.pdfMissingFont')
        : detail.includes('PDF_TEXT_OVERFLOW') ? t('chatUi.pdfTooSmall')
          : detail.includes('DOCUMENT_SOURCE_CHANGED') ? t('mainDialog.documentSourceChanged')
            : detail.includes('EEXIST') ? t('chatUi.pdfAlreadyExists') : detail
    } finally {
      saving.value = false
    }
  }

  watch([history, preview], () => {
    if (!urls.size) return
    const used = new Set(history.value.flat().map(op => op.id))
    if (preview.value) used.add(preview.value.id)
    for (const [id, url] of urls) {
      if (used.has(id)) continue
      URL.revokeObjectURL(url)
      urls.delete(id)
    }
  })
  onBeforeUnmount(() => urls.forEach(url => URL.revokeObjectURL(url)))

  return { tool, choose, rotate, highlighter, ink, size, text, span, covering, image, pickImage, at, canRedo, step,
    save, saving, dirty, message, captureSelection, cover, applyCover, markSelection, startDrag, moveDrag, endDrag,
    cancelDrag, layers, rotations, refresh, spot, insertion, typing, finishText }
}
