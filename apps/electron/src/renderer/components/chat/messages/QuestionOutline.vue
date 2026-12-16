<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import type { QuestionNavigationEntry, QuestionAnnotationNavigationEntry } from '../types'

const props = defineProps<{
  questions: QuestionNavigationEntry[]
}>()

const emit = defineEmits<{
  (e: 'jump', payload: { messageIndex: number; annotationId?: string }): void
}>()

// Fixed navigation slots, unrelated to message heights. These same values are
// passed to CSS so gaps/padding and pointer hit testing cannot drift apart.
const ROW_HEIGHT = 16
const LIST_PADDING = 8
const LIST_INSET = 6
// At most 29 slots fit the 460px dock. Move in batches so scrolling a single
// row does not recycle buttons, with at least a few spare rows at either edge.
const WINDOW_SIZE = 48
const WINDOW_STEP = 8
const MAX_SCALE = 1.9
const INFLUENCE_RADIUS = 2.5
const TOOLTIP_WIDTH = 260
const TOOLTIP_GAP = 8
const TOOLTIP_MARGIN = 8

const listRef = ref<HTMLElement | null>(null)
const tooltipRef = ref<HTMLElement | null>(null)
const hoverPosition = ref<number | null>(null)
const selectedKey = ref<string | null>(null)
let selectedIndex = -1
const focusedIndex = ref<number | null>(null)
const windowStart = ref(0)
const virtual = computed(() => props.questions.length > WINDOW_SIZE)
const renderedRows = computed(() => {
  const count = props.questions.length
  const start = Math.max(0, Math.min(windowStart.value, count - WINDOW_SIZE))
  const end = Math.min(count, start + WINDOW_SIZE)
  const rows = props.questions.slice(start, end).map((question, offset) => ({ question, index: start + offset }))
  // Keep the native focus owner mounted if the user scrolls the rail with
  // the mouse, including when focus is on the annotation inside the button.
  const index = focusedIndex.value
  if (index != null && index < count) {
    if (index < start) rows.unshift({ question: props.questions[index], index })
    if (index >= end) rows.push({ question: props.questions[index], index })
  }
  return rows
})
const canScrollUp = ref(false)
const canScrollDown = ref(false)
const tooltipPosition = ref({ left: 0, top: 0, width: TOOLTIP_WIDTH })
const hoveredIndex = computed(() => hoverPosition.value == null ? null : Math.round(hoverPosition.value))
const hoveredQuestion = computed(() => hoveredIndex.value == null ? null : props.questions[hoveredIndex.value] || null)
let pointerY: number | null = null
let hoverFrameId: number | null = null
let disposed = false
let listResizeObserver: ResizeObserver | null = null
let observedList: HTMLElement | null = null

function lineWidth (question: QuestionNavigationEntry): number {
  // 34 * 1.9 = 64.6px: even the longest enlarged mark fits inside the 72px rail.
  return Math.min(34, 12 + question.excerpt.trim().length * 0.22)
}

function dockScale (index: number): number {
  if (hoverPosition.value == null) return 1
  const distance = Math.abs(index - hoverPosition.value)
  if (distance >= INFLUENCE_RADIUS) return 1
  // A continuous curve (also between buttons), not discrete enter/leave sizes.
  return 1 + (MAX_SCALE - 1) * (1 + Math.cos(Math.PI * distance / INFLUENCE_RADIUS)) / 2
}

function questionLineStyle (question: QuestionNavigationEntry, index: number): Record<string, string> {
  const scale = dockScale(index)
  return {
    width: `${lineWidth(question)}px`,
    transform: `scale(${scale})`,
    opacity: `${0.78 + 0.22 * (scale - 1) / (MAX_SCALE - 1)}`
  }
}

