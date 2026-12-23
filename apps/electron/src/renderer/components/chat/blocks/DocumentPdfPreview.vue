<script setup lang="ts">
import { nextTick, onActivated, onBeforeUnmount, onMounted, ref, shallowRef, watch } from 'vue'
import { useI18n } from 'vue-i18n'
import {
  ChevronDown, ChevronLeft, ChevronRight, ChevronUp, Copy, Highlighter, ImagePlus, Maximize2, Minus,
  MousePointer2, PanelLeft, Plus, Quote, Redo2, RotateCw, Save, Scan, Search, Sparkles, Square, Type, Undo2, X
} from '@lucide/vue'
import { getDocument, GlobalWorkerOptions } from 'pdfjs-dist/legacy/build/pdf.mjs'
import { EventBus, PDFFindController, PDFLinkService, PDFViewer } from 'pdfjs-dist/legacy/web/pdf_viewer.mjs'
import type { PDFDocumentLoadingTask, PDFDocumentProxy } from 'pdfjs-dist/types/src/display/api'
import pdfWorkerUrl from 'pdfjs-dist/legacy/build/pdf.worker.min.mjs?url'
import 'pdfjs-dist/legacy/web/pdf_viewer.css'
import UiButton from '../../ui/button/Button.vue'
import UiInput from '../../ui/input/Input.vue'
import UiTextarea from '../../ui/textarea/Textarea.vue'
import PdfThumbnail from './PdfThumbnail.vue'
import { usePdfEdits } from './use-pdf-edits'

const props = defineProps<{ artifactId: string; pdfBytes: Uint8Array; selections: unknown[]; readOnly?: boolean }>()
const emit = defineEmits<{
  (e: 'dirty', value: boolean): void
  (e: 'openCopy', path: string): void
  (e: 'highlightSelection', payload: { text: string; pageIndex?: number }): void
}>()
const { t } = useI18n()
GlobalWorkerOptions.workerSrc = pdfWorkerUrl
const container = ref<HTMLElement | null>(null)
const viewerEl = ref<HTMLElement>()
const thumbs = ref<HTMLElement>()
const searchInput = ref<HTMLInputElement>()
const textInput = ref<HTMLTextAreaElement>()
const pdf = shallowRef<PDFDocumentProxy>()
const page = ref(1)
const count = ref(0)
const zoom = ref(100)
const fit = ref<'page-width' | 'page-fit' | ''>('page-width')
const loadError = ref('')
const rail = ref(false)
const compact = ref(false)
const finding = ref(false)
const query = ref('')
const matches = ref({ current: 0, total: 0 })
let viewer: PDFViewer | undefined
let link: PDFLinkService | undefined
let loading: PDFDocumentLoadingTask | undefined
let resize: ResizeObserver | undefined
let frame = 0
let disposed = false
const bus = new EventBus()
const {
  tool, choose, rotate, highlighter, ink, size, text, span, covering, image, pickImage, at, canRedo, step,
  save, saving, dirty, message, captureSelection, cover, applyCover, markSelection, startDrag, moveDrag,
  endDrag, cancelDrag, layers, rotations, refresh, spot, insertion, typing, finishText
} = usePdfEdits(container, n => viewer?.getPageView(n - 1), props, path => emit('openCopy', path))
const tools = [
  { id: 'select', name: 'pdfSelect', icon: MousePointer2 }, { id: 'text', name: 'pdfAddText', icon: Type },
  { id: 'highlight', name: 'pdfHighlight', icon: Highlighter }, { id: 'frame', name: 'pdfFrame', icon: Square },
  { id: 'image', name: 'pdfImage', icon: ImagePlus }
] as const
watch(dirty, value => emit('dirty', value))
watch([spot, covering], () => { void nextTick(() => textInput.value?.focus()) })

