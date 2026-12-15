<script setup lang="ts">
import { computed, ref, watch } from 'vue'
import { useI18n } from 'vue-i18n'
import { AudioLines, ChevronDown, Clapperboard, Copy, Eye, Film, Image, Plus, RefreshCw, SlidersHorizontal, StickyNote, Trash2, Video } from '@lucide/vue'
import type { CanvasKind, CanvasNode } from '../document'
import { useCanvasHost } from '../host-ui'

const props = defineProps<{
  selected: CanvasNode | null
  selectedCount: number
}>()

const emit = defineEmits<{
  (event: 'add', kind: CanvasKind): void
  (event: 'edit', id: string): void
  (event: 'remove'): void
  (event: 'duplicate', id: string): void
  (event: 'image-to-video', id: string): void
  (event: 'retry', id: string): void
  (event: 'preview', id: string): void
}>()

interface ActionCopy {
  toolbar: string
  newNode: string
  createTitle: string
  kindLabels: Record<CanvasKind, string>
  kindDescriptions: Record<CanvasKind, string>
  selectedActions: string
  duplicate: string
  remove: string
  preview: string
  imageToVideo: string
  retry: string
  needsImage: string
}

const COPY: Record<'zh' | 'en', ActionCopy> = {
  zh: {
    toolbar: '画布操作',
    newNode: '新建节点',
    createTitle: '新建节点',
    kindLabels: {
      note: '笔记',
      image: '图片',
      video: '视频',
      audio: '音频',
      director: '导演',
      sequence: '分镜'
    },
    kindDescriptions: {
      note: '记录想法、提示词或说明',
      image: '生成、编辑或添加图片',
      video: '添加或生成视频镜头',
      audio: '根据文本生成配音或添加音频',
      director: '用 AI 布景，调整机位和灯光',
      sequence: '用 AI 拆解故事，规划镜头和首帧'
    },
    selectedActions: '所选节点操作',
    duplicate: '复制',
    remove: '删除',
    preview: '预览',
    imageToVideo: '图生视频',
    retry: '重试',
    needsImage: '需要图片'
  },
  en: {
    toolbar: 'Canvas actions',
    newNode: 'New node',
    createTitle: 'New node',
    kindLabels: {
      note: 'Note',
      image: 'Image',
      video: 'Video',
      audio: 'Audio',
      director: 'Director',
      sequence: 'Storyboard'
    },
    kindDescriptions: {
      note: 'Capture an idea, prompt, or instruction',
      image: 'Generate, edit, or add an image',
      video: 'Add or generate a video shot',
      audio: 'Generate narration from text or add audio',
      director: 'Stage a scene with AI, adjust camera and lights',
      sequence: 'Plan shots and opening frames with AI'
    },
    selectedActions: 'Selected node actions',
    duplicate: 'Duplicate',
    remove: 'Delete',
    preview: 'Preview',
    imageToVideo: 'Image to video',
    retry: 'Retry',
    needsImage: 'An image is required'
  }
}

const NODE_KIND_OPTIONS = [
  { kind: 'image', icon: Image },
  { kind: 'video', icon: Video },
  { kind: 'audio', icon: AudioLines },
  { kind: 'note', icon: StickyNote },
  { kind: 'director', icon: Clapperboard },
  { kind: 'sequence', icon: Film },
] as const

const { locale } = useI18n()
const { ui: { UiButton, UiPopover, UiPopoverContent, UiPopoverTrigger } } = useCanvasHost()
const copy = computed(() => COPY[locale.value.toLowerCase().startsWith('zh') ? 'zh' : 'en'])

const zh = computed(() => locale.value.startsWith('zh'))
const newShot = computed(() => zh.value ? '新建镜头' : 'New shot')
const stage = computed(() => zh.value ? '导演台' : 'Director')
const newBoard = computed(() => zh.value ? '新建分镜' : 'New storyboard')
const editLabel = computed(() => {
  if (props.selected?.kind === 'director') return zh.value ? '进入导演台' : 'Open director'
  if (props.selected?.timeline) return zh.value ? '打开剪辑' : 'Open editor'
  if (props.selected?.kind === 'sequence') return zh.value ? '管理分镜' : 'Edit storyboard'
  return zh.value ? '参数' : 'Properties'
})
const createOpen = ref(false)
const canPreviewSelected = computed(() => {
  return !!props.selected?.src && ['image', 'video', 'audio'].includes(props.selected.kind)
})
const canImageToVideo = computed(() => props.selected?.kind === 'image' && Boolean(props.selected.src))
const imageToVideoTitle = computed(() => canImageToVideo.value ? copy.value.imageToVideo : copy.value.needsImage)

function kindLabel(kind: CanvasKind): string {
  return copy.value.kindLabels[kind]
}

function setCreateOpen(open: boolean) {
  createOpen.value = open
}

function addNode(kind: CanvasKind) {
  emit('add', kind)
  createOpen.value = false
}

function editSelected() {
  if (props.selected) emit('edit', props.selected.id)
}

function duplicateSelected() {
  if (props.selected) emit('duplicate', props.selected.id)
}

