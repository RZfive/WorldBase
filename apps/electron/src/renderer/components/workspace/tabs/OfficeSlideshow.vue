<script setup lang="ts">
import UiPageTeleport from '../../ui/PageTeleport.vue'
import { usePageInteraction } from '../../ui/page-interaction'
import { nextTick, onBeforeUnmount, onDeactivated, onMounted, ref, watch } from 'vue'
import { ChevronLeft, ChevronRight, X } from '@lucide/vue'
import UiButton from '../../ui/button/Button.vue'

const props = defineProps<{ slides: HTMLElement[]; start: number }>()
const emit = defineEmits<{ (event: 'close', index: number): void }>()
const screen = ref<HTMLElement>()
const canvas = ref<HTMLElement>()
const index = ref(props.start)
const interactive = usePageInteraction()
const parentScreen = document.fullscreenElement
let fullscreen = false

function render () {
  const preview = props.slides[index.value]
  if (!preview || !canvas.value) return
  // Clone only the current page. The preview owns the shared master artwork
  // and styles. Editing and selection event handlers stay in the workspace.
  const source = preview.querySelector<HTMLElement>('.wb-pptx-canvas')
  const [width, height] = (source?.style.aspectRatio || '16/9').split('/').map(Number)
  canvas.value.style.width = `min(100vw, calc((100dvh - 56px) * ${width / height}))`
  canvas.value.replaceChildren((source || preview).cloneNode(true))
  canvas.value.querySelectorAll('[contenteditable]').forEach(el => el.removeAttribute('contenteditable'))
  canvas.value.querySelectorAll('.office-match,.office-changed,.office-selected').forEach(el =>
    el.classList.remove('office-match', 'office-changed', 'office-selected'))
}

function move (to: number) {
  index.value = Math.min(Math.max(to, 0), props.slides.length - 1)
}

function keydown (e: KeyboardEvent) {
  if (e.key === 'Escape') emit('close', index.value)
  else if (e.key === 'Home') move(0)
  else if (e.key === 'End') move(props.slides.length - 1)
  else if (['ArrowRight', 'ArrowDown', 'PageDown', ' '].includes(e.key)) move(index.value + 1)
  else if (['ArrowLeft', 'ArrowUp', 'PageUp'].includes(e.key)) move(index.value - 1)
  else return
  e.preventDefault()
}

function fullscreenChange () {
  if (document.fullscreenElement === screen.value) fullscreen = true
  else if (fullscreen) emit('close', index.value)
}

watch(index, render)
watch(interactive, active => { if (!active) emit('close', index.value) })
onMounted(async () => {
  render()
  document.addEventListener('fullscreenchange', fullscreenChange)
  await nextTick()
  if (!interactive.value) return
  screen.value?.focus()
  // Some embedded shells allow only window-sized presentation.
  if (!parentScreen) void screen.value?.requestFullscreen?.().catch(() => {})
})
onDeactivated(() => emit('close', index.value))
onBeforeUnmount(() => {
  document.removeEventListener('fullscreenchange', fullscreenChange)
  if (document.fullscreenElement === screen.value) void document.exitFullscreen().catch(() => {})
})
</script>

<template>
  <UiPageTeleport :to="parentScreen || 'body'">
    <div ref="screen" class="office-slideshow" tabindex="-1" role="dialog" aria-modal="true" :aria-label="$t('chatUi.officePresent')" @keydown.stop="keydown">
      <div ref="canvas" class="slide-image" @click="move(index + 1)"></div>
      <div class="slide-nav">
        <UiButton size="icon-sm" variant="ghost" :disabled="index === 0" :aria-label="$t('chatUi.officePreviousSlide')" @click="move(index - 1)"><ChevronLeft /></UiButton>
        <span aria-live="polite">{{ index + 1 }} / {{ slides.length }}</span>
        <UiButton size="icon-sm" variant="ghost" :disabled="index === slides.length - 1" :aria-label="$t('chatUi.officeNextSlide')" @click="move(index + 1)"><ChevronRight /></UiButton>
        <UiButton size="sm" variant="ghost" @click="emit('close', index)"><X />{{ $t('chatUi.officeEndShow') }}</UiButton>
      </div>
    </div>
  </UiPageTeleport>
</template>

<style scoped>
@reference '../../../../tailwind.css';
.office-slideshow {
  @apply text-ui-body;
  position: fixed;
  inset: 0;
  z-index: 10000;
  display: grid;
  grid-template-rows: 1fr 56px;
  justify-items: center;
  align-items: center;
  background: #090b10;
  outline: none;
  -webkit-app-region: no-drag;
}
.slide-image { color: #111827; cursor: pointer; }
.slide-image :deep(.wb-pptx-canvas) { border-radius: 0; box-shadow: none; }
.slide-nav { display: flex; align-items: center; gap: 12px; color: white; font-variant-numeric: tabular-nums; }
.slide-nav :deep(button) { color: #e5e7eb; }
.slide-nav :deep(button:hover) { background: #ffffff20; }
</style>
