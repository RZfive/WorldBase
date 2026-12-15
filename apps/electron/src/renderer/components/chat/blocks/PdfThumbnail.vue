<script setup lang="ts">
import { onBeforeUnmount, onMounted, ref } from 'vue'
import type { PDFDocumentProxy, RenderTask } from 'pdfjs-dist/types/src/display/api'

const props = defineProps<{ pdf: PDFDocumentProxy; number: number; angle: number }>()
const canvas = ref<HTMLCanvasElement>()
let observer: IntersectionObserver | undefined
let task: RenderTask | undefined

onMounted(() => {
  observer = new IntersectionObserver(async entries => {
    if (!entries[0]?.isIntersecting || !canvas.value) return
    observer?.disconnect()
    try {
      const page = await props.pdf.getPage(props.number)
      if (!canvas.value) return
      const rotation = (page.rotate + props.angle) % 360
      const bounds = page.getViewport({ scale: 1, rotation })
      const viewport = page.getViewport({ scale: Math.min(208 / bounds.width, 270 / bounds.height), rotation })
      canvas.value.width = Math.ceil(viewport.width)
      canvas.value.height = Math.ceil(viewport.height)
      task = page.render({ canvas: canvas.value, viewport })
      await task.promise
    } catch {
      // A canceled or unavailable thumbnail still has a usable page number.
    }
  }, { rootMargin: '160px' })
  if (canvas.value) observer.observe(canvas.value)
})

onBeforeUnmount(() => {
  observer?.disconnect()
  task?.cancel()
})
</script>
<template>
  <canvas ref="canvas" aria-hidden="true" />
</template>
