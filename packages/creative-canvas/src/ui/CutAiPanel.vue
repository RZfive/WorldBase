<script setup lang="ts">
import { computed, onBeforeUnmount, onDeactivated, ref, shallowRef, watch } from 'vue'
import { useI18n } from 'vue-i18n'
import { Check, Film, Image as ImageIcon, Music2, Pause, Play, RefreshCw } from '@lucide/vue'
import CutMonitor from './CutMonitor.vue'
import { useCanvasAssistant, useCanvasAssistantTask } from './use-canvas-assistant'
import { formatTime, useCutPlayback } from './use-cut-playback'
import { useCanvasHost } from '../host-ui'
import type { CanvasNode, SequenceMix } from '../document'
import type { StoryboardItem } from '../storyboard'
import type { AskCanvasAI } from '../storyboard-ai'
import { buildTimeline, playableMedia, trackKey } from '../timeline'
import type { Placement } from '../timeline'
import { cutContext, planCut } from '../cut-ai'
import type { CutPlan, PlannedClip } from '../cut-ai'

const props = defineProps<{
  modelValue: string
  mainPlaying: boolean
  aspect: SequenceMix['aspect']
  music?: { src: string; volume: number }
  nodes: CanvasNode[]
  items: StoryboardItem[]
  durations: ReadonlyMap<string, number>
  askAI: AskCanvasAI
  languageModel?: string
  busy: boolean
}>()
const emit = defineEmits<{
  'update:modelValue': [text: string]
  'preview-play': []
  close: []
  apply: [placements: Placement[]]
}>()
const { ui: { UiButton, UiInput } } = useCanvasHost()
const { locale } = useI18n()
const zh = computed(() => locale.value.startsWith('zh'))
const say = (cn: string, en: string) => zh.value ? cn : en
const brief = computed({ get: () => props.modelValue, set: text => emit('update:modelValue', text) })
const pending = ref(false)
const error = ref('')
const preview = shallowRef<CutPlan>()
const feedback = ref('')
const editing = ref(false)
const revising = computed(() => !!preview.value && !editing.value)
const prompt = computed({
  get: () => revising.value ? feedback.value : brief.value,
  set: text => {
    if (revising.value) feedback.value = text
    else brief.value = text
  },
})
type CutRequest = { prompt: string; originalRequest?: string; previous?: CutPlan }
const lastRequest = shallowRef<CutRequest>()
let previewBrief = ''
// Preview the same resolved placements used by the real monitor, without
// touching the project, history or original selection.
function previewItems (plan?: CutPlan): StoryboardItem[] {
  return (plan?.clips ?? []).map(({ node, cut }, index) => ({
    node, edge: { id: String(index), from: node.id, to: 'preview', role: 'sequence', cut },
    references: [], motionReferences: [], videoReferences: [],
  }))
}
const proposed = computed(() => buildTimeline(previewItems(preview.value), props.durations))
const { position, playing, pause, toggle, seek } = useCutPlayback(() => proposed.value.total)
const context = computed(() => cutContext(props.nodes, props.items, props.durations))
const loading = computed(() => props.nodes.filter(node => playableMedia(node) && node.kind !== 'image' && !props.durations.has(node.src!)).length)
const pictures = computed(() => context.value.assets.filter(asset => asset.kind !== 'audio').length)
const locked = computed(() => props.busy || pending.value)
const ready = computed(() => !locked.value && !loading.value && !!pictures.value)
const canPlan = computed(() => ready.value && !!prompt.value.trim())
const canRetry = computed(() => ready.value && !!lastRequest.value &&
  (!prompt.value.trim() || prompt.value.trim() === lastRequest.value.prompt))
