<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import { useI18n } from 'vue-i18n'
import { Blend, Check, Copy, Minus, Plus, RotateCw, Scan } from '@lucide/vue'
import UiButton from '../../ui/button/Button.vue'

const props = defineProps<{ src: string; fileName: string; fileSize: number }>()
const { t } = useI18n()
const pane = ref<HTMLElement>()
const img = ref<HTMLImageElement>()
const natural = ref({ width: 0, height: 0 })
const angle = ref(0)
const board = ref(0)
const scale = ref(1)
const fit = ref(true)
const error = ref('')
const copied = ref(false)
const broken = ref(false)
const type = computed(() => props.fileName.split('.').pop()?.toUpperCase())
const fileSize = computed(() => props.fileSize > 1024 * 1024
  ? (props.fileSize / 1024 / 1024).toFixed(1) + ' MB' : Math.ceil(props.fileSize / 1024) + ' KB')
const width = computed(() => angle.value % 180 ? natural.value.height : natural.value.width)
const height = computed(() => angle.value % 180 ? natural.value.width : natural.value.height)
const pixels = (n: number) => n * scale.value + 'px'
let drag: { x: number; y: number } | undefined
let resize: ResizeObserver | undefined
let frame = 0
let timer: ReturnType<typeof setTimeout>

function fitWindow () {
  const el = pane.value
  if (!el || !el.clientWidth || !width.value) return
  fit.value = true
  scale.value = Math.min(1, Math.max(1, el.clientWidth - 40) / width.value, Math.max(1, el.clientHeight - 40) / height.value)
}
function loaded () {
  if (!img.value) return
  natural.value = { width: img.value.naturalWidth, height: img.value.naturalHeight }
  fitWindow()
}
async function zoom (value: number, x?: number, y?: number) {
  const el = pane.value
  if (!el || !width.value) return
  const cx = x ?? el.clientWidth / 2
  const cy = y ?? el.clientHeight / 2
  const offsetX = (el.scrollLeft + cx - el.scrollWidth / 2) / scale.value
  const offsetY = (el.scrollTop + cy - el.scrollHeight / 2) / scale.value
  scale.value = Math.max(0.01, Math.min(value, 16))
  fit.value = false
  await nextTick()
  el.scrollLeft = el.scrollWidth / 2 + offsetX * scale.value - cx
  el.scrollTop = el.scrollHeight / 2 + offsetY * scale.value - cy
}
function wheel (event: WheelEvent) {
  if ((!event.ctrlKey && !event.metaKey) || !pane.value) return
  event.preventDefault()
  const bounds = pane.value.getBoundingClientRect()
  void zoom(scale.value * Math.exp(-event.deltaY / 250), event.clientX - bounds.left, event.clientY - bounds.top)
}
function start (event: PointerEvent) {
  if (event.button !== 0 || !pane.value) return
  drag = { x: event.clientX + pane.value.scrollLeft, y: event.clientY + pane.value.scrollTop }
  pane.value.setPointerCapture(event.pointerId)
}
function move (event: PointerEvent) {
  if (!drag || !pane.value || !pane.value.hasPointerCapture(event.pointerId)) return
  pane.value.scrollLeft = drag.x - event.clientX
  pane.value.scrollTop = drag.y - event.clientY
}
async function copy () {
  const source = img.value
  if (!source) return
  error.value = ''
  try {
    if (width.value * height.value > 40_000_000) throw new Error()
    const canvas = document.createElement('canvas')
    canvas.width = width.value
    canvas.height = height.value
    const ctx = canvas.getContext('2d')!
    ctx.translate(canvas.width / 2, canvas.height / 2)
    ctx.rotate(angle.value * Math.PI / 180)
    ctx.drawImage(source, -source.naturalWidth / 2, -source.naturalHeight / 2)
    const blob = await new Promise<Blob>((resolve, reject) => canvas.toBlob(value => value ? resolve(value) : reject(), 'image/png'))
    await navigator.clipboard.write([new ClipboardItem({ 'image/png': blob })])
    copied.value = true
    clearTimeout(timer)
    timer = setTimeout(() => { copied.value = false }, 2000)
  } catch { error.value = t('chatUi.docCopyFailed') }
}
watch(angle, () => { if (fit.value) fitWindow(); else void zoom(scale.value) })
onMounted(() => {
  resize = new ResizeObserver(() => {
    cancelAnimationFrame(frame)
    frame = requestAnimationFrame(() => { if (fit.value) fitWindow() })
  })
  if (pane.value) resize.observe(pane.value)
})
onBeforeUnmount(() => { resize?.disconnect(); clearTimeout(timer); cancelAnimationFrame(frame) })
</script>
<template>
  <section class="image-studio">
    <div ref="pane" class="image-pane" :data-board="board" tabindex="0" @wheel="wheel" @pointerdown="start"
      @pointermove="move" @lostpointercapture="drag = undefined" @dblclick="fit ? zoom(1) : fitWindow()">
      <div v-if="broken" role="alert">{{ t('chatUi.imageDecodeError') }}</div>
      <div v-else class="image-frame" :style="{ width: pixels(width), height: pixels(height) }">
        <img ref="img" :src="src" :alt="fileName" draggable="false" @load="loaded" @error="broken = true"
          :style="{ width: pixels(natural.width), height: pixels(natural.height), transform: 'rotate(' + angle + 'deg)' }">
      </div>
    </div>
    <aside v-if="error" role="status">{{ error }}</aside>
    <footer>
      <span v-if="width" class="image-meta" :title="type + ' · ' + fileSize">{{ width }} × {{ height }} <span>· {{ type }} · {{ fileSize }}</span></span>
      <UiButton variant="ghost" size="icon-xs" :title="t('chatUi.imageBackdrop')" :aria-label="t('chatUi.imageBackdrop')" @click="board = (board + 1) % 3"><Blend /></UiButton>
      <UiButton variant="ghost" size="icon-xs" :title="t('chatUi.imageRotateView')" :aria-label="t('chatUi.imageRotateView')" @click="angle = (angle + 90) % 360"><RotateCw /></UiButton>
      <UiButton variant="ghost" size="icon-xs" :disabled="!width" :title="t('chatUi.imageCopyView')" :aria-label="t('chatUi.imageCopyView')" @click="copy"><Check v-if="copied" /><Copy v-else /></UiButton>
      <i />
      <UiButton variant="ghost" size="icon-xs" :disabled="scale <= 0.01" :aria-label="t('chatUi.workspaceZoomOut')" @click="zoom(scale / 1.25)"><Minus /></UiButton>
      <UiButton variant="ghost" size="xs" :title="t('chatUi.workspaceZoomReset')" @click="zoom(1)">{{ Math.round(scale * 100) }}%</UiButton>
      <UiButton variant="ghost" size="icon-xs" :disabled="scale >= 16" :aria-label="t('chatUi.workspaceZoomIn')" @click="zoom(scale * 1.25)"><Plus /></UiButton>
      <UiButton variant="ghost" size="icon-xs" :aria-pressed="fit" :aria-label="t('chatUi.officeFit')" :title="t('chatUi.officeFit')" @click="fitWindow"><Scan /></UiButton>
    </footer>
  </section>
