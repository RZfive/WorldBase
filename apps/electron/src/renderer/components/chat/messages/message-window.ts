import { computed, onUnmounted, ref, shallowRef, toRaw, watch, type ObjectDirective, type Ref } from 'vue'
import type { ChatMessage } from '../types'

export interface HistoryRow {
  msg: ChatMessage
  index: number
  continuation: boolean
}

export const SHORT_HISTORY_LIMIT = 120
const INITIAL_ROWS = 24

// Prefix sums of measured row heights, including the leading gap. A Fenwick
// tree keeps both an image resize and an arbitrary scrollbar seek O(log n).
export class RowHeights {
  private readonly sums: Float64Array
  private readonly sizes: Float64Array

  constructor (heights: number[]) {
    this.sizes = Float64Array.from(heights)
    this.sums = new Float64Array(heights.length + 1)
    for (let i = 1; i < this.sums.length; i++) {
      this.sums[i] += heights[i - 1]
      const parent = i + (i & -i)
      if (parent < this.sums.length) this.sums[parent] += this.sums[i]
    }
  }

  measure (index: number, height: number): number {
    if (index < 0 || index >= this.sizes.length || !(height > 0)) return 0
    const delta = height - this.sizes[index]
    if (!delta) return 0
    this.sizes[index] = height
    for (let i = index + 1; i < this.sums.length; i += i & -i) this.sums[i] += delta
    return delta
  }

  top (index: number): number {
    let height = 0
    for (let i = Math.min(index, this.sizes.length); i > 0; i -= i & -i) height += this.sums[i]
    return height
  }

  rowAt (position: number): number {
    let index = 0
    for (let step = 1 << (31 - Math.clz32(this.sizes.length)); step > 0; step >>= 1) {
      const next = index + step
      if (next < this.sums.length && this.sums[next] <= position) {
        index = next
        position -= this.sums[next]
      }
    }
    return Math.max(0, Math.min(index, this.sizes.length - 1))
  }
}

function estimateHeight (row: HistoryRow): number {
  // Read a snapshot. Streaming text must not invalidate the history index.
  const msg = toRaw(row.msg)
  const length = typeof msg.content === 'string' ? msg.content.length : 0
  const chrome = row.continuation ? 22 : msg.role === 'user' || msg.speakerKind === 'human' ? 65 : 110
  return chrome + Math.min(750, Math.max(1, Math.ceil(length / 60)) * 25)
}

function hasPendingInput (row?: HistoryRow): boolean {
  return Boolean(row?.msg.blocks?.some(block =>
    (block.kind === 'auth_request' || block.kind === 'sudo_password_request') && block.status === 'pending'
  ))
}

interface MessageWindowOptions {
  history: Ref<HistoryRow[]>
  container: Ref<HTMLElement | null>
  follow: Ref<boolean>
  editingId: () => string | null | undefined
  setScrollTop: (element: HTMLElement, top: number) => void
}