function syncLayout () {
  cancelAnimationFrame(frame)
  frame = requestAnimationFrame(() => {
    if (!viewer || !container.value?.clientWidth || !count.value) return
    compact.value = (container.value.parentElement?.clientWidth || 0) < 600
    if (fit.value) viewer.currentScaleValue = fit.value
    viewer.update()
    refresh()
  })
}

function scale (target: 'page-width' | 'page-fit' | number) {
  if (!viewer || !count.value) return
  if (typeof target === 'number') {
    fit.value = ''
    viewer.currentScale = Math.min(5, Math.max(0.1, target))
  } else fit.value = target
  syncLayout()
}

watch(rotations, (after, before) => {
  for (const index of new Set([...before.keys(), ...after.keys()])) {
    const rotation = after.get(index) ?? 0
    if (rotation !== (before.get(index) ?? 0)) viewer?.getPageView(index - 1)?.update({ rotation })
  }
  syncLayout()
})

function jump (number: number) {
  if (!viewer || !count.value) return
  const dest = Math.max(1, Math.min(count.value, Math.round(number) || page.value))
  if (compact.value) rail.value = false
  viewer.currentPageNumber = dest
  // PDF.js otherwise restores the last scroll location when fitting a new page size.
  viewer.update()
  if (fit.value) {
    viewer.currentScaleValue = fit.value
    viewer.currentPageNumber = dest
    viewer.update()
  }
  refresh()
}

function pageInput (event: Event) {
  const el = event.target as HTMLInputElement
  jump(Number(el.value))
  el.value = String(page.value)
}

function search (again = false, reverse = false) {
  if (!query.value) matches.value = { current: 0, total: 0 }
  bus.dispatch('find', {
    source: viewer, type: again ? 'again' : '', query: query.value, caseSensitive: false, phraseSearch: true,
    entireWord: false, highlightAll: true, findPrevious: reverse, matchDiacritics: false
  })
}
watch(query, () => search())
function showFind (show: boolean) {
  finding.value = show
  if (!show) bus.dispatch('findbarclose', { source: viewer })
  else void nextTick(() => { searchInput.value?.select(); search() })
}
function closeSelection () {
  span.value = undefined
  window.getSelection()?.removeAllRanges()
}
async function useSelection (cite: boolean) {
  if (!span.value) return
  if (cite) emit('highlightSelection', { text: span.value.text, pageIndex: span.value.pageIndex })
  else {
    try { await navigator.clipboard.writeText(span.value.text) } catch { message.value = t('chatUi.docCopyFailed') }
  }
  closeSelection()
}
function writeSelection () {
  const selected = span.value
  if (!selected) return
  const version = rotations.value
  container.value?.dispatchEvent(new CustomEvent('document-writing', {
    bubbles: true,
    detail: {
      text: selected.text, pdf: true,
      apply (value: string) {
        if (disposed || version !== rotations.value || value.length > 4000) return false
        span.value = selected
        cover()
        text.value = value
        return true
      }
    }
  }))
  closeSelection()
}
function keydown (event: KeyboardEvent) {
  if (event.isComposing) return
  const key = event.key.toLowerCase()
  if (key === 'escape') {
    if (finding.value) showFind(false)
    else if (tool.value !== 'select' || span.value) { choose('select'); closeSelection() }
    else if (rail.value) rail.value = false
    else return
  } else if (event.ctrlKey || event.metaKey) {
    if (key === 's' && !props.readOnly) void save()
    else if (key === 'f') showFind(true)
    else if (event.target instanceof HTMLInputElement || event.target instanceof HTMLTextAreaElement) return
    else if (typing.value) return
    else if (key === 'z' || key === 'y') step(event.shiftKey || key === 'y' ? 1 : -1)
    else if (key === '+' || key === '=') scale(zoom.value / 100 + 0.1)
    else if (key === '-') scale(zoom.value / 100 - 0.1)
    else if (key === '0') scale(1)
    else return
  } else return
  event.preventDefault()
  event.stopPropagation()
}

watch([page, rail], () => {
  if (rail.value) void nextTick(() => thumbs.value?.querySelector('[aria-current=page]')?.scrollIntoView({ block: 'nearest' }))
})

