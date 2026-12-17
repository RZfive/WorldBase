<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, onDeactivated, onMounted, ref, shallowRef, watch } from 'vue'
import { useI18n } from 'vue-i18n'
import { Check, Film, Image as ImageIcon, LoaderCircle, Music2, Pause, Play, RefreshCw, Sparkles, X } from '@lucide/vue'
import CutMonitor from './CutMonitor.vue'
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
  aspect: SequenceMix['aspect']
  music?: { src: string; volume: number }
  nodes: CanvasNode[]
  items: StoryboardItem[]
  durations: ReadonlyMap<string, number>
  askAI: AskCanvasAI
  languageModel?: string
  initialBrief?: string
  busy: boolean
}>()
const emit = defineEmits<{ close: []; apply: [placements: Placement[]] }>()
const { ui: { UiButton, UiInput, UiTextarea } } = useCanvasHost()
const { locale } = useI18n()
const zh = computed(() => locale.value.startsWith('zh'))
const say = (cn: string, en: string) => zh.value ? cn : en
const panel = ref<HTMLElement>()
const brief = ref(props.initialBrief ?? '')
const pending = ref(false)
const error = ref('')
const preview = shallowRef<CutPlan>()
// Preview the same resolved placements used by the real monitor, without
// touching the project, history or original selection.
const proposed = computed(() => buildTimeline((preview.value?.clips ?? []).map(({ node, cut }, index) => ({
  node, edge: { id: String(index), from: node.id, to: 'preview', role: 'sequence', cut },
  references: [], motionReferences: [], videoReferences: [],
})), props.durations))
const { position, playing, pause, toggle, seek } = useCutPlayback(() => proposed.value.total)
const context = computed(() => cutContext(props.nodes, props.items, props.durations))
const loading = computed(() => props.nodes.filter(node => playableMedia(node) && node.kind !== 'image' && !props.durations.has(node.src!)).length)
const pictures = computed(() => context.value.assets.filter(asset => asset.kind !== 'audio').length)
const locked = computed(() => props.busy || pending.value)
const canPlan = computed(() => !locked.value && !loading.value && !!brief.value.trim() && !!pictures.value)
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
function reset () {
  seek(0)
  serial++
  pending.value = false
  preview.value = undefined
  error.value = ''
}
function edit (value = brief.value) {
  reset()
  brief.value = value
  void nextTick(() => panel.value?.querySelector('textarea')?.focus())
}
function close () {
  reset()
  emit('close')
}
async function plan () {
  if (!canPlan.value) return
  reset()
  const request = serial
  pending.value = true
  panel.value?.focus()
  try {
    const result = await planCut(props.askAI, brief.value, context.value, zh.value)
    if (request === serial) preview.value = result
  } catch (reason) {
    if (request === serial) error.value = reason instanceof Error ? reason.message : String(reason)
  } finally {
    if (request === serial) pending.value = false
  }
}
function apply () {
  if (!preview.value || locked.value) return
  const { clips } = preview.value
  reset()
  emit('apply', clips)
}

// A model response is meaningful only for the exact assets and timeline it used.
// Polling may replace otherwise identical library objects. Compare the data
// and real media bindings, not the identity of Vue's computed context.
const signature = computed(() => {
  const { assets, current, sources } = context.value
  return JSON.stringify([assets, current, [...sources.values()].map(({ node }) => [node.id, node.src]),
    props.items.map(({ edge }) => [edge.id, edge.cut]), props.languageModel, props.aspect, props.music])
})
watch([signature, () => props.busy], () => {
  if (!pending.value && !preview.value) return
  reset()
  error.value = say('素材或剪辑已改变，请重新生成方案。', 'The edit context changed. Generate a new preview.')
})
function keydown (event: KeyboardEvent) {
  if (event.isComposing) return
  if (event.key === 'Escape') {
    event.preventDefault()
    close()
  } else if (event.key === 'Enter' && (event.ctrlKey || event.metaKey) && event.target instanceof HTMLTextAreaElement) {
    event.preventDefault()
    void plan()
  } else if (event.key === 'Tab' && panel.value) {
    const tabs = panel.value.querySelectorAll<HTMLElement>('button:enabled,textarea:enabled,input:enabled,[tabindex="0"]')
    const first = tabs[0]
    const last = tabs[tabs.length - 1]
    if (event.target === panel.value || event.target === (event.shiftKey ? first : last)) {
      event.preventDefault()
      ;(event.shiftKey ? last : first)?.focus()
    }
  }
}
let previous: HTMLElement | undefined
onMounted(() => {
  if (document.activeElement instanceof HTMLElement) previous = document.activeElement
  panel.value?.querySelector('textarea')?.focus()
})
onDeactivated(reset)
onBeforeUnmount(() => {
  reset()
  previous?.focus({ preventScroll: true })
})
</script>

