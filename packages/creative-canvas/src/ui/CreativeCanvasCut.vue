<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import { useI18n } from 'vue-i18n'
import { ChevronDown, Copy, Download, Film, Image as ImageIcon, Music2, Pause, PencilLine, Play, Plus, Redo2, RotateCcw, SkipBack, SkipForward, Sparkles, Undo2, Upload, Volume2, VolumeX } from '@lucide/vue'
import { MAX_CLIP_SCALE, type CanvasNode, type SequenceMix, type ShotCut } from '../document'
import { DEFAULT_MIX, MIN_CUT } from '../storyboard'
import type { StoryboardItem } from '../storyboard'
import { buildTimeline, clipRange, DEFAULT_STILL_SECONDS, MAX_STILL_SECONDS, playableMedia, trackCount, trackKey, trackTarget } from '../timeline'
import type { Placement, TimelineClip as Clip, TrackTarget } from '../timeline'
import { exportRoughCut } from '../rough-cut-export'
import { useCanvasHost } from '../host-ui'
import { vPoster } from './shot-poster'
import type { AskCanvasAI } from '../storyboard-ai'
import CutMonitor from './CutMonitor.vue'
import CutTimeline from './CutTimeline.vue'
import CutAiPanel from './CutAiPanel.vue'
import { formatTime as fmt, useCutPlayback } from './use-cut-playback'
import { useClipDurations } from './use-clip-durations'

