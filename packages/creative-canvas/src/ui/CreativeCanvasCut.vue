<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, onDeactivated, ref, watch } from 'vue'
import { useI18n } from 'vue-i18n'
import { Download, Magnet, Minus, Plus, Film, Music2, Pause, Play, RotateCcw, Scissors, SkipBack, SkipForward, Volume2, VolumeX } from '@lucide/vue'
import type { CanvasNode, SequenceMix, ShotCut } from '../document'
import { cutBounds, DEFAULT_MIX, MIN_CUT } from '../storyboard'
import type { StoryboardItem } from '../storyboard'
import { exportRoughCut } from '../rough-cut-export'
import { useCanvasHost } from '../host-ui'
import { useTimelineThumbnails } from './use-timeline-thumbnails'
import { useClipDurations } from './use-clip-durations'

const props = defineProps<{
  sequence: CanvasNode
  items: StoryboardItem[]
  selected: StoryboardItem
  nodes: CanvasNode[]
  suspended: boolean
}>()
const emit = defineEmits<{
  select: [id: string]
  trim: [id: string, cut: ShotCut]
  mix: [mix: SequenceMix]
  split: [id: string, time: number]
  move: [id: string, offset: number]
  exporting: [active: boolean]
  render: [blob: Blob]
}>()
const { locale } = useI18n()
const { ui: { UiButton, UiInput, UiNativeSelect } } = useCanvasHost()
const say = (zh: string, en: string) => locale.value.startsWith('zh') ? zh : en
const mix = computed(() => props.sequence.mix ?? DEFAULT_MIX)
const sounds = computed(() => props.nodes.filter(node => node.kind === 'audio' && node.src))
const music = computed(() => sounds.value.find(node => node.id === mix.value.musicId))
const video = ref<HTMLVideoElement>()
const audio = ref<HTMLAudioElement>()
const durations = useClipDurations(() => props.items.flatMap(item => item.node.src ?? []))
const playing = ref(false)
const sourceTime = ref(0)
const error = ref('')
const dragged = ref<Clip>()
const drop = ref('')
const progress = ref(0)
const exporting = ref(false)
const download = ref('')
let controller: AbortController | undefined
let frame = 0
let pending: { id: string; time: number; play: boolean } | undefined
const duration = computed(() => durations.get(props.selected.node.src ?? ''))
const bounds = computed(() => cutBounds(duration.value ?? 0, props.selected.edge.cut))
const timeline = computed(() => {
  let total = 0
  const clips = props.items.flatMap(({ edge, node }, index) => {
    if (!node.src || edge.cut?.skipped) return []
    const range = cutBounds(durations.get(node.src) ?? 0, edge.cut)
    if (!range) return []
    const clip = { ...range, offset: total, index, id: node.id, title: node.title, src: node.src, muted: !!edge.cut?.muted }
    total += range.length
    return [clip]
  })
  const missing = props.items.filter(item => !item.edge.cut?.skipped).length - clips.length
  return { clips, total, missing }
})
type Clip = typeof timeline.value.clips[number]
const current = computed(() => timeline.value.clips.find(clip => clip.id === props.selected.node.id))
const position = computed(() => current.value
  ? current.value.offset + Math.max(0, Math.min(sourceTime.value - current.value.start, current.value.length)) : 0)
const canSplit = computed(() => bounds.value && sourceTime.value - bounds.value.start >= MIN_CUT && bounds.value.end - sourceTime.value >= MIN_CUT)
const enabled = computed(() => timeline.value.total > 0 && !timeline.value.missing && (!mix.value.musicId || music.value))
const track = computed(() => JSON.stringify([timeline.value.clips, mix.value, music.value?.src]))
function fmt (seconds: number) {
  const tenths = Math.round(seconds * 10)
  return `${Math.floor(tenths / 600).toString().padStart(2, '0')}:${((tenths % 600) / 10).toFixed(1).padStart(4, '0')}`
}
const rounded = (s: number) => Math.round(s * 1000) / 1000