onMounted(async () => {
  if (!container.value || !viewerEl.value) return
  if (!props.pdfBytes.length) { loadError.value = t('chatUi.pdfPreviewEmpty'); return }
  try {
    link = new PDFLinkService({ eventBus: bus })
    link.externalLinkEnabled = false
    viewer = new PDFViewer({
      container: container.value as HTMLDivElement, viewer: viewerEl.value as HTMLDivElement, eventBus: bus,
      linkService: link, findController: new PDFFindController({ eventBus: bus, linkService: link }),
      textLayerMode: 1, annotationMode: 1, enableAutoLinking: false
    })
    link.setViewer(viewer)
    bus.on('pagesinit', () => {
      count.value = pdf.value?.numPages || 0
      syncLayout()
    })
    bus.on('pagechanging', ({ pageNumber }: { pageNumber: number }) => { page.value = pageNumber })
    bus.on('scalechanging', ({ scale }: { scale: number }) => { zoom.value = Math.round(scale * 100); refresh() })
    bus.on('pagerendered', refresh)
    bus.on('pagesloaded', syncLayout)
    for (const name of ['updatefindmatchescount', 'updatefindcontrolstate']) {
      bus.on(name, ({ matchesCount }: { matchesCount: typeof matches.value }) => { if (matchesCount) matches.value = matchesCount })
    }
    resize = new ResizeObserver(syncLayout)
    resize.observe(container.value)
    const assets = new URL(import.meta.env.DEV ? '/node_modules/pdfjs-dist/' : './pdfjs/', document.baseURI).href
    loading = getDocument({
      data: new Uint8Array(props.pdfBytes), cMapUrl: assets + 'cmaps/', cMapPacked: true,
      standardFontDataUrl: assets + 'standard_fonts/', wasmUrl: assets + 'wasm/', iccUrl: assets + 'iccs/'
    })
    const loaded = await loading.promise
    if (disposed) return
    pdf.value = loaded
    link.setDocument(loaded)
    viewer.setDocument(loaded)
  } catch (error) {
    if (!disposed) loadError.value = t('chatUi.pdfPreviewLoadFailed', { message: (error as Error).message })
  }
})
onActivated(syncLayout)
onBeforeUnmount(() => {
  disposed = true
  resize?.disconnect()
  cancelAnimationFrame(frame)
  // PDF.js accepts null to detach listeners, although the viewer declarations only list loading.
  viewer?.setDocument(null as unknown as PDFDocumentProxy)
  link?.setDocument(null)
  void loading?.destroy().catch(() => {})
})
</script>

