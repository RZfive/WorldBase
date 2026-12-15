<script setup lang="ts">
import { computed, ref, watch } from 'vue'

const props = defineProps<{
  surface: HTMLElement
  viewport: HTMLElement
  scale: number
}>()

const ruler = ref<HTMLElement>()
const offset = ref(0)
const width = ref(0)
const start = ref(0)
const end = ref(0)

// The paper is zoomed but the ruler is a sibling in unscaled viewport pixels.
// Read the resolved padding because a narrow page can cap either DOCX margin.
watch([ruler, () => props.surface, () => props.viewport, () => props.scale], ([strip, surface, viewport, scale], _, cleanup) => {
  const page = surface.querySelector<HTMLElement>('.wb-docx-page')
  width.value = 0
  if (!strip || !page || !(scale > 0)) return

  let origin = 0
  function align () {
    offset.value = origin - viewport.scrollLeft
  }
  const measure = () => {
    const box = page.getBoundingClientRect()
    const style = getComputedStyle(page)
    origin = box.left - strip.getBoundingClientRect().left + viewport.scrollLeft
    width.value = box.width
    start.value = parseFloat(style.paddingLeft) * scale
    end.value = box.width - parseFloat(style.paddingRight) * scale
    align()
  }
  let frame = 0
  const resize = new ResizeObserver(() => {
    cancelAnimationFrame(frame)
    frame = requestAnimationFrame(measure)
  })
  resize.observe(viewport)
  resize.observe(surface)
  resize.observe(page)
  viewport.addEventListener('scroll', align, { passive: true })
  measure()
  cleanup(() => {
    resize.disconnect()
    cancelAnimationFrame(frame)
    viewport.removeEventListener('scroll', align)
  })
}, { flush: 'post' })

const marks = computed(() => {
  const mm = 96 * props.scale / 25.4
  // Thin the subdivisions and labels separately at low zoom, keeping zero
  // anchored to the left text edge and each mark at an exact metric interval.
  const step = mm >= 3.5 ? 1 : mm >= 1.75 ? 2 : 5
  const labelStep = mm >= 2.4 ? 10 : mm >= 1.2 ? 20 : 50
  const labels: Array<{ x: number; cm: number }> = []
  let ticks = ''
  const length = end.value - start.value
  for (let i = 0; i * mm < length; i += step) {
    const x = start.value + i * mm
    if (i % labelStep === 0 && x < end.value - 7) labels.push({ x, cm: i / 10 })
    if (i > 0) ticks += `M${x} 21v-${i % 10 === 0 ? 7 : i % 5 === 0 ? 5 : 3}`
  }
  return { labels, ticks }
})
</script>

<template>
  <div ref="ruler" class="office-ruler" aria-hidden="true">
    <svg v-if="width" :width="width" height="22" :style="{ left: offset + 'px' }">
      <rect :x="start" :width="Math.max(0, end - start)" height="21" fill="var(--app-panel)" />
      <path :d="marks.ticks" stroke="currentColor" stroke-opacity=".6" shape-rendering="crispEdges" />
      <text v-for="label in marks.labels" :key="label.cm" :x="label.x" y="11" text-anchor="middle" fill="currentColor">{{ label.cm }}</text>
      <path v-for="x in [start, end]" :key="x" :transform="`translate(${x} 0)`" d="M-4 18L0 14L4 18V21H-4Z" fill="var(--ruler-marker)" />
    </svg>
  </div>
</template>

<style scoped>
@reference '../../../../tailwind.css';
.office-ruler {
  @apply sticky top-0 left-0 z-10 h-[22px] w-full shrink-0 overflow-hidden pointer-events-none select-none;
  @apply font-ui text-[10px] tabular-nums text-ui-muted;
  --ruler-marker: #76aaff;
  background: var(--ui-content-surface);
  box-shadow: inset 0 -1px var(--app-border);
}
:root[data-theme='light'] .office-ruler { --ruler-marker: #377eed; }
.office-ruler svg {
  @apply absolute top-0 block;
  background: color-mix(in srgb, var(--ui-muted) 13%, var(--ui-content-surface));
  box-shadow: inset 0 -1px var(--app-border);
}
</style>