function pause () {
  playing.value = false
  pending = undefined
  cancelAnimationFrame(frame)
  video.value?.pause()
  audio.value?.pause()
}
function syncMusic () {
  const sound = audio.value
  if (!sound) return
  sound.volume = mix.value.volume
  if (Number.isFinite(sound.duration) && sound.duration > 0) sound.currentTime = position.value % sound.duration
  if (playing.value && sound.paused) void sound.play().catch(() => {
    if (sound === audio.value && playing.value) {
      pause()
      error.value = say('配乐播放失败，请更换音频。', 'The music could not play. Choose another audio source.')
    }
  })
}
function tick () {
  const player = video.value
  const clip = current.value
  if (!player || !clip || !playing.value) return
  sourceTime.value = player.currentTime
  if (player.ended || sourceTime.value >= clip.end) {
    const next = timeline.value.clips[timeline.value.clips.indexOf(clip) + 1]
    if (next) go(next, next.start, true)
    else {
      pause()
      sourceTime.value = clip.end
    }
    return
  }
  frame = requestAnimationFrame(tick)
}
function cue (time: number, play = false) {
  pause()
  error.value = ''
  sourceTime.value = time
  const player = video.value
  if (!player) return
  if (player.readyState) player.currentTime = time
  if (!play) return
  playing.value = true
  void player.play().then(() => {
    if (player !== video.value || !playing.value) return
    syncMusic()
    cancelAnimationFrame(frame)
    frame = requestAnimationFrame(tick)
  }).catch(reason => {
    if (player !== video.value || !playing.value || reason.name === 'AbortError') return
    pause()
    error.value = say('播放失败，请检查视频素材。', 'Playback failed. Check the video source.')
  })
}
function go (clip: Clip, time = clip.start, play = false) {
  pause()
  if (clip.id === props.selected.node.id) cue(time, play)
  else {
    pending = { id: clip.id, time, play }
    emit('select', clip.id)
  }
}
function toggle () {
  if (playing.value) return pause()
  const first = timeline.value.clips[0]
  if (!first) return
  const clip = current.value
  if (!clip || position.value >= timeline.value.total - .002) go(first, first.start, true)
  else cue(sourceTime.value < clip.start || sourceTime.value >= clip.end ? clip.start : sourceTime.value, true)
}
function skip (offset: number) {
  const clips = timeline.value.clips
  const next = current.value ? clips[clips.indexOf(current.value) + offset] : clips[0]
  if (next) go(next, next.start, playing.value)
}
const scroller = ref<HTMLDivElement>()
const scale = ref(1)
const scroll = ref(0)
const width = ref(800)
const snap = ref(true)
const pixels = computed(() => width.value * scale.value / (timeline.value.total || 1))
const marks = computed(() => {
  const target = 74 / pixels.value
  const unit = 10 ** Math.floor(Math.log10(target))
  const step = [1, 2, 5, 10].find(n => n * unit >= target)! * unit
  const count = Math.ceil(timeline.value.total / step)
  return { step, ticks: Array.from({ length: count }, (_, i) => i * step) }
})
const strips = computed(() => timeline.value.clips.map(clip => {
  const length = clip.length * pixels.value
  const count = Math.max(1, Math.round(length / 78))
  const stride = length / count
  const left = scroll.value - clip.offset * pixels.value
  const start = Math.max(0, Math.floor(left / stride) - 1)
  const end = Math.min(count, Math.ceil((left + width.value) / stride) + 1)
  const frames = Array.from({ length: Math.max(0, end - start) }, (_, i) => {
    const time = rounded(clip.start + (start + i + .5) * clip.length / count)
    return { key: clip.src + '#' + time, time, src: clip.src, x: (start + i) * stride }
  })
  return { clip, length, stride, frames }
}))
const frames = useTimelineThumbnails(() => exporting.value || props.suspended ? [] : strips.value.flatMap(strip => strip.frames))
watch(scroller, (el, _, cleanup) => {
  if (!el) return
  const observer = new ResizeObserver(() => { if (el.clientWidth) width.value = el.clientWidth })
  observer.observe(el)
  cleanup(() => observer.disconnect())
})
function follow () {
  const el = scroller.value
  if (!el) return
  const x = position.value * pixels.value
  if (x < el.scrollLeft || x > el.scrollLeft + width.value - 2) el.scrollLeft = x - width.value * .2
}
watch(() => props.selected.node.id, () => nextTick(follow))
watch(position, () => { if (playing.value) follow() })
function zoom (value: number) {
  const el = scroller.value
  if (!el) return
  const anchor = Math.min(width.value, Math.max(0, position.value * pixels.value - el.scrollLeft))
  const time = (el.scrollLeft + anchor) / pixels.value
  scale.value = Math.max(1, Math.min(16, value))
  void nextTick(() => { el.scrollLeft = time * pixels.value - anchor })
}
function seek (time: number) {
  const clips = timeline.value.clips
  const clip = clips.find(item => time < item.offset + item.length) ?? clips.at(-1)
  if (clip) go(clip, clip.start + Math.max(0, Math.min(clip.length, time - clip.offset)))
}
function snapped (time: number, points: number[], event: MouseEvent) {
  if (!snap.value || event.shiftKey) return time
  const nearest = points.reduce((a, b) => Math.abs(a - time) < Math.abs(b - time) ? a : b)
  return Math.abs(nearest - time) * pixels.value <= 7 ? nearest : time
}
function scrub (event: PointerEvent) {
  const el = event.currentTarget as HTMLElement
  if (event.type === 'pointerdown' && event.button === 0) {
    el.setPointerCapture(event.pointerId)
    el.closest<HTMLElement>('.cut-room')?.focus({ preventScroll: true })
  }
  if (!el.hasPointerCapture(event.pointerId)) return
  const time = (event.clientX - el.getBoundingClientRect().left) / pixels.value
  seek(snapped(time, [...timeline.value.clips.map(clip => clip.offset), timeline.value.total], event))
}
type Edge = 'start' | 'end'
const resizing = ref<{ edge: Edge; x: number; initial: number; time: number; playhead: number }>()
function startResize (event: PointerEvent, edge: Edge) {
  if (event.button !== 0 || !current.value) return
  pause()
  const el = event.currentTarget as HTMLElement
  el.setPointerCapture(event.pointerId)
  el.closest<HTMLElement>('.cut-room')?.focus({ preventScroll: true })
  const time = current.value[edge]
  resizing.value = { edge, time, initial: time, x: event.clientX, playhead: sourceTime.value }
}
function resize (event: PointerEvent) {
  const drag = resizing.value
  const clip = current.value
  if (!drag || !clip || !duration.value) return
  const time = drag.initial + (event.clientX - drag.x) / pixels.value
  const next = snapped(time, [0, duration.value, drag.playhead], event)
  drag.time = drag.edge === 'start' ? Math.max(0, Math.min(next, clip.end - MIN_CUT))
    : Math.min(duration.value, Math.max(next, clip.start + MIN_CUT))
  cue(drag.edge === 'start' ? drag.time : Math.max(clip.start, drag.time - .03))
}
function finishResize (cancel = false) {
  const drag = resizing.value
  if (!drag) return
  resizing.value = undefined
  if (cancel || drag.initial === drag.time) cue(drag.playhead)
  else trim(drag.edge, drag.time)
}
function handleLeft (edge: Edge) {
  const clip = current.value
  if (!clip) return 0
  const time = resizing.value?.edge === edge ? resizing.value.time : clip[edge]
  return (clip.offset + time - clip.start) * pixels.value
}
function clickClip (clip: Clip, event: MouseEvent) {
  const x = event.clientX - (event.currentTarget as HTMLElement).getBoundingClientRect().left
  const room = (event.currentTarget as HTMLElement).closest<HTMLElement>('.cut-room')
  room?.focus({ preventScroll: true })
  if (!event.detail || x < 7 && snap.value && !event.shiftKey) go(clip)
  else go(clip, clip.start + Math.max(0, Math.min(x / pixels.value, clip.length)))
}
function moveTo (clip: Clip) {
  const source = dragged.value
  if (source && source.id !== clip.id) {
    const edge = props.items.find(item => item.node.id === source.id)?.edge
    if (edge) emit('move', edge.id, clip.index - source.index)
  }
  dragged.value = undefined
  drop.value = ''
}
function onKey (event: KeyboardEvent) {
  if (event.isComposing || exporting.value || props.suspended || event.metaKey || event.ctrlKey || event.altKey ||
    (event.target as HTMLElement).closest('input, button, textarea, select, a')) return
  if (event.repeat && !['ArrowLeft', 'ArrowRight'].includes(event.code)) {
    if (event.code === 'Space') event.preventDefault()
    return
  }
  if (event.code === 'Escape' && resizing.value) finishResize(true)
  else if (event.code === 'KeyS' && canSplit.value) { pause(); emit('split', props.selected.edge.id, sourceTime.value) }
  else if (event.code === 'Space') toggle()
  else if (event.code === 'ArrowLeft' || event.code === 'ArrowRight') {
    cue(Math.min(duration.value ?? 0, Math.max(0, sourceTime.value + (event.code === 'ArrowLeft' ? -.1 : .1))))
  } else if (event.code === 'KeyI') trim('start', sourceTime.value)
  else if (event.code === 'KeyO') trim('end', sourceTime.value)
  else return
  event.preventDefault()
}
function updateCut (changes: ShotCut) {
  pause()
  emit('trim', props.selected.edge.id, { ...props.selected.edge.cut, ...changes })
}
function trim (key: 'start' | 'end', time: number) {
  const range = bounds.value
  if (!range || !duration.value || !Number.isFinite(time)) return
  const next = key === 'start' ? Math.max(0, Math.min(time, range.end - MIN_CUT))
    : Math.min(duration.value, Math.max(time, range.start + MIN_CUT))
  updateCut({ [key]: next })
  cue(key === 'start' ? next : Math.max(range.start, next - .05))
}
function setTrim (key: 'start' | 'end', event: Event) {
  const field = event.target as HTMLInputElement
  trim(key, field.valueAsNumber)
  void nextTick(() => { if (bounds.value) field.value = String(rounded(bounds.value[key])) })
}
function clearDownload () {
  if (download.value) URL.revokeObjectURL(download.value)
  download.value = ''
}
async function render () {
  if (!enabled.value || exporting.value) return
  pause()
  clearDownload()
  error.value = ''
  progress.value = 0
  exporting.value = true
  emit('exporting', true)
  controller = new AbortController()
  const { signal } = controller
  try {
    const blob = await exportRoughCut(timeline.value.clips, {
      signal, aspect: mix.value.aspect, onProgress: value => { progress.value = value },
      music: music.value?.src ? { src: music.value.src, volume: mix.value.volume } : undefined,
    })
    if (signal.aborted) return
    download.value = URL.createObjectURL(blob)
    emit('render', blob)
  } catch (reason) {
    if (!signal.aborted) error.value = say('导出失败。', 'Export failed. ') + (reason instanceof Error ? reason.message : String(reason))
  } finally {
    controller = undefined
    exporting.value = false
    emit('exporting', false)
  }
}

