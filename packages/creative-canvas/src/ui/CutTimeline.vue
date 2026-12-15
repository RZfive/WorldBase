<script setup lang="ts">
import { computed, nextTick, ref, watch } from 'vue'
import { useI18n } from 'vue-i18n'
import { ArrowLeft, ArrowRight, Eye, EyeOff, Film, Magnet, Minus, Music2, Plus, Scissors, Trash2, Volume2, VolumeX, X } from '@lucide/vue'
import { MAX_EDIT_TRACKS, type CanvasNode, type SequenceMix } from '../document'
import { MIN_CUT, type StoryboardItem } from '../storyboard'
import { trackCount, trackKey, trackTarget, type TimelineClip as Clip, type TrackTarget } from '../timeline'
import { useCanvasHost } from '../host-ui'
import { formatTime as fmt } from './use-cut-playback'
import { useTimelineThumbnails } from './use-timeline-thumbnails'

const props = defineProps<{
  items: StoryboardItem[]
  clips: Clip[]
  total: number
  current?: Clip
  selectedId?: string
  duration?: number
  position: number
  playing: boolean
  canSplit: boolean
  mix: SequenceMix
  locked: boolean
  asset?: CanvasNode
}>()
const emit = defineEmits<{
  mix: [mix: SequenceMix]
  pause: []
  pick: [clip: Clip, time: number]
  seek: [time: number]
  split: []
  move: [id: string, offset: number]
  remove: [id: string]
  trim: [edge: 'start' | 'end', time: number]
  add: [id: string, target: TrackTarget]
  place: [id: string, target: TrackTarget]
}>()
const { locale } = useI18n()
const say = (zh: string, en: string) => locale.value.startsWith('zh') ? zh : en
const { ui: { UiButton, UiInput } } = useCanvasHost()
const scroller = ref<HTMLDivElement>()
const scale = ref(1)
const scroll = ref(0)
const width = ref(800)
const snap = ref(true)
const moving = ref<Clip>()
const target = ref<TrackTarget & { key: string }>()
const dragged = computed(() => props.asset ?? moving.value)
const pixels = computed(() => width.value * scale.value / (props.total || 5))
const laneClips = computed(() => props.clips.filter(c => c.track === props.current?.track && c.audioOnly === props.current?.audioOnly))
const activeIndex = computed(() => laneClips.value.findIndex(c => c.id === props.selectedId))
const counts = computed(() => [trackCount(props.items, props.mix, false), trackCount(props.items, props.mix, true)])
const lanes = computed(() => [false, true].flatMap((audio, index) => {
  const count = counts.value[index]
  return Array.from({ length: count }, (_, i) => {
    const track = audio ? i : count - i - 1
    const key = trackKey(audio, track)
    const disabled = !!props.mix.disabledTracks?.includes(key)
    const empty = !props.items.some(item => (item.node.kind === 'audio') === audio && (item.edge.cut?.track ?? 0) === track)
    return { audio, key, track, disabled, removable: empty && track > 0 && track === count - 1 }
  })
}))
type Lane = typeof lanes.value[number]
function setCount (audio: boolean, delta: number) {
  const count = counts.value[Number(audio)] + delta
  if (count < 1 || count > MAX_EDIT_TRACKS) return
  const disabledTracks = props.mix.disabledTracks?.filter(key => key !== trackKey(audio, delta < 0 ? count : count - 1))
  emit('mix', { ...props.mix, [audio ? 'audioTracks' : 'videoTracks']: count, disabledTracks })
  if (delta > 0) void nextTick(() => revealTrack(trackKey(audio, count - 1)))
}
function toggleTrack (key: string) {
  const disabled = new Set(props.mix.disabledTracks)
  if (!disabled.delete(key)) disabled.add(key)
  emit('mix', { ...props.mix, disabledTracks: [...disabled] })
}
function revealTrack (key: string) {
  scroller.value?.querySelector<HTMLElement>('[data-lane="' + key + '"]')?.scrollIntoView({ block: 'nearest', inline: 'nearest' })
}
const rounded = (value: number) => Math.round(value * 1000) / 1000
const marks = computed(() => {
  const spacing = 74 / pixels.value
  const unit = 10 ** Math.floor(Math.log10(spacing))
  const step = ([1, 2, 5, 10].find(n => n * unit >= spacing) ?? 10) * unit
  const start = Math.max(0, Math.floor(scroll.value / pixels.value / step) - 1)
  const ticks = Array.from({ length: Math.ceil(width.value / (step * pixels.value)) + 3 }, (_, i) => (i + start) * step)
  return { step, ticks: ticks.filter(time => (time * pixels.value) < width.value * scale.value - 53) }
})
const strips = computed(() => {
  const groups = new Map<string, { clip: Clip; length: number; stride: number; frames: { key: string; time: number; src: string; x: number }[] }[]>()
  for (const clip of props.clips) {
    const key = trackKey(clip.audioOnly, clip.track)
    const length = clip.length * pixels.value
    const count = Math.max(1, Math.round(length / 78))
    const stride = length / count
    const left = scroll.value - clip.offset * pixels.value
    const start = Math.max(0, Math.floor(left / stride) - 1)
    const end = Math.min(count, Math.ceil((left + width.value) / stride) + 1)
    const frames = Array.from({ length: clip.audioOnly ? 0 : Math.max(0, end - start) }, (_, i) => {
      const time = rounded(clip.start + (start + i + .5) * clip.length / count)
      return { key: clip.src + '#' + time, time, src: clip.src, x: (start + i) * stride }
    })
    if (!groups.has(key)) groups.set(key, [])
    groups.get(key)!.push({ clip, length, stride, frames })
  }
  return groups
})
const thumbnails = useTimelineThumbnails(() => props.locked ? [] : [...strips.value.values()].flat().flatMap(s => s.clip.still ? [] : s.frames))
watch(scroller, (el, _, cleanup) => {
  if (!el) return
  const observer = new ResizeObserver(() => { if (el.clientWidth) width.value = el.clientWidth })
  observer.observe(el)
  cleanup(() => observer.disconnect())
})
function follow () {
  const el = scroller.value
  if (!el) return
  const x = props.position * pixels.value
  if (x < el.scrollLeft || x > el.scrollLeft + width.value - 2) el.scrollLeft = x - width.value * .2
}
watch(() => props.current && trackKey(props.current.audioOnly, props.current.track), key => {
  if (key) void nextTick(() => revealTrack(key))
}, { immediate: true })
watch(() => props.selectedId, () => nextTick(follow))
watch(() => props.position, () => { if (props.playing) follow() })
const maxZoom = computed(() => Math.max(16, Math.min(512, Math.floor(4_000_000 / width.value))))
function zoom (value: number, at?: number) {
  const el = scroller.value
  if (!el) return
  const anchor = Math.min(width.value, Math.max(0, at ?? props.position * pixels.value - el.scrollLeft))
  const time = (el.scrollLeft + anchor) / pixels.value
  scale.value = Math.max(1, Math.min(maxZoom.value, value))
  void nextTick(() => { el.scrollLeft = time * pixels.value - anchor })
}
function wheel (event: WheelEvent) {
  if (!(event.ctrlKey || event.metaKey) || !scroller.value) return
  event.preventDefault()
  const x = event.clientX - scroller.value.getBoundingClientRect().left
  zoom(scale.value * Math.exp(-Math.min(100, Math.max(-100, event.deltaY)) * .012), x)
}
function cancelResize () {
  if (!resizing.value) return false
  finishResize(true)
  return true
}
defineExpose({ zoomBy: (multiplier: number) => zoom(multiplier ? scale.value * multiplier : 1), follow, cancelResize })