<template>
  <div class="cut-ai-shade" @click.self="close" @keydown.stop="keydown">
    <section ref="panel" class="cut-ai-panel" :class="{ reviewing: preview }" role="dialog" aria-modal="true" :aria-label="say('AI 剪辑', 'AI edit')" tabindex="-1">
      <header>
        <Sparkles :size="18" />
        <h2>{{ preview ? say('剪辑方案预览', 'Edit preview') : say('AI 剪辑', 'AI edit') }}</h2>
        <small v-if="preview" role="status">{{ say(preview.clips.length + ' 段', preview.clips.length + ' clips') }} · {{ time(preview.total) }}</small>
        <small v-else>{{ say(context.assets.length + ' 份可用素材', context.assets.length + ' assets') }} · {{ say('当前 ' + items.length + ' 段', items.length + ' clips') }}</small>
        <UiButton class="cut-ai-close" variant="ghost" size="icon-xs" :aria-label="say('关闭', 'Close')" @click="close"><X /></UiButton>
      </header>
      <template v-if="!preview">
        <div class="request" :aria-busy="pending">
          <UiTextarea as-child><textarea v-model="brief" class="cut-ai-brief" rows="4" maxlength="4000" :readonly="locked" :aria-label="say('剪辑要求', 'Editing instructions')"
            :placeholder="say('例如，保留开头，把中间剪得更紧凑，最后 3 秒在右下角加一个画中画。', 'Keep the opening, tighten the middle and add a picture-in-picture in the lower right for the final 3 seconds.')" /></UiTextarea>
          <div class="suggestions">
            <UiButton v-if="initialBrief && brief !== initialBrief" variant="secondary" size="xs" :disabled="locked" @click="edit(initialBrief)">{{ say('恢复剪辑建议', 'Restore edit notes') }}</UiButton>
            <UiButton v-for="[label, text] in suggestions" :key="label" variant="secondary" size="xs" :disabled="locked" @click="edit(text)">{{ label }}</UiButton>
          </div>
          <p v-if="loading" role="status">{{ say('正在读取 ' + loading + ' 份素材的时长…', 'Reading durations for ' + loading + ' sources…') }}</p>
          <p v-else-if="!pictures">{{ say('请先添加图片或等待视频加载完成。', 'Add an image or wait for a video to load.') }}</p>
          <p v-else>{{ say('模型只接收剪辑要求、素材标题与描述、时长和剪辑参数。调用语言模型可能收费。', 'The model receives your request, media titles and descriptions, durations and edit settings. Model fees may apply.') }}</p>
          <p v-if="error" role="alert">{{ error }}</p>
        </div>
        <footer>
          <small :title="languageModel">{{ languageModel || say('请在供应商设置中启用语言模型', 'Enable a language model in provider settings') }}</small>
          <UiButton variant="default" size="sm" class="cut-ai-plan" :disabled="!canPlan" @click="plan">
            <LoaderCircle v-if="pending" class="spin" /><RefreshCw v-else-if="error" /><Sparkles v-else />
            {{ pending ? say('正在编排…', 'Planning…') : error ? say('重试', 'Retry') : say('生成剪辑方案', 'Preview edit') }}
          </UiButton>
        </footer>
      </template>
      <template v-else>
        <div class="review-body">
          <div class="review-player">
            <CutMonitor :clips="proposed.clips" :total="proposed.total" :position="position" :playing="playing"
              :aspect="aspect" :music="music" @toggle="toggle" @error="pause(); error = $event" />
            <div class="review-transport">
              <UiButton class="review-play" variant="ghost" size="icon-sm" :aria-label="playing ? say('暂停', 'Pause') : say('试看方案', 'Play proposal')" @click="toggle">
                <Pause v-if="playing" /><Play v-else />
              </UiButton>
              <UiInput as-child><input type="range" min="0" :max="proposed.total" step="0.001" :value="position" :aria-label="say('试看位置', 'Preview position')" @input="seek(($event.target as HTMLInputElement).valueAsNumber)"></UiInput>
              <output>{{ formatTime(position) }}</output>
            </div>
            <p v-if="error" role="alert">{{ error }}</p>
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
        <p class="notice">{{ say('应用后将替换当前时间线的全部片段，保留原素材、画幅和循环配乐。', 'Applying replaces all clips on this timeline. Original media, aspect ratio and looping music are preserved.') }}</p>
        <footer>
          <UiButton variant="ghost" size="sm" :disabled="locked" @click="edit()">{{ say('修改要求', 'Edit request') }}</UiButton>
          <UiButton variant="secondary" size="sm" class="cut-ai-retry" :disabled="!canPlan" @click="plan"><RefreshCw />{{ say('重新生成', 'Retry') }}</UiButton>
          <UiButton variant="default" size="sm" class="cut-ai-apply" :disabled="locked" @click="apply"><Check />{{ items.length ? say('替换时间线', 'Replace timeline') : say('应用方案', 'Apply edit') }}</UiButton>
        </footer>
      </template>
    </section>
  </div>