watch(() => [props.selected.node.id, props.selected.node.src] as const, ([id, src], prev) => {
  if (prev && prev[0] === id && prev[1] === src) return
  resizing.value = undefined
  const target = pending?.id === id ? pending : undefined
  cue(target?.time ?? (props.selected.edge.cut?.start ?? 0), target?.play)
}, { immediate: true, flush: 'post' })
watch(track, () => {
  pause()
  clearDownload()
  controller?.abort()
  const range = bounds.value
  if (range && (sourceTime.value < range.start || sourceTime.value > range.end)) cue(range.start)
})
watch(() => props.suspended, value => { if (value) pause() })
onDeactivated(pause)
onBeforeUnmount(() => { pause(); controller?.abort(); clearDownload() })
</script>

<template>
  <div class="cut-room" tabindex="0" @keydown="onKey" :aria-label="say('剪辑，空格播放，方向键微调，I 和 O 设置入出点', 'Edit. Space to play, arrows to nudge, I and O to trim.')">
    <section class="cut-body" :inert="exporting">
      <div class="screen">
        <div class="matte">
          <div class="frame" :style="{ '--ratio': mix.aspect.replace(':', ' / ') }">
            <video v-if="selected.node.src" :key="selected.node.id + selected.node.src" ref="video" playsinline preload="auto"
              :src="selected.node.src" :muted="!!selected.edge.cut?.muted"
              @loadedmetadata="video && (video.currentTime = sourceTime)" tabindex="0" @click="toggle"
              @error="pause(); error = say('无法解码当前视频。', 'Cannot decode this clip.')" />
            <img v-else-if="selected.first?.src" :src="selected.first.src" alt="">
            <Film v-else :size="32" />
          </div>
        </div>
        <audio v-if="music" ref="audio" :src="music.src" loop preload="metadata" @loadedmetadata="syncMusic" />
        <div class="transport">
          <UiButton variant="ghost" size="icon-sm" :disabled="!current || current.offset === 0" :aria-label="say('上一镜', 'Previous shot')" @click="skip(-1)"><SkipBack /></UiButton>
          <UiButton variant="secondary" size="icon" :disabled="!timeline.total" :aria-label="playing ? say('暂停', 'Pause') : say('连播', 'Play sequence')" @click="toggle"><Pause v-if="playing" /><Play v-else /></UiButton>
          <UiButton variant="ghost" size="icon-sm" :disabled="current === timeline.clips.at(-1)" :aria-label="say('下一镜', 'Next shot')" @click="skip(1)"><SkipForward /></UiButton>
          <output><b>{{ fmt(position) }}</b> / {{ fmt(timeline.total) }}</output>
        </div>
      </div>
      <aside class="trim-panel">
        <h3><Film :size="15" /><span>{{ selected.node.title }}</span></h3>
        <p v-if="!selected.node.src">{{ say('镜头还没有视频。可先去分镜生成，或跳过此镜。', 'No video yet. Generate it in Storyboard or skip this shot.') }}</p>
        <p v-else-if="duration === undefined">{{ say('正在读取时长…', 'Reading duration…') }}</p>
        <p v-else-if="!duration">{{ say('无法读取此视频，请检查素材或跳过。', 'Cannot read this video. Check it or skip this shot.') }}</p>
        <p v-else-if="!bounds">{{ say('裁切范围超出当前素材，请重置。', 'Edit outside the source. Reset the trim.') }}</p>
        <template v-else>
          <div class="line"><span>{{ say('源素材', 'Source') }}</span><output>{{ fmt(sourceTime) }} / {{ fmt(duration) }}</output></div>
          <UiInput as-child><input class="scrub" type="range" min="0" step="0.001" :max="duration" :value="sourceTime" :aria-label="say('源视频位置', 'Source position')" @input="cue(($event.target as HTMLInputElement).valueAsNumber)"></UiInput>
          <div class="trim-band" :style="{ '--in': (bounds.start / duration * 100) + '%', '--out': (bounds.end / duration * 100) + '%' }">
            <UiInput v-for="key in (['start', 'end'] as const)" :key="key" as-child>
              <input type="range" class="trim-handle" min="0" :max="duration" step="0.001" :value="bounds[key]"
                :aria-label="key === 'start' ? say('拖动入点', 'Drag in point') : say('拖动出点', 'Drag out point')"
                @input="cue(($event.target as HTMLInputElement).valueAsNumber)" @change="setTrim(key, $event)">
            </UiInput>
          </div>
          <div class="trim-fields">
            <label v-for="key in (['start', 'end'] as const)" :key="key">
              {{ key === 'start' ? say('入点 (s)', 'In (s)') : say('出点 (s)', 'Out (s)') }}
              <UiInput as-child><input type="number" step="0.1" min="0" :max="duration" :value="rounded(bounds[key])" @change="setTrim(key, $event)"></UiInput>
              <UiButton variant="secondary" size="xs" @click="trim(key, sourceTime)">{{ key === 'start' ? say('设为入点', 'Mark in') : say('设为出点', 'Mark out') }}</UiButton>
            </label>
          </div>
          <div class="line">
            <UiButton variant="secondary" size="xs" :disabled="!canSplit" @click="pause(); emit('split', selected.edge.id, sourceTime)"><Scissors />{{ say('分割', 'Split') }}</UiButton>
            <UiButton variant="ghost" size="xs" :aria-pressed="!!selected.edge.cut?.muted" @click="updateCut({ muted: !selected.edge.cut?.muted })">
              <VolumeX v-if="selected.edge.cut?.muted" /><Volume2 v-else />{{ selected.edge.cut?.muted ? say('已静音', 'Muted') : say('原声', 'Original') }}
            </UiButton>
          </div>
        </template>
        <div class="line">
          <UiButton variant="ghost" size="xs" :disabled="!selected.edge.cut?.start && !selected.edge.cut?.end" @click="updateCut({ start: undefined, end: undefined }); cue(0)"><RotateCcw />{{ say('重置裁切', 'Reset trim') }}</UiButton>
          <UiButton :variant="selected.edge.cut?.skipped ? 'secondary' : 'ghost'" size="xs" @click="updateCut({ skipped: !selected.edge.cut?.skipped })">{{ selected.edge.cut?.skipped ? say('恢复此镜', 'Include') : say('跳过此镜', 'Skip') }}</UiButton>
        </div>
        <hr>
        <label>{{ say('成片画幅', 'Output aspect') }}
          <UiNativeSelect as-child><select :value="mix.aspect" @change="emit('mix', { ...mix, aspect: ($event.target as HTMLSelectElement).value as SequenceMix['aspect'] })">
            <option v-for="aspect in ['16:9', '9:16', '1:1']" :key="aspect">{{ aspect }}</option>
          </select></UiNativeSelect>
        </label>
        <label>{{ say('循环配乐', 'Looping music') }}
          <UiNativeSelect as-child><select :value="mix.musicId ?? ''" @change="emit('mix', { ...mix, musicId: ($event.target as HTMLSelectElement).value || undefined })">
            <option value="">{{ say('无配乐', 'None') }}</option>
            <option v-if="mix.musicId && !music" :value="mix.musicId" disabled>{{ say('音频不可用', 'Audio unavailable') }}</option>
            <option v-for="sound in sounds" :key="sound.id" :value="sound.id">{{ sound.title }}</option>
          </select></UiNativeSelect>
        </label>
        <label v-if="music" class="volume">{{ say('音量', 'Volume') }} · {{ Math.round(mix.volume * 100) }}%
          <UiInput as-child><input type="range" min="0" max="1" step="0.01" :value="mix.volume" @change="emit('mix', { ...mix, volume: ($event.target as HTMLInputElement).valueAsNumber })"></UiInput>
        </label>
        <p v-else-if="!sounds.length">{{ say('导入音频文件，或从画布添加配音。', 'Import audio or add narration on the canvas.') }}</p>
      </aside>
    </section>
    <section class="timeline">
      <div class="timeline-tools">
        <div class="toolset" :inert="exporting">
          <UiButton variant="ghost" size="icon-xs" :aria-label="say('切分当前镜头', 'Split clip')" :title="say('分割 · S', 'Split · S')" :disabled="!canSplit" @click="pause(); emit('split', selected.edge.id, sourceTime)"><Scissors /></UiButton>
          <UiButton variant="ghost" size="icon-xs" :aria-label="say('吸附', 'Snap')" :aria-pressed="snap" :title="say('吸附到切点 · 按住 Shift 临时关闭', 'Snap to cuts · Hold Shift to bypass')" @click="snap = !snap"><Magnet /></UiButton>
          <i />
          <UiButton variant="ghost" size="icon-xs" :aria-label="say('缩小', 'Zoom out')" :disabled="scale === 1" @click="zoom(scale / 2)"><Minus /></UiButton>
          <UiButton variant="ghost" size="xs" class="zoom" :title="say('适应窗口', 'Fit timeline')" @click="zoom(1)">{{ scale }}×</UiButton>
          <UiButton variant="ghost" size="icon-xs" :aria-label="say('放大', 'Zoom in')" :disabled="scale === 16" @click="zoom(scale * 2)"><Plus /></UiButton>
        </div>
      <div class="line">
        <div v-if="exporting" class="exporting" role="status">
          <progress :value="progress" max="1" /> {{ say('正在合成', 'Rendering') }} {{ Math.floor(progress * 100) }}%
          <UiButton variant="secondary" size="xs" @click="controller?.abort()">{{ say('取消导出', 'Cancel') }}</UiButton>
        </div>
        <template v-else>
          <span v-if="error" class="failed" role="alert">{{ error }}</span>
          <span v-else-if="timeline.missing">{{ say(`还有 ${timeline.missing} 镜未就绪，连播仅含可用片段。请补齐或跳过后导出。`, `${timeline.missing} shots unavailable. Preview plays ready clips. Complete or skip the rest to export.`) }}</span>
          <span v-else-if="download">{{ say('成片已生成', 'Video ready') }}</span>
          <span v-else class="format">{{ timeline.clips.length }} {{ say('段', 'clips') }} · {{ mix.aspect }} · WebM</span>
          <UiButton v-if="download" as="a" variant="default" size="sm" :href="download" :download="sequence.title + '.webm'"><Download />{{ say('下载成片', 'Download') }}</UiButton>
          <UiButton v-else variant="default" size="sm" :disabled="!enabled" @click="render"><Download />{{ say('导出到画布', 'Export to canvas') }}</UiButton>
        </template>
      </div>
      </div>
      <div class="timeline-grid" :inert="exporting">
        <div class="labels" aria-hidden="true">
          <span><Film :size="14" />V1</span>
          <span v-if="music"><Music2 :size="14" />A1</span>
        </div>
        <div ref="scroller" class="track-scroll" @scroll="scroll = scroller?.scrollLeft ?? 0">
          <div class="tracks" :style="{ width: scale * 100 + '%' }">
            <div class="ruler" :style="{ '--interval': marks.step * pixels + 'px' }" @pointerdown.prevent="scrub" @pointermove="scrub">
              <UiInput as-child><input class="sr-only" type="range" :aria-label="say('时间线位置', 'Timeline position')" :disabled="!timeline.total" min="0" :max="timeline.total" step="0.001" :value="position" @input="seek(($event.target as HTMLInputElement).valueAsNumber)"></UiInput>
              <span v-for="tick in marks.ticks" :key="tick" :style="{ left: tick * pixels + 'px' }">{{ marks.step >= .1 ? fmt(tick) : tick.toFixed(3) + 's' }}</span>
            </div>
            <div class="clips">
              <UiButton v-for="{ clip, length, stride, frames: cells } in strips" :key="clip.id" variant="custom" class="segment" :aria-pressed="clip.id === selected.node.id"
                draggable="true" :class="{ dropping: drop === clip.id }"
                @dragstart="pause(); dragged = clip; $event.dataTransfer?.setData('text/plain', clip.id)"
                @dragend="dragged = undefined; drop = ''" @dragover.prevent="drop = clip.id" @dragleave="drop = ''" @drop.prevent="moveTo(clip)"
                :title="clip.title" :style="{ width: length + 'px' }" @click="clickClip(clip, $event)">
                <span class="strip">
                  <template v-for="cell in cells" :key="cell.x">
                    <img v-if="frames.get(cell.key)" :src="frames.get(cell.key)" alt="" draggable="false" :style="{ left: cell.x + 'px', width: stride + .5 + 'px' }">
                  </template>
                </span>
                <span class="clip-name" :style="{ left: Math.max(0, scroll - clip.offset * pixels) + 'px' }"><b>{{ String(clip.index + 1).padStart(2, '0') }}</b><span>{{ clip.title }}</span><small>{{ clip.length.toFixed(1) }}s</small><VolumeX v-if="clip.muted" :size="12" /></span>
              </UiButton>
              <template v-if="current">
                <span v-if="resizing" class="trim-preview" :style="{ left: handleLeft('start') + 'px', width: handleLeft('end') - handleLeft('start') + 'px' }" />
                <span v-for="edge in (['start', 'end'] as const)" :key="edge" class="edge" :class="edge"
                  :title="edge === 'start' ? say('拖动入点', 'Drag in point') : say('拖动出点', 'Drag out point')"
                  :style="{ left: handleLeft(edge) + 'px', maxWidth: Math.max(2, current.length * pixels / 3) + 'px' }" @pointerdown.stop.prevent="startResize($event, edge)" @pointermove="resize"
                  @pointerup="finishResize()" @lostpointercapture="finishResize(true)">
                  <output v-if="resizing?.edge === edge">{{ fmt(resizing.time) }}</output>
                </span>
              </template>
              <span v-if="!timeline.total" class="empty">{{ say('可用的视频会按分镜顺序出现在这里', 'Ready videos appear here in storyboard order') }}</span>
            </div>
            <div v-if="music" class="sound" @pointerdown.prevent="scrub" @pointermove="scrub">
              <Music2 :size="13" />{{ music.title }} · {{ Math.round(mix.volume * 100) }}%
            </div>
            <div v-if="current && !resizing" class="needle" :style="{ left: position * pixels + 'px' }" />
          </div>
        </div>
      </div>
    </section>
  </div>