function snapped (time: number, points: number[], event: MouseEvent) {
  if (!snap.value || event.shiftKey) return time
  const nearest = points.reduce((a, b) => Math.abs(a - time) < Math.abs(b - time) ? a : b)
  return Math.abs(nearest - time) * pixels.value <= 7 ? nearest : time
}
const cuts = computed(() => [0, ...props.clips.flatMap(clip => [clip.offset, clip.offset + clip.length])])
function scrub (event: PointerEvent) {
  const el = event.currentTarget as HTMLElement
  if (event.type === 'pointerdown' && event.button === 0) {
    el.setPointerCapture(event.pointerId)
    el.closest<HTMLElement>('.cut-room')?.focus({ preventScroll: true })
  }
  if (el.hasPointerCapture(event.pointerId)) emit('seek', snapped((event.clientX - el.getBoundingClientRect().left) / pixels.value, cuts.value, event))
}
type Edge = 'start' | 'end'
const resizing = ref<{ edge: Edge; x: number; initial: number; time: number; playhead: number }>()
function startResize (event: PointerEvent, edge: Edge) {
  const clip = props.current
  if (event.button !== 0 || !clip) return
  emit('pause')
  const el = event.currentTarget as HTMLElement
  el.setPointerCapture(event.pointerId)
  el.closest<HTMLElement>('.cut-room')?.focus({ preventScroll: true })
  resizing.value = { edge, time: clip[edge], initial: clip[edge], x: event.clientX, playhead: props.position }
}
function resize (event: PointerEvent) {
  const drag = resizing.value
  const clip = props.current
  if (!drag || !clip || !props.duration) return
  const base = clip.offset - clip.start
  const time = drag.initial + (event.clientX - drag.x) / pixels.value
  const next = snapped(time + base, [...cuts.value, drag.playhead], event) - base
  drag.time = drag.edge === 'start' ? Math.max(0, Math.min(next, clip.end - MIN_CUT))
    : Math.min(props.duration, Math.max(next, clip.start + MIN_CUT))
  emit('seek', base + drag.time)
}
function finishResize (cancel = false) {
  const drag = resizing.value
  if (!drag) return
  resizing.value = undefined
  if (cancel || drag.initial === drag.time) emit('seek', drag.playhead)
  else emit('trim', drag.edge, drag.time)
}
function handleLeft (edge: Edge) {
  const clip = props.current
  if (!clip) return 0
  const time = resizing.value?.edge === edge ? resizing.value.time : clip[edge]
  return (clip.offset + time - clip.start) * pixels.value
}
function clickClip (clip: Clip, event: MouseEvent) {
  const x = event.clientX - (event.currentTarget as HTMLElement).getBoundingClientRect().left
  emit('pick', clip, !event.detail || x < 7 && snap.value && !event.shiftKey ? clip.offset :
    clip.offset + Math.max(0, Math.min(x / pixels.value, clip.length)))
}
let grab = 0
function dragStart (event: DragEvent, clip: Clip) {
  if (props.locked || !event.dataTransfer) return
  emit('pause')
  moving.value = clip
  grab = (event.clientX - (event.currentTarget as HTMLElement).getBoundingClientRect().left) / pixels.value
  event.dataTransfer.effectAllowed = 'move'
  event.dataTransfer.setData('text/plain', clip.id)
}
function dragOver (event: DragEvent, lane: Lane) {
  const source = dragged.value
  const el = scroller.value
  if (!source || props.locked || !el || lane.audio !== ('kind' in source ? source.kind === 'audio' : source.audioOnly)) {
    target.value = undefined
    return
  }
  event.preventDefault()
  if (event.dataTransfer) event.dataTransfer.dropEffect = props.asset ? 'copy' : 'move'
  const x = event.clientX - el.getBoundingClientRect().left
  if (x < 28 || x > width.value - 28) el.scrollLeft += x < 28 ? -20 : 20
  const time = !props.total ? 0 : (x + el.scrollLeft) / pixels.value - (props.asset ? 0 : grab)
  const next = trackTarget(props.clips, lane.audio, lane.track, snapped(time, [...cuts.value, props.position], event), moving.value?.id)
  target.value = { ...next, key: lane.key }
}
function endDrag () {
  moving.value = undefined
  target.value = undefined
}
watch(() => props.asset, endDrag)
function dropMedia (event: DragEvent, lane: Lane) {
  dragOver(event, lane)
  if (!target.value) return
  if (props.asset) emit('add', props.asset.id, target.value)
  else if (moving.value) emit('place', moving.value.id, target.value)
  endDrag()
}
</script>