<template>
  <section class="pdf-workbench" @keydown="keydown">
    <header class="pdf-row pdf-bar">
      <UiButton variant="ghost" size="icon-xs" :aria-pressed="rail" :aria-label="t('chatUi.pdfPages')" :title="t('chatUi.pdfPages')" :disabled="!count" @click="rail = !rail"><PanelLeft /></UiButton>
      <UiButton variant="ghost" size="icon-xs" :aria-pressed="finding" :aria-label="t('chatUi.pdfFind')" :title="t('chatUi.pdfFind')" :disabled="!count" @click="showFind(!finding)"><Search /></UiButton>
      <template v-if="!readOnly">
        <i />
        <UiButton v-for="item in tools" :key="item.id" variant="ghost" size="xs" :data-tool="item.id"
          :aria-label="t('chatUi.' + item.name)" :title="t('chatUi.' + item.name)" :aria-pressed="item.id === tool"
          :disabled="!count || saving || typing" @click="item.id === tool ? choose('select') : item.id === 'image' ? pickImage() : choose(item.id)">
          <component :is="item.icon" /><span>{{ t('chatUi.' + item.name) }}</span>
        </UiButton>
        <UiButton variant="ghost" size="icon-xs" :title="t('chatUi.pdfRotate')" :aria-label="t('chatUi.pdfRotate')" :disabled="!count || saving || typing" @click="rotate(page)"><RotateCw /></UiButton>
        <i />
        <UiButton variant="ghost" size="icon-xs" :title="t('chatUi.docUndo')" :aria-label="t('chatUi.docUndo')" :disabled="!at || saving || typing" @click="step(-1)"><Undo2 /></UiButton>
        <UiButton variant="ghost" size="icon-xs" :title="t('chatUi.docRedo')" :aria-label="t('chatUi.docRedo')" :disabled="!canRedo || saving || typing" @click="step(1)"><Redo2 /></UiButton>
        <UiButton class="pdf-save" size="xs" :title="t('chatUi.pdfSave')" :aria-label="t('chatUi.pdfSave')" :disabled="(!at && !typing) || saving" @click="save">
          <Save /><span>{{ t('chatUi.pdfSave') }}</span>
        </UiButton>
      </template>
    </header>
    <div v-if="finding" class="pdf-row pdf-setting">
      <UiInput as-child class="h-7 min-w-0 flex-1">
        <input ref="searchInput" v-model="query" type="search" :placeholder="t('chatUi.pdfFind')" :aria-label="t('chatUi.pdfFind')" @keydown.enter.prevent="search(true, $event.shiftKey)">
      </UiInput>
      <span aria-live="polite">{{ matches.current }} / {{ matches.total }}</span>
      <UiButton variant="ghost" size="icon-xs" :aria-label="t('chatUi.pdfPreviousMatch')" @click="search(true, true)"><ChevronUp /></UiButton>
      <UiButton variant="ghost" size="icon-xs" :aria-label="t('chatUi.pdfNextMatch')" @click="search(true)"><ChevronDown /></UiButton>
      <UiButton variant="ghost" size="icon-xs" :aria-label="t('chatUi.officeDismiss')" @click="showFind(false)"><X /></UiButton>
    </div>
    <div v-if="tool !== 'select'" class="pdf-row pdf-setting annotation">
      <UiTextarea v-if="covering" as-child class="min-h-8 h-8 max-h-32 min-w-28 flex-1 py-1.5">
        <textarea ref="textInput" v-model="text" rows="1" maxlength="4000" :aria-label="t('chatUi.pdfTextPlaceholder')" :placeholder="t('chatUi.pdfTextPlaceholder')" />
      </UiTextarea>
      <UiInput v-if="tool === 'text'" as-child class="h-7 w-14 px-1.5">
        <input v-model.number="size" type="number" min="6" max="96" :aria-label="t('chatUi.pdfFont')" :title="t('chatUi.pdfFont')">
      </UiInput>
      <UiInput v-if="tool !== 'image'" as-child class="pdf-color">
        <input v-if="tool === 'highlight'" v-model="highlighter" type="color" :aria-label="t('chatUi.pdfColor')">
        <input v-else v-model="ink" type="color" :aria-label="t('chatUi.pdfColor')">
      </UiInput>
      <span v-if="tool !== 'text'" class="flex-1 truncate">{{ image?.fileName || t('chatUi.pdfDrag') }}</span>
      <span v-if="tool === 'text' && !covering" class="flex-1">{{ t(spot ? 'chatUi.pdfTyping' : 'chatUi.pdfPlace') }}</span>
      <UiButton v-if="spot" size="xs" :disabled="!typing" @click="finishText">{{ t('chatUi.pdfPlaceDone') }}</UiButton>
      <UiButton v-if="covering" size="xs" :disabled="!text.trim() || text.length > 4000" @click="applyCover">{{ t('chatUi.pdfCover') }}</UiButton>
      <UiButton variant="ghost" size="icon-xs" :aria-label="t('chatUi.officeCancel')" @click="choose('select')"><X /></UiButton>
      <span v-if="covering || image" class="w-full" :class="{ caution: covering }">{{ t(covering ? 'chatUi.pdfCoverWarning' : 'chatUi.pdfClick') }}</span>
    </div>
    <div v-else-if="span && !readOnly" class="pdf-row pdf-setting selection-actions" @mousedown.prevent>
      <UiButton variant="ghost" size="xs" @click="writeSelection"><Sparkles />{{ t('chatUi.docWriting') }}</UiButton>
      <UiButton variant="ghost" size="xs" @click="useSelection(false)"><Copy />{{ t('chatUi.docCopy') }}</UiButton>
      <UiButton variant="ghost" size="xs" @click="useSelection(true)"><Quote />{{ t('chatUi.docQuote') }}</UiButton>
      <UiButton variant="ghost" size="xs" @click="markSelection"><Highlighter />{{ t('chatUi.pdfHighlight') }}</UiButton>
      <UiButton variant="ghost" size="xs" :disabled="span.text.length > 4000" @click="cover"><Type />{{ t('chatUi.pdfCover') }}</UiButton>
      <UiButton variant="ghost" size="icon-xs" :aria-label="t('chatUi.officeDismiss')" @click="closeSelection"><X /></UiButton>
    </div>
    <div v-if="message" class="pdf-row pdf-setting" role="status">
      <span class="flex-1 min-w-0 break-words">{{ message }}</span>
      <UiButton variant="ghost" size="icon-xs" :aria-label="t('chatUi.officeDismiss')" @click="message = ''"><X /></UiButton>
    </div>
    <div class="pdf-stage">
      <UiButton v-if="rail && compact" size="inline" variant="ghost" class="shield" :aria-label="t('chatUi.officeDismiss')" @click="rail = false" />
      <nav v-if="rail && pdf" ref="thumbs" :aria-label="t('chatUi.pdfPages')" class="pdf-thumbs" :class="{ floating: compact }">
        <UiButton v-for="n in count" :key="n" size="inline" variant="ghost" :aria-current="n === page ? 'page' : undefined" @click="jump(n)">
          <PdfThumbnail :key="rotations.get(n)" :pdf="pdf" :number="n" :angle="rotations.get(n) || 0" />{{ n }}
        </UiButton>
      </nav>
      <div class="pdf-space">
        <div ref="container" class="pdf-scroll" :class="{ drawing: tool !== 'select' && !covering }"
          tabindex="0" @pointerdown.capture="startDrag" @pointermove="moveDrag" @pointerup="endDrag"
          @pointercancel="cancelDrag" @mouseup="captureSelection" @keyup.shift="captureSelection">
          <div ref="viewerEl" class="pdfViewer" />
          <UiTextarea v-if="insertion" as-child class="pdf-inline-field">
            <textarea ref="textInput" v-model="text" :style="insertion.style" maxlength="4000" wrap="off" rows="1"
              :aria-label="t('chatUi.pdfTextPlaceholder')" @keydown.ctrl.enter.prevent="finishText" @keydown.meta.enter.prevent="finishText" />
          </UiTextarea>
          <svg v-for="layer in layers" :key="layer.index" class="pdf-overlay" :style="layer.style" :viewBox="layer.viewBox" preserveAspectRatio="none" aria-hidden="true">
            <g v-for="{ op, box, transform, label, url } in layer.marks" :key="op.id" :transform="transform">
              <image v-if="op.type === 'pdf_insert_image'" :href="url" v-bind="box" preserveAspectRatio="none" />
              <template v-else-if="op.type === 'pdf_replace_text' && label">
                <rect v-bind="box" :fill="op.backgroundColor" />
                <text v-for="(line, index) in label.lines" :key="index" :x="box.x" :y="box.y + label.size * 0.94 + index * label.lineHeight"
                  :fill="op.color" :font-size="label.size" font-family="Arial, sans-serif" style="white-space: pre">{{ line }}</text>
              </template>
              <rect v-else-if="op.type === 'pdf_mark' && op.kind === 'frame'" v-bind="box" fill="none" :stroke="op.color" stroke-width="1.5" />
              <rect v-else v-bind="box" :fill="op.color" opacity="0.36" />
            </g>
          </svg>
        </div>
        <div v-if="!count" class="pdf-state" role="status">{{ loadError || t('chatUi.preparingRealFilePreview') }}</div>
      </div>
    </div>
    <footer class="pdf-row">
      <UiButton variant="ghost" size="icon-xs" :disabled="page <= 1" :aria-label="t('chatUi.pdfPrev')" @click="jump(page - 1)"><ChevronLeft /></UiButton>
      <UiInput as-child class="pdf-page-input">
        <input inputmode="numeric" :value="page" :aria-label="t('chatUi.pdfJump')" @change="pageInput" @keydown.enter="($event.target as HTMLInputElement).blur()">
      </UiInput>
      <span>/ {{ count }}</span>
      <UiButton variant="ghost" size="icon-xs" :disabled="page >= count" :aria-label="t('chatUi.pdfNext')" @click="jump(page + 1)"><ChevronRight /></UiButton>
      <span v-if="dirty" class="pdf-pending">{{ t('chatUi.officeChangeCount', { count: at }) }}</span>
      <span class="flex-1" />
      <UiButton variant="ghost" size="icon-xs" :disabled="zoom <= 10" :aria-label="t('chatUi.workspaceZoomOut')" @click="scale(zoom / 100 - 0.1)"><Minus /></UiButton>
      <UiButton variant="ghost" size="xs" :title="t('chatUi.workspaceZoomReset')" @click="scale(1)">{{ zoom }}%</UiButton>
      <UiButton variant="ghost" size="icon-xs" :disabled="zoom >= 500" :aria-label="t('chatUi.workspaceZoomIn')" @click="scale(zoom / 100 + 0.1)"><Plus /></UiButton>
      <i />
      <UiButton variant="ghost" size="icon-xs" :aria-pressed="fit === 'page-width'" :aria-label="t('chatUi.workspaceZoomFit')" :title="t('chatUi.workspaceZoomFit')" @click="scale('page-width')"><Maximize2 /></UiButton>
      <UiButton variant="ghost" size="icon-xs" :aria-pressed="fit === 'page-fit'" :aria-label="t('chatUi.officeFit')" :title="t('chatUi.officeFit')" @click="scale('page-fit')"><Scan /></UiButton>
    </footer>
  </section>
