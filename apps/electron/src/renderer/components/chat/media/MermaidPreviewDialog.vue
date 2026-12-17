<script setup lang="ts">
import UiPageTeleport from '../../ui/PageTeleport.vue'
import { Minus, Plus, Scan, X } from '@lucide/vue'
import UiButton from '../../ui/button/Button.vue'
import UiDialogFrame from '../../ui/dialog/DialogFrame.vue'
import UiDialogSurface from '../../ui/dialog/DialogSurface.vue'
import { computed, nextTick, onMounted, onUnmounted, ref, watch } from 'vue'
import MermaidDiagram from './MermaidDiagram.vue'
import { diagramWheelDelta, zoomDiagramAt, MIN_DIAGRAM_ZOOM, MAX_DIAGRAM_ZOOM, type DiagramView } from './diagram-viewport'

const props = defineProps<{ diagram: { code: string } | null }>()
const emit = defineEmits<{ (e: 'close'): void }>()
const canvas = ref<HTMLElement | null>(null)
const naturalSize = ref({width: 960, height: 600})
const paintedView = ref<DiagramView>({zoom: 1, x: 0, y: 0})
const isDragging = ref(false)
let view: DiagramView = {...paintedView.value}
let frame: number | null = null
let pristine = true
let resizeObserver: ResizeObserver | null = null
let drag: {id: number; clientX: number; clientY: number; x: number; y: number; element: HTMLElement} | null = null
const zoomPercent = computed(() => `${Math.round(paintedView.value.zoom * 100)}%`)
const diagramTransformStyle = computed(() => ({
  width: `${naturalSize.value.width}px`, height: `${naturalSize.value.height}px`,
  transform: `translate(-50%, -50%) translate3d(${paintedView.value.x}px, ${paintedView.value.y}px, 0) scale(${paintedView.value.zoom})`
}))

function paint(): void {
  if (frame != null) return
  frame = requestAnimationFrame(() => { frame = null; paintedView.value = {...view} })
}
function resetView(): void {
  const viewport = canvas.value
  if (!viewport) return
  pristine = true
  const fit = Math.min(1, Math.max(1, viewport.clientWidth - 64) / naturalSize.value.width,
    Math.max(1, viewport.clientHeight - 112) / naturalSize.value.height)
  view = {zoom: Math.max(MIN_DIAGRAM_ZOOM, fit), x: 0, y: 0}
  paint()
}
function handleDiagramRendered(size: {width: number; height: number}): void {
  naturalSize.value = size
  resetView()
}
function changeZoom(multiplier: number): void {
  pristine = false
  view = zoomDiagramAt(view, view.zoom * multiplier)
  paint()
}
function stopDragging(): void {
  if (drag?.element.hasPointerCapture(drag.id)) drag.element.releasePointerCapture(drag.id)
  drag = null
  isDragging.value = false
}
function closeDialog(): void {
  stopDragging()
  if (frame != null) cancelAnimationFrame(frame)
  frame = null
  emit('close')
}
function handlePointerDown(event: PointerEvent): void {
  if (![0,1].includes(event.button) || !canvas.value) return
  event.preventDefault()
  pristine = false
  drag = {id: event.pointerId, clientX: event.clientX, clientY: event.clientY, x: view.x, y: view.y, element: canvas.value}
  canvas.value.setPointerCapture(event.pointerId)
  isDragging.value = true
  canvas.value.focus({preventScroll: true})
}
function handlePointerMove(event: PointerEvent): void {
  if (!drag || drag.id !== event.pointerId) return
  view = {...view, x: drag.x + event.clientX - drag.clientX, y: drag.y + event.clientY - drag.clientY}
  paint()
}
function handleWheel(event: WheelEvent): void {
  const viewport = canvas.value
  if (!viewport) return
  event.preventDefault()
  pristine = false
  const delta = diagramWheelDelta(event, viewport.clientHeight)
  // Chromium emits ctrl+wheel for trackpad pinches. Ordinary two-finger
  // wheel deltas pan both axes rather than accidentally changing the scale.
  if (event.ctrlKey || event.metaKey) {
    const bounds = viewport.getBoundingClientRect()
    const anchor = {x: event.clientX - bounds.left - bounds.width / 2, y: event.clientY - bounds.top - bounds.height / 2}
    view = zoomDiagramAt(view, view.zoom * Math.exp(-Math.max(-60, Math.min(60, delta.y)) * .01), anchor)
  } else view = {...view, x: view.x - delta.x, y: view.y - delta.y}
  paint()
}
function handleWindowKeydown(event: KeyboardEvent): void {
  if (!canvas.value?.isConnected || event.defaultPrevented || event.altKey || event.ctrlKey || event.metaKey) return
  if (event.key === '+' || event.key === '=') { event.preventDefault(); changeZoom(1.2) }
  else if (event.key === '-') { event.preventDefault(); changeZoom(1 / 1.2) }
  else if (event.key === '0') { event.preventDefault(); resetView() }
  else if (['ArrowLeft','ArrowRight','ArrowUp','ArrowDown'].includes(event.key)) {
    event.preventDefault(); pristine = false
    view = {...view, x: view.x + (event.key === 'ArrowLeft' ? 40 : event.key === 'ArrowRight' ? -40 : 0),
      y: view.y + (event.key === 'ArrowUp' ? 40 : event.key === 'ArrowDown' ? -40 : 0)}
    paint()
  }
}
watch(canvas, (element, previous) => {
  if (previous) resizeObserver?.unobserve(previous)
  if (element) {
    if (!resizeObserver) resizeObserver = new ResizeObserver(() => { if (pristine) resetView() })
    resizeObserver.observe(element)
    resetView()
  }
})
watch(() => props.diagram?.code, async () => {
  stopDragging(); pristine = true
  await nextTick()
  if (props.diagram) resetView()
})
onMounted(() => {
  window.addEventListener('keydown', handleWindowKeydown)
  window.addEventListener('blur', stopDragging)
})
onUnmounted(() => {
  stopDragging(); resizeObserver?.disconnect()
  if (frame != null) cancelAnimationFrame(frame)
  window.removeEventListener('keydown', handleWindowKeydown)
  window.removeEventListener('blur', stopDragging)
})
</script>