const scope = () => say('AI 剪辑', 'AI edit')
const { target, focus, record } = useCanvasAssistantTask({
  mode: 'cut',
  title: scope,
  prompt,
  placeholder: () => revising.value ? say('继续调整这版剪辑，例如把开头缩短一秒…', 'Revise the edit, e.g. shorten the opening by a second…')
    : say('描述剪辑要求，例如保留开头，加快中段节奏…', 'Describe your edit, e.g. keep the opening and tighten the middle…'),
  sendLabel: () => pending.value ? say('正在编排…', 'Planning…') : revising.value ? say('调整剪辑', 'Revise edit') : say('生成剪辑方案', 'Preview edit'),
  maxLength: 4000,
  disabled: () => locked.value,
  canSend: () => canPlan.value,
  pending: () => pending.value,
  submit: plan,
  close,
})
// The original timeline stays editable beside the proposed cut. Only one
// player can run at a time, and a hidden preview must not keep playing audio.
watch(playing, active => { if (active) emit('preview-play') })
watch([() => props.mainPlaying, useCanvasAssistant().collapsed], ([main, hidden]) => {
  if (main || hidden) pause()
})
const suggestions = computed(() => {
  const list = [
    [say('15 秒预告', '15s trailer'), say('剪成一支约 15 秒的预告片。开头用最有吸引力的画面，中段加快节奏，结尾多停留一秒。', 'Make a 15-second trailer. Open with the strongest shot, speed up in the middle and hold the last shot an extra second.')],
  ]
  if (context.value.current.length) list.push([say('收紧节奏', 'Tighten pacing'), say('保持当前片段的顺序，缩短每段约四分之一，去掉空隙并对齐声音。', 'Keep the current order, shorten each clip by about a quarter, close gaps and realign audio.')])
  if (pictures.value > 1) list.push([say('画中画', 'Picture-in-picture'), say('在主画面右下角叠加第二个画面，缩放到 30%，静音。保留主画面的声音。', 'Overlay a second visual in the lower right at 30% scale. Mute the overlay and keep the main audio.')])
  if (context.value.assets.some(asset => asset.kind === 'audio')) list.push([say('添加音轨', 'Add audio'), say('从第一帧开始铺一条独立音轨，音量 30%，在画面结束时切断。', 'Add an audio track from the first frame at 30% volume. Trim it to the picture.')])
  return list
})

const time = (n: number) => Math.round(n * 1000) / 1000 + 's'
const pct = (n: number) => Math.round(n * 100) + '%'
function settings ({ node, cut }: PlannedClip) {
  const details: string[] = []
  if (node.kind !== 'image') {
    if (cut.muted || cut.volume === 0) details.push(say('静音', 'Muted'))
    else if (cut.volume !== undefined && cut.volume !== 1) details.push(say('音量 ', 'Volume ') + pct(cut.volume))
  }
  if (node.kind !== 'audio') {
    if (cut.scale && cut.scale !== 1) details.push(say('缩放 ', 'Scale ') + pct(cut.scale), say('位置 ', 'Position ') + pct(cut.x ?? .5) + ', ' + pct(cut.y ?? .5))
    if (cut.opacity !== undefined && cut.opacity !== 1) details.push(say('不透明度 ', 'Opacity ') + pct(cut.opacity))
  }
  return details.join(' · ')
}