</template>

<style scoped>
@reference '../../../../tailwind.css';

.pdf-workbench {
  @apply flex flex-col min-w-0 min-h-0 flex-1 text-ui-caption;
  container: pdf / inline-size;
  --pdf-accent: #ba3b2c;
  --pdf-ink: #ff9b8f;
  --pdf-tint: color-mix(in srgb, var(--pdf-ink) 12%, transparent);
  background: var(--app-panel);
}
:root[data-theme=light] .pdf-workbench { --pdf-ink: var(--pdf-accent); }
.pdf-row {
  @apply flex items-center shrink-0;
  color: var(--app-text);
  gap: 3px;
  min-height: 39px;
  padding: 5px 10px;
  border-bottom: 1px solid var(--office-border);
  font-variant-numeric: tabular-nums;
  overflow-x: auto;
  scrollbar-width: thin;
}
.pdf-row :deep(button) { border-radius: 6px; min-width: 26px; flex-shrink: 0; }
.pdf-row :deep(button > svg) { width: 15px; height: 15px; }
.pdf-row i { width: 1px; height: 16px; margin-inline: 4px; background: var(--office-border); flex-shrink: 0; }
.pdf-row :deep([aria-pressed=true]), .pdf-thumbs :deep([aria-current=page]) { color: var(--pdf-ink); background: var(--pdf-tint); }
.pdf-save { color: white; background: var(--pdf-accent); margin-inline-start: auto; }
.pdf-save:not(:disabled):hover { background: #982c20; }
.pdf-row.pdf-setting { background: color-mix(in srgb, var(--pdf-ink) 3%, var(--app-panel)); gap: 5px; }
.pdf-row.selection-actions { flex-wrap: wrap; }
.pdf-setting { color: var(--app-text-muted); }
.pdf-row.annotation { flex-wrap: wrap; padding: 8px 12px; color: var(--app-text-muted); }
.annotation .caution, .pdf-pending { color: var(--pdf-ink); }
.pdf-color { cursor: pointer; width: 27px; height: 27px; background: transparent; border: 0; }
.pdf-stage, .pdf-space { @apply flex min-h-0 min-w-0 flex-1 relative; isolation: isolate; }
.pdf-stage { overflow: hidden; background: var(--office-desktop); }
.pdf-scroll { position: absolute; inset: 0; overflow: auto; overscroll-behavior: contain; outline: none; }
.pdf-scroll:focus-visible { box-shadow: inset 0 0 0 1px var(--pdf-ink); }
.pdfViewer { padding: 15px 0; min-width: 100%; width: auto; }
.pdfViewer :deep(.page) { border: 0; margin: 0 auto 16px; box-shadow: 0 0 0 1px #14223a10, 0 2px 5px #14223a10, 0 10px 30px #14223a08; }
.pdfViewer :deep(.textLayer) { user-select: text; }
.drawing :deep(.page) { cursor: crosshair; touch-action: none; }
.drawing :deep(.page *) { user-select: none; pointer-events: none; }
.pdf-scroll .pdf-inline-field {
  position: absolute;
  z-index: 7;
  font-family: Arial, sans-serif;
  line-height: 1.2;
  border: 0;
  padding: 0;
  min-height: 0;
  min-width: 0;
  field-sizing: fixed;
  background: #ffffff30;
  outline: 1px solid var(--pdf-accent);
  outline-offset: 3px;
  border-radius: 1px;
  box-shadow: none;
  resize: none;
  scrollbar-width: none;
}
.pdf-overlay { pointer-events: none; position: absolute; z-index: 6; }
.pdf-state { position: absolute; inset: 0; display: grid; place-content: center; padding: 20px; color: var(--app-text-muted); }
.pdf-thumbs { flex: none; width: 142px; padding: 9px; overflow-y: auto; border-right: 1px solid var(--office-border); background: var(--app-panel); }
.pdf-thumbs.floating { position: absolute; inset: 0 auto 0 0; z-index: 3; box-shadow: 4px 0 20px #17264615; }
.pdf-stage .shield { position: absolute; inset: 0; width: 100%; height: 100%; background: #10182836; z-index: 2; }
.pdf-thumbs :deep(button) { display: flex; flex-direction: column; align-items: center; gap: 6px; width: 100%; height: auto; padding: 8px 6px 5px; margin-bottom: 6px; border-radius: 7px; font-size: 11px; }
.pdf-thumbs :deep(canvas) { width: 100px; height: auto; max-height: 135px; object-fit: contain; background: white; box-shadow: 0 0 0 1px var(--office-border), 0 2px 4px #16203610; }
.pdf-thumbs :deep([aria-current=page] canvas) { outline: 1.5px solid var(--pdf-ink); }
footer.pdf-row { min-height: 35px; padding-block: 3px; border: 0; border-top: 1px solid var(--office-border); }
.pdf-page-input { width: 42px; height: 24px; padding: 2px; font-variant-numeric: tabular-nums; text-align: center; border-radius: 5px; }
@container pdf (max-width: 700px) {
  .pdf-bar [data-tool] span { display: none; }
  .pdf-bar [data-tool] { padding-inline: 6px; }
}
@container pdf (max-width: 500px) {
  .pdf-row { padding-inline: 5px; gap: 1px; }
  .pdf-row i { margin-inline: 2px; }
  .pdf-save span, .pdf-pending { display: none; }
  .pdf-row :deep(button) { padding-inline: 4px; min-width: 25px; }
}
@container pdf (max-width: 354px) {
  .pdf-row i { display: none; }
  .pdf-bar { flex-wrap: wrap; }
  .pdf-page-input { width: 31px; }
}
</style>