const props = defineProps<{
  sequence: CanvasNode
  sequences: CanvasNode[]
  boards: CanvasNode[]
  items: StoryboardItem[]
  selected?: StoryboardItem
  nodes: CanvasNode[]
  suspended: boolean
  busy: boolean
  askAI: AskCanvasAI
  languageModel?: string
  guide?: { brief: string; exported: boolean }
  canUndo: boolean
  canRedo: boolean
}>()
const emit = defineEmits<{
  sequence: [id: string]
  'new-sequence': []
  'copy-sequence': []
  rename: [title: string]
  history: [direction: 'undo' | 'redo']
  import: []
  add: [ids: string[], beforeEdgeId?: string, target?: TrackTarget]
  place: [id: string, target: TrackTarget]
  'apply-plan': [placements: Placement[]]
  'add-board': [boardId: string]
  remove: [edgeId: string]
  select: [id: string]
  trim: [id: string, cut: ShotCut]
  mix: [mix: SequenceMix]
  split: [id: string, time: number]
  move: [id: string, offset: number]
  exporting: [active: boolean]
  render: [blob: Blob]
}>()
const { locale } = useI18n()
const { ui: { UiButton, UiCollapsible, UiCollapsibleContent, UiCollapsibleTrigger, UiInput, UiNativeSelect }, services } = useCanvasHost()
const say = (zh: string, en: string) => locale.value.startsWith('zh') ? zh : en
const mix = computed(() => props.sequence.mix ?? DEFAULT_MIX)
const assets = computed(() => props.nodes.filter(playableMedia))
const sounds = computed(() => assets.value.filter(node => node.kind === 'audio'))
const music = computed(() => sounds.value.find(node => node.id === mix.value.musicId))
const soundtrack = computed(() => music.value?.src ? { src: music.value.src, volume: mix.value.volume } : undefined)
const room = ref<HTMLElement>()
const nameInput = ref<HTMLInputElement>()
const renaming = ref(false)
const tracks = ref<InstanceType<typeof CutTimeline>>()
const asset = ref<CanvasNode>()
const aiOpen = ref(false)
const durations = useClipDurations(() => {
  const sources = aiOpen.value ? assets.value : props.items.map(item => item.node)
  return sources.flatMap(node => node.kind !== 'image' && node.src ? [node.src] : [])
})
const error = ref('')
const progress = ref(0)
const exporting = ref(false)
const locked = computed(() => exporting.value || props.suspended || props.busy || aiOpen.value)
const download = ref('')
let controller: AbortController | undefined
const still = computed(() => props.selected?.node.kind === 'image')
const duration = computed(() => still.value ? MAX_STILL_SECONDS : durations.get(props.selected?.node.src ?? ''))
const bounds = computed(() => props.selected && clipRange(props.selected, durations))
const timeline = computed(() => buildTimeline(props.items, durations, mix.value))
const { position, playing, pause, seek, toggle: togglePlayback } = useCutPlayback(() => timeline.value.total)
const current = computed(() => timeline.value.clips.find(clip => clip.id === props.selected?.edge.id))
const sourceTime = computed(() => {
  const clip = current.value
  return clip ? clip.start + Math.max(0, Math.min(position.value - clip.offset, clip.length)) : 0
})
const insideClip = computed(() => current.value && position.value >= current.value.offset && position.value <= current.value.offset + current.value.length)
const canSplit = computed(() => !!current.value && sourceTime.value - current.value.start >= MIN_CUT - 1e-9 && current.value.end - sourceTime.value >= MIN_CUT - 1e-9)
const hasPicture = computed(() => timeline.value.clips.some(c => !c.audioOnly && !c.disabled && c.opacity))
const enabled = computed(() => !locked.value && hasPicture.value && !timeline.value.missing && (!mix.value.musicId || music.value))
const track = computed(() => JSON.stringify([timeline.value.clips, mix.value, music.value?.src]))
const expandedBrief = ref(false)
// The renderer keeps recording through gaps, including narration that outlasts
// the final shot. Check all visible layers before suggesting a trim.
const guideCheck = computed(() => {
  const { clips, total, missing } = timeline.value
  if (!props.guide || missing || !hasPicture.value || error.value || (mix.value.musicId && !music.value)) return
  const visuals = clips.filter(c => !c.audioOnly && !c.disabled && c.opacity).sort((a, b) => a.offset - b.offset)
  const threshold = .1 - 1e-9 // One tick on the playback clock, allowing fractional cut times.
  function gap (start: number, length: number, tail: boolean) {
    const fix = tail ? say('延长结尾画面或裁短音轨。', 'Extend the last shot or trim the audio.')
      : say('把后一段向前拖，或补入画面。', 'Drag the next shot earlier or insert a shot.')
    const hint = say(`从 ${fmt(start)} 起有 ${length.toFixed(1)} 秒黑场。`, `No picture for ${length.toFixed(1)}s at ${fmt(start)}. `) + fix
    return { hint, action: say('定位黑场', 'Locate gap'), time: start + length / 2, listen: false }
  }
  let end = 0
  for (const clip of visuals) {
    if (clip.offset - end >= threshold) return gap(end, clip.offset - end, false)
    end = Math.max(end, clip.offset + clip.length)
  }
  if (total - end >= threshold) return gap(end, total - end, true)
  // A narration clip is trimmed to the planned film length before its true
  // duration is known. Let the creator listen for an unfinished sentence.
  for (const clip of clips) {
    if (!clip.audioOnly || clip.muted || !clip.volume || clip.offset || clip.start || total - clip.end > .1) continue
    const omitted = (durations.get(clip.src) ?? 0) - clip.end
    if (omitted < threshold) continue
    const lane = trackKey(true, clip.track)
    const hint = say(`${lane} 末尾有 ${omitted.toFixed(1)} 秒未剪入。听听最后一句是否完整。`,
      `The last ${omitted.toFixed(1)}s of ${lane} are trimmed. Listen for a cut-off line.`)
    return { hint, action: say('试听片尾', 'Play ending'), time: Math.max(0, clip.end - 3), listen: true }
  }
})
const guideHint = computed(() => {
  if (exporting.value) return say('合成耗时约等于片长，请保持剪辑页打开。', 'Keep this edit open. Rendering takes about as long as playback.')
  if (download.value) return say('点击「下载成片」将 WebM 保存到本机。', 'Choose Download to save the WebM file to your device.')
  if (error.value) return say('请查看时间线上的错误提示，修正后重试。', 'Check the error on the timeline, then fix the issue and retry.')
  if (timeline.value.missing) return say('等素材加载完成后试看。无法加载的片段可以替换或跳过。', 'Wait for clips to load, then replace or skip any unavailable media.')
  if (!hasPicture.value) return say('先在画面轨添加素材，确认轨道可见。', 'Add an image or video to a visible video track.')
  if (mix.value.musicId && !music.value) return say('在「成片设置」里换一首配乐，或选择「无配乐」。', 'Choose another track or None under Output.')
  if (guideCheck.value) return guideCheck.value.hint
  if (props.guide?.exported) return say('画布里已有成片。修改后请重新导出。', 'A previous export is on the canvas. Export again after changes.')
  if (position.value >= timeline.value.total) return say('检查画幅和声音，满意后点「导出视频」。', 'Check framing and sound, then choose Export video.')
  return say('播放核对节奏，可用「AI 剪辑」微调后导出。', 'Check the pacing, fine-tune with AI edit, then export.')
})
function inspectCut () {
  const check = guideCheck.value
  if (!check || locked.value) return
  seek(check.time)
  if (check.listen) toggle()
  void nextTick(() => tracks.value?.follow())
  focusRoom()
}
const starts = computed(() => [...new Set([0, ...timeline.value.clips.map(c => c.offset)])].sort((a, b) => a - b))
const transformFields = computed(() => ({
  scale: say('画面缩放', 'Scale'), opacity: say('不透明度', 'Opacity'), x: say('水平位置', 'Horizontal'), y: say('垂直位置', 'Vertical'),
}))
// A slider previews continuously but creates only one history entry on release.
type Slider = keyof typeof transformFields.value | 'volume'
const draft = ref<{ id: string; field: Slider; value: number }>()
const displayed = computed(() => {
  const clip = current.value
  const change = draft.value
  return change && clip && change.id === clip.id ? { ...clip, [change.field]: change.value } : clip
})
const previewClips = computed(() => {
  const active = displayed.value
  return !draft.value || !active ? timeline.value.clips : timeline.value.clips.map(clip => clip.id === active.id ? active : clip)
})
function slide (field: Slider, event: Event) {
  const clip = current.value
  if (!clip) return
  const value = (event.target as HTMLInputElement).valueAsNumber
  if (event.type === 'input') {
    if (field !== 'volume' && !insideClip.value) seek(clip.offset)
    draft.value = { id: clip.id, field, value }
  } else {
    draft.value = undefined
    if (clip[field] !== value) updateCut({ [field]: value })
  }
}
const rounded = (s: number) => Math.round(s * 1000) / 1000
const thumbnail = (src?: string) => src?.replace(/^(studio-img:.*)\/full$/, '$1/thumb')