<template>
  <section class="timeline" :inert="locked" @keydown.esc="resizing && ($event.preventDefault(), finishResize(true))">
    <div class="timeline-tools">
      <div class="tools">
        <strong>{{ say('时间线', 'Timeline') }}</strong>
        <UiButton v-for="audio in [false, true]" :key="String(audio)" variant="secondary" size="xs" :disabled="counts[Number(audio)] >= MAX_EDIT_TRACKS"
          :data-new-track="audio ? 'audio' : 'video'" @click="setCount(audio, 1)">
          <Plus />{{ audio ? say('音轨', 'Audio') : say('画面轨', 'Video') }}
        </UiButton>
        <i />
        <UiButton variant="ghost" size="xs" :title="say('分割 · S', 'Split · S')" :disabled="!canSplit" @click="emit('split')"><Scissors />{{ say('分割', 'Split') }}</UiButton>
        <UiButton variant="ghost" size="icon-xs" :aria-label="say('前移片段', 'Move earlier')" :title="say('前移片段', 'Move earlier')" :disabled="activeIndex <= 0" @click="current && emit('move', current.id, -1)"><ArrowLeft /></UiButton>
        <UiButton variant="ghost" size="icon-xs" :aria-label="say('后移片段', 'Move later')" :title="say('后移片段', 'Move later')" :disabled="activeIndex < 0 || activeIndex >= laneClips.length - 1" @click="current && emit('move', current.id, 1)"><ArrowRight /></UiButton>
        <UiButton variant="ghost" size="icon-xs" :aria-label="say('移除片段', 'Remove clip')" :title="say('移除片段，保留画布素材', 'Remove clip and keep canvas media')" :disabled="!selectedId" @click="selectedId && emit('remove', selectedId)"><Trash2 /></UiButton>
        <UiButton variant="ghost" size="icon-xs" :aria-pressed="snap" :aria-label="say('吸附', 'Snap')" :title="say('吸附 · 按住 Shift 临时关闭', 'Snap · Hold Shift to bypass')" @click="snap = !snap"><Magnet /></UiButton>
      </div>
      <div class="tools zoom-tools" :title="say('⌘ / Ctrl + 滚轮缩放，0 适应全片', 'Ctrl / Cmd + wheel to zoom, 0 to fit')">
        <UiButton variant="ghost" size="icon-xs" :aria-label="say('缩小', 'Zoom out')" :disabled="scale <= 1" @click="zoom(scale / 2)"><Minus /></UiButton>
        <UiInput as-child><input type="range" min="0" :max="Math.log2(maxZoom)" step="0.01" :value="Math.log2(scale)" :aria-label="say('缩放时间线', 'Timeline zoom')" @input="zoom(2 ** ($event.target as HTMLInputElement).valueAsNumber)"></UiInput>
        <UiButton variant="ghost" size="icon-xs" :aria-label="say('放大', 'Zoom in')" :disabled="scale >= maxZoom" @click="zoom(scale * 2)"><Plus /></UiButton>
        <UiButton variant="ghost" size="xs" class="zoom" :title="say('适应全片 · 0', 'Fit · 0')" @click="zoom(1)">{{ Number(scale.toFixed(1)) }}×</UiButton>
      </div>
    </div>
    <slot />
    <div class="timeline-grid" @dragleave="!($event.currentTarget as HTMLElement).contains($event.relatedTarget as Node | null) && (target = undefined)">
      <div class="labels">
        <div v-for="lane in lanes" :key="lane.key" :class="{ sound: lane.audio }">
          <UiButton variant="ghost" size="xs" :data-toggle-track="lane.key" :aria-pressed="lane.disabled"
            :title="lane.audio ? say('切换音轨静音', 'Mute audio track') : say('隐藏画面轨并静音', 'Hide and mute video track')" @click="toggleTrack(lane.key)">
            <component :is="lane.audio ? (lane.disabled ? VolumeX : Volume2) : (lane.disabled ? EyeOff : Eye)" />{{ lane.key }}
          </UiButton>
          <UiButton v-if="lane.removable" variant="ghost" size="icon-xs" :aria-label="say('删除空轨 ', 'Remove empty track ') + lane.key" @click="setCount(lane.audio, -1)"><X /></UiButton>
        </div>
      </div>
      <div ref="scroller" class="track-scroll" @wheel="wheel" @scroll="scroll = scroller?.scrollLeft ?? 0">
        <div class="tracks" :style="{ width: scale * 100 + '%' }">
          <div class="ruler" :style="{ '--interval': marks.step * pixels + 'px' }" @pointerdown.prevent="scrub" @pointermove="scrub">
            <UiInput as-child><input class="sr-only" type="range" :aria-label="say('时间线位置', 'Timeline position')" :disabled="!total" min="0" :max="total" step="0.001" :value="position" @input="emit('seek', ($event.target as HTMLInputElement).valueAsNumber)"></UiInput>
            <span v-for="tick in marks.ticks" :key="tick" :style="{ left: tick * pixels + 'px' }">{{ marks.step >= .1 ? fmt(tick) : tick.toFixed(3) + 's' }}</span>
          </div>
          <div v-for="lane in lanes" :key="lane.key" :data-lane="lane.key" class="clips"
            :class="{ sound: lane.audio, disabled: lane.disabled, dropping: target?.key === lane.key, vacant: !strips.has(lane.key) }"
            @dragover="dragOver($event, lane)" @drop.prevent="dropMedia($event, lane)" @pointerdown.self="scrub" @pointermove.self="scrub">
            <UiButton v-for="{ clip, length, stride, frames } in strips.get(lane.key)" :key="clip.id" variant="custom" class="segment"
              :aria-pressed="clip.id === selectedId" draggable="true" @dragstart="dragStart($event, clip)" @dragend="endDrag"
              :title="clip.title + ' · ' + fmt(clip.offset)" :style="{ left: clip.offset * pixels + 'px', width: length + 'px' }" @click="clickClip(clip, $event)">
              <span v-if="!clip.audioOnly" class="strip">
                <template v-for="cell in frames" :key="cell.x">
                  <img v-if="clip.still || thumbnails.get(cell.key)" :src="clip.still ? clip.src.replace(/^(studio-img:.*)\/full$/, '$1/thumb') : thumbnails.get(cell.key)" alt="" draggable="false" :style="{ left: cell.x + 'px', width: stride + .5 + 'px' }">
                </template>
              </span>
              <span class="clip-name" :style="{ left: Math.max(0, scroll - clip.offset * pixels) + 'px' }">
                <Music2 v-if="clip.audioOnly" :size="13" /><span>{{ clip.title }}</span><small>{{ clip.length.toFixed(1) }}s</small><VolumeX v-if="clip.muted && !clip.still" :size="12" />
              </span>
            </UiButton>
            <template v-if="current && current.track === lane.track && current.audioOnly === lane.audio">
              <span v-if="resizing" class="trim-preview" :style="{ left: handleLeft('start') + 'px', width: handleLeft('end') - handleLeft('start') + 'px' }" />
              <span v-for="edge in (['start', 'end'] as const)" :key="edge" class="edge" :class="edge"
                :title="edge === 'start' ? say('拖动入点', 'Drag in point') : say('拖动出点', 'Drag out point')"
                :style="{ left: handleLeft(edge) + 'px', maxWidth: Math.max(2, current.length * pixels / 3) + 'px' }"
                @pointerdown.stop.prevent="startResize($event, edge)" @pointermove="resize"
                @pointerup="finishResize()" @lostpointercapture="finishResize(true)">
                <output v-if="resizing?.edge === edge">{{ fmt(resizing.time) }}</output>
              </span>
            </template>
            <span v-if="!strips.has(lane.key)" class="empty">
              <component :is="lane.audio ? Music2 : Film" :size="13" />{{ lane.audio ? say('拖入音频', 'Drop audio') : say('拖入视频或图片', 'Drop video or image') }}
            </span>
            <span v-if="target?.key === lane.key" class="insert-line" :style="{ left: (target.offset ?? 0) * pixels + 'px' }" />
          </div>
          <div v-if="total && !resizing" class="needle" :style="{ left: position * pixels + 'px' }" />
        </div>
      </div>
    </div>
  </section>
