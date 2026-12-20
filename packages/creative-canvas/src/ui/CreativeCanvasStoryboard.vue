<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, onDeactivated, onMounted, ref, watch } from 'vue'
import { vPoster } from './shot-poster'
import { useI18n } from 'vue-i18n'
import { ChevronLeft, ChevronRight, Maximize2, Minimize2, LayoutGrid, PanelLeft, PencilLine, ListVideo, SlidersHorizontal, ArrowDown, ArrowUp, Clapperboard, Copy, Crosshair, Sparkles, ImagePlus, Film, GripVertical, Layers, Plus, Redo2, Undo2, Upload, Video, X } from '@lucide/vue'
import type { CanvasNode } from '../document'
import type { CanvasRuntimeStep, CanvasWorkflowRun } from '../workflow'
import type { StoryboardItem } from '../storyboard'
import { canDrawFrame, planShots } from '../storyboard-ai'
import type { AskCanvasAI, ShotDraft } from '../storyboard-ai'
import type { StudioModelOption } from './image-studio-utils'
import { useCanvasHost } from '../host-ui'
import StoryboardComposer from './StoryboardComposer.vue'
import { useCanvasAssistantTask } from './use-canvas-assistant'

const props = defineProps<{
  sequence: CanvasNode
  items: StoryboardItem[]
  connectedImages: string[]
  scriptDraft?: string
  nodes: CanvasNode[]
  askAI: AskCanvasAI
  languageModel?: string
  imageModels: StudioModelOption[]
  shotId: string
  canUndo: boolean
  canRedo: boolean
  busy: boolean
  settingsOpen: boolean
  workflow?: CanvasWorkflowRun
  steps: CanvasRuntimeStep[]
  suspended: boolean
}>()
const emit = defineEmits<{
  sequence: [id: string]
  'new-sequence': []
  'copy-sequence': []
  script: [text: string]
  history: [direction: 'undo' | 'redo']
  select: [id: string]
  focus: [id: string]
  add: [ids: string[]]
  import: []
  create: [lines?: (string | ShotDraft)[]]
  move: [edgeId: string, offset: number]
  remove: [edgeId: string]
  copy: [edgeId: string, splitAt?: number]
  update: [id: string, fields: Partial<CanvasNode>]
  'generate-frames': [ids: string[], model: string]
  edit: [nodeId: string]
  director: [nodeId: string]
  generate: []
  stop: []
}>()
const { locale } = useI18n()
const { ui: { UiButton, UiInput, UiNativeSelect, UiTextarea } } = useCanvasHost()
const say = (zh: string, en: string) => locale.value.startsWith('zh') ? zh : en
const sequences = computed(() => props.nodes.filter(node => node.kind === 'sequence' && !node.timeline))
const selected = computed(() => props.items.find(item => item.node.id === props.shotId) ?? props.items[0])
const index = computed(() => props.items.indexOf(selected.value))
const framesReady = computed(() => props.items.filter(item => item.first?.src).length)
const ready = computed(() => props.items.filter(item => item.node.src).length)
const planned = computed(() => props.items.every(item => (item.node.video?.duration ?? 0) > 0)
  ? props.items.reduce((sum, item) => sum + (item.node.video?.duration ?? 0), 0) : 0)
const available = computed(() => {
  const included = new Set(props.items.map(item => item.node.id))
  return props.nodes.filter(node => !included.has(node.id) && (node.kind === 'video' || node.kind === 'image'))
})
const notes = computed(() => props.nodes.filter(node => node.kind === 'note' && node.text))
const panel = ref<'assets' | 'grid' | ''>('')
const scriptOpen = ref(!props.items.length)
const review = ref<'generate' | 'frames' | 'refine' | ''>('')
const script = ref(props.scriptDraft ?? props.sequence.text ?? '')
watch(script, text => emit('script', text))
const drawIds = ref<string[]>([])
const drawable = computed(() => props.items.filter(canDrawFrame))
const toDraw = computed(() => drawable.value.filter(item => drawIds.value.includes(item.node.id)))
const imageModel = ref('')
const chosenModel = computed(() => props.imageModels.find(model => model.value === imageModel.value) ?? props.imageModels[0])
const shotPrompt = ref('')
watch([() => selected.value?.node.id, () => selected.value?.node.prompt], ([, prompt]) => {
  shotPrompt.value = prompt ?? ''
}, { immediate: true })
// Reflect typing immediately without turning every keystroke into a history entry.
const canDrawSelected = computed(() => {
  const item = selected.value
  return item && canDrawFrame({ ...item, node: { ...item.node, prompt: shotPrompt.value } })
})
const refining = ref(false)
const refineError = ref('')
const feedback = ref('')
const inProgress = computed(() => ['queued', 'running'].includes(selected.value?.node.status ?? ''))
const suggestion = ref<ShotDraft>()
const reviewTitle = () => review.value === 'generate' ? say('确认视频生成', 'Review videos')
  : review.value === 'frames' ? say('生成分镜首帧', 'Generate opening images')
    : say('润色镜头', 'Refine shot')
const { target: reviewTarget, record, focus } = useCanvasAssistantTask({
  title: reviewTitle,
  prompt: feedback,
  placeholder: () => say('还想如何调整画面和运镜？', 'How should the scene or camera move change?'),
  sendLabel: () => refining.value ? say('正在润色…', 'Refining…') : say('调整建议', 'Revise suggestion'),
  maxLength: 800,
  disabled: () => props.busy || refining.value || inProgress.value,
  canSend: () => review.value === 'refine' && !!feedback.value.trim() && !refining.value && !props.busy && !inProgress.value,
  pending: () => refining.value,
  controlsOnly: () => review.value !== 'refine',
  submit: refine,
  close: () => { review.value = '' },
}, () => !!review.value)