function updateTooltipPosition (bounds?: DOMRect): void {
  const index = hoveredIndex.value
  const question = hoveredQuestion.value
  const list = listRef.value
  if (disposed || !list || index == null || !question) return
  const rect = bounds ?? list.getBoundingClientRect()
  // Row indices stay absolute when the window moves; no DOM lookup or layout
  // read of a button that might still be waiting for the next Vue patch.
  const center = rect.top + LIST_PADDING + (index + 0.5) * ROW_HEIGHT - list.scrollTop
  const width = Math.min(TOOLTIP_WIDTH, Math.max(0, window.innerWidth - TOOLTIP_MARGIN * 2))
  const height = tooltipRef.value?.offsetHeight || 80
  // Anchor to the enlarged mark, not the wide button. `left` is already the
  // popup's left edge; CSS must NOT subtract another 100% of its width.
  const lineLeft = rect.right - LIST_INSET - lineWidth(question) * dockScale(index)
  const left = lineLeft - width - TOOLTIP_GAP
  const preferredLeft = left >= TOOLTIP_MARGIN ? left : rect.right - LIST_INSET + TOOLTIP_GAP
  tooltipPosition.value = {
    left: Math.max(TOOLTIP_MARGIN, Math.min(preferredLeft, window.innerWidth - width - TOOLTIP_MARGIN)),
    top: Math.max(TOOLTIP_MARGIN, Math.min(center - height / 2, window.innerHeight - height - TOOLTIP_MARGIN)),
    width
  }
}

function flushPointerPosition (): void {
  hoverFrameId = null
  const list = listRef.value
  if (disposed || pointerY == null || !list || props.questions.length === 0) return
  const rect = list.getBoundingClientRect()
  // O(1) geometry: no query/measurement of the conversation or every mark.
  const position = (pointerY - rect.top + list.scrollTop - LIST_PADDING) / ROW_HEIGHT - 0.5
  hoverPosition.value = Math.min(props.questions.length - 1, Math.max(0, position))
  updateTooltipPosition(rect)
}

function schedulePointerPosition (): void {
  if (disposed || hoverFrameId != null) return
  hoverFrameId = window.requestAnimationFrame(flushPointerPosition)
}

function handlePointerMove (event: PointerEvent): void {
  if (event.pointerType === 'touch' || pointerY === event.clientY) return
  pointerY = event.clientY
  schedulePointerPosition()
}

function clearHover (): void {
  pointerY = null
  hoverPosition.value = null
  if (hoverFrameId != null) window.cancelAnimationFrame(hoverFrameId)
  hoverFrameId = null
}

function handleFocus (index: number): void {
  focusedIndex.value = index
  // Pointer-induced focus must not snap a fractional Dock position to a row.
  if (pointerY != null) return
  hoverPosition.value = index
  updateTooltipPosition()
}

function handleFocusOut (event: FocusEvent): void {
  if (event.relatedTarget && listRef.value?.contains(event.relatedTarget as Node)) return
  focusedIndex.value = null
  if (pointerY == null) clearHover()
}

function handleKeydown (event: KeyboardEvent, index: number): void {
  const list = listRef.value
  if (!list || event.altKey || event.ctrlKey || event.metaKey) return
  const last = props.questions.length - 1
  let target: number
  let annotation = false
  switch (event.key) {
    case 'ArrowUp': target = Math.max(0, index - 1); break
    case 'ArrowDown': target = Math.min(last, index + 1); break
    case 'Home': target = 0; break
    case 'End': target = last; break
    case 'Tab': {
      // Native Tab works within the window. Bridge its edge only when the
      // adjacent button is missing, preserving annotation and exit tab stops.
      const onAnnotation = event.target !== event.currentTarget
      if (event.shiftKey ? onAnnotation : !onAnnotation && props.questions[index].annotations?.length) return
      target = index + (event.shiftKey ? -1 : 1)
      if (target < 0 || target > last || (target >= windowStart.value && target < windowStart.value + WINDOW_SIZE)) return
      annotation = event.shiftKey && Boolean(props.questions[target].annotations?.length)
      break
    }
    default: return
  }
  event.preventDefault()
  clearHover()
  const top = LIST_PADDING + target * ROW_HEIGHT
  if (top < list.scrollTop) list.scrollTop = top - LIST_PADDING
  else if (top + ROW_HEIGHT > list.scrollTop + list.clientHeight) list.scrollTop = top + ROW_HEIGHT + LIST_PADDING - list.clientHeight
  syncOutlineViewport()
  nextTick(() => {
    const button = list.querySelector<HTMLElement>(`[data-question-index="${target}"]`)
    const focusTarget = annotation ? button?.querySelector<HTMLElement>('.question-outline-annotation') : button
    if (focusTarget === document.activeElement) handleFocus(target)
    else focusTarget?.focus({ preventScroll: true })
  })
}