let serial = 0
function cancel () {
  serial++
  pending.value = false
  pause()
}
function reset () {
  cancel()
  seek(0)
  preview.value = undefined
  lastRequest.value = undefined
  editing.value = false
  feedback.value = ''
  error.value = ''
}
function edit (value?: string) {
  if (locked.value) return
  pause()
  if (value !== undefined) brief.value = value
  else editing.value = !editing.value
  error.value = ''
  focus()
}
function close () {
  reset()
  emit('close')
}
function plan () {
  if (!canPlan.value) return
  return generate({ prompt: prompt.value.trim(), ...(revising.value && { previous: preview.value, originalRequest: previewBrief }) })
}
function retry () {
  if (canRetry.value && lastRequest.value) return generate(lastRequest.value)
}
async function generate (attempt: CutRequest) {
  const request = ++serial
  pause()
  lastRequest.value = attempt
  pending.value = true
  error.value = ''
  const { prompt: text, previous, originalRequest } = attempt
  try {
    // Resolve clip aliases again. The preview itself contains local media URLs.
    const source = previous ? cutContext(props.nodes, previewItems(previous), props.durations) : context.value
    const result = await planCut(props.askAI, text, source, zh.value, originalRequest)
    if (request !== serial) return
    seek(0)
    preview.value = result
    previewBrief = originalRequest ?? text
    feedback.value = ''
    editing.value = false
    const length = time(result.total)
    record(text, say(`已编排 ${result.clips.length} 个片段，共 ${length}。`, `Preview ready with ${result.clips.length} clips over ${length}.`), scope())
  } catch (reason) {
    if (request !== serial) return
    error.value = reason instanceof Error ? reason.message : String(reason)
    record(text, '', scope(), error.value)
  } finally {
    if (request === serial) pending.value = false
  }
}
function apply () {
  if (!preview.value || props.busy) return
  const { clips, total } = preview.value
  record(say('应用剪辑方案', 'Apply edit'), say(`时间线已更新，共 ${clips.length} 段，时长 ${time(total)}。`, `Updated the timeline with ${clips.length} clips over ${time(total)}.`), scope())
  reset()
  emit('apply', clips)
}

// A model response is meaningful only for the exact assets and timeline it used.
// Polling may replace otherwise identical library objects. Compare the data
// and real media bindings, not the identity of Vue's computed context.
const signature = computed(() => {
  const { assets, current, sources } = context.value
  return JSON.stringify([assets, current, [...sources.values()].map(({ node }) => [node.id, node.src]),
    props.items.map(({ edge }) => [edge.id, edge.cut]), props.aspect, props.music])
})
watch(signature, () => {
  if (!pending.value && !preview.value && !lastRequest.value) return
  reset()
  error.value = say('素材或剪辑已改变，请重新生成方案。', 'The edit context changed. Generate a new preview.')
})
watch([() => props.languageModel, () => props.busy, zh], () => {
  if (!pending.value) return
  cancel()
  error.value = say('创作设置已变化，请重试。', 'The setup changed. Try again.')
})
onDeactivated(cancel)
onBeforeUnmount(reset)
</script>