function openScript () {
  if (scriptOpen.value) return focus()
  scriptOpen.value = true
}
function openReview (mode: Exclude<typeof review.value, ''>) {
  if (review.value) focus()
  review.value = mode
}
let revision = 0
function cancelRefinement () {
  revision++
  refining.value = false
  suggestion.value = undefined
  refineError.value = ''
  feedback.value = ''
}
onBeforeUnmount(cancelRefinement)
onDeactivated(() => { if (review.value === 'refine') review.value = '' })
watch(review, (_, previous) => { if (previous === 'refine') cancelRefinement() }, { flush: 'sync' })
watch([() => selected.value?.node.id, shotPrompt, () => selected.value?.node.video?.motion, () => selected.value?.node.video?.duration], () => {
  if (review.value === 'refine') review.value = ''
})
async function refine () {
  if (!selected.value || refining.value || !shotPrompt.value.trim() || inProgress.value || props.busy) return
  openReview('refine')
  const token = ++revision
  const context = (i: number) => props.items[i]?.node.prompt?.slice(0, 2000)
  const prompt = shotPrompt.value.trim()
  const changes = feedback.value.trim()
  const input = JSON.stringify({ current: prompt.slice(0, 2000),
    motion: selected.value.node.video?.motion, duration: selected.value.node.video?.duration,
    previous: context(index.value - 1), next: context(index.value + 1),
    ...(changes ? { previousDraft: suggestion.value, requestedChanges: changes } : {}) })
  refining.value = true
  refineError.value = ''
  try {
    const [draft] = await planShots(props.askAI, input, locale.value.startsWith('zh'), { refine: true })
    if (revision !== token) return
    suggestion.value = draft
    feedback.value = ''
    record(changes || prompt, say('建议草稿', 'Suggested draft') + ' · ' + [draft.prompt, draft.motion, draft.duration + 's'].join(' · '), reviewTitle())
  } catch (reason) {
    if (revision !== token) return
    refineError.value = reason instanceof Error ? reason.message : String(reason)
    record(changes || prompt, '', reviewTitle(), refineError.value)
  } finally {
    if (revision === token) refining.value = false
  }
}
function useSuggestion () {
  const draft = suggestion.value
  if (!selected.value || !draft || inProgress.value || props.busy || refining.value) return
  const node = selected.value.node
  emit('update', node.id, { prompt: draft.prompt, video: { ...(node.video ?? { mode: 'text' }), motion: draft.motion, duration: draft.duration } })
  record(say('应用建议', 'Apply suggestion'), say(`已更新「${node.title}」的画面、运镜和时长。`, `Updated the scene, motion and duration for “${node.title}”.`), reviewTitle())
  review.value = ''
}
function reviewFrames (id?: string) {
  drawIds.value = id ? [id] : drawable.value.map(item => item.node.id)
  openReview('frames')
}
function drawFrames () {
  if (!chosenModel.value || !toDraw.value.length || workflowBusy.value || props.busy) return
  emit('generate-frames', toDraw.value.map(item => item.node.id), chosenModel.value.value)
  review.value = ''
}
const chosen = ref<string[]>([])
const story = ref<HTMLElement>()
const rail = ref<HTMLElement>()
const monitor = ref<HTMLElement>()
const dragged = ref('')
const dropId = ref('')
const expanded = ref(false)
const frameIndex = ref(-1)
const motions = computed(() => [
  say('固定', 'Static'), say('推近', 'Push in'), say('拉远', 'Pull out'), say('跟拍', 'Track'), say('环绕', 'Orbit'),
])
const locked = computed(() => props.busy)
const workflowBusy = computed(() => ['planning', 'running', 'review'].includes(props.workflow?.state ?? ''))
const frameInputs = computed(() => {
  if (!selected.value) return []
  const { first, last, references } = selected.value
  return [first, last, ...references].flatMap((node, i) => node ? [{ node, label: i === 0 ? say('首帧', 'First') : i === 1 ? say('尾帧', 'Last') : say('参考图', 'Reference') }] : [])
})
function navigate (event: KeyboardEvent) {
  if (locked.value || props.suspended || event.defaultPrevented || event.isComposing) return
  if (event.key === 'Escape' && (expanded.value || panel.value)) {
    event.preventDefault()
    expanded.value = false
    panel.value = ''
    return
  }
  if (props.settingsOpen || panel.value || (event.target as HTMLElement).closest('input,textarea,select,video,[contenteditable=true]')) return
  if (event.key === 'ArrowLeft' || event.key === 'ArrowRight') {
    const item = props.items[index.value + (event.key === 'ArrowLeft' ? -1 : 1)]
    if (item) select(item.node.id)
    event.preventDefault()
  }
}
function switchPanel (tab: typeof panel.value) {
  expanded.value = false
  if (props.settingsOpen) emit('select', selected.value.node.id)
  panel.value = panel.value === tab ? '' : tab
  chosen.value = []
}
function select (id: string) {
  panel.value = ''
  emit('select', id)
}
function dragTo (to: number) {
  const from = props.items.findIndex(item => item.edge.id === dragged.value)
  if (from >= 0 && from !== to) emit('move', dragged.value, to - from)
  dragged.value = dropId.value = ''
}
function batchCreate (drafts: (string | ShotDraft)[]) {
  emit('create', drafts)
  scriptOpen.value = false
  panel.value = ''
  script.value = ''
}
const renaming = ref(false)
const nameInput = ref<HTMLInputElement>()
function startRename () {
  renaming.value = true
  void nextTick(() => nameInput.value?.select())
}
function commitRename (event: Event) {
  if (renaming.value) updateTitle(props.sequence, event)
  renaming.value = false
}
function updateTitle (node: CanvasNode, event: Event) {
  const input = event.target as HTMLInputElement
  const title = input.value.trim() || node.title
  input.value = title
  if (node.title !== title) emit('update', node.id, { title })
}
function updateCamera (node: CanvasNode, change: { duration?: number; motion?: string }) {
  emit('update', node.id, { video: { ...(node.video ?? { mode: 'text', duration: 5 }), ...change } })
}
function changeDuration (node: CanvasNode, event: Event) {
  const input = event.target as HTMLInputElement
  const duration = Math.max(4, Math.min(30, Math.round(input.valueAsNumber || 5)))
  input.value = String(duration)
  updateCamera(node, { duration })
}
function status (node: CanvasNode) {
  if (node.status === 'queued') return say('排队中', 'Queued')
  if (node.status === 'running') return say('生成中', 'Generating')
  if (node.status === 'error') return say('生成失败', 'Failed')
  return node.src ? say('就绪', 'Ready') : say('草稿', 'Draft')
}
function shotStatus ({ node, first }: StoryboardItem) {
  if (node.src) return say('视频已就绪', 'Video ready')
  if (node.status) return status(node)
  if (first?.status === 'error') return say('生图失败', 'Image failed')
  if (first?.status === 'running' || first?.status === 'queued') return say('首帧 · ', 'Image · ') + status(first)
  if (first?.src) return say('首帧已就绪', 'Image ready')
  return say('文字草稿', 'Text draft')
}
function focusEditor () {
  if (props.suspended || !story.value) return
  story.value.focus({ preventScroll: true })
}
function showSelectedShot () {
  rail.value?.querySelector('[aria-current="true"]')?.scrollIntoView({ block: 'nearest', inline: 'nearest' })
}
onMounted(() => {
  focusEditor()
  showSelectedShot()
})
watch(() => props.items.length, value => {
  if (value) return
  panel.value = ''
  review.value = ''
})
watch(() => props.shotId, () => {
  frameIndex.value = -1
  void nextTick(showSelectedShot)
})
watch(() => props.suspended, value => {
  if (value) monitor.value?.querySelectorAll('video').forEach(video => video.pause())
})
defineExpose({ openScript })
</script>