// The rail hides its scrollbar, so edge gradients are the only cue that rows
// extend beyond the visible dock.
const SCROLL_FADE_EPSILON = 2

function syncOutlineViewport (): void {
  const list = listRef.value
  if (!list || props.questions.length === 0) {
    windowStart.value = 0
    canScrollUp.value = false
    canScrollDown.value = false
    return
  }
  const first = Math.floor((list.scrollTop - LIST_PADDING) / ROW_HEIGHT)
  const start = (Math.floor(first / WINDOW_STEP) - 1) * WINDOW_STEP
  windowStart.value = Math.max(0, Math.min(start, props.questions.length - WINDOW_SIZE))
  canScrollUp.value = list.scrollTop > SCROLL_FADE_EPSILON
  canScrollDown.value = list.scrollTop + list.clientHeight < list.scrollHeight - SCROLL_FADE_EPSILON
}

// The v-if on the dock recreates the list element, so re-target the observer
// whenever questions render.
function syncViewportObserver (): void {
  const list = listRef.value
  if (!listResizeObserver) listResizeObserver = new ResizeObserver(syncOutlineViewport)
  if (list !== observedList) {
    if (observedList) listResizeObserver.unobserve(observedList)
    observedList = list
    if (list) listResizeObserver.observe(list)
  }
  syncOutlineViewport()
}

function handleListScroll (): void {
  syncOutlineViewport()
  if (pointerY != null) schedulePointerPosition()
  else if (hoveredIndex.value != null && listRef.value) {
    const top = LIST_PADDING + hoveredIndex.value * ROW_HEIGHT - listRef.value.scrollTop
    if (top + ROW_HEIGHT <= 0 || top >= listRef.value.clientHeight) clearHover()
    else updateTooltipPosition()
  }
}

function selectQuestion (question: QuestionNavigationEntry, index: number, annotation?: QuestionAnnotationNavigationEntry): void {
  selectedIndex = index
  selectedKey.value = question.key
  emit('jump', annotation
    ? { messageIndex: annotation.messageIndex, annotationId: annotation.id }
    : { messageIndex: question.messageIndex })
}

function annotationStatus (annotation: QuestionAnnotationNavigationEntry): string {
  return annotation.status || 'resolved'
}

// Re-measure the single popup after its text renders, for correct edge clamping.
watch(hoveredQuestion, () => { nextTick(updateTooltipPosition) })
watch([() => props.questions, () => props.questions.length], (_, [previous]) => {
  if (selectedKey.value && props.questions[selectedIndex]?.key !== selectedKey.value) {
    selectedIndex = props.questions.findIndex(question => question.key === selectedKey.value)
    if (selectedIndex < 0) selectedKey.value = null
  }
  const focus = focusedIndex.value
  if (focus != null && (!props.questions[focus] || props.questions[focus].key !== previous[focus]?.key)) {
    focusedIndex.value = null
  }
  if (pointerY != null) nextTick(schedulePointerPosition)
  else if (focusedIndex.value == null) clearHover()
  nextTick(syncViewportObserver)
})

onMounted(() => {
  syncViewportObserver()
  window.addEventListener('resize', clearHover)
  window.addEventListener('blur', clearHover)
  document.addEventListener('visibilitychange', clearHover)
})