</template>
<style scoped>
@reference '../../../../tailwind.css';
.image-studio { @apply flex flex-col flex-1 min-h-0 min-w-0 text-ui-caption; container: image / inline-size; }
.image-pane { display: flex; min-height: 0; flex: 1; padding: 20px; overflow: auto; background: var(--office-desktop); cursor: grab; user-select: none; touch-action: none; }
.image-pane:active { cursor: grabbing; }
.image-frame { display: flex; align-items: center; justify-content: center; margin: auto; flex: none; overflow: clip; box-shadow: 0 0 0 1px #0e192110, 0 4px 16px #17213310; background: repeating-conic-gradient(#80808024 0 25%, transparent 0 50%) 0 0 / 20px 20px; }
[data-board="1"] .image-frame { background: white; }
[data-board="2"] .image-frame { background: #181a1e; }
.image-frame img { max-width: none; max-height: none; flex: none; pointer-events: none; }
.image-pane > [role=alert] { margin: auto; }
footer { display: flex; align-items: center; gap: 3px; padding: 6px 12px; overflow: auto; color: var(--app-text-muted); font-variant-numeric: tabular-nums; border-top: 1px solid var(--office-border); }
footer :deep(button) { border-radius: 6px; flex-shrink: 0; }
footer :deep([aria-pressed=true]) { background: var(--office-tint); color: var(--office-ink); }
.image-meta { white-space: nowrap; margin-right: auto; }
i { height: 16px; width: 1px; background: var(--office-border); margin: 0 4px; }
aside { padding: 6px 12px; color: var(--app-danger); }
@container image (max-width: 475px) { .image-meta span { display: none; } footer { padding-inline: 4px; gap: 1px; } }
</style>