</template>

<style scoped>
.timeline { min-height: 0; max-height: 48%; overflow: auto; flex: none; color: var(--ui-muted); background: var(--ui-surface); font-size: 12px; padding: 0 14px 10px; border-top: 1px solid var(--ui-stroke); scrollbar-width: thin; }
.timeline-tools, .tools { display: flex; align-items: center; gap: 4px; flex-wrap: wrap; }
.timeline-tools { position: sticky; top: 0; z-index: 6; justify-content: space-between; background: var(--ui-surface); padding: 6px 0; }
.timeline-tools strong { font-size: 13px; font-weight: 550; margin-right: 8px; }
.tools { color: var(--ui-ink); }
.tools i { height: 14px; border-left: 1px solid var(--ui-stroke); margin: 0 4px; }
.tools button[aria-pressed=true] { color: var(--ui-accent-ink); background: var(--app-accent-soft); }
.tools .zoom { width: 49px; font: 11px ui-monospace, monospace; }
.zoom-tools input[type=range] { height: 18px; border: 0; padding: 0; background: transparent; width: clamp(80px, 10cqi, 160px); cursor: pointer; accent-color: var(--ui-accent-ink); }
.timeline-grid { display: grid; grid-template-columns: 80px minmax(0, 1fr); }
.labels { padding-top: 27px; display: flex; flex-direction: column; gap: 5px; }
.labels > div { display: flex; align-items: center; }
.labels button { padding-inline: 4px; font: 11px ui-monospace, monospace; gap: 6px; }
.labels button[aria-pressed=true] { color: var(--app-danger); }
.labels > div, .clips { height: 58px; }
.labels .sound, .clips.sound { height: 34px; }
.clips + .clips { margin-top: 5px; }
.track-scroll { overflow-x: auto; scrollbar-width: thin; scrollbar-color: var(--ui-stroke) transparent; }
.tracks { position: relative; user-select: none; }
.ruler { position: relative; font: 10px ui-monospace, monospace; height: 27px; overflow: hidden; cursor: crosshair; touch-action: none;
  background: repeating-linear-gradient(to right,var(--studio-tick) 0 1px, transparent 1px calc(var(--interval) / 10)) left bottom 3px / 100% 4px no-repeat; }