onBeforeUnmount(() => {
  disposed = true
  clearHover()
  listResizeObserver?.disconnect()
  listResizeObserver = null
  observedList = null
  window.removeEventListener('resize', clearHover)
  window.removeEventListener('blur', clearHover)
  document.removeEventListener('visibilitychange', clearHover)
})
</script>

<template>
  <aside
    v-if="props.questions.length > 0"
    class="question-outline"
    :class="{ 'fade-top': canScrollUp, 'fade-bottom': canScrollDown }"
    :style="{ '--question-row-height': `${ROW_HEIGHT}px`, '--question-list-padding': `${LIST_PADDING}px`, '--question-list-inset': `${LIST_INSET}px` }"
    aria-label="Conversation questions"
    @pointerenter="handlePointerMove"
    @pointermove="handlePointerMove"
    @pointerleave="clearHover"
    @pointercancel="clearHover"
    @focusout="handleFocusOut"
  >
    <div ref="listRef" class="question-outline-list" :class="{ virtual }"
      :style="virtual ? { '--question-list-height': `${props.questions.length * ROW_HEIGHT}px` } : undefined"
      @scroll.passive="handleListScroll">
      <button
        v-for="{ question, index } in renderedRows"
        :key="question.key"
        class="question-outline-item"
        :data-question-index="index"
        :style="virtual ? { top: `${LIST_PADDING + index * ROW_HEIGHT}px` } : undefined"
        :class="{ hovered: hoveredIndex === index, selected: hoveredIndex == null && selectedKey === question.key }"
        type="button"
        :aria-label="question.excerpt || `Question ${index + 1}`"
        :aria-current="selectedKey === question.key ? 'true' : undefined"
        @focusin="handleFocus(index)"
        @keydown="handleKeydown($event, index)"
        @click="selectQuestion(question, index)"
      >
        <span class="question-outline-line" :style="questionLineStyle(question, index)" />
        <span
          v-if="question.annotations?.length"
          class="question-outline-annotation"
          :class="`status-${annotationStatus(question.annotations[0])}`"
          role="button"
          tabindex="0"
          :aria-label="`${question.annotations.length} annotations`"
          @click.stop="selectQuestion(question, index, question.annotations[0])"
          @keydown.enter.prevent.stop="selectQuestion(question, index, question.annotations[0])"
          @keydown.space.prevent.stop="selectQuestion(question, index, question.annotations[0])"
        >
          <span class="question-outline-annotation-dot" aria-hidden="true"></span>
          <span v-if="question.annotations.length > 1" class="question-outline-annotation-count">{{ question.annotations.length }}</span>
        </span>
      </button>
    </div>
  </aside>
  <Teleport to="body">
    <div
      v-if="hoveredQuestion"
      ref="tooltipRef"
      class="question-outline-tooltip"
      role="tooltip"
      :style="{ left: `${tooltipPosition.left}px`, top: `${tooltipPosition.top}px`, width: `${tooltipPosition.width}px` }"
    >
      <span class="question-outline-tooltip-label">{{ $t('chatUi.minimapQuestionLabel', { current: (hoveredIndex ?? 0) + 1, total: props.questions.length }) }}</span>
      <span class="question-outline-tooltip-text">{{ hoveredQuestion.excerpt || 'Untitled question' }}</span>
      <div v-if="hoveredQuestion.annotations?.length" class="question-outline-tooltip-annotations">
        <div class="question-outline-tooltip-annotation-label">{{ hoveredQuestion.annotations.length }} 个批注</div>
        <div
          v-for="annotation in hoveredQuestion.annotations.slice(0, 3)"
          :key="annotation.id"
          class="question-outline-tooltip-annotation"
          :class="`status-${annotationStatus(annotation)}`"
        >
          <span class="question-outline-tooltip-dot" aria-hidden="true"></span>
          <span>{{ annotation.excerpt }}</span>
        </div>
      </div>
    </div>
  </Teleport>
