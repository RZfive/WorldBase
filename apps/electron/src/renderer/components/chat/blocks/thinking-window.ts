import { computed, ref, shallowRef, triggerRef } from 'vue'

const ESTIMATED_HEIGHT = 220
const GAP = 16
const OVERSCAN = 2

interface ThinkingWindow {
  top: number
  bottom: number
  segments: { index: number, text: string, html: string }[]
}

// Locate a segment by its lower edge, including the .with-leading-gap margin.
function segmentAt (offsets: number[], y: number): number {
  let low = 0
  let high = offsets.length - 1
  while (low < high) {
    const mid = (low + high) >>> 1
    if (offsets[mid + 1] < y) low = mid + 1
    else high = mid
  }
  return low
}

export function useThinkingWindow (split: () => string[], render: (text: string) => string) {
  const scrollTop = ref(0)
  const viewportHeight = ref(0)
  // Rebuild offsets on actual height changes, without subscribing to a
  // separate reactive property for every unmeasured offscreen row.
  const heights = shallowRef<number[]>([])
  function setHeight (index: number, height: number): void {
    if (heights.value[index] === height) return
    heights.value[index] = height
    triggerRef(heights)
  }
  // Only the expanded template consumes the window. Keep splitting lazy, even
  // when a collapsed thought receives a long sequence of streaming updates.
  const segments = computed(split)
  const count = computed(() => segments.value.length)
  const offsets = computed(() => {
    const result = [0]
    const measured = heights.value
    for (let i = 0, length = count.value; i < length; i++) {
      result.push(result[i] + (measured[i] ?? ESTIMATED_HEIGHT) + (i ? GAP : 0))
    }
    return result
  })

  const visible = computed<ThinkingWindow>(previous => {
    const positions = offsets.value
    const start = Math.max(0, segmentAt(positions, scrollTop.value) - OVERSCAN)
    const viewportBottom = scrollTop.value + Math.max(1, viewportHeight.value)
    const end = Math.min(count.value, segmentAt(positions, viewportBottom) + 1 + OVERSCAN)
    const top = positions[start]
    const bottom = positions[count.value] - positions[end]
    const text = segments.value
    if (previous && previous.top === top && previous.bottom === bottom && previous.segments.length === end - start &&
        previous.segments.every((row, i) => row.index === start + i && row.text === text[row.index])) {
      return previous
    }

    // The window shifts by a row at a time. Reuse overlapping rows by absolute
    // index, including when an append changes only the final row.
    const previousStart = previous?.segments[0]?.index ?? 0
    const rows = []
    for (let index = start; index < end; index++) {
      const cached = previous?.segments[index - previousStart]
      rows.push(cached?.text === text[index] ? cached : { index, text: text[index], html: render(text[index]) })
    }
    return { top, bottom, segments: rows }
  })

  return { scrollTop, viewportHeight, setHeight, visible }
}