<template>
  <UiDialogFrame :open="Boolean(props.diagram)" @close="closeDialog">
    <template #title>{{ $t('chatUi.mermaidPreview') }}</template>
    <UiPageTeleport>
      <div v-if="props.diagram" class="mermaid-preview" @click.self="closeDialog">
        <UiDialogSurface>
          <div class="mermaid-preview-dialog" @wheel="handleWheel">
            <div ref="canvas" class="mermaid-preview-body" :class="{dragging: isDragging}" tabindex="0"
              :aria-label="$t('chatUi.mermaidPreviewHint')"
              @pointerdown="handlePointerDown" @pointermove="handlePointerMove"
              @pointerup="stopDragging" @pointercancel="stopDragging" @lostpointercapture="stopDragging">
              <div class="mermaid-preview-transform" :style="diagramTransformStyle">
                <MermaidDiagram :code="props.diagram.code" mode="preview" @rendered="handleDiagramRendered" />
              </div>
            </div>
            <div class="mermaid-preview-toolbar" role="toolbar" :aria-label="$t('chatUi.mermaidPreview')" :title="$t('chatUi.mermaidPreviewHint')">
              <UiButton variant="ghost" size="icon-sm" class="mermaid-preview-zoom-out" :disabled="paintedView.zoom <= MIN_DIAGRAM_ZOOM"
                :aria-label="$t('chatUi.zoomOut')" :title="$t('chatUi.zoomOut')" @click="changeZoom(1 / 1.2)"><Minus :size="17" /></UiButton>
              <span class="mermaid-preview-zoom" aria-live="off">{{ zoomPercent }}</span>
              <UiButton variant="ghost" size="icon-sm" class="mermaid-preview-zoom-in" :disabled="paintedView.zoom >= MAX_DIAGRAM_ZOOM"
                :aria-label="$t('chatUi.zoomIn')" :title="$t('chatUi.zoomIn')" @click="changeZoom(1.2)"><Plus :size="17" /></UiButton>
              <span class="mermaid-preview-divider" aria-hidden="true" />
              <UiButton variant="ghost" size="icon-sm" class="mermaid-preview-reset" :aria-label="$t('chatUi.reset')"
                :title="$t('chatUi.reset')" @click="resetView"><Scan :size="17" /></UiButton>
              <UiButton variant="ghost" size="icon-sm" class="mermaid-preview-close" :aria-label="$t('common.close')"
                :title="$t('common.close')" @click="closeDialog"><X :size="17" /></UiButton>
            </div>
          </div>
        </UiDialogSurface>
      </div>
    </UiPageTeleport>
  </UiDialogFrame>
</template>

<style scoped>
@reference '../../../../tailwind.css';
.mermaid-preview { @apply fixed inset-0 grid place-items-center; -webkit-app-region:no-drag; z-index:1250; padding:24px; background:rgb(0 0 0 / 36%); }
.mermaid-preview .mermaid-preview-dialog.ui-dialog-surface[data-slot][data-state] {
  position:relative; width:min(1440px,calc(100vw - 48px)); height:min(960px,calc(100vh - 48px));
  overflow:hidden; border:1px solid var(--app-border); border-radius:var(--ui-radius-dialog);
  corner-shape:var(--ui-corner-shape); background:color-mix(in srgb,var(--app-chat-canvas) 94%,black); box-shadow:none;
}
.mermaid-preview-body { position:absolute; inset:0; overflow:hidden; outline:none; cursor:grab; user-select:none; touch-action:none; overscroll-behavior:contain; background-image:radial-gradient(circle,color-mix(in srgb,var(--app-text-muted) 24%,transparent) .8px,transparent 1px); background-size:22px 22px; }
.mermaid-preview-body.dragging { cursor:grabbing; }
.mermaid-preview-transform { position:absolute; left:50%; top:50%; transform-origin:center center; will-change:transform; }
.mermaid-preview-toolbar { position:absolute; left:50%; bottom:20px; transform:translateX(-50%); display:flex; align-items:center; gap:4px; max-width:calc(100% - 24px); padding:7px; border:1px solid var(--app-border); border-radius:var(--ui-radius-panel); corner-shape:var(--ui-corner-shape); background:var(--app-panel); color:var(--app-text-muted); box-shadow:0 4px 18px rgb(0 0 0 / 10%); }
.mermaid-preview-zoom { min-width:54px; font:500 12px/1 var(--font-ui); text-align:center; font-variant-numeric:tabular-nums; }
.mermaid-preview-divider { width:1px; height:18px; margin:0 3px; background:var(--app-border); }
.mermaid-preview-toolbar :deep(button) { flex-shrink:0; }
@media(max-width:600px) {
  .mermaid-preview {padding:12px;}
  .mermaid-preview .mermaid-preview-dialog.ui-dialog-surface[data-slot][data-state] {width:calc(100vw - 24px); height:calc(100vh - 24px);}
  .mermaid-preview-toolbar {bottom:12px;}
}
</style>