<template>
  <section ref="story" class="story" tabindex="-1" @keydown="navigate" :aria-label="say('分镜工作台', 'Storyboard workspace')">
    <header class="story-tools" :inert="locked">
      <ListVideo :size="17" class="sequence-mark" />
      <UiInput v-if="renaming" as-child><input ref="nameInput" class="rename-sequence" :value="sequence.title" maxlength="160" :aria-label="say('分镜名称', 'Storyboard name')" @blur="commitRename" @keydown.enter="($event.target as HTMLInputElement).blur()" @keydown.esc.stop="renaming = false"></UiInput>
      <UiNativeSelect v-else as-child><select class="sequence-pick" :value="sequence.id" :aria-label="say('切换分镜', 'Switch storyboard')" @change="emit('sequence', ($event.target as HTMLSelectElement).value)">
        <option v-for="node in sequences" :key="node.id" :value="node.id">{{ node.title }}</option>
      </select></UiNativeSelect>
      <UiButton v-if="!items.length || panel === 'grid'" variant="ghost" size="icon-xs" :aria-label="say('重命名分镜', 'Rename storyboard')" @click="startRename"><PencilLine /></UiButton>
      <UiButton variant="ghost" size="icon-xs" :aria-label="say('新建分镜序列', 'New storyboard')" :title="say('新建分镜序列', 'New storyboard')" @click="emit('new-sequence')"><Plus /></UiButton>
      <UiButton variant="ghost" size="icon-xs" :aria-label="say('复制分镜序列', 'Duplicate storyboard')" :title="say('复制分镜，共用镜头，独立排序', 'Duplicate storyboard with shared shots and independent order')" @click="emit('copy-sequence')"><Copy /></UiButton>
      <span v-if="items.length" class="progress-text">
        {{ say(`${framesReady} 张首帧 · ${ready} 段视频`, `${framesReady} stills · ${ready} videos`) }}<template v-if="planned"> · {{ planned }}s</template>
      </span>
      <span class="grow" />
      <UiButton variant="ghost" size="icon-xs" :aria-label="say('撤销', 'Undo')" :disabled="!canUndo || workflowBusy" @click="emit('history', 'undo')"><Undo2 /></UiButton>
      <UiButton variant="ghost" size="icon-xs" :aria-label="say('重做', 'Redo')" :disabled="!canRedo || workflowBusy" @click="emit('history', 'redo')"><Redo2 /></UiButton>
      <template v-if="items.length">
        <span class="divider" />
        <UiButton variant="ghost" size="xs" :aria-pressed="panel === 'grid'" @click="switchPanel('grid')"><LayoutGrid />{{ say('总览', 'Overview') }}</UiButton>
        <UiButton variant="ghost" size="xs" :aria-pressed="panel === 'assets'" @click="switchPanel('assets')"><Layers />{{ say('画布素材', 'Canvas media') }}</UiButton>
        <UiButton variant="ghost" size="xs" @click="panel = ''; emit('import')"><Upload />{{ say('导入', 'Import') }}</UiButton>
        <UiButton variant="secondary" size="xs" @click="panel = ''; emit('create')"><Plus />{{ say('新建镜头', 'New shot') }}</UiButton>
      </template>
      <UiButton v-else variant="ghost" size="xs" @click="scriptOpen = false; panel = ''; emit('create')"><Plus />{{ say('新建空白镜头', 'Blank shot') }}</UiButton>
      <UiButton variant="default" size="xs" :aria-pressed="scriptOpen" @click="openScript"><Sparkles />{{ say('AI 拆镜', 'AI breakdown') }}</UiButton>
    </header>
    <StoryboardComposer v-if="scriptOpen" v-model="script" :notes="notes" :ask-a-i="askAI" :busy="busy || suspended"
      :language-model="languageModel" @add="batchCreate" @close="scriptOpen = false" />
    <div class="story-body" :class="{ solo: expanded || panel === 'grid' || (!items.length && !connectedImages.length) }">
      <aside v-if="!expanded && panel !== 'grid' && (items.length || connectedImages.length)" class="story-rail" :inert="locked">
        <div class="rail-heading">
          <span>{{ say('镜头列表', 'Shots') }}</span><small>{{ items.length }}</small>
          <span class="grow" />
          <UiButton variant="ghost" size="icon-xs" :aria-label="say('重命名分镜', 'Rename storyboard')" :title="say('重命名分镜', 'Rename storyboard')" @click="startRename"><PencilLine /></UiButton>
        </div>
        <UiButton v-if="connectedImages.length" variant="secondary" size="xs" class="linked" @click="emit('add', connectedImages); panel = ''">{{ say(`连入的 ${connectedImages.length} 张图转分镜`, `Use ${connectedImages.length} linked images`) }}</UiButton>
        <ol ref="rail" class="shots">
          <li v-for="(item, i) in items" :key="item.edge.id" draggable="true" :class="{ dropping: dropId === item.edge.id }"
            @dragstart="dragged = item.edge.id; $event.dataTransfer?.setData('text/plain', dragged)" @dragend="dragged = dropId = ''"
            @dragover.prevent="dropId = item.edge.id" @dragleave="dropId = ''" @drop.prevent="dragTo(i)">
            <UiButton variant="custom" class="shot-card" :aria-current="selected === item"
              @click="select(item.node.id)">
              <GripVertical class="grip" :size="14" />
              <span class="thumb">
                <video v-if="item.node.src" v-poster="item.node.src" preload="metadata" muted playsinline />
                <img v-else-if="item.first?.src || item.references[0]?.src" :src="item.first?.src || item.references[0]?.src" loading="lazy" alt="" draggable="false">
                <Film v-else :size="18" />
                <b>{{ String(i + 1).padStart(2, '0') }}</b>
              </span>
              <span class="shot-info">
                <strong>{{ item.node.title }}</strong>
                <small :class="{ ready: item.node.src || item.first?.src, failed: item.node.status === 'error' || item.first?.status === 'error' }">{{ shotStatus(item) }}<template v-if="item.node.video && item.node.video.duration > 0"> · {{ item.node.video.duration }}s</template></small>
              </span>
            </UiButton>
          </li>
        </ol>
        <div v-if="selected" class="rail-buttons">
          <UiButton variant="ghost" size="icon-xs" :aria-label="say('上移', 'Move up')" :disabled="index === 0" @click="emit('move', selected.edge.id, -1)"><ArrowUp /></UiButton>
          <UiButton variant="ghost" size="icon-xs" :aria-label="say('下移', 'Move down')" :disabled="index === items.length - 1" @click="emit('move', selected.edge.id, 1)"><ArrowDown /></UiButton>
          <UiButton variant="ghost" size="icon-xs" :aria-label="say('复制镜头', 'Duplicate shot')" :title="say('复制镜头', 'Duplicate shot')" @click="emit('copy', selected.edge.id)"><Copy /></UiButton>
          <UiButton variant="ghost" size="icon-xs" :aria-label="say('在画布定位', 'Find on canvas')" :title="say('在画布定位', 'Find on canvas')" @click="emit('focus', selected.node.id)"><Crosshair /></UiButton>
          <UiButton variant="ghost" size="xs" :title="say('从分镜移除，保留画布节点', 'Keep the node on the canvas')" @click="emit('remove', selected.edge.id)">{{ say('移除', 'Remove') }}</UiButton>
        </div>
        <div class="batch-bar">
          <UiButton variant="secondary" size="sm" :disabled="workflowBusy || !drawable.length" @click="reviewFrames()"><ImagePlus />{{ say('批量生成首帧', 'Generate stills') }} · {{ drawable.length }}</UiButton>
          <UiButton v-if="workflow?.state === 'running'" variant="secondary" size="sm" @click="emit('stop')">{{ say('停止后续生成', 'Stop remaining') }} · {{ workflow.completed + workflow.failed }}/{{ workflow.steps.length }}</UiButton>
          <UiButton v-else variant="secondary" size="sm" :disabled="workflowBusy || !items.length" @click="openReview('generate')"><Video />{{ say('批量生成视频', 'Generate videos') }} · {{ steps.length }}</UiButton>
        </div>
      </aside>

      <div v-if="panel === 'grid'" class="contact-sheet">
        <div class="sheet-head row">
          <h2>{{ say('分镜总览', 'Shot overview') }} · {{ items.length }}</h2>
          <small>{{ say('拖动卡片排序，点击进入单镜编辑', 'Drag to reorder. Select a shot to edit.') }}</small>
          <span class="grow" />
          <UiButton variant="secondary" size="xs" @click="panel = ''"><PanelLeft />{{ say('单镜编辑', 'Shot editor') }}</UiButton>
        </div>
        <ol>
          <li v-for="(item, i) in items" :key="item.edge.id" draggable="true" :class="{ dropping: dropId === item.edge.id }"
            @dragstart="dragged = item.edge.id; $event.dataTransfer?.setData('text/plain', dragged)" @dragend="dragged = dropId = ''"
            @dragover.prevent="dropId = item.edge.id" @dragleave="dropId = ''" @drop.prevent="dragTo(i)">
            <UiButton variant="custom" class="take" :aria-current="selected === item" @click="select(item.node.id)">
              <span class="thumb">
                <video v-if="item.node.src" v-poster="item.node.src" preload="metadata" muted playsinline />
                <img v-else-if="item.first?.src || item.references[0]?.src" :src="item.first?.src || item.references[0]?.src" loading="lazy" alt="" draggable="false">
                <Film v-else :size="24" />
                <b>{{ String(i + 1).padStart(2, '0') }}</b>
                <span v-if="item.node.video && item.node.video.duration > 0" class="plan-time">{{ item.node.video.duration }}s</span>
              </span>
              <span class="take-title"><strong>{{ item.node.title }}</strong> <small :class="{ ready: item.node.src, failed: item.node.error }">{{ shotStatus(item) }}</small></span>
              <span class="take-desc">{{ item.node.prompt || item.node.text || say('添加镜头描述…', 'Describe this shot…') }}</span>
            </UiButton>
            <div class="take-links">
              <UiButton v-if="canDrawFrame(item)" variant="ghost" size="xs" :disabled="workflowBusy" @click="emit('select', item.node.id); reviewFrames(item.node.id)"><ImagePlus />{{ say('生图', 'Image') }}</UiButton>
              <UiButton variant="ghost" size="xs" @click="emit('select', item.node.id); emit('director', item.node.id)"><Clapperboard />{{ say('导演台', 'Stage') }}</UiButton>
              <UiButton variant="ghost" size="xs" @click="emit('focus', item.node.id)"><Crosshair />{{ say('定位', 'Locate') }}</UiButton>
              <span class="grow" />
              <UiButton variant="ghost" size="icon-xs" :aria-label="say('复制镜头', 'Duplicate shot')" @click="emit('copy', item.edge.id)"><Copy /></UiButton>
              <UiButton variant="ghost" size="icon-xs" :aria-label="say('移出分镜', 'Remove shot')" @click="emit('remove', item.edge.id)"><X /></UiButton>
            </div>
          </li>
        </ol>
      </div>
      <div v-else-if="panel || !items.length" class="setup" :class="{ planning: scriptOpen && !panel }">
        <div class="setup-inner">
          <div v-if="!panel" class="story-start">
            <ListVideo :size="30" class="setup-icon" />
            <h2>{{ say('创建第一组分镜', 'Create your first shots') }}</h2>
            <p>{{ say('把故事交给助手拆镜，或直接用已有素材开始。', 'Ask the assistant to plan your shots or start with existing media.') }}</p>
            <div class="row">
              <UiButton variant="default" size="sm" @click="openScript"><Sparkles />{{ say('从脚本拆镜', 'Start from a script') }}</UiButton>
              <UiButton variant="secondary" size="sm" @click="scriptOpen = false; switchPanel('assets')"><Layers />{{ say('从画布选择', 'From canvas') }}</UiButton>
              <UiButton variant="secondary" size="sm" @click="scriptOpen = false; emit('import')"><Upload />{{ say('导入素材', 'Import media') }}</UiButton>
            </div>
          </div>
          <div v-else class="row">
            <Layers class="setup-icon" :size="20" />
            <h2>{{ say('从画布添加', 'From canvas') }}</h2>
            <span class="grow" />
            <UiButton variant="ghost" size="icon-sm" :aria-label="say('关闭', 'Close')" @click="panel = ''"><X /></UiButton>
          </div>
          <template v-if="panel === 'assets'">
            <p>{{ say('按勾选顺序添加。图片会成为新镜头的首帧。', 'Add in selection order. Images become the first frame of a new shot.') }}</p>
            <p v-if="!available.length">{{ say('没有可添加的画布节点，可直接导入素材。', 'No available nodes. Import media to start.') }}</p>
            <label v-for="node in available" :key="node.id" class="check-row">
              <UiInput as-child><input v-model="chosen" type="checkbox" :value="node.id"></UiInput>
              <img v-if="node.kind === 'image' && node.src" :src="node.src" alt="">
              <video v-else-if="node.src" v-poster="node.src" muted playsinline preload="metadata" />
              <span>{{ node.title }}</span><small>{{ node.kind === 'image' ? say('首帧', 'First frame') : status(node) }}</small>
            </label>
            <div class="row">
              <UiButton variant="default" size="sm" :disabled="!chosen.length" @click="emit('add', chosen); panel = ''">{{ say('加入分镜', 'Add shots') }} · {{ chosen.length }}</UiButton>
              <UiButton variant="ghost" size="sm" @click="emit('import')"><Upload />{{ say('导入素材', 'Import media') }}</UiButton>
            </div>
          </template>
        </div>
      </div>
      <div v-else-if="selected" ref="monitor" class="detail" :class="{ expanded }">
        <div class="viewer">
          <div class="row shot-caption">
            <strong>{{ String(index + 1).padStart(2, '0') }}</strong><span>{{ selected.node.title }}</span><span class="grow" />
            <small :class="{ ready: selected.node.src, failed: selected.node.error }">{{ shotStatus(selected) }}</small>
            <span class="divider" />
            <UiButton variant="ghost" size="icon-xs" :aria-label="say('上一镜', 'Previous shot')" :disabled="index === 0" @click="select(items[index-1].node.id)"><ChevronLeft /></UiButton>
            <UiButton variant="ghost" size="icon-xs" :aria-label="say('下一镜', 'Next shot')" :disabled="index === items.length-1" @click="select(items[index+1].node.id)"><ChevronRight /></UiButton>
            <UiButton variant="ghost" size="icon-xs" :aria-label="say('切换专注预览', 'Toggle focus mode')" @click="expanded = !expanded"><Minimize2 v-if="expanded" /><Maximize2 v-else /></UiButton>
          </div>
          <div class="monitor">
            <img v-if="frameIndex >= 0 && frameInputs[frameIndex]?.node.src" :src="frameInputs[frameIndex].node.src" :alt="frameInputs[frameIndex].label">
            <video v-else-if="selected.node.src" :key="selected.node.src" controls playsinline :src="selected.node.src" />
            <img v-else-if="frameInputs[0]?.node.src" :src="frameInputs[0].node.src" :alt="frameInputs[0].label">
            <div v-else class="placeholder">
              <ImagePlus :size="30" :stroke-width="1.35" />
              <strong>{{ selected.first?.status ? shotStatus(selected) : say('还没有生成首帧', 'No opening image yet') }}</strong>
              <span>{{ !shotPrompt.trim() ? say('在镜头设计中写下想法，也可以让 AI 帮你完善。', 'Describe the shot or refine it with AI.') : say('首帧图可以用作视频的起始画面。', 'Use the opening image as the first frame of your video.') }}</span>
              <UiButton v-if="canDrawSelected" class="draw-frame" variant="default" size="sm" :disabled="workflowBusy" @click="reviewFrames(selected.node.id)"><Sparkles />{{ selected.first?.status === 'error' ? say('重新生成首帧', 'Retry image') : say('生成首帧图', 'Generate first frame') }}</UiButton>
              <p v-if="selected.first?.error" class="failed">{{ selected.first.error }}</p>
            </div>
          </div>
          <div v-if="frameInputs.length" class="frames">
            <UiButton v-if="selected.node.src" variant="custom" :aria-pressed="frameIndex < 0" @click="frameIndex = -1"><Video /><small>{{ say('视频', 'Video') }}</small></UiButton>
            <UiButton v-for="(input, i) in frameInputs" :key="i" variant="custom" :title="input.node.title" :disabled="!input.node.src"
              :aria-pressed="frameIndex === i || (!selected.node.src && frameIndex < 0 && i === 0)" @click="frameIndex = i">
              <img v-if="input.node.src" :src="input.node.src" :alt="input.node.title"><small>{{ input.label }}</small>
            </UiButton>
          </div>
          <div v-for="node in [...selected.motionReferences, ...selected.videoReferences]" :key="node.id" class="reference">
            <small>{{ selected.motionReferences.includes(node) ? say('运镜参考 · 仅本地预览', 'Motion reference · local only') : say('视频参考', 'Video reference') }} · {{ node.title }}</small>
            <video v-if="node.src" :src="node.src" controls preload="metadata" />
          </div>
        </div>
        <aside v-show="!expanded" class="properties">
          <slot v-if="settingsOpen" />
          <div v-else :key="selected.node.id" class="shot-form">
            <h2 class="row"><SlidersHorizontal :size="15" />{{ say('镜头设计', 'Shot design') }}</h2>
            <label>{{ say('镜头名称', 'Shot name') }}<UiInput as-child><input maxlength="160" :value="selected.node.title" @change="updateTitle(selected.node, $event)"></UiInput></label>
            <label>{{ say('画面与动作', 'Scene and action') }}<UiTextarea as-child><textarea v-model="shotPrompt" :disabled="inProgress" rows="5" maxlength="2000" :placeholder="say('景别、角色、动作、场景与光线…', 'Framing, characters, action, location and light…')" @change="emit('update', selected.node.id, { prompt: shotPrompt.trim() })" /></UiTextarea></label>
            <div class="row assist">
              <UiButton class="refine" variant="secondary" size="xs" :disabled="busy || inProgress || refining || !shotPrompt.trim()" :title="languageModel" @click="refine"><Sparkles />{{ refining ? say('润色中…', 'Refining…') : say('AI 润色画面与运镜', 'Refine with AI') }}</UiButton>
            </div>
            <label>{{ say('运镜', 'Camera movement') }}<UiInput as-child><input :disabled="inProgress" :value="selected.node.video?.motion" maxlength="300" :placeholder="say('例如，平稳推近', 'e.g. Slow dolly in')" @change="updateCamera(selected.node, { motion: ($event.target as HTMLInputElement).value })"></UiInput></label>
            <div class="motion-options"><UiButton v-for="motion in motions" :key="motion" variant="ghost" size="xs" :disabled="inProgress" :aria-pressed="selected.node.video?.motion === motion" @click="updateCamera(selected.node, { motion })">{{ motion }}</UiButton></div>
            <label v-if="selected.node.video?.duration !== -1" class="length-field">{{ say('生成时长（秒）', 'Generation length (s)') }}<UiInput as-child><input type="number" min="4" max="30" step="1" :disabled="inProgress" :value="selected.node.video?.duration ?? 5" @change="changeDuration(selected.node, $event)"></UiInput></label>
            <label>{{ say('分镜备注', 'Production notes') }}<UiTextarea as-child><textarea :value="selected.node.text" maxlength="20000" rows="2" :placeholder="say('台词、音效或剪辑提示', 'Dialogue, sound or edit notes')" @change="emit('update', selected.node.id, { text: ($event.target as HTMLTextAreaElement).value })" /></UiTextarea></label>
            <p v-if="selected.node.error" class="failed">{{ selected.node.error }}</p>
            <p v-if="selected.references.length || selected.videoReferences.length">{{ say('用导演台设置首尾帧会替换当前参考输入，原素材保留在画布。', 'Assigning a director frame replaces reference inputs. Source assets stay on the canvas.') }}</p>
            <div class="shot-commands">
            <UiButton variant="secondary" size="sm" :disabled="inProgress" @click="emit('director', selected.node.id)"><Clapperboard />{{ say('导演台构图', 'Stage shot') }}</UiButton>
            <UiButton variant="default" size="sm" @click="emit('edit', selected.node.id)"><Video />{{ say('生成视频', 'Generate video') }}</UiButton>
            </div>
          </div>
        </aside>
      </div>
    </div>
    <Teleport v-if="reviewTarget" :to="reviewTarget">
      <section class="story-review">
        <template v-if="review === 'refine' && selected">
          <strong>{{ selected.node.title }}</strong>
          <p v-if="refining" role="status">{{ say('正在结合相邻镜头润色画面与运镜…', 'Refining the scene and motion with the surrounding shots…') }}</p>
          <template v-else-if="refineError">
            <p role="alert" class="failed">{{ refineError }}</p>
            <UiButton variant="secondary" size="sm" :disabled="busy || inProgress" @click="refine">{{ say('重试', 'Retry') }}</UiButton>
          </template>
          <div v-else-if="suggestion" class="suggestion">
            <p>{{ suggestion.prompt }}</p><small>{{ suggestion.motion }} · {{ suggestion.duration }}s</small>
            <div class="row">
              <UiButton variant="default" size="sm" :disabled="busy || inProgress" @click="useSuggestion">{{ say('应用建议', 'Apply') }}</UiButton>
              <UiButton variant="ghost" size="sm" @click="review = ''">{{ say('保留原稿', 'Keep original') }}</UiButton>
            </div>
          </div>
        </template>
        <template v-else-if="review === 'generate'">
          <p>{{ say('只提交下列未生成的草稿，使用已配置的模型，可能产生费用。其余镜头请检查提示词、输入素材和模型设置。', 'Only the drafts below will run. Provider charges may apply. Check prompts, inputs and models for other shots.') }}</p>
          <div v-for="step in steps" :key="step.nodeId" class="review">
            <strong>{{ items.find(item => item.node.id === step.nodeId)?.node.title }}</strong> · {{ step.model }} · {{ step.video?.duration === -1 ? 'Auto' : step.video?.duration + 's' }}
            <p>{{ step.prompt }}</p>
          </div>
          <UiButton variant="default" size="sm" :disabled="!steps.length || workflowBusy || busy" @click="review = ''; emit('generate')">{{ say(`确认生成 ${steps.length} 镜`, `Generate ${steps.length} shots`) }}</UiButton>
        </template>
        <template v-else-if="review === 'frames'">
          <p>{{ say('每个镜头生成一张图片，完成后自动放回画布并设为首帧。视频需要另行生成，模型服务可能收费。', 'Each image will appear on the canvas as the shot’s first frame. Videos are generated separately. Provider charges may apply.') }}</p>
          <UiNativeSelect v-if="imageModels.length" as-child><select :value="chosenModel?.value" :aria-label="say('生图模型', 'Image model')" @change="imageModel = ($event.target as HTMLSelectElement).value">
            <option v-for="model in imageModels" :key="model.value" :value="model.value">{{ model.label }}</option>
          </select></UiNativeSelect>
          <p v-else class="failed" role="alert">{{ say('请在「设置 → 模型服务」中启用生图模型。', 'Enable an image model in Settings → Model Providers.') }}</p>
          <div v-for="item in toDraw" :key="item.node.id" class="review"><strong>{{ item.node.title }}</strong><p>{{ item.node.prompt }}</p></div>
          <div class="row">
            <UiButton variant="default" size="sm" class="confirm-frames" :disabled="!toDraw.length || !chosenModel || workflowBusy || busy" @click="drawFrames">{{ say(`确认生成 ${toDraw.length} 张图`, `Generate ${toDraw.length} images`) }}</UiButton>
            <UiButton variant="ghost" size="sm" @click="review = ''">{{ say('取消', 'Cancel') }}</UiButton>
          </div>
        </template>
      </section>
    </Teleport>
  </section>
