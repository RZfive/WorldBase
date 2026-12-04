<script setup lang="ts">
import UiButton from '../ui/button/Button.vue'
import UiIcon from '../ui/icon/UiIcon.vue'
import { computed, ref } from 'vue'
import { useI18n } from 'vue-i18n'

const props = defineProps<{
  isLoading: boolean
  pendingAuthCount: number
  activeTodoCount: number
}>()

const emit = defineEmits<{
  (e: 'open'): void
}>()

const { t } = useI18n()

type Position = { x: number; y: number }
type DockEdge = 'left' | 'right'

const bubbleSize = 40
const bubbleInset = 12
const snapDistance = 32
const buttonRef = ref<InstanceType<typeof UiButton> | null>(null)
const position = ref<Position | null>(null)
const dragPosition = ref<Position | null>(null)
const dockEdge = ref<DockEdge | null>(null)
const visiblePosition = computed(() => dragPosition.value ?? position.value)
const visibleDockEdge = computed(() => dragPosition.value ? null : dockEdge.value)
let pointer: { id: number; startX: number; startY: number; offsetX: number; offsetY: number } | null = null
let suppressPointerClick = false

function startDrag(event: PointerEvent) {
  if (!event.isPrimary || event.button !== 0 || pointer) return
  const button = event.currentTarget as HTMLElement
  const bounds = button.getBoundingClientRect()
  pointer = {
    id: event.pointerId,
    startX: event.clientX,
    startY: event.clientY,
    offsetX: dockEdge.value === 'right' ? bubbleSize - (bounds.right - event.clientX) : event.clientX - bounds.left,
    offsetY: event.clientY - bounds.top
  }
  suppressPointerClick = false
  button.setPointerCapture(event.pointerId)
}

function moveDrag(event: PointerEvent) {
  if (!pointer || event.pointerId !== pointer.id) return
  if (!dragPosition.value && Math.hypot(event.clientX - pointer.startX, event.clientY - pointer.startY) < 5) return

  const area = (event.currentTarget as HTMLElement).parentElement!.getBoundingClientRect()
  const horizontalRange = Math.max(1, area.width - bubbleSize)
  const verticalRange = Math.max(1, area.height - bubbleSize - 2 * bubbleInset)
  const left = event.clientX - area.left - pointer.offsetX
  const top = event.clientY - area.top - pointer.offsetY - bubbleInset
  dragPosition.value = {
    x: Math.min(1, Math.max(0, left / horizontalRange)),
    y: Math.min(1, Math.max(0, top / verticalRange))
  }
  suppressPointerClick = true
}

function finishDrag(event: PointerEvent) {
  if (!pointer || event.pointerId !== pointer.id) return
  if (dragPosition.value) {
    moveDrag(event)
    const button = event.currentTarget as HTMLElement
    const horizontalRange = button.parentElement!.clientWidth - bubbleSize
    const left = dragPosition.value.x * horizontalRange
    const right = horizontalRange - left
    dockEdge.value = Math.min(left, right) <= snapDistance ? (left <= right ? 'left' : 'right') : null
    position.value = dragPosition.value
  }
  cancelDrag(event)
}

function cancelDrag(event: PointerEvent) {
  if (pointer?.id !== event.pointerId) return
  pointer = null
  dragPosition.value = null
}

function openChat(event: MouseEvent) {
  if (event.detail === 0 || !suppressPointerClick) emit('open')
}

defineExpose({ focus: () => buttonRef.value?.$el?.focus() })

const bubbleState = computed(() => {
  if (props.pendingAuthCount > 0) return 'attention'
  if (props.isLoading) return 'working'
  if (props.activeTodoCount > 0) return 'ready'
  return 'idle'
})

const statusLabel = computed(() => {
  if (props.pendingAuthCount > 0) {
    return t('appShell.waitingAuth')
  }

  if (props.isLoading) {
    return t('appShell.running')
  }

  if (props.activeTodoCount > 0) {
    return t('appShell.pendingContinue')
  }

  return t('appShell.idle')
})

