<script setup lang="ts">
import { ChevronLeft, ChevronRight, Download, ImageOff, Minus, MoveHorizontal, Plus, Scan, X } from '@lucide/vue'
import { computed, nextTick, onUnmounted, ref, watch } from 'vue'
import { TOOL_PREVIEW_PREFIX } from '../../../../shared/tool-run-details'
import UiButton from '../../ui/button/Button.vue'
import UiDialogFrame from '../../ui/dialog/DialogFrame.vue'
import UiDialogSurface from '../../ui/dialog/DialogSurface.vue'
import type { GalleryImage } from '../types'

const props = defineProps<{ images: GalleryImage[] }>()
const emit = defineEmits<{ (e: 'close'): void }>()

const pane = ref<HTMLElement>()
const strip = ref<HTMLElement>()
const imageElement = ref<HTMLImageElement>()
const index = ref<number | null>(null)
const current = computed(() => index.value == null ? null : props.images[index.value])
const natural = ref({ width: 0, height: 0 })
const loaded = computed(() => Boolean(natural.value.width))
const failed = ref(false)
const failedThumbs = ref(new Set<number>())
const saveFailed = ref(false)
const zoom = ref(1)
const fitScale = ref(1)
const fit = ref<'window' | 'width' | null>('window')
const maxZoom = 4
const imageStyle = computed(() => ({
  width: natural.value.width * zoom.value + 'px',
  height: natural.value.height * zoom.value + 'px'
}))

function open (messageIndex: number, blockIndex: number, partIndex: number) {
  selectImage(props.images.findIndex(image =>
    image.messageIndex === messageIndex && image.blockIndex === blockIndex && image.partIndex === partIndex
  ))
}
defineExpose({ open })

function selectImage (position: number) {
  if (position >= 0 && position < props.images.length) index.value = position
}

function closeLightbox () {
  index.value = null
  emit('close')
}

watch(() => props.images, images => {
  failedThumbs.value.clear()
  if (index.value == null) return
  if (!images.length) closeLightbox()
  else if (index.value >= images.length) selectImage(images.length - 1)
})

// Consecutive entries can refer to the same file. Key the image by position
// and keep a repeated click on the active thumbnail from clearing loaded state.
watch([index, () => current.value?.url], () => {
  natural.value = { width: 0, height: 0 }
  failed.value = saveFailed.value = false
  fit.value = 'window'
  zoom.value = 1
  drag = null
  if (pane.value) pane.value.scrollTop = pane.value.scrollLeft = 0
})
watch([index, strip], ([position, list]) => {
  if (position != null) list?.children[position]?.scrollIntoView({ block: 'nearest', inline: 'nearest' })
}, { flush: 'post' })

function sizeToPane () {
  const el = pane.value
  if (!el || !loaded.value) return
  const padding = window.getComputedStyle(el)
  const width = el.clientWidth - parseFloat(padding.paddingLeft) - parseFloat(padding.paddingRight)
  const height = el.clientHeight - parseFloat(padding.paddingTop) - parseFloat(padding.paddingBottom)
  if (width <= 0 || height <= 0) return
  const widthScale = width / natural.value.width
  fitScale.value = Math.min(widthScale, height / natural.value.height, 1)
  if (fit.value === 'window') zoom.value = fitScale.value
  else if (fit.value === 'width') zoom.value = Math.min(widthScale, maxZoom)
}

function fitImage (mode: 'width' | 'window') {
  fit.value = mode
  sizeToPane()
  if (pane.value) pane.value.scrollTop = pane.value.scrollLeft = 0
}

function onImageLoad (event: Event) {
  const img = imageElement.value
  if (!img || img !== event.target) return
  natural.value = { width: img.naturalWidth, height: img.naturalHeight }
  fitImage('window')
}

let resizeObserver: ResizeObserver | undefined
watch(pane, el => {
  resizeObserver?.disconnect()
  if (el) {
    resizeObserver = new ResizeObserver(sizeToPane)
    resizeObserver.observe(el)
  }
})
onUnmounted(() => resizeObserver?.disconnect())

// Zoom is relative to the source pixels. Preserve the point under the cursor
// or the viewport centre as each axis changes from centred to scrollable.
async function zoomAt (scale: number, event?: MouseEvent) {
  const el = pane.value
  if (!el || !loaded.value) return
  const x = event ? event.clientX - el.getBoundingClientRect().left - el.clientLeft : el.clientWidth / 2
  const y = event ? event.clientY - el.getBoundingClientRect().top - el.clientTop : el.clientHeight / 2
  const offsetX = (el.scrollLeft + x - el.scrollWidth / 2) / zoom.value
  const offsetY = (el.scrollTop + y - el.scrollHeight / 2) / zoom.value
  fit.value = null
  zoom.value = Math.max(fitScale.value, Math.min(maxZoom, scale))
  await nextTick()
  if (pane.value !== el || fit.value) return
  el.scrollLeft = el.scrollWidth / 2 + offsetX * zoom.value - x
  el.scrollTop = el.scrollHeight / 2 + offsetY * zoom.value - y
}

