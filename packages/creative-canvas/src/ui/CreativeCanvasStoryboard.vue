<script setup lang="ts">
import { computed, ref, useId, watch } from 'vue'
import { useI18n } from 'vue-i18n'
import type { CanvasEdge, CanvasNode } from '../document'
import { useCanvasHost } from '../host-ui'

interface StoryboardItem {
  edge: CanvasEdge
  node: CanvasNode
  first?: CanvasNode
  last?: CanvasNode
  references: CanvasNode[]
  motionReferences?: CanvasNode[]
}

const props = defineProps<{
  sequence: CanvasNode
  items: StoryboardItem[]
  candidates: CanvasNode[]
}>()
const emit = defineEmits<{
  (event: 'add', id: string): void
  (event: 'create'): void
  (event: 'move', edgeId: string, offset: number): void
  (event: 'remove', edgeId: string): void
  (event: 'edit', nodeId: string): void
  (event: 'preview', nodeId: string): void
  (event: 'close'): void
}>()

const { locale } = useI18n()
const { ui: { UiButton, UiCollapsible, UiCollapsibleContent, UiCollapsibleTrigger, UiNativeSelect } } = useCanvasHost()
const say = (zh: string, en: string) => locale.value.startsWith('zh') ? zh : en
const titleId = useId()
const candidateId = ref('')
const availableVideos = computed(() => {
  const included = new Set(props.items.map(item => item.node.id))
  return props.candidates.filter(candidate => candidate.kind === 'video' && !included.has(candidate.id))
})
const canAddVideo = computed(() => availableVideos.value.some(candidate => candidate.id === candidateId.value))
const timing = computed(() => {
  let total = 0
  let unset = 0
  for (const { node } of props.items) {
    if (node.video) total += node.video.duration
    else unset += 1
  }
  return { total, unset }
})
const shots = computed(() => props.items.map(item => ({ ...item, inputs: shotInputs(item) })))

watch(() => props.sequence.id, () => { candidateId.value = '' })
watch(availableVideos, videos => {
  if (!videos.some(video => video.id === candidateId.value)) candidateId.value = ''
})

function addVideo () {
  if (!canAddVideo.value) return
  emit('add', candidateId.value)
  candidateId.value = ''
}

function shotInputs (item: StoryboardItem) {
  const inputs: Array<{ key: string; label: string; image?: CanvasNode }> = []
  const frames = item.node.video?.mode === 'frames'
  if (item.first || frames) inputs.push({ key: 'first', label: say('首帧', 'First frame'), image: item.first })
  if (item.last || frames) inputs.push({ key: 'last', label: say('尾帧', 'Last frame'), image: item.last })
  item.references.forEach((image, index) => {
    inputs.push({ key: `reference-${index}`, label: say(`参考图 ${index + 1}`, `Reference ${index + 1}`), image })
  })
  return inputs
}

function noImageInputs (node: CanvasNode) {
  if (node.video?.mode === 'text') return say('纯文本', 'Text only')
  if (node.video?.mode === 'references') return say('尚未选择参考图', 'No reference images selected')
  return say('无图片输入', 'No image inputs')
}

function shotStatus (node: CanvasNode) {
  if (node.status === 'queued') return say('排队中', 'Queued')
  if (node.status === 'running') return say('生成中', 'Generating')
  if (node.status === 'error') return say('生成失败', 'Failed')
  return node.src ? say('可预览', 'Ready') : say('草稿', 'Draft')
}

function seconds (duration: number) {
  return say(`${duration} 秒`, `${duration} s`)
}

function motionReferenceAvailability (node: CanvasNode) {
  return node.src ? '' : say('预览暂不可用', 'Preview unavailable')
}
</script>