</template>

<style scoped>
.story:focus-visible { outline: 1px solid var(--studio-accent-border); outline-offset: -1px; }
.story { display: flex; flex: 1; flex-direction: column; min-width: 0; min-height: 0; container: storyboard / inline-size; background: var(--ui-canvas); font-size: 13px; }
.story-tools, .row, .rail-buttons, .check-row { display: flex; align-items: center; gap: 6px; }
.story-tools { flex-wrap: wrap; background: var(--ui-surface); padding: 8px 14px; border-bottom: 1px solid var(--ui-stroke); gap: 4px; }
.story-tools [aria-pressed=true] { background: var(--ui-field); color: var(--ui-accent-ink); }
.grow { flex: 1; }
.story h2, .story p { margin: 0; }
.story h2 { font-weight: 600; font-size: 15px; }
.story p, .story small, .progress-text { color: var(--ui-muted); font-size: 12px; line-height: 1.6; }
.story p { overflow-wrap: anywhere; }
.story-body, .detail { display: grid; min-height: 0; min-width: 0; flex: 1; grid-template-columns: clamp(205px, 22cqi, 300px) minmax(0, 1fr); }
.story-rail, .properties { min-width: 0; min-height: 0; background: var(--ui-surface); }
.story-rail { display: flex; flex-direction: column; border-right: 1px solid var(--ui-stroke); }
.linked { margin: 0 12px 4px; }
.story .story-tools input.rename-sequence { width: clamp(98px, 13cqi, 215px); height: 30px; }
.rail-heading > span { font-weight: 550; color: var(--ui-ink); }
.rail-heading small { font: 11px var(--studio-mono); background: var(--ui-field); border-radius: 4px; padding: 2px 5px; }
.shots { overflow-y: auto; flex: 1; margin: 0; padding: 0 8px 8px; list-style: none; }
.shots li { margin: 4px 0; }
.shots li.dropping { outline: 2px dashed var(--ui-accent-ink); border-radius: 10px; }
.shot-card { width: 100%; display: grid; grid-template-columns: 12px minmax(54px, 34%) minmax(0, 1fr); gap: 6px; align-items: center; padding: 10px 7px; border-radius: 10px; border: 1px solid transparent; background: transparent; text-align: left; color: inherit; cursor: pointer; }
.shot-card:hover { background: var(--ui-field); }
.grip { cursor: grab; color: var(--ui-muted); }
.thumb { position: relative; display: grid; place-items: center; aspect-ratio: 1.55; overflow: hidden; border-radius: 6px; background: var(--ui-field); color: var(--ui-muted); }
.thumb :is(img,video) { position: absolute; inset: 0; width: 100%; height: 100%; object-fit: cover; pointer-events: none; }
.thumb b { position: absolute; left: 3px; bottom: 3px; font: 10px ui-monospace, monospace; background: #101118ba; color: white; border-radius: 3px; padding: 2px 4px; }
.shot-info, .shot-info > *, .frames small { display: block; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.shot-info strong { font-size: 13px; font-weight: 550; }
.shot-info .ready { color: var(--ui-accent-ink); }
.story .failed { color: var(--app-danger); }
.rail-buttons { border-top: 1px solid var(--ui-stroke); padding: 8px 4px; justify-content: center; }
.batch-bar { display: grid; gap: 6px; padding: 0 12px 12px; }
.setup-inner, .shot-form { display: grid; gap: 14px; }
.check-row, .review { padding: 12px; background: var(--ui-surface); border-radius: 8px; overflow-wrap: anywhere; }
.check-row { cursor: pointer; }
.check-row span { flex: 1; }
.detail { grid-template-columns: minmax(0, 1fr) clamp(280px, 28cqi, 400px); }
.viewer, .properties { overflow: auto; }
.viewer { display: flex; flex-direction: column; min-width: 0; padding: 0 16px max(16px, min(45vh, var(--assistant-inset, 0px))); }
.properties { border-left: 1px solid var(--ui-stroke); }
.shot-form label { display: grid; gap: 6px; color: var(--ui-muted); font-size: 12px; }
.story :is(input:not([type=checkbox]),textarea) { min-width: 0; width: 100%; color: var(--ui-ink); }
.story textarea { resize: vertical; }
.monitor { flex: 1; display: grid; place-items: center; position: relative; background: var(--studio-matte); border-radius: 5px; min-height: 190px; overflow: hidden; }
.monitor :is(img,video) { position: absolute; inset: 0; width: 100%; height: 100%; object-fit: contain; }
.shot-caption { overflow-wrap: anywhere; color: var(--ui-muted); }
.shot-caption strong { font: 14px ui-monospace, monospace; color: var(--ui-ink); }
.placeholder { display: grid; padding: 24px; text-align: center; justify-items: center; gap: 12px; color: var(--ui-muted); }
.frames { display: flex; gap: 8px; overflow: auto; flex: none; }
.frames img { width: 100%; height: 66px; border-radius: 6px; object-fit: cover; }
.reference video { width: 100%; max-height: 200px; }
@container storyboard (max-width: 850px) {
  .detail { display: block; overflow: auto; }
  .properties { border-left: none; }
  .viewer { overflow: visible; }
}
@container storyboard (max-width: 600px) {
  .story-body { grid-template-columns: 1fr; grid-template-rows: auto minmax(0, 1fr); }
  .story-rail { display: grid; grid-template-columns: minmax(0, 1fr) auto; border-right: none; }
  .shots { grid-column: 1 / -1; display: flex; gap: 4px; overflow: auto; padding-bottom: 0; }
  .shots li { min-width: 175px; }
  .shot-card { padding: 5px; }
  .rail-heading { display: none; }
  .rail-buttons, .batch-bar { padding: 4px; }
}
.story-body.solo, .detail.expanded { grid-template-columns: minmax(0,1fr); grid-template-rows: minmax(0,1fr); }
.sequence-mark, .setup-icon { color: var(--ui-accent-ink); margin-inline: 3px; }
.divider { width: 1px; height: 16px; background: var(--ui-stroke); margin-inline: 5px; }
.story-tools :deep(.sequence-pick) { height: 30px; font-weight: 550; background: transparent; padding-left: 6px; width: clamp(98px, 13cqi, 215px); }
.story-tools :deep(.sequence-pick:hover) { background: var(--ui-field); }
.progress-text { display: flex; align-items: center; gap: 8px; margin-left: 8px; font-variant-numeric: tabular-nums; }
.rail-heading { display: flex; align-items: center; gap: 5px; color: var(--ui-muted); padding: 9px 16px 4px; }
.rail-heading svg { flex: none; }
.story .ready { color: var(--ui-accent-ink); }
.shot-info small, .shot-caption small { display: flex; gap: 5px; align-items: center; }
.shot-info small::before, .shot-caption small::before { display: inline-block; content: ''; width: 5px; height: 5px; border-radius: 50%; background: currentColor; }
.story .thumb { background: linear-gradient(135deg,var(--ui-stroke),var(--ui-field)); }
.shot-card { gap: 9px; padding: 9px 7px; border-radius: 8px; }
.shot-card[aria-current=true] { background: var(--studio-selection); border-color: var(--studio-accent-border); }
.shot-card[aria-current=true] .grip { color: var(--ui-accent-ink); }
.shot-info { display: grid; gap: 3px; }
.setup { overflow: auto; display: flex; align-items: safe center; justify-content: center; padding: clamp(14px, 3cqi, 30px); }
.setup-inner { width: min(100%, 740px); min-width: 0; margin: auto; gap: 15px; }
.setup-inner h2 { font-size: 19px; letter-spacing: .01em; }
.setup.planning .setup-inner { margin-top: 0; }
.story-start { display: grid; justify-items: center; text-align: center; gap: 10px; }
.story-start .row { flex-wrap: wrap; justify-content: center; }
.story-review { display: grid; grid-template-columns: minmax(0, 1fr); padding: 12px; gap: 10px; font-size: 13px; overflow-wrap: anywhere; }
.story-review p { margin: 0; color: var(--ui-muted); font-size: 12px; line-height: 1.6; }
.story-review .failed { color: var(--app-danger); }
.story-review .review { background: var(--ui-field); }
.story-review .row { flex-wrap: wrap; }
.assist { margin-top: -6px; }
.suggestion { display: grid; gap: 8px; padding: 10px; border-radius: 8px; background: var(--studio-selection); }
.suggestion p { color: var(--ui-ink); }
.check-row { gap: 12px; }
.check-row:has(:checked) { background: var(--app-accent-soft); }
.check-row img, .check-row video { width: 72px; height: 44px; object-fit: cover; border-radius: 4px; }
.contact-sheet { overflow: auto; padding: 0 clamp(16px, 3cqi, 40px) 32px; }
.sheet-head { position: sticky; top: 0; z-index: 1; padding-block: 18px; background: var(--ui-canvas); gap: 14px; }
.sheet-head h2, .shot-caption > span:nth-child(2), .take-title strong { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.sheet-head h2 { max-width: 35%; }
.contact-sheet ol { display: grid; grid-template-columns: repeat(auto-fill, minmax(min(245px,100%), 1fr)); gap: 16px; margin: 0; padding: 0; list-style: none; }
.contact-sheet li { min-width: 0; overflow: hidden; border-radius: 10px; border: 1px solid var(--ui-stroke); background: var(--ui-surface); }
.contact-sheet li:is(:hover, :has([aria-current=true])) { border-color: var(--studio-accent-border); }
.contact-sheet .dropping { outline: 2px dashed var(--ui-accent-ink); }
.take { appearance: none; background: transparent; border: 0; padding: 0; display: grid; grid-template-columns: minmax(0, 1fr); color: var(--ui-ink); text-align: left; width: 100%; cursor: pointer; }
.take .thumb { aspect-ratio: 16/9; border-radius: 0; }
.take .thumb b, .plan-time { inset: 9px auto auto 9px; font: 11px var(--studio-mono); color: white; background: #000a; padding: 3px 6px; border-radius: 4px; }
.plan-time { position: absolute; inset: auto 9px 9px auto; }
.take-title, .take-links { display: flex; justify-content: space-between; align-items: center; gap: 8px; padding: 11px 13px 6px; }
.take-title small { white-space: nowrap; }
.take-desc { display: -webkit-box; -webkit-line-clamp: 2; -webkit-box-orient: vertical; margin: 0 13px; font-size: 12px; line-height: 19px; color: var(--ui-muted); overflow: hidden; height: 38px; overflow-wrap: anywhere; }
.take-links { padding: 6px; gap: 0; margin-top: 10px; border-top: 1px solid var(--ui-stroke); }
.shot-caption { height: 52px; flex: none; gap: 4px; color: var(--ui-ink); }
.shot-caption strong { background: var(--app-accent-soft); color: var(--ui-accent-ink); padding: 3px 6px; border-radius: 4px; margin-right: 5px; font-size: 11px; }
.shot-caption small { white-space: nowrap; }
.monitor::after { content: ''; position: absolute; inset: 12px; pointer-events: none; --line: linear-gradient(color-mix(in srgb, var(--ui-ink) 28%, transparent) 0 0); background: var(--line) top left, var(--line) top right, var(--line) bottom right, var(--line) bottom left, var(--line) top left, var(--line) top right, var(--line) bottom right, var(--line) bottom left; background-size: 12px 1px,12px 1px,12px 1px,12px 1px,1px 12px,1px 12px,1px 12px,1px 12px; background-repeat: no-repeat; }
.frames { padding: 12px 0 0; }
.frames button { display: grid; place-items: center; position: relative; flex: 0 0 105px; height: 62px; overflow: hidden; cursor: pointer; border-radius: 5px; background: var(--ui-field); color: var(--ui-muted); border: 1px solid var(--ui-stroke); }
.frames button[aria-pressed=true] { border-color: var(--ui-accent-ink); }
.frames small { position: absolute; bottom: 3px; left: 3px; padding: 1px 4px; font-size: 10px; color: #fff; background: #000b; border-radius: 4px; }
.reference { margin-top: 12px; }
.shot-form { gap: 12px; padding: 16px 18px 0; min-height: 100%; grid-template-rows: auto; align-content: start; }
.shot-form h2 { font-size: 14px; gap: 9px; margin-bottom: 4px; }
.shot-form h2 svg { color: var(--ui-accent-ink); }
.shot-form .length-field { display: flex; align-items: center; justify-content: space-between; gap: 10px; }
.shot-form .length-field input { max-width: 80px; }
.motion-options { display: flex; flex-wrap: wrap; gap: 4px; margin-top: -6px; }
.motion-options button { padding: 4px 8px; height: 24px; border: 1px solid var(--ui-stroke); color: var(--ui-muted); font-size: 11px; }
.motion-options button[aria-pressed=true] { border-color: var(--studio-accent-border); color: var(--ui-accent-ink); background: var(--app-accent-soft); }
.shot-commands { position: sticky; bottom: 0; background: var(--ui-surface); border-top: 1px solid var(--ui-stroke); display: flex; flex-wrap: wrap; gap: 8px; padding: 14px 0 16px; }
.shot-commands button { flex: 1; }
.expanded .viewer { height: 100%; }
@container storyboard (max-width: 980px) {
  .progress-text { display: none; }
  .story-tools { gap: 2px; }
  .story-tools button { padding-inline: 7px; }
}
@container storyboard (max-width: 600px) { .sheet-head small { display: none; } }
</style>