function wheel (event: WheelEvent) {
  if (!event.ctrlKey && !event.metaKey) return
  event.preventDefault()
  void zoomAt(zoom.value * Math.exp(-event.deltaY / 250), event)
}

let drag: { id: number; x: number; y: number; left: number; top: number } | null = null
let moved = false
function startDrag (event: PointerEvent) {
  const el = pane.value
  if (event.button !== 0 || !el) return
  moved = false
  if (el.scrollWidth <= el.clientWidth && el.scrollHeight <= el.clientHeight) return
  drag = { id: event.pointerId, x: event.clientX, y: event.clientY, left: el.scrollLeft, top: el.scrollTop }
  imageElement.value?.setPointerCapture(event.pointerId)
}
function moveDrag (event: PointerEvent) {
  const el = pane.value
  if (!el || drag?.id !== event.pointerId) return
  const dx = event.clientX - drag.x
  const dy = event.clientY - drag.y
  if (!moved && Math.hypot(dx, dy) < 3) return
  moved = true
  el.scrollLeft = drag.left - dx
  el.scrollTop = drag.top - dy
}
function clickImage (event: MouseEvent) {
  if (moved) return
  if (zoom.value >= maxZoom) fitImage('window')
  else void zoomAt(zoom.value < 1 ? 1 : zoom.value * 1.5, event)
}

function getDownloadName (url: string) {
  const format = url.match(/^data:image\/(png|jpe?g|webp|gif|bmp);base64,/i)?.[1]
    ?? url.match(/^studio-img:\/\/preview\/[\w-]+\.(png|jpe?g|webp|gif)\/full$/i)?.[1]
  const extension = format?.toLowerCase().replace('jpeg', 'jpg') || 'png'
  return `worldbase-image-${new Date().toISOString().replace(/[.:]/g, '-')}.${extension}`
}

async function downloadImage (imageUrl: string) {
  saveFailed.value = false
  if (window.electronAPI?.saveImageToFile) {
    try {
      // Studio library entries resolve only on explicit download. The host
      // handles tool preview URLs directly, without exposing filesystem paths.
      const id = imageUrl.match(/^studio-img:\/\/i\/([a-zA-Z0-9_-]{1,128})\/full$/)?.[1]
      const source = id ? (await window.electronAPI.getImageLibraryData(id))?.dataUrl : imageUrl
      if (!source) throw new Error('Image unavailable')
      const result = await window.electronAPI.saveImageToFile(source, getDownloadName(source))
      if (result?.success === false && !result.canceled) saveFailed.value = true
    } catch {
      saveFailed.value = true
    }
    return
  }
  const link = document.createElement('a')
  link.href = imageUrl
  link.download = getDownloadName(imageUrl)
  link.rel = 'noopener'
  document.body.appendChild(link)
  link.click()
  link.remove()
}

function handleKeydown (event: KeyboardEvent) {
  if (index.value == null || event.defaultPrevented || event.metaKey || event.altKey || event.ctrlKey) return
  switch (event.key) {
    case 'ArrowLeft': selectImage(index.value - 1); break
    case 'ArrowRight': selectImage(index.value + 1); break
    case '+': case '=': void zoomAt(zoom.value * 1.25); break
    case '-': case '_': void zoomAt(zoom.value / 1.25); break
    case '0': fitImage('window'); break
    default: return
  }
  event.preventDefault()
  event.stopPropagation()
}
</script>