</template>

<style scoped>
.cut-room { display: flex; flex-direction: column; min-width: 0; min-height: 0; background: var(--ui-canvas); }
.cut-body { display: grid; grid-template-columns: minmax(0, 1fr) clamp(236px, 24cqi, 330px); min-height: 0; flex: 1; }
.screen { display: flex; flex-direction: column; min-height: 0; min-width: 0; padding: 12px 12px 0; }
.matte { display: grid; place-items: center; flex: 1; min-height: 0; background: var(--studio-matte); border-radius: 6px; overflow: hidden; container-type: size; }
.frame { display: grid; place-items: center; aspect-ratio: var(--ratio); background: var(--ui-content-inset); color: var(--ui-muted); width: min(100cqw, calc(100cqh * (var(--ratio)))); overflow: hidden; }
.frame :is(video, img) { background: #000; width: 100%; height: 100%; object-fit: contain; min-height: 0; min-width: 0; }
.frame video { cursor: pointer; }
.transport, .line, .exporting, .sound { display: flex; gap: 8px; align-items: center; }
.transport { justify-content: center; padding: 10px 0; }
output { font: 12px ui-monospace, monospace; white-space: nowrap; }
.line { justify-content: space-between; }
.trim-panel, .timeline { background: var(--ui-surface); color: var(--ui-muted); font-size: 12px; }
.trim-panel { display: flex; flex-direction: column; gap: 10px; overflow-y: auto; border-left: 1px solid var(--ui-stroke); padding: 14px 16px; }
.trim-panel h3 { font-size: 14px; font-weight: 600; margin: 0; color: var(--ui-ink); overflow-wrap: anywhere; }
.trim-panel p { margin: 0; }
.trim-panel label { display: grid; min-width: 0; gap: 5px; }
.trim-panel :deep([data-native-select-trigger]), .trim-panel input, .scrub { width: 100%; min-width: 0; }
.trim-panel hr { border: none; border-top: 1px solid var(--ui-stroke); }
.trim-band { display: grid; align-items: center; position: relative; height: 16px; flex: none; }
.trim-band::before { content: ''; position: absolute; inset: 4px 5px; border-radius: 4px; background: linear-gradient(to right, var(--ui-field) var(--in), color-mix(in srgb, var(--ui-accent-ink) 35%, transparent) var(--in) var(--out), var(--ui-field) var(--out)); }
.trim-band .trim-handle { position: absolute; inset: 0; pointer-events: none; appearance: none; background: transparent; }
.trim-handle::-webkit-slider-thumb { appearance: none; height: 16px; width: 10px; border-radius: 3px; pointer-events: auto; background: var(--ui-accent-ink); cursor: ew-resize; }
.trim-handle:focus { z-index: 1; }
.trim-fields { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 8px; }
.trim-fields input { padding: 5px 7px; font-variant-numeric: tabular-nums; }
input[type=range] { display: block; height: 16px; flex: none; padding: 0; cursor: pointer; accent-color: var(--ui-accent-ink); }
.cut-room:focus { outline: none; }
.cut-room:focus-visible { outline: 1px solid var(--studio-accent-border); outline-offset: -1px; }
.cut-room { color: var(--ui-ink); container: cut / inline-size; }
.transport { color: var(--ui-muted); }
.transport button:nth-child(2) { border-radius: 50%; color: var(--ui-canvas); background: var(--ui-ink); border: none; }
.transport button:nth-child(2) svg { fill: currentColor; }
.transport b { color: var(--ui-accent-ink); font-weight: 500; }
.trim-panel h3 { display: flex; align-items: center; gap: 8px; padding-bottom: 12px; border-bottom: 1px solid var(--ui-stroke); }
.trim-panel h3 svg { color: var(--ui-muted); flex: none; }
.trim-panel h3 span { white-space: nowrap; text-overflow: ellipsis; overflow: hidden; }
.trim-panel input[type=number] { height: 30px; padding: 6px 9px; border-radius: 6px; font: 12px ui-monospace, monospace; }
.trim-panel input[type=range]:not(.trim-handle) { appearance: none; background: linear-gradient(var(--ui-stroke),var(--ui-stroke)) center / 100% 3px no-repeat; }
.trim-panel input[type=range]:not(.trim-handle)::-webkit-slider-thumb { appearance: none; width: 11px; height: 11px; background: var(--ui-ink); border-radius: 50%; }
.trim-panel .line { gap: 3px; }
.trim-panel .line output { font-size: 11px; }
.trim-panel .line button { flex: 1; }
.trim-panel .line button[aria-pressed=true] { color: var(--ui-accent-ink); }
.timeline { padding: 8px 14px 12px; border-top: 1px solid var(--ui-stroke); max-height: 48%; overflow: auto; }
.timeline-tools, .toolset, .timeline .line { display: flex; align-items: center; gap: 4px; }
.timeline-tools { justify-content: space-between; flex-wrap: wrap; margin-bottom: 6px; }
.toolset { color: var(--ui-ink); }
.toolset i { height: 14px; border-left: 1px solid var(--ui-stroke); margin: 0 4px; }
.toolset button[aria-pressed=true] { color: var(--ui-accent-ink); background: var(--app-accent-soft); }
.toolset .zoom { width: 30px; font: 11px ui-monospace, monospace; }
.timeline .line { justify-content: flex-end; flex: 1; min-height: 32px; gap: 12px; }
.timeline .line > [data-variant=default] { border-radius: 7px; white-space: nowrap; flex: none; }
.failed { color: var(--app-danger); overflow-wrap: anywhere; }
.exporting { flex: 1; flex-wrap: wrap; }
.exporting progress { flex: 1; accent-color: var(--ui-accent-ink); }
.timeline-grid { display: grid; grid-template-columns: 52px minmax(0, 1fr); }
.labels { padding-top: 27px; display: flex; flex-direction: column; gap: 5px; font: 10px ui-monospace, monospace; }
.labels span { display: flex; align-items: center; gap: 7px; height: 66px; }
.labels span + span { height: 28px; }
.track-scroll { overflow-x: auto; scrollbar-width: thin; scrollbar-color: var(--ui-stroke) transparent; }
.tracks { position: relative; user-select: none; }
.ruler { position: relative; font: 10px ui-monospace, monospace; height: 27px; overflow: hidden; cursor: crosshair; touch-action: none;
  background: repeating-linear-gradient(to right,var(--studio-tick) 0 1px, transparent 1px calc(var(--interval) / 10)) left bottom 3px / 100% 4px no-repeat; }
.ruler span { position: absolute; top: 0; height: 24px; padding-left: 4px; }
.ruler span::after { content: ''; position: absolute; left: 0; bottom: 0; width: 1px; height: 9px; background: var(--ui-muted); }
.ruler:focus-within { outline: 1px solid var(--ui-accent-ink); outline-offset: -1px; }
.clips { display: flex; height: 66px; position: relative; background: var(--ui-canvas); border-radius: 6px; }
.segment { display: block; flex: none; position: relative; min-width: 0; border: 0; padding: 0; color: var(--ui-ink); background: var(--ui-stroke); overflow: hidden; cursor: grab; border-radius: 6px; }
.segment::after { content: ''; position: absolute; inset: 0; border-radius: inherit; border: 1px solid var(--ui-canvas); }
.segment[aria-pressed=true]::after { border: 2px solid var(--ui-accent-ink); }
.segment[aria-pressed=true] { background: var(--studio-track); }
.segment:hover::after, .segment.dropping::after { border-color: var(--ui-ink); }
.segment.dropping::after { border-style: dashed; border-width: 2px; }
.segment:active { cursor: grabbing; }
.segment > * { pointer-events: none; }
.strip { position: absolute; inset: 21px 0 0; overflow: hidden; background: var(--ui-field-hover); }
.strip img { position: absolute; top: 0; max-width: none; height: 100%; object-fit: cover; }
.clip-name { position: absolute; top: 0; left: 0; height: 21px; display: flex; gap: 7px; padding: 1px 12px 0; width: max-content; max-width: 100%; min-width: 0; white-space: nowrap; align-items: center; font-size: 11px; }
.clip-name span { overflow: hidden; text-overflow: ellipsis; }
.clip-name b, .clip-name small { font: 10px ui-monospace, monospace; opacity: .8; }
.needle { position: absolute; top: 7px; bottom: 0; pointer-events: none; width: 1px; background: var(--ui-accent-ink); z-index: 4; transform: translateX(-.5px); box-shadow: 0 0 2px #1119; }
.needle::before { content: ''; position: absolute; top: -6px; left: -5px; width: 11px; height: 14px; background: var(--ui-accent-ink); clip-path: polygon(0 0,100% 0,100% 64%,50% 100%,0 64%); border-radius: 2px; }
.edge { position: absolute; inset-block: 0; width: 9px; background: var(--ui-accent-ink); cursor: ew-resize; touch-action: none; border-radius: 6px 0 0 6px; z-index: 2; }
.edge.end { transform: translateX(-100%); border-radius: 0 6px 6px 0; }
.edge:hover { background: color-mix(in srgb, var(--ui-accent-ink) 65%, white); }
.edge::before { content: ''; position: absolute; inset: 39% 4px; background: var(--ui-canvas); }
.edge output { position: absolute; top: -25px; padding: 2px 5px; color: var(--ui-canvas); background: var(--ui-accent-ink); border-radius: 4px; }
.edge.end output { right: 0; }
.trim-preview { position: absolute; inset-block: 0; border-block: 2px solid var(--ui-accent-ink); background: color-mix(in srgb, var(--ui-accent-ink) 26%, transparent); z-index: 1; }
.sound { margin-top: 5px; border-radius: 5px; height: 28px; background: var(--studio-track); color: var(--ui-accent-ink); padding: 0 10px; cursor: crosshair; white-space: nowrap; overflow: hidden; touch-action: none; }
.empty { margin: auto; text-align: center; }
@container cut (max-width: 660px) {
  .cut-body { grid-template-columns: minmax(0, 1fr) 206px; }
  .trim-panel { padding: 10px; }
  .timeline { padding: 6px 8px 10px; }
  .timeline-grid { grid-template-columns: 36px minmax(0, 1fr); }
  .labels span { gap: 3px; }
  .format { display: none; }
  .transport { gap: 0; flex-wrap: wrap; }
  .transport output { font-size: 10px; padding-left: 5px; }
}
@container cut (max-width: 480px) {
  .cut-body { display: block; overflow: auto; }
  .screen { height: 260px; }
  .trim-panel { overflow: visible; }
}

</style>