function previewSelected() {
  if (props.selected && canPreviewSelected.value) emit('preview', props.selected.id)
}

function imageToVideoSelected() {
  if (props.selected && canImageToVideo.value) emit('image-to-video', props.selected.id)
}

function retrySelected() {
  if (props.selected?.status === 'error') emit('retry', props.selected.id)
}

watch(() => props.selected?.id, () => {
  createOpen.value = false
})
</script>

<template>
  <div class="canvas-actions" role="toolbar" :aria-label="copy.toolbar">
    <div class="quick-create">
      <UiButton type="button" variant="custom" class="new-shot" :title="copy.kindDescriptions.video" :aria-label="newShot" @click="addNode('video')">
        <Plus aria-hidden="true" /><span>{{ newShot }}</span>
      </UiButton>
      <UiPopover :open="createOpen" @update:open="setCreateOpen">
        <UiPopoverTrigger as-child>
          <UiButton
            variant="custom"
            type="button"
            class="create-trigger"
            :aria-label="copy.newNode"
            :title="copy.newNode"
          >
            <ChevronDown aria-hidden="true" />
          </UiButton>
        </UiPopoverTrigger>
        <UiPopoverContent
          class="node-popover studio-portal"
          align="start"
          :side-offset="6"
          :collision-padding="8"
          :aria-label="copy.createTitle"
        >
          <div class="popover-heading">{{ copy.createTitle }}</div>
          <div class="node-options">
            <UiButton
              v-for="option in NODE_KIND_OPTIONS"
              :key="option.kind"
              variant="ghost"
              size="row"
              type="button"
              class="node-option"
              @click="addNode(option.kind)"
            >
              <span class="node-option-icon"><component :is="option.icon" :size="16" aria-hidden="true" /></span>
              <span class="node-option-copy">
                <span class="node-option-title">{{ kindLabel(option.kind) }}</span>
                <span class="node-option-description">{{ copy.kindDescriptions[option.kind] }}</span>
              </span>
            </UiButton>
          </div>
        </UiPopoverContent>
      </UiPopover>
    </div>
    <UiButton v-if="selected?.kind !== 'video'" variant="custom" type="button" class="direct-action" :title="copy.kindDescriptions.director" :aria-label="stage" @click="addNode('director')">
      <Clapperboard aria-hidden="true" /><span>{{ stage }}</span>
    </UiButton>
    <UiButton v-if="selected?.kind !== 'video' && selected?.kind !== 'image'" variant="custom" type="button" class="direct-action" :title="newBoard" :aria-label="newBoard" @click="addNode('sequence')">
      <Film aria-hidden="true" /><span>{{ copy.kindLabels.sequence }}</span>
    </UiButton>
    <slot name="assets" />

    <template v-if="selected">
      <span class="toolbar-divider" aria-hidden="true"></span>

      <div class="context-actions" role="group" :aria-label="copy.selectedActions">
        <template v-if="selectedCount === 1">
        <UiButton
          variant="ghost"
          size="xs"
          type="button"
          class="action-button"
          :aria-label="locale.startsWith('zh') ? '节点参数' : 'Node properties'"
          :title="locale.startsWith('zh') ? '节点参数' : 'Node properties'"
          @click="editSelected"
        ><SlidersHorizontal aria-hidden="true" /><span class="action-label">{{ editLabel }}</span></UiButton>
        <UiButton
          variant="ghost"
          size="xs"
          type="button"
          class="action-button"
          :aria-label="copy.duplicate"
          :title="copy.duplicate"
          @click="duplicateSelected"
        ><Copy aria-hidden="true" /></UiButton>
        <UiButton
          v-if="canPreviewSelected"
          variant="ghost"
          size="xs"
          type="button"
          class="action-button"
          :aria-label="copy.preview"
          :title="copy.preview"
          @click="previewSelected"
        ><Eye aria-hidden="true" /></UiButton>
        <UiButton
          v-if="selected.kind === 'image'"
          variant="ghost"
          size="xs"
          type="button"
          class="action-button"
          :aria-label="copy.imageToVideo"
          :title="imageToVideoTitle"
          :disabled="!canImageToVideo"
          @click="imageToVideoSelected"
        ><Video aria-hidden="true" /><span class="action-label">{{ copy.imageToVideo }}</span></UiButton>
        <UiButton
          v-if="selected.status === 'error'"
          variant="ghost"
          size="xs"
          type="button"
          class="action-button action-retry"
          :aria-label="copy.retry"
          :title="copy.retry"
          @click="retrySelected"
        ><RefreshCw aria-hidden="true" /> {{ copy.retry }}</UiButton>

        </template>
        <UiButton
          variant="ghost"
          size="icon-xs"
          type="button"
          class="action-button delete-action"
          :aria-label="copy.remove"
          :title="copy.remove + ' · Delete'"
          @click="emit('remove')"
        ><Trash2 aria-hidden="true" /></UiButton>
      </div>
    </template>
    <span v-if="$slots.tools" class="toolbar-divider" aria-hidden="true"></span>
    <slot name="tools" />
  </div>
</template>