const titleText = computed(() => t('appShell.aiStatusTitle', { status: statusLabel.value }))
const ariaText = computed(() => t('appShell.aiStatusAria', { status: statusLabel.value }))
</script>

<template>
  <UiButton ref="buttonRef" variant="ghost" size="icon-lg"
    :class="['task-bubble', `task-bubble-${bubbleState}`, { 'is-dragging': dragPosition }]"
    :data-dock-edge="visibleDockEdge"
    :style="{
      '--task-bubble-size': `${bubbleSize}px`,
      '--task-bubble-inset': `${bubbleInset}px`,
      '--task-bubble-left': visiblePosition ? `calc(${visiblePosition.x} * (100% - var(--task-bubble-size)))` : undefined,
      '--task-bubble-y': visiblePosition?.y
    }"
    type="button"
    :title="titleText"
    :aria-label="ariaText"
    aria-expanded="false"
    @pointerdown="startDrag"
    @pointermove="moveDrag"
    @pointerup="finishDrag"
    @pointercancel="cancelDrag"
    @lostpointercapture="cancelDrag"
    @click="openChat"
  >
    <UiIcon :name="visibleDockEdge ? 'chevron-right' : 'bot'" class="task-bubble-icon" />
    <span class="task-bubble-dot" aria-hidden="true"></span>
  </UiButton>
</template>

<style scoped>
@reference '../../../tailwind.css';

.task-bubble {
  --task-bubble-width: var(--task-bubble-size);
  position: absolute;
  left: var(--task-bubble-left, calc(100% - var(--task-bubble-size) - var(--task-bubble-inset)));
  top: calc(var(--task-bubble-inset) + var(--task-bubble-y, 1) * (100% - var(--task-bubble-size) - 2 * var(--task-bubble-inset)));
  z-index: 36;
  width: var(--task-bubble-width);
  height: var(--task-bubble-size);
  border: 1px solid var(--app-border-strong);
  border-radius: 999px;
  corner-shape: round;
  color: var(--app-text-strong);
  background: var(--app-panel-strong);
  box-shadow: 0 2px 8px rgb(0 0 0 / 12%);
  cursor: grab;
  touch-action: none;
  user-select: none;
  transition: left 180ms ease-out, top 180ms ease-out, width 180ms ease-out, border-radius 180ms ease-out;
}

.task-bubble.is-dragging {
  cursor: grabbing;
  transition: none;
}

.task-bubble[data-dock-edge] {
  --task-bubble-width: 24px;
}

.task-bubble[data-dock-edge='left'] {
  left: 0;
  border-radius: 0 10px 10px 0;
}

.task-bubble[data-dock-edge='right'] {
  left: calc(100% - var(--task-bubble-width));
  border-radius: 10px 0 0 10px;
}

.task-bubble[data-dock-edge='right'] .task-bubble-icon {
  transform: rotate(180deg);
}

.task-bubble-dot {
  position: absolute;
  bottom: 4px;
  left: 50%;
  width: 6px;
  height: 6px;
  translate: -50% 0;
  border-radius: 50%;
  corner-shape: round;
  background: var(--task-bubble-status, transparent);
}

.task-bubble-working {
  --task-bubble-status: var(--app-accent-strong);
}

.task-bubble-working .task-bubble-dot,
.task-bubble-attention .task-bubble-dot {
  animation: task-bubble-pulse 1.6s ease-in-out infinite alternate;
}

.task-bubble-attention {
  --task-bubble-status: var(--app-warning-strong);
}

.task-bubble-ready {
  --task-bubble-status: var(--app-success);
}

@keyframes task-bubble-pulse {
  to { opacity: 0.45; }
}

@media (prefers-reduced-motion: reduce) {
  .task-bubble {
    transition: none;
  }

  .task-bubble .task-bubble-dot {
    animation: none;
  }
}
</style>