</template>

<style scoped>
@reference '../../../../tailwind.css';

.question-outline {
  position: absolute;
  top: 50%;
  right: 8px;
  z-index: 8;
  width: 84px;
  max-height: min(68%, 460px);
  transform: translateY(-50%);
  display: flex;
  flex-direction: column;
  padding: 8px 0;
  box-sizing: border-box;
  background: transparent;
  /* Keep the transparent rail click-through; marks opt back into hit testing. */
  pointer-events: none;
  --question-fade-height: 64px;
}

/* Scroll hint: a fog cover dissolving clipped rows into the chat canvas, so
   the edge reads as "more questions underneath" instead of vanishing marks.
   The solid end is slightly translucent to let covered lines peek through;
   pointer-events: none keeps covered rows hoverable and clickable. */
.question-outline::before,
.question-outline::after {
  content: '';
  position: absolute;
  z-index: 1;
  left: 0;
  right: 0;
  height: var(--question-fade-height);
  pointer-events: none;
  opacity: 0;
  transition: opacity 0.18s ease;
}

.question-outline::before {
  top: 0;
  background: linear-gradient(to bottom, color-mix(in srgb, var(--app-chat-canvas) 90%, transparent), transparent);
}

.question-outline::after {
  bottom: 0;
  background: linear-gradient(to top, color-mix(in srgb, var(--app-chat-canvas) 90%, transparent), transparent);
}

.question-outline.fade-top::before,
.question-outline.fade-bottom::after {
  opacity: 1;
}

.question-outline-list {
  width: 100%;
  min-height: 0;
  padding: var(--question-list-padding) var(--question-list-inset);
  box-sizing: border-box;
  display: flex;
  flex-direction: column;
  align-items: flex-end;
  justify-content: flex-start;
  overflow-y: auto;
  overflow-x: hidden;
  overscroll-behavior: contain;
  scrollbar-width: none;
  pointer-events: none;
}

.question-outline-list::-webkit-scrollbar {
  display: none;
}

.question-outline-list.virtual {
  position: relative;
  overflow-anchor: none;
}

.question-outline-list.virtual::before {
  content: '';
  flex: 0 0 var(--question-list-height);
}

.question-outline-list.virtual .question-outline-item {
  position: absolute;
  right: var(--question-list-inset);
}

.question-outline-item {
  position: relative;
  flex: 0 0 var(--question-row-height);
  height: var(--question-row-height);
  width: max-content;
  min-width: 12px;
  max-width: 100%;
  min-height: var(--question-row-height);
  border: 0;
  border-radius: 0;
  background: transparent;
  box-sizing: border-box;
  padding: 0;
  display: flex;
  align-items: center;
  justify-content: flex-end;
  pointer-events: auto;
  @apply cursor-pointer;
}

.question-outline-line {
  display: block;
  flex: 0 0 auto;
  height: 2px;
  min-width: 12px;
  max-width: 34px;
  @apply rounded-[999px]; corner-shape: round;
  background: color-mix(in srgb, var(--app-text-muted) 62%, transparent);
  transform-origin: right center;
  transition: transform 0.12s cubic-bezier(0.22, 1, 0.36, 1), background 0.12s ease, box-shadow 0.12s ease, opacity 0.12s ease;
}

.question-outline-annotation {
  position: relative;
  flex: 0 0 auto;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  min-width: 12px;
  height: 16px;
  margin-left: 4px;
  @apply rounded-[999px] text-foreground cursor-pointer; corner-shape: round;
  transition: transform 0.12s ease, background 0.12s ease;
}

.question-outline-annotation:hover,
.question-outline-annotation:focus-visible {
  transform: scale(1.18);
  background: color-mix(in srgb, var(--app-accent) 12%, transparent);
  outline: none;
}

.question-outline-annotation-dot {
  width: 6px;
  height: 6px;
  @apply rounded-[50%] [background:var(--app-accent)]; corner-shape: round;
  box-shadow: 0 0 0 2px color-mix(in srgb, var(--app-accent) 18%, transparent);
}