<style scoped>
.canvas-actions {
  box-sizing: border-box;
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 3px;
  width: fit-content;
  max-width: 100%;
  min-height: 42px;
  padding: 5px;
  border: 1px solid var(--ui-stroke, #313339);
  border-radius: 12px;
  background: color-mix(in srgb, var(--ui-surface, #191a1e) 96%, transparent);
  backdrop-filter: blur(18px);
  color: var(--ui-ink, #f1f2f4);
  box-shadow: var(--ui-shadow-floating);
}
.quick-create, .context-actions { display: flex; align-items: center; gap: 2px; }
.quick-create { gap: 0; margin-right: 2px; }
.canvas-actions :deep(button) {
  display: inline-flex;
  justify-content: center;
  align-items: center;
  height: 30px;
  min-width: 30px;
  gap: 6px;
  padding: 0 8px;
  background: transparent;
  border: 0;
  border-radius: 7px;
  font-size: 12px;
  font-weight: 500;
  line-height: 1;
  color: var(--ui-muted, #a0a4ae);
  cursor: pointer;
  transition: color .14s, background .14s;
}
.canvas-actions :deep(button svg) { width: 15px; height: 15px; stroke-width: 1.8; }
.canvas-actions :deep(button:hover:not(:disabled)), .canvas-actions :deep(button[aria-expanded='true']) { background: var(--ui-field, #24262b); color: var(--ui-ink, #f1f2f4); }
.canvas-actions :deep(button:focus-visible) { outline: 2px solid var(--ui-accent-ink, #a1adeb); outline-offset: 2px; }
.canvas-actions .quick-create :deep(button) { color: var(--app-on-accent, #fff); background: var(--ui-primary, #5262b3); font-weight: 650; }
.canvas-actions .quick-create :deep(button:hover:not(:disabled)), .canvas-actions .quick-create :deep(button[aria-expanded='true']) { color: var(--app-on-accent, #fff); background: color-mix(in srgb, var(--ui-primary, #5262b3) 90%, var(--app-on-accent, #fff)); }
.canvas-actions .quick-create .new-shot { border-radius: 7px 0 0 7px; padding: 0 9px; gap: 4px; }
.canvas-actions .quick-create .create-trigger { min-width: 24px; padding: 0 4px; border-radius: 0 7px 7px 0; border-left: 1px solid color-mix(in srgb, var(--app-on-accent, #fff) 22%, transparent); }
.canvas-actions .quick-create :deep(button svg) { stroke-width: 2.25; }
.canvas-actions .direct-action, .canvas-actions :deep(.canvas-materials-button) { color: var(--ui-ink, #f1f2f4); }
.canvas-actions :deep(.canvas-materials-button[aria-expanded=true]) { color: var(--ui-accent-ink, #a1adeb); background: var(--app-accent-soft, color-mix(in srgb, var(--ui-primary, #5262b3) 16%, transparent)); }
.toolbar-divider { width: 1px; height: 18px; margin: 0 4px; background: var(--ui-stroke, #313339); }
.context-actions { flex-wrap: wrap; min-width: 0; }
.canvas-actions .action-retry { color: var(--studio-warning); }
.canvas-actions .delete-action:hover:not(:disabled) { background: #e65b6420; color: var(--app-danger); }
@container (max-width: 880px) {
  .canvas-actions .action-label { display: none; }
  .canvas-actions :deep(button) { padding-inline: 6px; }
}
@container (max-width: 620px) {
  .canvas-actions .direct-action span, .canvas-actions .toolbar-divider { display: none; }
}
.node-popover[data-slot='popover-content'] {
  background: var(--ui-floating);
  border: 1px solid var(--ui-stroke);
  box-shadow: var(--ui-shadow-floating);
  z-index: 80;
  width: 18rem;
  max-width: calc(100vw - 24px);
  padding: 6px;
  border-radius: var(--ui-radius-panel);
}

.popover-heading {
  padding: 5px 7px 7px;
  color: var(--ui-muted);
  font-size: 11px;
  font-weight: 600;
  letter-spacing: 0.03em;
  text-transform: uppercase;
}

.node-options {
  display: grid;
  gap: 2px;
}

.node-option {
  width: 100%;
  min-height: 46px;
  justify-content: flex-start;
  gap: 9px;
  padding: 6px 8px;
  border-radius: 10px;
  color: var(--ui-ink);
}

.node-option:hover {
  background: var(--ui-field);
  color: var(--ui-ink);
}

.node-option-icon {
  display: grid;
  flex: 0 0 30px;
  width: 30px;
  height: 30px;
  place-items: center;
  border-radius: 9px;
  background: var(--ui-field);
  color: var(--ui-accent-ink, #a1adeb);
  font-size: 16px;
}

.node-option-copy {
  display: grid;
  min-width: 0;
  gap: 1px;
  text-align: left;
}

.node-option-title {
  color: var(--ui-ink);
  font-size: 13px;
  font-weight: 600;
  line-height: 18px;
}

.node-option-description {
  overflow: hidden;
  color: var(--ui-muted);
  font-size: 11px;
  line-height: 15px;
  text-overflow: ellipsis;
  white-space: nowrap;
}

</style>