<template>
  <Teleport v-if="target" :to="target">
    <section class="cut-ai-panel" :aria-busy="pending">
      <template v-if="!revising">
        <div class="request">
          <div class="suggestions">
            <UiButton v-for="[label, text] in suggestions" :key="label" variant="secondary" size="xs" :disabled="locked" @click="edit(text)">{{ label }}</UiButton>
          </div>
          <p v-if="loading" role="status">{{ say('正在读取 ' + loading + ' 份素材的时长…', 'Reading durations for ' + loading + ' sources…') }}</p>
          <p v-else-if="!pictures">{{ say('请先添加图片或等待视频加载完成。', 'Add an image or wait for a video to load.') }}</p>
          <p v-else>{{ say(context.assets.length + ' 份可用素材', context.assets.length + ' assets') }} · {{ say('当前 ' + items.length + ' 段', items.length + ' clips') }} · {{ say('只发送文字与剪辑参数，模型可能收费。', 'Text and edit settings only. Model fees may apply.') }}</p>
        </div>
      </template>
      <template v-if="preview">
        <div class="review-body">
          <div class="review-player">
            <CutMonitor :clips="proposed.clips" :total="proposed.total" :position="position" :playing="playing"
              :aspect="aspect" :music="music" @toggle="toggle" @error="pause(); error = $event" />
            <div class="review-transport">
              <UiButton class="review-play" variant="ghost" size="icon-sm" :aria-label="playing ? say('暂停', 'Pause') : say('试看方案', 'Play proposal')" @click="toggle">
                <Pause v-if="playing" /><Play v-else />
              </UiButton>
              <UiInput as-child><input type="range" min="0" :max="proposed.total" step="0.001" :value="position" :aria-label="say('试看位置', 'Preview position')" @input="seek(($event.target as HTMLInputElement).valueAsNumber)"></UiInput>
              <output>{{ formatTime(position) }} / {{ formatTime(preview.total) }}</output>
            </div>
          </div>
          <ol class="cut-ai-preview" tabindex="0" :aria-label="say('拟采用的片段', 'Proposed clips')">
            <li v-for="(clip, index) in preview.clips" :key="index">
              <b :class="{ audio: clip.node.kind === 'audio' }">
                <Music2 v-if="clip.node.kind === 'audio'" :size="14" /><Film v-else-if="clip.node.kind === 'video'" :size="14" /><ImageIcon v-else :size="14" />
                {{ trackKey(clip.node.kind === 'audio', clip.cut.track) }}
              </b>
              <div>
                <strong>{{ clip.node.title }}</strong>
                <p>{{ say('时间线', 'Timeline') }} {{ time(clip.cut.offset) }} – {{ time(clip.cut.offset + (clip.cut.end - clip.cut.start)) }}
                  · {{ say('素材', 'Source') }} {{ time(clip.cut.start) }} – {{ time(clip.cut.end) }}</p>
                <p v-if="settings(clip)">{{ settings(clip) }}</p>
              </div>
              <span>{{ time(clip.cut.end - clip.cut.start) }}</span>
            </li>
          </ol>
        </div>
        <p v-if="items.length" class="notice">{{ say('应用后会替换全部片段，保留原素材、画幅和配乐。', 'Replaces all clips. Keeps source media, aspect ratio and music.') }}</p>
      </template>
      <p v-if="error" role="alert">{{ error }}</p>
      <footer v-if="preview || (error && lastRequest)">
        <UiButton v-if="preview" variant="ghost" size="xs" :disabled="locked" @click="edit()">{{ editing ? say('继续调整', 'Revise edit') : say('修改原要求', 'Edit request') }}</UiButton>
        <UiButton v-if="lastRequest && (!editing || error)" variant="ghost" size="xs" class="cut-ai-retry" :disabled="!canRetry" @click="retry"><RefreshCw />{{ say('重试', 'Retry') }}</UiButton>
        <UiButton v-if="preview" variant="default" size="xs" class="cut-ai-apply" :disabled="busy" @click="apply"><Check />{{ items.length ? say('替换时间线', 'Replace timeline') : say('应用方案', 'Apply edit') }}</UiButton>
      </footer>
    </section>
  </Teleport>
</template>

<style scoped>
.cut-ai-panel { display: grid; grid-template-columns: minmax(0,1fr); gap: 6px; padding: 6px 12px; font-size: 13px; }
footer, .suggestions, b { display: flex; gap: 8px; align-items: center; }
p, ol { margin: 0; }
footer > :last-child { margin-left: auto; }
p { font-size: 12px; line-height: 1.5; color: var(--ui-muted); }
.request { display: grid; gap: 8px; }
.suggestions, footer { flex-wrap: wrap; gap: 6px; }
p[role=alert] { color: var(--app-danger); overflow-wrap: anywhere; }
.cut-ai-preview { list-style: none; overflow-y: auto; max-height: 104px; padding: 0; font-variant-numeric: tabular-nums; }
.cut-ai-preview li { display: grid; grid-template-columns: auto minmax(0,1fr) auto; align-items: start; gap: 8px; padding-block: 6px; }
li + li { border-top: 1px solid var(--ui-stroke); }
b { padding: 4px 7px; gap: 5px; border-radius: 5px; font: 12px var(--studio-mono); background: var(--app-accent-soft); color: var(--ui-accent-ink); }
b.audio { background: var(--ui-field); color: var(--ui-ink); }
strong { font-weight: 550; overflow-wrap: anywhere; }
.review-body { display: grid; gap: 6px; grid-template-columns: minmax(0,1fr); }
.review-player { display: flex; flex-direction: column; height: clamp(138px, 21vh, 174px); }
.review-transport { display: flex; gap: 8px; align-items: center; padding: 6px 0; }
.review-transport input[type=range] { flex: 1; min-width: 0; height: 18px; background: transparent; border: 0; padding: 0; cursor: pointer; accent-color: var(--ui-accent-ink); }
.review-transport output { font: 12px ui-monospace, monospace; }
</style>