<template>
  <div v-if="current && index != null" class="image-lightbox" @click.self="closeLightbox" @keydown="handleKeydown">
    <UiDialogFrame :open="true" @close="closeLightbox">
      <template #title>{{ $t('chatUi.imagePreview') }}</template>
      <UiDialogSurface>
        <div class="image-lightbox-dialog">
          <div class="image-lightbox-toolbar">
            <div class="image-lightbox-meta">
              <span class="image-lightbox-title" :title="current.title">{{ current.title || $t('chatUi.imagePreview') }}</span>
              <span v-if="loaded" class="image-lightbox-size">{{ natural.width }} × {{ natural.height }}</span>
            </div>
            <UiButton variant="ghost" size="icon-sm" type="button" :disabled="!loaded || zoom <= fitScale"
              :title="$t('chatUi.zoomOut')" :aria-label="$t('chatUi.zoomOut')" @click="zoomAt(zoom / 1.25)"><Minus /></UiButton>
            <UiButton variant="ghost" size="xs" type="button" class="image-lightbox-zoom" :disabled="!loaded"
              :title="$t('chatUi.imageActualSize')" :aria-label="$t('chatUi.imageActualSize')" @click="zoomAt(1)">
              {{ loaded ? Math.max(1, Math.round(zoom * 100)) + '%' : '—' }}
            </UiButton>
            <UiButton variant="ghost" size="icon-sm" type="button" :disabled="!loaded || zoom >= maxZoom"
              :title="$t('chatUi.zoomIn')" :aria-label="$t('chatUi.zoomIn')" @click="zoomAt(zoom * 1.25)"><Plus /></UiButton>
            <UiButton variant="ghost" size="icon-sm" type="button" :disabled="!loaded" :aria-pressed="fit === 'width'"
              :title="$t('chatUi.imageFitWidth')" :aria-label="$t('chatUi.imageFitWidth')" @click="fitImage('width')"><MoveHorizontal /></UiButton>
            <UiButton variant="ghost" size="icon-sm" type="button" :disabled="!loaded" :aria-pressed="fit === 'window'"
              :title="$t('chatUi.officeFit')" :aria-label="$t('chatUi.officeFit')" @click="fitImage('window')"><Scan /></UiButton>
            <span class="image-lightbox-divider" aria-hidden="true" />
            <UiButton variant="ghost" size="icon-sm" type="button" :disabled="!loaded"
              :title="$t('chatUi.downloadLocal')" :aria-label="$t('chatUi.downloadLocal')" @click="downloadImage(current.url)"><Download /></UiButton>
            <UiButton variant="ghost" size="icon-sm" type="button" :title="$t('common.close')" :aria-label="$t('common.close')" @click="closeLightbox"><X /></UiButton>
          </div>
          <div v-if="saveFailed" class="image-lightbox-error" role="alert">{{ $t('common.saveFailed', { message: $t('common.retry') }) }}</div>
          <div ref="pane" class="image-lightbox-body" @wheel="wheel">
            <div v-if="failed" class="image-lightbox-status" role="alert">
              <ImageOff :size="24" />
              {{ $t(current.url.startsWith(TOOL_PREVIEW_PREFIX) ? 'chatUi.imagePreviewExpired' : 'chatUi.mediaLoadFailed') }}
              <UiButton variant="secondary" size="sm" type="button" @click="failed = false; failedThumbs.delete(index)">{{ $t('common.retry') }}</UiButton>
            </div>
            <template v-else>
              <div v-if="!loaded" class="image-lightbox-status" role="status">{{ $t('common.loading') }}</div>
              <div v-show="loaded" class="image-lightbox-image-frame" :style="imageStyle">
                <img ref="imageElement" :key="index" :src="current.url" :alt="current.title || $t('chatUi.imagePreview')"
                  class="image-lightbox-image" :class="{ pannable: zoom > fitScale }" draggable="false"
                  @load="onImageLoad" @error="failed = true"
                  @pointerdown="startDrag" @pointermove="moveDrag" @lostpointercapture="drag = null" @click="clickImage" />
              </div>
            </template>
          </div>
          <div v-if="props.images.length > 1" class="image-lightbox-nav">
            <UiButton variant="ghost" size="icon-sm" type="button" :disabled="index === 0" :title="$t('chatUi.previousImage')"
              :aria-label="$t('chatUi.previousImage')" @click="selectImage(index - 1)"><ChevronLeft /></UiButton>
            <div ref="strip" class="image-lightbox-strip">
              <UiButton v-for="(image, i) in props.images" :key="i" variant="ghost" size="inline" type="button"
                class="image-lightbox-thumb" :class="{ active: i === index }" :aria-current="i === index ? 'true' : undefined"
                :aria-label="image.title || $t('chatUi.imageNumber', { index: i + 1 })" :title="image.title" @click="selectImage(i)">
                <ImageOff v-if="failedThumbs.has(i)" />
                <img v-else :src="image.thumbnail || image.url" class="image-lightbox-thumb-image" loading="lazy" decoding="async"
                  alt="" @error="failedThumbs.add(i)" />
              </UiButton>
            </div>
            <UiButton variant="ghost" size="icon-sm" type="button" :disabled="index >= props.images.length - 1"
              :title="$t('chatUi.nextImage')" :aria-label="$t('chatUi.nextImage')" @click="selectImage(index + 1)"><ChevronRight /></UiButton>
            <span class="image-lightbox-counter" aria-live="polite">{{ index + 1 }} / {{ props.images.length }}</span>
          </div>
        </div>
      </UiDialogSurface>
    </UiDialogFrame>
  </div>