.question-outline-annotation-count {
  min-width: 13px;
  height: 13px;
  margin-left: -2px;
  padding: 0 3px;
  @apply rounded-[999px] [background:var(--app-accent)] text-(--app-panel) text-[length:0.58rem] font-bold; corner-shape: round;
  line-height: 13px;
  @apply text-center;
}

.question-outline-annotation.status-generating .question-outline-annotation-dot {
  background: transparent;
  border: 2px solid var(--app-accent);
  animation: question-annotation-pulse 1.1s ease-in-out infinite;
}

.question-outline-annotation.status-ambiguous .question-outline-annotation-dot {
  background: #d38b22;
}

.question-outline-annotation.status-orphaned .question-outline-annotation-dot {
  @apply [background:var(--app-text-faint)];
  box-shadow: none;
}

@keyframes question-annotation-pulse {
  50% { opacity: 0.45; transform: scale(0.72); }
}

.question-outline-item.hovered .question-outline-line {
  @apply [background:var(--app-accent)];
  box-shadow: none;
}

.question-outline-item.selected .question-outline-line {
  @apply [background:var(--app-accent-strong)];
}

.question-outline-tooltip {
  position: fixed;
  left: 0;
  top: 0;
  z-index: 1000;
  box-sizing: border-box;
  max-width: calc(100vw - 16px);
  max-height: min(96px, calc(100vh - 16px));
  animation: question-tooltip-in 0.12s ease-out both;
  display: flex;
  flex-direction: column;
  gap: 2px;
  padding: 7px 9px;
  overflow: hidden;
  border: 1px solid var(--app-border-strong);
  @apply rounded-sm [background:var(--app-panel)] text-foreground text-ui-caption;
  line-height: 1.5;
  @apply text-left;
  pointer-events: none;
}

@keyframes question-tooltip-in {
  from { opacity: 0; }
  to { opacity: 1; }
}

.question-outline-tooltip-label {
  flex-shrink: 0;
  @apply text-(--app-accent-strong) font-bold;
}

.question-outline-tooltip-text {
  display: -webkit-box;
  overflow: hidden;
  @apply text-(--app-text-soft) text-ellipsis;
  overflow-wrap: anywhere;
  -webkit-box-orient: vertical;
  -webkit-line-clamp: 3;
}

.question-outline-tooltip-annotations {
  display: flex;
  flex-direction: column;
  gap: 3px;
  margin-top: 4px;
  padding-top: 4px;
  border-top: 1px solid var(--app-border);
}

.question-outline-tooltip-annotation-label {
  @apply text-(--app-accent-strong) text-[length:0.66rem] font-bold;
}

.question-outline-tooltip-annotation {
  display: flex;
  align-items: baseline;
  gap: 5px;
  min-width: 0;
  @apply text-(--app-text-soft) text-[length:0.66rem];
}

.question-outline-tooltip-annotation > span:last-child {
  overflow: hidden;
  @apply text-ellipsis whitespace-nowrap;
}

.question-outline-tooltip-dot {
  flex: 0 0 auto;
  width: 5px;
  height: 5px;
  margin-top: 1px;
  @apply rounded-[50%] [background:var(--app-accent)]; corner-shape: round;
}

.question-outline-tooltip-annotation.status-ambiguous .question-outline-tooltip-dot { background: #d38b22; }
.question-outline-tooltip-annotation.status-orphaned .question-outline-tooltip-dot { @apply [background:var(--app-text-faint)]; }

@media (prefers-reduced-motion: reduce) {
  .question-outline::before,
  .question-outline::after { transition: none; }
  .question-outline-line { transition: none; }
  .question-outline-annotation { transition: none; }
  .question-outline-annotation.status-generating .question-outline-annotation-dot { animation: none; }
  .question-outline-tooltip { animation: none; }
}
</style>