.ruler span { position: absolute; top: 0; height: 24px; padding-left: 4px; }
.ruler span::after { content: ''; position: absolute; left: 0; bottom: 0; width: 1px; height: 9px; background: var(--ui-muted); }
.ruler:focus-within { outline: 1px solid var(--ui-accent-ink); outline-offset: -1px; }
.clips { scroll-margin-top: 72px; display: flex; position: relative; touch-action: none; background: var(--ui-canvas); border-radius: 6px; }
.segment { position: absolute; inset-block: 0; height: 100%; display: block; min-width: 0; border: 0; padding: 0; color: var(--ui-ink); background: var(--studio-track); overflow: hidden; cursor: grab; border-radius: 6px; }
.segment::after { content: ''; position: absolute; inset: 0; border-radius: inherit; border: 1px solid var(--ui-canvas); }
.segment[aria-pressed=true]::after { border: 2px solid var(--ui-accent-ink); }
.segment:hover::after { border-color: var(--ui-ink); }
.segment:active { cursor: grabbing; }
.segment > * { pointer-events: none; }
.strip { position: absolute; inset: 21px 0 0; overflow: hidden; background: var(--ui-field-hover); }
.strip img { position: absolute; top: 0; max-width: none; height: 100%; object-fit: cover; }
.clip-name { position: absolute; top: 0; left: 0; height: 21px; display: flex; gap: 7px; padding: 1px 12px 0; width: max-content; max-width: 100%; min-width: 0; white-space: nowrap; align-items: center; font-size: 11px; }
.clip-name span { overflow: hidden; text-overflow: ellipsis; }
.clip-name small { font: 10px ui-monospace, monospace; opacity: .8; }
.needle { position: absolute; top: 7px; bottom: 0; pointer-events: none; width: 1px; background: var(--ui-accent-ink); z-index: 4; transform: translateX(-.5px); box-shadow: 0 0 2px #1119; }
.needle::before { content: ''; position: absolute; top: -6px; left: -5px; width: 11px; height: 14px; background: var(--ui-accent-ink); clip-path: polygon(0 0,100% 0,100% 64%,50% 100%,0 64%); border-radius: 2px; }
.edge { position: absolute; inset-block: 0; width: 9px; background: var(--ui-accent-ink); cursor: ew-resize; touch-action: none; border-radius: 6px 0 0 6px; z-index: 2; }
.edge.end { transform: translateX(-100%); border-radius: 0 6px 6px 0; }
.edge:hover { background: color-mix(in srgb, var(--ui-accent-ink) 65%, white); }
.edge::before { content: ''; position: absolute; inset: 39% 4px; background: var(--ui-canvas); }
.edge output { position: absolute; top: -25px; padding: 2px 5px; color: var(--ui-canvas); background: var(--ui-accent-ink); border-radius: 4px; }
.edge.end output { right: 0; }
.trim-preview { position: absolute; inset-block: 0; border-block: 2px solid var(--ui-accent-ink); background: color-mix(in srgb, var(--ui-accent-ink) 26%, transparent); z-index: 1; }
.timeline .dropping { outline: 2px solid var(--ui-accent-ink); outline-offset: -2px; background: var(--studio-selection); color: var(--ui-accent-ink); }
.insert-line { position: absolute; top: 0; bottom: 0; z-index: 5; width: 4px; transform: translateX(-50%); background: var(--ui-accent-ink); pointer-events: none; box-shadow: 0 0 0 1px var(--ui-canvas); }
.sound .segment { background: color-mix(in srgb, #27ab90 17%, var(--ui-surface)); }
.sound .clip-name { height: 100%; }
.disabled .segment { opacity: .5; }
.vacant { color: var(--ui-muted); outline: 1px dashed var(--app-border-strong); outline-offset: -1px; }
.empty { display: flex; gap: 6px; align-items: center; margin: auto; pointer-events: none; }
@container cut (max-width: 720px) {
  .timeline { padding-inline: 8px; }
  .tools { gap: 1px; }
  .tools strong, .tools i { display: none; }
  .timeline-grid { grid-template-columns: 68px minmax(0, 1fr); }
}
</style>