<template>
  <section class="storyboard-inspector" :aria-labelledby="titleId">
    <header class="storyboard-header">
      <div>
        <p class="storyboard-caption">{{ say('分镜序列', 'Storyboard') }}</p>
        <h2 :id="titleId">{{ sequence.title }}</h2>
      </div>
      <UiButton type="button" variant="ghost" size="icon-xs" :aria-label="say('关闭', 'Close')" @click="emit('close')">×</UiButton>
    </header>

    <dl class="sequence-summary" aria-live="polite">
      <div><dt>{{ say('镜头数', 'Shots') }}</dt><dd>{{ items.length }}</dd></div>
      <div>
        <dt>{{ say('计划总时长', 'Planned duration') }}</dt>
        <dd>
          {{ timing.unset && timing.unset === items.length ? '—' : seconds(timing.total) }}
          <small v-if="timing.unset">{{ say(`${timing.unset} 镜时长未知`, `${timing.unset} with unknown duration`) }}</small>
        </dd>
      </div>
    </dl>

    <div class="shot-picker">
      <label>
        <span>{{ say('已有视频节点', 'Existing video node') }}</span>
        <UiNativeSelect as-child><select v-model="candidateId" :disabled="!availableVideos.length">
          <option value="" disabled>{{ availableVideos.length ? say('选择视频', 'Select a video') : say('没有可加入的视频', 'No videos to add') }}</option>
          <option v-for="candidate in availableVideos" :key="candidate.id" :value="candidate.id">
            {{ candidate.title }} · {{ shotStatus(candidate) }}
          </option>
        </select></UiNativeSelect>
      </label>
      <div class="picker-actions">
        <UiButton type="button" variant="secondary" size="sm" :disabled="!canAddVideo" @click="addVideo">{{ say('加入分镜', 'Add to storyboard') }}</UiButton>
        <UiButton type="button" variant="default" size="sm" @click="emit('create')">{{ say('新建镜头', 'Create shot') }}</UiButton>
      </div>
    </div>

    <p v-if="!shots.length" class="storyboard-caption">{{ say('添加已有视频或新建镜头，开始安排分镜。', 'Add a video or create a shot to start the sequence.') }}</p>
    <ol v-else class="shot-list" role="list">
      <li v-for="(item, index) in shots" :key="item.edge.id" class="shot-card">
        <header class="shot-heading">
          <span class="shot-number" aria-hidden="true">{{ index + 1 }}</span>
          <div>
            <h3><span class="sr-only">{{ say(`第 ${index + 1} 镜，`, `Shot ${index + 1}, `) }}</span>{{ item.node.title }}</h3>
            <p class="storyboard-caption">{{ shotStatus(item.node) }} · {{ item.node.video ? seconds(item.node.video.duration) : say('时长未知', 'Duration unknown') }}</p>
          </div>
        </header>
        <p v-if="item.node.prompt" class="shot-prompt">{{ item.node.prompt }}</p>
        <ul v-if="item.inputs.length" class="shot-inputs" role="list" :aria-label="say('图片输入', 'Image inputs')">
          <li v-for="input in item.inputs" :key="input.key" class="shot-input">
            <img v-if="input.image?.src" :src="input.image.src" alt="" loading="lazy" decoding="async">
            <div>
              <span class="storyboard-caption">{{ input.label }}</span>
              <span>{{ input.image?.title ?? say('未选择', 'Unset') }}</span>
            </div>
          </li>
        </ul>
        <p v-else class="storyboard-caption">{{ noImageInputs(item.node) }}</p>
        <UiCollapsible v-if="item.motionReferences?.length" class="motion-reference-section">
          <UiCollapsibleTrigger class="motion-reference-trigger">{{ say(`运镜参考（${item.motionReferences.length}）`, `Motion references (${item.motionReferences.length})`) }}</UiCollapsibleTrigger>
          <UiCollapsibleContent>
            <p class="storyboard-caption">{{ say('仅供构图与镜头运动参考，不会上传到生成模型。', 'For composition and camera-motion guidance only; these clips are not uploaded to the generation model.') }}</p>
            <ul class="motion-reference-list" role="list">
              <li v-for="reference in item.motionReferences" :key="reference.id" class="motion-reference-item">
                <span class="motion-reference-title">{{ reference.title }}</span>
                <span v-if="!reference.src" class="storyboard-caption">{{ motionReferenceAvailability(reference) }}</span>
                <UiButton v-else type="button" variant="secondary" size="xs"
                  :aria-label="say(`预览运镜参考：${reference.title}`, `Preview motion reference: ${reference.title}`)"
                  @click="emit('preview', reference.id)">{{ say('预览', 'Preview') }}</UiButton>
              </li>
            </ul>
          </UiCollapsibleContent>
        </UiCollapsible>
        <div class="shot-actions">
          <UiButton type="button" variant="secondary" size="xs"
            :aria-label="say(`编辑参数（第 ${index + 1} 镜）`, `Edit settings for shot ${index + 1}`)" @click="emit('edit', item.node.id)">{{ say('编辑参数', 'Edit settings') }}</UiButton>
          <UiButton v-if="item.node.src" type="button" variant="secondary" size="xs"
            :aria-label="say(`预览第 ${index + 1} 镜`, `Preview shot ${index + 1}`)" @click="emit('preview', item.node.id)">{{ say('预览', 'Preview') }}</UiButton>
          <div class="order-actions">
            <UiButton type="button" variant="ghost" size="icon-xs" :disabled="index === 0"
              :aria-label="say(`上移第 ${index + 1} 镜`, `Move shot ${index + 1} up`)" @click="emit('move', item.edge.id, -1)">↑</UiButton>
            <UiButton type="button" variant="ghost" size="icon-xs" :disabled="index === shots.length - 1"
              :aria-label="say(`下移第 ${index + 1} 镜`, `Move shot ${index + 1} down`)" @click="emit('move', item.edge.id, 1)">↓</UiButton>
            <UiButton type="button" variant="ghost" size="xs"
              :aria-label="say(`从分镜移除第 ${index + 1} 镜`, `Remove shot ${index + 1} from storyboard`)" @click="emit('remove', item.edge.id)">{{ say('移除', 'Remove') }}</UiButton>
          </div>
        </div>
      </li>
    </ol>
  </section>
