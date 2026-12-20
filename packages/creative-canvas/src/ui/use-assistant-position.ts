import { computed, reactive, shallowRef, watch, type Ref } from 'vue'
import type { NodeAnchor, Point } from './CreativeCanvasViewport.vue'
import { assistantPosition, type AssistantSpace } from './assistant-position'

export function useAssistantPosition (
  card: Ref<HTMLElement | null>,
  collapsed: Ref<boolean>,
  portal: Ref<HTMLElement | null>,
  dock: Ref<HTMLElement | null>,
  props: { space?: AssistantSpace; anchor?: NodeAnchor | null },
  setInset: (height: number) => void,
) {
  const pinned = shallowRef<Point | null>(null)
  const size = reactive({ width: 0, height: 0, cardHeight: 0, dockTop: 0, dockBottom: 0 })
  watch([card, portal, dock], ([element, host, stage], _, onCleanup) => {
    const layer = host ?? element?.parentElement
    if (!element || !layer || typeof ResizeObserver === 'undefined') return
    const measure = () => {
      if (!layer.clientWidth || !layer.clientHeight) return
      size.width = layer.clientWidth
      size.height = layer.clientHeight
      size.cardHeight = element.offsetHeight
      if (host && stage) {
        const frame = stage.getBoundingClientRect()
        size.dockTop = Math.max(0, frame.top - host.getBoundingClientRect().top)
        size.dockBottom = Math.min(size.height, size.dockTop + frame.height)
      }
    }
    const observer = new ResizeObserver(measure)
    observer.observe(element)
    observer.observe(layer)
    if (stage) observer.observe(stage)
    onCleanup(() => observer.disconnect())
    measure()
  }, { flush: 'post' })

  const position = computed(() => {
    const docked = portal.value && dock.value && !pinned.value && !collapsed.value && size.dockBottom > 0
    const space = portal.value || !props.space
      ? { width: size.width, height: docked ? size.dockBottom : size.height, toolbar: docked ? size.dockTop : 0, hud: null, panel: false }
      : props.space
    // In the director, leave the middle of the shot free and allow dragging
    // anywhere in the workspace, including across the inspector and timeline.
    const corner = portal.value ? { x: space.width, y: space.height } : null
    return assistantPosition(space, size.cardHeight, collapsed.value, pinned.value ?? corner, portal.value ? null : props.anchor)
  })
  watch(() => position.value.inset, height => {
    if (!portal.value) setInset(height)
  }, { flush: 'post' })
  const style = computed(() => {
    const { x, y, width, available } = position.value
    const docked = !pinned.value && (!props.anchor || portal.value || props.space?.panel)
    const height = portal.value || !props.space ? size.height : props.space.height
    return {
      left: x + 'px', width: width + 'px',
      top: docked ? undefined : y + 'px',
      bottom: docked ? Math.max(0, height - y - size.cardHeight) + 'px' : undefined,
      '--agent-available-height': available + 'px',
    }
  })

  let drag: { id: number; start: Point; origin: Point } | null = null
  let moved = false
  function startDrag (event: PointerEvent) {
    if (event.button !== 0 || !event.isPrimary) return
    const { x, y } = position.value
    moved = false
    drag = { id: event.pointerId, start: { x: event.clientX, y: event.clientY }, origin: { x, y } }
    const handle = event.currentTarget as HTMLElement
    handle.setPointerCapture(event.pointerId)
  }
  function move (event: PointerEvent) {
    if (drag?.id !== event.pointerId) return
    const dx = event.clientX - drag.start.x
    const dy = event.clientY - drag.start.y
    if (!moved && Math.hypot(dx, dy) < 4) return
    moved = true
    pinned.value = { x: drag.origin.x + dx, y: drag.origin.y + dy }
  }
  // Pointer capture also dispatches a click after a drag. Keyboard clicks have no detail.
  const isHandleClick = (event: MouseEvent) => !moved || event.detail === 0
  function endDrag () {
    drag = null
    if (pinned.value) pinned.value = { x: position.value.x, y: position.value.y }
  }
  function nudge (event: KeyboardEvent) {
    const step = event.shiftKey ? 40 : 12
    const dx = event.key === 'ArrowRight' ? step : event.key === 'ArrowLeft' ? -step : 0
    const dy = event.key === 'ArrowDown' ? step : event.key === 'ArrowUp' ? -step : 0
    if (!dx && !dy) return
    event.preventDefault()
    pinned.value = { x: position.value.x + dx, y: position.value.y + dy }
  }

  function pinHere () {
    pinned.value = { x: position.value.x, y: position.value.y }
  }
  return { pinned, style, startDrag, move, endDrag, nudge, pinHere, isHandleClick }
}