</template>

<style scoped>
.cut-ai-shade { position: absolute; inset: 0; z-index: 20; display: grid; grid-template: minmax(0, 1fr) / minmax(0, 1fr); place-items: center; padding: 12px; background: #0b0e1759; }
.cut-ai-panel { display: flex; flex-direction: column; width: min(590px, 100%); max-height: 100%; min-height: 0; min-width: 0; overflow: auto; border-radius: 14px; background: var(--ui-surface); border: 1px solid var(--ui-stroke); box-shadow: var(--ui-shadow-floating); color: var(--ui-ink); font-size: 13px; outline: none; }
header, footer, .suggestions, b { display: flex; gap: 8px; align-items: center; }
header, footer { padding: 14px 18px; }
header > svg { color: var(--ui-accent-ink); }
h2, p, ol { margin: 0; }
h2 { font-size: 16px; font-weight: 600; }
.cut-ai-close, footer > :last-child { margin-left: auto; }
small, p { font-size: 12px; line-height: 1.6; color: var(--ui-muted); }
small { overflow: hidden; white-space: nowrap; text-overflow: ellipsis; min-width: 0; }
.request { display: grid; gap: 10px; padding: 0 18px 14px; }
.request textarea { width: 100%; resize: vertical; min-height: 82px; max-height: 210px; line-height: 1.6; font-size: 14px; }
.suggestions, footer { flex-wrap: wrap; gap: 6px; }
footer { border-top: 1px solid var(--ui-stroke); }
footer small { max-width: 54%; }
p[role=alert] { color: var(--app-danger); overflow-wrap: anywhere; }
.cut-ai-preview { list-style: none; overflow: auto; min-height: 100px; padding: 0 18px; font-variant-numeric: tabular-nums; background: var(--ui-canvas); }
.cut-ai-preview li { display: grid; grid-template-columns: auto minmax(0,1fr) auto; align-items: start; gap: 10px; padding-block: 10px; }
li + li { border-top: 1px solid var(--ui-stroke); }
b { padding: 4px 7px; gap: 5px; border-radius: 5px; font: 12px var(--studio-mono); background: var(--app-accent-soft); color: var(--ui-accent-ink); }
b.audio { background: var(--ui-field); color: var(--ui-ink); }
strong { font-weight: 550; overflow-wrap: anywhere; }
.notice { padding: 12px 18px; }
.cut-ai-panel.reviewing { width: min(888px, 100%); }
.review-body { display: grid; grid-template-columns: minmax(0, 1.25fr) minmax(0, 1fr); min-height: 200px; height: clamp(260px, 42vh, 440px); }
.review-player { display: flex; flex-direction: column; padding: 0 12px 0 18px; min-height: 0; }
.review-transport { display: flex; gap: 8px; align-items: center; padding: 6px 0; }
.review-transport input[type=range] { flex: 1; min-width: 0; height: 18px; background: transparent; border: 0; padding: 0; cursor: pointer; accent-color: var(--ui-accent-ink); }
.review-transport output { font: 12px ui-monospace, monospace; }
@container cut (max-width: 745px) {
  .review-body { grid-template-columns: minmax(0, 1fr); grid-template-rows: minmax(136px, 1.75fr) minmax(100px, 1fr); min-height: 236px; height: 52vh; }
  .review-player { padding-inline: 10px; }
}
.spin { animation: spin 1s linear infinite; }
@keyframes spin { to { transform: rotate(360deg); } }
@container cut (max-width: 465px) {
  .cut-ai-shade { padding: 6px; }
  header, footer, .request, .cut-ai-preview, .notice { padding-inline: 10px; }
  header { flex-wrap: wrap; }
  header small { order: 1; width: 100%; }
  footer small { max-width: 100%; width: 100%; }
}
</style>