</template>

<style scoped>
.storyboard-inspector { display: grid; gap: 12px; min-width: 0; padding: 16px; }
.storyboard-header, .shot-heading { display: flex; align-items: start; gap: 8px; }
.storyboard-header > div, .shot-heading > div { flex: 1; min-width: 0; }
.storyboard-header h2, .shot-heading h3 { margin: 0; overflow-wrap: anywhere; font-weight: 600; }
.storyboard-header h2 { font-size: 1rem; }
.storyboard-caption { margin: 0; color: var(--ui-muted); font-size: .8125rem; }
.sequence-summary {
  display: grid;
  grid-template-columns: auto minmax(0, 1fr);
  gap: 12px;
  margin: 0;
  padding: 8px 10px;
  border-radius: var(--ui-radius-sm);
  background: var(--ui-field);
}
.sequence-summary dt, .sequence-summary small { display: block; color: var(--ui-muted); font-size: .75rem; }
.sequence-summary dd { margin: 0; font-variant-numeric: tabular-nums; }
.shot-picker, .shot-picker label { display: grid; gap: 6px; min-width: 0; }
.shot-picker select, .shot-picker :deep([data-native-select-trigger]) {
  width: 100%;
  min-width: 0;
  padding: 6px 8px;
  border: 1px solid var(--ui-stroke);
  border-radius: var(--ui-radius-control);
  background: var(--ui-field);
  color: var(--ui-ink);
  font: inherit;
}
.shot-picker select:focus-visible, .shot-picker :deep([data-native-select-trigger]:focus-visible) { outline: 2px solid var(--ui-focus); outline-offset: 1px; }
.picker-actions, .shot-actions, .order-actions { display: flex; flex-wrap: wrap; gap: 4px; }
.shot-list, .shot-inputs { display: grid; gap: 8px; margin: 0; padding: 0; list-style: none; }
.shot-card { display: grid; gap: 8px; padding: 8px; border: 1px solid var(--ui-stroke); border-radius: var(--ui-radius-control); }
.shot-number {
  display: grid;
  place-items: center;
  min-width: 26px;
  min-height: 26px;
  padding-inline: 4px;
  border-radius: var(--ui-radius-sm);
  background: var(--ui-field);
  color: var(--ui-accent-ink);
  font-variant-numeric: tabular-nums;
}
.shot-prompt {
  display: -webkit-box;
  overflow: hidden;
  overflow-wrap: anywhere;
  margin: 0;
  -webkit-box-orient: vertical;
  -webkit-line-clamp: 2;
}
.shot-input { display: flex; align-items: center; gap: 8px; overflow-wrap: anywhere; }
.shot-input span { display: block; }
.shot-input img { flex: none; width: 44px; height: 36px; border-radius: var(--ui-radius-sm); object-fit: cover; }
.motion-reference-section { display: grid; gap: 8px; padding: 8px; border: 1px solid var(--ui-stroke); border-radius: var(--ui-radius-sm); }
.motion-reference-trigger { justify-self: start; padding: 0; border: 0; color: inherit; background: transparent; font: inherit; font-weight: 500; text-align: left; cursor: pointer; }
.motion-reference-list { display: grid; gap: 8px; margin: 0; padding: 0; list-style: none; }
.motion-reference-item { display: flex; align-items: center; flex-wrap: wrap; gap: 8px; }
.motion-reference-title { flex: 1 1 120px; min-width: 0; overflow-wrap: anywhere; }
</style>