function startRename () {
  renaming.value = true
  void nextTick(() => nameInput.value?.select())
}
function commitRename () {
  const title = nameInput.value?.value.trim()
  if (renaming.value && title && title !== props.sequence.title) emit('rename', title)
  renaming.value = false
}
function addBoard (event: Event) {
  const select = event.target as HTMLSelectElement
  if (select.value) emit('add-board', select.value)
  select.value = ''
}
function focusRoom () { room.value?.focus({ preventScroll: true }) }
onMounted(focusRoom)

function toggle () {
  if (locked.value) return
  error.value = ''
  togglePlayback()
}
function cue (source: number) {
  void nextTick(() => {
    const clip = current.value
    if (clip) seek(clip.offset + Math.max(0, Math.min(source - clip.start, clip.length)))
  })
}
function skip (direction: number) {
  const next = direction > 0 ? starts.value.find(s => s > position.value) : starts.value.filter(s => s < position.value).at(-1)
  if (next !== undefined) seek(next)
  void nextTick(() => tracks.value?.follow())
  focusRoom()
}
function pick (clip: Clip, time: number) {
  pause()
  emit('select', clip.id)
  void nextTick(() => seek(time))
  focusRoom()
}
function dragStart (event: DragEvent, node: CanvasNode) {
  if (!event.dataTransfer || locked.value) return
  pause()
  asset.value = node
  event.dataTransfer.effectAllowed = 'copy'
  event.dataTransfer.setData('text/plain', node.id)
}
function addDrop (id: string, target: TrackTarget) {
  emit('add', [id], target.beforeEdgeId, target)
  asset.value = undefined
  focusRoom()
}
function reposition (event: Event, field: 'track' | 'offset') {
  const clip = current.value
  const input = event.target as HTMLInputElement | HTMLSelectElement
  if (!clip) return
  const value = Number(input.value)
  if (input.value && Number.isFinite(value)) {
    const lane = field === 'track' ? value : clip.track
    const offset = field === 'offset' ? value : clip.offset
    emit('place', clip.id, trackTarget(timeline.value.clips, clip.audioOnly, lane, offset, clip.id))
  }
  void nextTick(() => {
    if (current.value) input.value = String(rounded(current.value[field]))
  })
}
function applyPlan (placements: Placement[]) {
  emit('apply-plan', placements)
  aiOpen.value = false
  void nextTick(() => {
    seek(0)
    tracks.value?.zoomBy(0)
    focusRoom()
  })
}
function split () {
  if (!canSplit.value || !current.value) return
  pause()
  emit('split', current.value.id, sourceTime.value)
}
function onKey (event: KeyboardEvent) {
  if (event.isComposing || locked.value || event.metaKey || event.ctrlKey || event.altKey ||
    (event.target as HTMLElement).closest('input, textarea, select, a, [role=dialog]')) return
  if ((event.target as HTMLElement).closest('button') && !['Minus', 'Equal', 'Digit0'].includes(event.code)) return
  if (event.repeat && !['ArrowLeft', 'ArrowRight'].includes(event.code)) {
    if (event.code === 'Space') event.preventDefault()
    return
  }
  if (event.code === 'Escape') {
    if (!tracks.value?.cancelResize()) return
  } else if (event.code === 'Digit0') tracks.value?.zoomBy(0)
  else if (event.code === 'Equal' || event.code === 'Minus') tracks.value?.zoomBy(event.code === 'Equal' ? 2 : .5)
  else if (event.code === 'KeyS') split()
  else if ((event.code === 'Delete' || event.code === 'Backspace') && props.selected) emit('remove', props.selected.edge.id)
  else if (event.code === 'Space') toggle()
  else if (event.code === 'ArrowLeft' || event.code === 'ArrowRight') {
    seek(rounded(position.value + (event.code === 'ArrowLeft' ? -.1 : .1)))
    void nextTick(() => tracks.value?.follow())
  } else if (event.code === 'KeyI' && insideClip.value) trim('start', sourceTime.value)
  else if (event.code === 'KeyO' && insideClip.value) trim('end', sourceTime.value)
  else return
  event.preventDefault()
}
function updateCut (changes: ShotCut) {
  if (!props.selected) return
  pause()
  emit('trim', props.selected.edge.id, { ...props.selected.edge.cut, ...changes })
}
function setStillDuration (event: Event) {
  const field = event.target as HTMLInputElement
  if (Number.isFinite(field.valueAsNumber)) {
    updateCut({ start: undefined, end: Math.max(MIN_CUT, Math.min(field.valueAsNumber, MAX_STILL_SECONDS)) })
    cue(0)
  }
  void nextTick(() => { if (bounds.value) field.value = String(rounded(bounds.value.length)) })
}
function trim (key: 'start' | 'end', time: number) {
  const range = bounds.value
  if (!range || !duration.value || !Number.isFinite(time)) return
  const next = key === 'start' ? Math.max(0, Math.min(time, range.end - MIN_CUT))
    : Math.min(duration.value, Math.max(time, range.start + MIN_CUT))
  const pinned = key === 'start' && props.selected?.edge.cut?.offset !== undefined && current.value
  updateCut({ [key]: next, ...(pinned ? { offset: Math.max(0, pinned.offset + next - range.start) } : {}) })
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
      music: soundtrack.value,
      // The local studio-img protocol is display-only. Read each original just
      // before recording so it can be drawn onto an origin-clean canvas.
      loadStill: async clip => {
        if (!clip.src.startsWith('studio-img:') || !clip.assetId) return clip.src
        const image = await services.getImageLibraryData?.(clip.assetId)
        if (!image?.dataUrl) throw new Error(say(`找不到原图「${clip.title}」。`, `Missing image “${clip.title}”.`))
        return image.dataUrl
      },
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

watch(() => [props.sequence.id, current.value?.id, current.value?.offset] as const, ([sequence, id, offset], previous) => {
  if (!previous || sequence !== previous[0] || id !== previous[1] || offset !== previous[2]) seek(offset ?? 0)
}, { immediate: true })
watch(track, () => {
  draft.value = undefined
  seek(position.value)
  error.value = ''
  clearDownload()
  controller?.abort()
})
watch(() => props.suspended, value => { if (value) pause() })
onBeforeUnmount(() => { controller?.abort(); clearDownload() })
</script>

<template>
  <div ref="room" class="cut-room" tabindex="0" @keydown="onKey" :aria-label="say('剪辑，空格播放，方向键微调，I 和 O 设置入出点', 'Edit. Space to play, arrows to nudge, I and O to trim.')">
    <header class="cut-header" :inert="aiOpen">
      <div class="toolset" :inert="locked">
        <UiInput v-if="renaming" as-child><input ref="nameInput" class="cut-name" :value="sequence.title" maxlength="160"
          :aria-label="say('剪辑名称', 'Edit name')" @blur="commitRename" @keydown.enter="commitRename" @keydown.esc.stop="renaming = false"></UiInput>
        <UiNativeSelect v-else as-child><select class="cut-name" :value="sequence.id" :aria-label="say('切换剪辑', 'Switch timeline')" @change="emit('sequence', ($event.target as HTMLSelectElement).value)">
          <option v-for="node in sequences" :key="node.id" :value="node.id">{{ node.title }}</option>
        </select></UiNativeSelect>
        <UiButton variant="ghost" size="icon-xs" :aria-label="say('重命名剪辑', 'Rename timeline')" :title="say('重命名剪辑', 'Rename timeline')" @click="startRename"><PencilLine /></UiButton>
        <UiButton variant="ghost" size="icon-xs" :aria-label="say('新建剪辑', 'New timeline')" :title="say('新建剪辑', 'New timeline')" @click="emit('new-sequence')"><Plus /></UiButton>
        <UiButton variant="ghost" size="icon-xs" :aria-label="say('复制剪辑', 'Duplicate timeline')" :title="say('复制剪辑', 'Duplicate timeline')" @click="emit('copy-sequence')"><Copy /></UiButton>
        <i />
        <UiButton variant="ghost" size="icon-xs" :aria-label="say('撤销', 'Undo')" :disabled="!canUndo" @click="emit('history', 'undo')"><Undo2 /></UiButton>
        <UiButton variant="ghost" size="icon-xs" :aria-label="say('重做', 'Redo')" :disabled="!canRedo" @click="emit('history', 'redo')"><Redo2 /></UiButton>
        <i />
        <UiButton class="ai-edit" variant="secondary" size="sm" @click="pause(); aiOpen = true"><Sparkles />{{ say('AI 剪辑', 'AI edit') }}</UiButton>
      </div>
      <div v-if="exporting" class="exporting" role="status">
        <progress :value="progress" max="1" /> {{ say('正在合成', 'Rendering') }} {{ Math.floor(progress * 100) }}%
        <UiButton variant="secondary" size="xs" @click="controller?.abort()">{{ say('取消导出', 'Cancel') }}</UiButton>
      </div>
      <div v-else class="line">
        <span v-if="download" role="status">{{ say('成片已生成', 'Video ready') }}</span>
        <span v-else class="format">{{ mix.aspect }} · WebM</span>
        <UiButton v-if="download" as="a" variant="default" size="sm" :href="download" :download="sequence.title + '.webm'"><Download />{{ say('下载成片', 'Download') }}</UiButton>
        <UiButton v-else variant="default" size="sm" :disabled="!enabled" :title="say('合成视频并保存到画布和素材库', 'Render and save to canvas and library')" @click="render"><Download />{{ say('导出视频', 'Export video') }}</UiButton>
      </div>
    </header>
    <section v-if="guide" class="cut-guide" :inert="aiOpen" :aria-label="say('AI 剪辑建议', 'AI edit notes')">
      <Sparkles :size="15" />
      <div>
        <p role="status">{{ guideHint }}</p>
        <p v-if="!exporting && !download" class="guide-brief" :class="{ expanded: expandedBrief }"><strong>{{ say('剪辑建议', 'Edit notes') }}</strong>{{ guide.brief }}</p>
      </div>
      <template v-if="!exporting && !download">
        <UiButton v-if="guideCheck" variant="secondary" size="xs" :disabled="locked || (guideCheck.listen && playing)" @click="inspectCut">{{ guideCheck.action }}</UiButton>
        <UiButton variant="ghost" size="icon-xs" :aria-expanded="expandedBrief"
          :aria-label="expandedBrief ? say('收起剪辑建议', 'Collapse edit notes') : say('展开剪辑建议', 'Expand edit notes')"
          @click="expandedBrief = !expandedBrief"><ChevronDown /></UiButton>
      </template>
    </section>
    <section class="cut-body" :inert="locked">
      <aside class="cut-shelf">
        <div class="line">
          <h3>{{ say('画布素材', 'Canvas media') }}</h3>
          <UiButton variant="secondary" size="xs" @click="emit('import')"><Upload />{{ say('导入素材', 'Import') }}</UiButton>
        </div>
        <UiNativeSelect v-if="boards.length" as-child>
          <select :aria-label="say('从分镜添加', 'Add from storyboard')" @change="addBoard">
            <option value="" disabled selected>{{ say('从分镜添加可用镜头', 'Add ready shots from…') }}</option>
            <option v-for="board in boards" :key="board.id" :value="board.id">{{ board.title }}</option>
          </select>
        </UiNativeSelect>
        <p v-if="!assets.length">{{ say('可导入视频、图片或音频。画布上已有的素材也会出现在这里。', 'Import video, images or audio. Media from your canvas also appears here.') }}</p>
        <template v-else>
          <p>{{ say('拖到指定轨道，或点击追加到主画面轨或第一条音轨。', 'Drag to a track, or click to append to V1 or A1.') }}</p>
          <div class="asset-grid">
            <UiButton v-for="node in assets" :key="node.id" variant="custom" class="cut-asset" :data-node-id="node.id" :data-kind="node.kind"
              :title="node.title + say(' · 加到时间线', ' · Add to timeline')"
              draggable="true" @dragstart="dragStart($event, node)" @dragend="asset = undefined" @click="emit('add', [node.id]); focusRoom()">
              <span class="asset-thumb">
                <video v-if="node.kind === 'video' && node.src" v-poster="node.src" muted playsinline preload="metadata" />
                <img v-else-if="node.kind === 'image'" :src="thumbnail(node.src)" alt="" loading="lazy" draggable="false">
                <Music2 v-else :size="23" />
                <span class="asset-kind"><component :is="node.kind === 'video' ? Film : node.kind === 'image' ? ImageIcon : Music2" :size="12" /></span>
                <span class="asset-add"><Plus :size="14" /></span>
              </span>
              <span class="asset-title">{{ node.title }}</span>
            </UiButton>
          </div>
        </template>
      </aside>
      <div class="screen">
        <CutMonitor :clips="previewClips" :total="timeline.total" :position="position" :playing="playing" :aspect="mix.aspect"
          :music="soundtrack" @toggle="toggle" @error="pause(); error = $event" />
        <div class="transport">
          <UiButton variant="ghost" size="icon-sm" :disabled="position <= 0" :aria-label="say('上一段', 'Previous clip')" @click="skip(-1)"><SkipBack /></UiButton>
          <UiButton variant="secondary" size="icon" :disabled="!timeline.total" :aria-label="playing ? say('暂停', 'Pause') : say('连播', 'Play sequence')" @click="toggle"><Pause v-if="playing" /><Play v-else /></UiButton>
          <UiButton variant="ghost" size="icon-sm" :disabled="position >= (starts.at(-1) ?? 0)" :aria-label="say('下一段', 'Next clip')" @click="skip(1)"><SkipForward /></UiButton>
          <output><b>{{ fmt(position) }}</b> / {{ fmt(timeline.total) }}</output>
        </div>
      </div>
      <aside class="trim-panel">
        <template v-if="selected">
          <h3><ImageIcon v-if="still" :size="15" /><Music2 v-else-if="selected.node.kind === 'audio'" :size="15" /><Film v-else :size="15" /><span>{{ selected.node.title }}</span></h3>
          <p v-if="!selected.node.src">{{ say('素材暂不可用，请检查画布或跳过这段。', 'Media unavailable. Check the canvas or skip this clip.') }}</p>
          <p v-else-if="duration === undefined">{{ say('正在读取时长…', 'Reading duration…') }}</p>
          <p v-else-if="!duration">{{ say('无法读取此素材，请检查或跳过。', 'Cannot read this source. Check it or skip this clip.') }}</p>
          <p v-else-if="!bounds">{{ say('裁切范围超出当前素材，请重置。', 'Edit outside the source. Reset the trim.') }}</p>
          <label v-else-if="still">{{ say('图片时长 (s)', 'Image duration (s)') }}
            <UiInput as-child><input type="number" :min="MIN_CUT" :max="MAX_STILL_SECONDS" step="0.1" :value="rounded(bounds.length)" @change="setStillDuration"></UiInput>
          </label>
          <template v-else>
            <div class="line"><span>{{ say('源素材', 'Source') }}</span><output>{{ fmt(sourceTime) }} / {{ fmt(duration) }}</output></div>
            <UiInput as-child><input class="scrub" type="range" min="0" step="0.001" :max="duration" :value="sourceTime" :aria-label="say('源素材位置', 'Source position')" @input="cue(($event.target as HTMLInputElement).valueAsNumber)"></UiInput>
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
            <label v-if="displayed">{{ say('片段音量', 'Clip volume') }} · {{ Math.round(displayed.volume * 100) }}%
              <UiInput as-child><input type="range" min="0" max="1" step="0.01" :value="displayed.volume" @input="slide('volume', $event)" @change="slide('volume', $event)"></UiInput>
            </label>
            <UiButton variant="secondary" size="xs" :aria-pressed="!!selected.edge.cut?.muted" @click="updateCut({ muted: !selected.edge.cut?.muted })">
              <VolumeX v-if="selected.edge.cut?.muted" /><Volume2 v-else />{{ selected.edge.cut?.muted ? say('已静音', 'Muted') : say('原声', 'Original') }}
            </UiButton>
          </template>
          <div class="line">
            <UiButton variant="ghost" size="xs" :disabled="!selected.edge.cut?.start && (still ? bounds?.length === DEFAULT_STILL_SECONDS : !selected.edge.cut?.end)"
              @click="updateCut({ start: undefined, end: still ? DEFAULT_STILL_SECONDS : undefined }); cue(0)"><RotateCcw />{{ still ? say('重置时长', 'Reset length') : say('重置裁切', 'Reset trim') }}</UiButton>
            <UiButton :variant="selected.edge.cut?.skipped ? 'secondary' : 'ghost'" size="xs" @click="updateCut({ skipped: !selected.edge.cut?.skipped })">{{ selected.edge.cut?.skipped ? say('恢复片段', 'Include') : say('跳过片段', 'Skip') }}</UiButton>
          </div>
          <div v-if="current" class="trim-fields">
            <label>{{ say('所在轨道', 'Track') }}
              <UiNativeSelect as-child><select class="clip-lane" :value="current.track" @change="reposition($event, 'track')">
                <option v-for="n in trackCount(items, mix, current.audioOnly)" :key="n" :value="n - 1">{{ trackKey(current.audioOnly, n - 1) }}</option>
              </select></UiNativeSelect>
            </label>
            <label>{{ say('开始时间 (s)', 'Start (s)') }}
              <UiInput as-child><input class="clip-offset" type="number" min="0" step="0.1" :value="rounded(current.offset)" @change="reposition($event, 'offset')"></UiInput>
            </label>
          </div>
          <template v-if="displayed && !displayed.audioOnly">
            <div class="line">
              <UiButton class="inset-preset" variant="secondary" size="xs" @click="updateCut({ scale: .36, x: .96, y: .94 })">{{ say('画中画', 'Inset') }}</UiButton>
              <UiButton variant="secondary" size="xs" @click="updateCut({ scale: 1, x: .5, y: .5, opacity: 1 })">{{ say('全幅', 'Full frame') }}</UiButton>
            </div>
            <UiCollapsible class="transform-fields">
              <UiCollapsibleTrigger class="transform-trigger">{{ say('缩放、位置与透明度', 'Scale, position and opacity') }}</UiCollapsibleTrigger>
              <UiCollapsibleContent>
                <label v-for="(label, key) in transformFields" :key="key">
                  {{ label }} · {{ Math.round(displayed[key] * 100) }}%
                  <UiInput as-child><input type="range" :data-transform="key" :min="key === 'scale' ? 0.1 : 0" :max="key === 'scale' ? MAX_CLIP_SCALE : 1"
                    step="0.01" :value="displayed[key]" :disabled="(key === 'x' || key === 'y') && displayed.scale === 1"
                    @input="slide(key, $event)" @change="slide(key, $event)"></UiInput>
                </label>
              </UiCollapsibleContent>
            </UiCollapsible>
          </template>
          <hr>
        </template>
        <h3>{{ say('成片设置', 'Output') }}</h3>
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
    <CutTimeline ref="tracks" :items="items" :clips="timeline.clips" :total="timeline.total" :position="position" :playing="playing"
      :current="current" :selected-id="selected?.edge.id" :duration="duration" :can-split="canSplit" :mix="mix" :locked="locked" :asset="asset"
      @mix="emit('mix', $event)" @pause="pause" @seek="seek" @pick="pick" @trim="trim" @split="split" @remove="emit('remove', $event)"
      @move="(id, delta) => emit('move', id, delta)" @add="addDrop" @place="(id, target) => emit('place', id, target)">
      <div v-if="error || timeline.missing || (mix.musicId && !music) || (timeline.total && !hasPicture)" class="warning">
        <span v-if="error" class="failed" role="alert">{{ error }}</span>
        <span v-else-if="timeline.missing">{{ say(`还有 ${timeline.missing} 段未就绪，请检查或跳过后再导出。`, `${timeline.missing} clips unavailable. Check or skip them before export.`) }}</span>
        <span v-else-if="mix.musicId && !music">{{ say('配乐不可用，请更换或选择无配乐。', 'Music unavailable. Replace it or choose None.') }}</span>
        <span v-else>{{ say('请添加或显示至少一段画面，再导出视频。', 'Add or show a visual clip to export.') }}</span>
      </div>
      <div v-if="timeline.inactive.length" class="inactive">
        <UiButton v-for="item in timeline.inactive" :key="item.edge.id" variant="secondary" size="xs" :aria-pressed="selected?.edge.id === item.edge.id" @click="emit('select', item.edge.id)">
          {{ item.node.title }} · {{ item.edge.cut?.skipped ? say('已跳过', 'Skipped') : say('未就绪', 'Unavailable') }}
        </UiButton>
      </div>
    </CutTimeline>
    <CutAiPanel v-if="aiOpen" :aspect="mix.aspect" :music="soundtrack" :nodes="nodes" :items="items" :durations="durations" :ask-a-i="askAI"
      :language-model="languageModel" :initial-brief="guide?.brief" :busy="busy || exporting" @apply="applyPlan" @close="aiOpen = false; focusRoom()" />
  </div>
</template>

<style scoped>
.cut-room { position: relative; display: flex; flex: 1; flex-direction: column; min-width: 0; min-height: 0; background: var(--ui-canvas); color: var(--ui-ink); container: cut / inline-size; }
.cut-header { display: flex; justify-content: space-between; align-items: center; gap: 6px; flex-wrap: wrap; padding: 7px 14px; border-bottom: 1px solid var(--ui-stroke); }
.cut-header :deep(.cut-name) { width: clamp(100px, 16cqi, 205px); height: 30px; padding-left: 6px; font-weight: 550; background: transparent; }
.cut-header :deep(.cut-name:hover) { background: var(--ui-field); }
.cut-guide { display: flex; align-items: flex-start; gap: 9px; flex: none; max-height: 22%; padding: 7px 14px; font-size: 12px; background: var(--studio-selection); border-bottom: 1px solid var(--ui-stroke); }
.cut-guide > svg { flex: none; margin-top: 2px; color: var(--ui-accent-ink); }
.cut-guide > div { flex: 1; align-self: stretch; overflow: auto; overflow-wrap: anywhere; scrollbar-width: thin; }
.guide-brief { color: var(--ui-muted); white-space: pre-wrap; }
.guide-brief strong { margin-right: 6px; color: var(--ui-accent-ink); font-weight: 550; }
.guide-brief:not(.expanded) { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.cut-guide [aria-expanded=true] svg { transform: rotate(180deg); }
.cut-body { display: grid; grid-template-columns: clamp(220px, 22cqi, 315px) minmax(0, 1fr) clamp(236px, 22cqi, 300px); min-height: 0; flex: 1; }
.cut-shelf { display: flex; flex-direction: column; padding: 12px 14px; gap: 10px; min-height: 0; border-right: 1px solid var(--ui-stroke); overflow: auto; }
.cut-shelf :deep([data-native-select-trigger]) { width: 100%; font-size: 12px; height: 30px; }
.asset-grid { display: grid; gap: 12px 8px; grid-template-columns: repeat(auto-fill, minmax(88px, 1fr)); align-content: start; min-height: 84px; padding: 3px; margin: -3px; overflow-y: auto; scrollbar-width: thin; }
.cut-asset { min-width: 0; display: grid; gap: 5px; cursor: grab; color: var(--ui-ink); text-align: left; appearance: none; border: 0; padding: 0; background: transparent; font: inherit; }
.cut-asset:active { cursor: grabbing; }
.cut-asset > * { pointer-events: none; }
.asset-thumb { position: relative; display: grid; place-items: center; overflow: hidden; border-radius: 6px; aspect-ratio: 16 / 10; background: var(--ui-field); color: var(--ui-accent-ink); }
.asset-thumb :is(img, video) { position: absolute; width: 100%; height: 100%; object-fit: cover; }
.asset-title { overflow: hidden; white-space: nowrap; text-overflow: ellipsis; }
.asset-kind, .asset-add { position: absolute; display: grid; place-items: center; color: white; background: #171820b0; border-radius: 4px; }
.asset-kind { top: 4px; left: 4px; padding: 3px; }
.asset-add { right: 4px; bottom: 4px; padding: 2px; }
.cut-asset:is(:hover,:focus-visible) .asset-thumb { outline: 2px solid var(--ui-accent-ink); }
.cut-asset:is(:hover,:focus-visible) .asset-add { background: var(--ui-primary); color: var(--app-on-accent); }
.screen { display: flex; flex-direction: column; min-height: 0; min-width: 0; padding: 12px 12px 0; }
.transport, .line, .exporting { display: flex; gap: 8px; align-items: center; }
.transport { justify-content: center; padding: 10px 0; }
output { font: 12px ui-monospace, monospace; white-space: nowrap; }
.line { justify-content: space-between; }
.cut-header, .cut-shelf, .trim-panel, .timeline { background: var(--ui-surface); color: var(--ui-muted); font-size: 12px; }
.trim-panel { display: flex; flex-direction: column; gap: 10px; overflow-y: auto; border-left: 1px solid var(--ui-stroke); padding: 14px 16px; }
.cut-room h3 { flex: none; font-size: 14px; font-weight: 600; margin: 0; color: var(--ui-ink); overflow-wrap: anywhere; }
.cut-room p { margin: 0; line-height: 1.55; }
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
.toolset { display: flex; align-items: center; flex-wrap: wrap; gap: 4px; color: var(--ui-ink); }
.toolset i { height: 14px; border-left: 1px solid var(--ui-stroke); margin: 0 4px; }
.toolset .ai-edit { color: var(--ui-accent-ink); background: var(--app-accent-soft); }
.warning { margin-bottom: 6px; }
.transform-trigger { cursor: pointer; color: var(--ui-ink); }
.transform-fields label { margin-top: 10px; }
.inactive { display: flex; gap: 6px; padding: 2px; margin-bottom: 8px; overflow-x: auto; }
.inactive button[aria-pressed=true] { color: var(--ui-accent-ink); outline: 1px solid currentColor; }
.failed { color: var(--app-danger); overflow-wrap: anywhere; }
.exporting { flex: 1; max-width: 440px; flex-wrap: wrap; }
.exporting progress { flex: 1; accent-color: var(--ui-accent-ink); }
@container cut (max-width: 875px) {
  .cut-body { grid-template-columns: 182px minmax(0, 1fr) 210px; }
  .cut-shelf, .trim-panel { padding: 10px; }
  .asset-grid { grid-template-columns: repeat(2, minmax(0, 1fr)); }
  .cut-shelf .line { flex-wrap: wrap; gap: 4px; }
  .transport { gap: 0; flex-wrap: wrap; }
  .transport output { font-size: 10px; padding-left: 5px; }
}
@container cut (max-width: 685px) {
  .cut-body { grid-template-columns: minmax(0, 1fr) 195px; grid-template-rows: auto minmax(0, 1fr); }
  .cut-shelf { grid-column: 1 / -1; display: grid; grid-template-columns: minmax(0, 168px) minmax(0, 1fr); align-items: center; padding-block: 6px; border-bottom: 1px solid var(--ui-stroke); }
  .cut-guide + .cut-body { grid-template-rows: minmax(135px, 1fr) minmax(88px, max-content); overflow-y: auto; }
  .cut-guide + .cut-body .cut-shelf { grid-row: 2; border-top: 1px solid var(--ui-stroke); }
  .cut-shelf .asset-grid { grid-row: 1 / 3; grid-column: 2; display: flex; overflow-x: auto; min-height: 0; }
  .cut-shelf:has(.asset-grid) p { display: none; }
  .cut-asset { flex: 0 0 82px; }
  .format { display: none; }
  .cut-header, .cut-guide { padding-inline: 8px; gap: 6px; }
  .cut-header > .line { margin-left: auto; }
}
@container cut (max-width: 480px) {
  .toolset { gap: 2px; }
  .toolset i { display: none; }
  .cut-body { display: block; overflow: auto; }
  .cut-guide + .cut-body { display: flex; flex-direction: column; }
  .cut-guide + .cut-body > * { flex: none; }
  .cut-guide + .cut-body .screen { order: -1; height: clamp(175px, 64cqi, 255px); }
  .screen { height: 260px; }
  .trim-panel { overflow: visible; }
}

</style>