</template>

<style scoped>
@reference '../../../../tailwind.css';

.image-lightbox {
  @apply fixed inset-0 grid place-items-center;
  z-index: 1200;
  grid-template: minmax(0, 1fr) / minmax(0, 1fr);
  padding: clamp(8px, 3vmin, 28px);
  background: rgb(0 0 0 / 40%);
  -webkit-app-region: no-drag;
}
.image-lightbox .image-lightbox-dialog.ui-dialog-surface[data-slot][data-state] {
  display: flex;
  flex-direction: column;
  width: min(100%, 1560px);
  height: 100%;
  min-width: 0;
  min-height: 0;
  overflow: hidden;
  background: var(--app-panel-strong);
  border: 1px solid var(--app-border);
  box-shadow: none;
  font-variant-numeric: tabular-nums;
}
.image-lightbox-toolbar, .image-lightbox-nav, .image-lightbox-meta {
  display: flex;
  align-items: center;
  gap: 3px;
  color: var(--app-text-muted);
  font-size: var(--text-ui-caption);
  white-space: nowrap;
}
.image-lightbox-toolbar { flex: none; padding: 8px 12px; border-bottom: 1px solid var(--app-border); }
.image-lightbox-meta { flex: 1; min-width: 0; gap: 12px; padding-inline: 4px 10px; }
.image-lightbox-title { overflow: hidden; text-overflow: ellipsis; color: var(--app-text-strong); font-weight: 500; }
.image-lightbox-toolbar :deep([aria-pressed=true]) { background: var(--app-panel-muted); color: var(--app-text-strong); }
.image-lightbox-zoom { width: 52px; }
.image-lightbox-divider { width: 1px; height: 18px; margin-inline: 5px; background: var(--app-border); }
.image-lightbox-error { text-align: center; color: var(--app-danger); padding: 6px; }
.image-lightbox-body {
  flex: 1;
  display: flex;
  min-height: 0;
  overflow: auto;
  overscroll-behavior: contain;
  overflow-anchor: none;
  scrollbar-gutter: stable both-edges;
  scrollbar-width: thin;
  padding: 12px;
  background: var(--app-chat-canvas);
}
.image-lightbox-status { margin: auto; display: grid; justify-items: center; gap: 12px; color: var(--app-text-muted); }
.image-lightbox-image-frame {
  margin: auto;
  flex: none;
  overflow: hidden;
  border-radius: var(--ui-radius-control);
  corner-shape: var(--ui-corner-shape);
  background: var(--app-panel-strong);
}
.image-lightbox-image {
  display: block;
  width: 100%;
  height: 100%;
  max-width: none;
  max-height: none;
  border: 0;
  border-radius: 0;
  cursor: zoom-in;
  user-select: none;
  touch-action: none;
}
.image-lightbox-image.pannable { cursor: grab; }
.image-lightbox-image.pannable:active { cursor: grabbing; }
.image-lightbox-nav { justify-content: center; gap: 8px; padding: 4px 12px; border-top: 1px solid var(--app-border); }
.image-lightbox-strip { display: flex; gap: 6px; overflow-x: auto; padding: 6px 3px; scrollbar-width: thin; overscroll-behavior: contain; }
.image-lightbox-thumb {
  width: 66px;
  height: 48px;
  padding: 2px;
  border: 2px solid transparent;
  border-radius: var(--ui-radius-sm);
  opacity: .72;
}
.image-lightbox-thumb.active { opacity: 1; border-color: var(--app-accent); }
.image-lightbox-thumb:hover { opacity: 1; }
.image-lightbox-thumb-image { width: 100%; height: 100%; object-fit: cover; object-position: top; border-radius: 4px; }
.image-lightbox-counter { min-width: 46px; text-align: center; }
@media (max-width: 600px) {
  .image-lightbox-size { display: none; }
  .image-lightbox-toolbar { gap: 0; padding: 6px; }
  .image-lightbox-nav { gap: 3px; padding-inline: 6px; }
  .image-lightbox-thumb { width: 48px; height: 40px; }
}
@media (max-width: 380px) {
  .image-lightbox-meta { display: none; }
  .image-lightbox-toolbar { justify-content: space-between; flex-wrap: wrap; }
}
</style>