// Keep the complete logical history for navigation, search, images and
// receipts. Only message components near the viewport need to be live.
export function useMessageWindow ({ history, container, follow, editingId, setScrollTop }: MessageWindowOptions) {
  const origin = ref<HTMLElement | null>(null)
  const enabled = computed(() => history.value.length > SHORT_HISTORY_LIMIT)
  const range = shallowRef({ start: 0, end: 0 })
  const protectedRows = shallowRef<number[]>([])
  const pendingInputs = shallowRef<number[]>([])
  const editedRow = computed(() => {
    const id = editingId()
    return id ? history.value.findIndex(row => row.msg.id === id) : -1
  })
  let measured = new Map<string | ChatMessage, number>()
  let heights = new RowHeights([])
  let remainder = 0
  let preservingMountedRows = false

  function tail (): void {
    if (!enabled.value || range.value.end === history.value.length) return
    const end = history.value.length
    retainInteraction()
    range.value = { start: end - INITIAL_ROWS, end }
  }

  watch(history, (rows, previous) => {
    if (rows.length <= SHORT_HISTORY_LIMIT) {
      range.value = { start: 0, end: rows.length }
      protectedRows.value = []
      pendingInputs.value = []
      heights = new RowHeights([])
      measured.clear()
      preservingMountedRows = false
      return
    }
    const next = new Map<string | ChatMessage, number>()
    heights = new RowHeights(rows.map(row => {
      const key = row.msg.id || row.msg
      const height = measured.get(key)
      if (height) next.set(key, height)
      return height ?? estimateHeight(row)
    }))
    measured = next
    if (previous?.length && previous.length <= SHORT_HISTORY_LIMIT && !follow.value) {
      // Keep existing elements through the first observer delivery, including
      // when a group batch expands while its reader is already scrolling.
      const start = Math.max(0, previous[0].index - rows[0].index)
      preservingMountedRows = true
      range.value = { start, end: Math.min(rows.length, start + previous.length) }
    } else if (!previous || follow.value || range.value.start >= rows.length) {
      range.value = { start: rows.length - INITIAL_ROWS, end: rows.length }
    } else if (range.value.end > rows.length) {
      range.value = { start: range.value.start, end: rows.length }
    }
  }, { immediate: true })

  // A native selection and focused controls must not disappear when the
  // normal window moves past them. Keep those specific rows as islands.
  function retainInteraction (): void {
    const element = container.value
    if (!element) return
    // Only check the outgoing window, never scan historical tool blocks on
    // scroll. A password input can hold unsent text even after losing focus.
    const pending = mounted.value.rows.filter(hasPendingInput).map(row => row.index - history.value[0].index)
    if (pending.length || pendingInputs.value.length) pendingInputs.value = pending
    const rowOf = (node?: Node | null) => {
      if (!node || !element.contains(node)) return -1
      const row = (node.nodeType === 1 ? node as Element : node.parentElement)?.closest<HTMLElement>('[data-message-index]')
      return row ? Number(row.dataset.messageIndex) - history.value[0].index : -1
    }
    const keep: number[] = []
    const focused = rowOf(document.activeElement)
    if (focused >= 0) keep.push(focused)
    const selection = window.getSelection?.()
    if (selection && !selection.isCollapsed) {
      const a = rowOf(selection.anchorNode)
      const b = rowOf(selection.focusNode)
      if (a >= 0 && b >= 0) for (let i = Math.min(a, b); i <= Math.max(a, b); i++) keep.push(i)
    }
    if (keep.length || protectedRows.value.length) protectedRows.value = keep
  }

  const mounted = computed(() => {
    const rows = history.value
    if (!enabled.value) return { rows: rows.map(row => ({ ...row, space: 0 })), after: 0 }
    const { start, end } = range.value
    const indexes = new Set(protectedRows.value)
    for (const i of pendingInputs.value) if (hasPendingInput(rows[i])) indexes.add(i)
    if (editedRow.value >= 0) indexes.add(editedRow.value)
    for (let i = start; i < end; i++) indexes.add(i)
    let previous = 0
    const active = []
    for (const i of [...indexes].sort((a, b) => a - b)) {
      if (!rows[i]) continue
      const space = previous === i ? 0 : heights.top(i) - heights.top(previous)
      active.push({ ...rows[i], space })
      previous = i + 1
    }
    return { rows: active, after: heights.top(rows.length) - heights.top(previous) }
  })

  function moveWindow (top: number, height: number, force = false): void {
    const { start, end } = range.value
    const count = history.value.length
    const buffer = Math.max(700, height)
    // A smaller inner threshold avoids mounting/unmounting on each wheel tick.
    if (!force && (start === 0 || top - heights.top(start) > buffer / 2) &&
      (end === count || heights.top(end) - top - height > buffer / 2)) return
    const nextStart = heights.rowAt(top - 1.5 * buffer)
    const nextEnd = Math.min(count, heights.rowAt(top + height + 1.5 * buffer) + 1)
    if (start === nextStart && end === nextEnd) return
    retainInteraction()
    range.value = { start: nextStart, end: nextEnd }
  }

  function refresh (force = false): void {
    const element = container.value
    if (!enabled.value || preservingMountedRows || !element?.clientHeight || !origin.value) return
    moveWindow(element.scrollTop - origin.value.offsetTop, element.clientHeight, force)
  }

  function reveal (index: number): boolean {
    if (!enabled.value) return false
    const local = index - history.value[0].index
    if (local >= range.value.start && local < range.value.end) return false
    moveWindow(heights.top(local), container.value?.clientHeight || 800, true)
    return true
  }

  function record (element: HTMLElement, height: number): number {
    const local = Number(element.dataset.messageIndex) - history.value[0].index
    const row = history.value[local]
    if (!row || !height) return 0
    measured.set(row.msg.id || row.msg, height)
    return heights.measure(local, height)
  }

  // A direct jump reads the actual target offset after patching. Record the
  // same layout first so the observer won't compensate a second time.
  function measureForJump (): void {
    if (!enabled.value) return
    container.value?.querySelectorAll<HTMLElement>('[data-message-index]').forEach(row => record(row, row.getBoundingClientRect().height))
    remainder = 0
    preservingMountedRows = false
  }

  let observer: ResizeObserver | null = null
  function observe (element: HTMLElement): void {
    if (typeof ResizeObserver === 'undefined') return
    observer ??= new ResizeObserver(entries => {
      const viewport = container.value
      if (!viewport?.clientHeight || !enabled.value || !origin.value) return
      const anchor = heights.rowAt(viewport.scrollTop - origin.value.offsetTop)
      let delta = 0
      for (const entry of entries) {
        const row = entry.target as HTMLElement
        if (!row.isConnected) continue
        const diff = record(row, entry.borderBoxSize[0].blockSize)
        if (Number(row.dataset.messageIndex) - history.value[0].index < anchor) delta += diff
      }
      // The first time an already visible short history crosses the window
      // threshold, the viewport already reflects these rows' actual sizes.
      // Only later changes above the anchor should move the scrollbar.
      if (!follow.value && delta && !preservingMountedRows) {
        const top = viewport.scrollTop + delta + remainder
        setScrollTop(viewport, top)
        remainder = Math.abs(top - viewport.scrollTop) < 1 ? top - viewport.scrollTop : 0
      }
      const firstMeasurement = preservingMountedRows
      preservingMountedRows = false
      refresh(firstMeasurement)
    })
    observer.observe(element, {box: 'border-box'})
  }

  const measureRow: ObjectDirective<HTMLElement, boolean> = {
    mounted (element, {value}) { if (value) observe(element) },
    updated (element, {value, oldValue}) {
      if (oldValue === value) return
      if (value) observe(element)
      else observer?.unobserve(element)
    },
    beforeUnmount (element) { observer?.unobserve(element) }
  }
  onUnmounted(() => observer?.disconnect())
  return { origin, enabled, mounted, measureRow, refresh, reveal, tail, measureForJump }
}
