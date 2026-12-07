<script setup lang="ts">
import { computed, ref, watch } from 'vue'
import { useI18n } from 'vue-i18n'
import type { CanvasKind, CanvasNode } from '../../../../../../packages/creative-canvas/src/document'
import UiButton from '../ui/button/Button.vue'
import UiIcon from '../ui/icon/UiIcon.vue'
import UiPopover from '../ui/popover/Popover.vue'
import UiPopoverContent from '../ui/popover/PopoverContent.vue'
import UiPopoverTrigger from '../ui/popover/PopoverTrigger.vue'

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
      sequence: '序列'
    },
    kindDescriptions: {
      note: '记录想法、提示词或说明',
      image: '生成、编辑或添加图片',
      video: '添加或生成视频镜头',
      audio: '根据文本生成配音或添加音频',
      director: '规划构图、镜头与调度',
      sequence: '组织连续分镜和后续画面'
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
      sequence: 'Sequence'
    },
    kindDescriptions: {
      note: 'Capture an idea, prompt, or instruction',
      image: 'Generate, edit, or add an image',
      video: 'Add or generate a video shot',
      audio: 'Generate narration from text or add audio',
      director: 'Plan composition, shots, and staging',
      sequence: 'Arrange a continuous storyboard'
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

const NODE_KIND_OPTIONS: ReadonlyArray<{ kind: CanvasKind; icon: string }> = [
  { kind: 'note', icon: 'pencil' },
  { kind: 'image', icon: 'image' },
  { kind: 'video', icon: 'play' },
  { kind: 'audio', icon: 'headphones' },
  { kind: 'director', icon: 'flag' },
  { kind: 'sequence', icon: 'layers' }
]

const { locale } = useI18n()
const copy = computed(() => COPY[locale.value.toLowerCase().startsWith('zh') ? 'zh' : 'en'])

const createOpen = ref(false)
const canPreviewSelected = computed(() => {
  const kind = props.selected?.kind
  return kind !== undefined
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
    <UiPopover :open="createOpen" @update:open="setCreateOpen">
      <UiPopoverTrigger as-child>
        <UiButton
          variant="default"
          size="xs"
          type="button"
          class="create-trigger"
          :aria-label="copy.newNode"
          :title="copy.newNode"
        >
          <span class="create-plus" aria-hidden="true">＋</span>
          <span>{{ copy.newNode }}</span>
        </UiButton>
      </UiPopoverTrigger>
      <UiPopoverContent
        class="node-popover"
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
            <span class="node-option-icon"><UiIcon :name="option.icon" /></span>
            <span class="node-option-copy">
              <span class="node-option-title">{{ kindLabel(option.kind) }}</span>
              <span class="node-option-description">{{ copy.kindDescriptions[option.kind] }}</span>
            </span>
          </UiButton>
        </div>
      </UiPopoverContent>
    </UiPopover>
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
        ><UiIcon name="pencil" /> {{ locale.startsWith('zh') ? '参数' : 'Properties' }}</UiButton>
        <UiButton
          variant="ghost"
          size="xs"
          type="button"
          class="action-button"
          :aria-label="copy.duplicate"
          :title="copy.duplicate"
          @click="duplicateSelected"
        ><UiIcon name="copy" /></UiButton>
        <UiButton
          v-if="canPreviewSelected"
          variant="ghost"
          size="xs"
          type="button"
          class="action-button"
          :aria-label="copy.preview"
          :title="copy.preview"
          @click="previewSelected"
        ><UiIcon name="search" /><span class="action-label">{{ copy.preview }}</span></UiButton>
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
        ><UiIcon name="play" /> {{ copy.imageToVideo }}</UiButton>
        <UiButton
          v-if="selected.status === 'error'"
          variant="ghost"
          size="xs"
          type="button"
          class="action-button action-retry"
          :aria-label="copy.retry"
          :title="copy.retry"
          @click="retrySelected"
        ><UiIcon name="refresh" /> {{ copy.retry }}</UiButton>

        </template>
        <UiButton
          variant="ghost"
          size="icon-xs"
          type="button"
          class="action-button delete-action"
          :aria-label="copy.remove"
          :title="copy.remove"
          @click="emit('remove')"
        ><UiIcon name="trash" /></UiButton>
      </div>
    </template>
    <span v-if="$slots.tools" class="toolbar-divider" aria-hidden="true"></span>
    <slot name="tools" />
  </div>
</template>

<style scoped>
@reference '../../../tailwind.css';

.canvas-actions {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 4px;
  width: fit-content;
  max-width: 100%;
  min-height: 42px;
  padding: 4px 5px;
  border: 1px solid var(--ui-stroke);
  border-radius: var(--ui-radius-control);
  background: var(--ui-floating);
  color: var(--ui-ink);
  box-shadow: 0 1px 2px rgb(0 0 0 / 0.04);
}

.create-trigger {
  flex-shrink: 0;
}

.create-plus {
  font-size: 15px;
  font-weight: 600;
  line-height: 1;
}

.toolbar-divider {
  align-self: stretch;
  width: 1px;
  min-height: 24px;
  margin: 1px 2px;
  background: var(--ui-stroke);
}

.context-actions {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 2px;
  min-width: 0;
}

.action-button {
  gap: 4px;
  color: var(--app-text-muted);
  font-size: 12px;
}

.action-button:hover {
  color: var(--app-text-strong);
}

.action-retry {
  color: var(--app-warning);
}

.delete-action {
  color: var(--app-danger);
}

.delete-action:hover {
  background: var(--app-danger-soft);
  color: var(--app-danger);
}

.node-popover[data-slot='popover-content'] {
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
  color: var(--ui-accent-ink);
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
