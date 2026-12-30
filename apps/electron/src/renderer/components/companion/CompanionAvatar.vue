<script setup lang="ts">
import { onMounted, onUnmounted, ref, watch } from 'vue'
import { companionAtlas, companionPortrait, drawPlanet } from './render-avatar'

const props = defineProps<{ size: number; state: 'idle' | 'busy' | 'waiting'; active?: boolean }>()
const canvas = ref<HTMLCanvasElement>()
const intensity = () => props.state === 'busy' ? 1 : props.active ? .78 : .24
let release: (() => void) | undefined

onMounted(() => {
  const el = canvas.value
  const ctx = el?.getContext?.('2d')
  if (!el || !ctx) return
  const motion = window.matchMedia('(prefers-reduced-motion: reduce)')
  const theme = document.documentElement
  const mini = props.size < 50
  const poster = new Image()
  const sheet = new Image()
  let visible = true
  let frame = 0
  let last = 0
  let time = 0
  let energy = intensity()
  let pulse = 0

  const draw = () => {
    const animated = !motion.matches && sheet.complete && sheet.naturalWidth > 0
    const image = animated ? sheet : poster
    if (!image.complete || !image.naturalWidth) return
    const width = props.size * (mini ? 1.24 : 1.56)
    const pixels = Math.ceil(width * Math.max(2, window.devicePixelRatio))
    if (el.width !== pixels) el.width = el.height = pixels
    const scale = pixels * props.size / width / 100
    ctx.setTransform(scale, 0, 0, scale, pixels / 2, pixels / 2)
    drawPlanet(ctx, image, { time, energy, dark: theme.dataset.theme !== 'light', mini, animated })
  }
  function tick (now: number) {
    frame = requestAnimationFrame(tick)
    const fps = energy > .34 ? 32 : 16
    if (last && now - last < 1000 / fps) return
    const dt = last ? Math.min(.1, (now - last) / 1000) : 0
    last = now
    pulse *= Math.exp(-dt * 3.2)
    energy += (intensity() + pulse - energy) * (1 - Math.exp(-dt * 8))
    time += dt * (.29 + energy * 1.01)
    draw()
  }
  function sync () {
    cancelAnimationFrame(frame)
    last = 0
    if (document.hidden || !visible) return
    if (motion.matches) {
      pulse = 0
      energy = intensity()
    } else {
      if (!sheet.src) sheet.src = companionAtlas(mini)
      if (sheet.complete && sheet.naturalWidth) frame = requestAnimationFrame(tick)
    }
    draw()
  }
  poster.onload = sheet.onload = sync
  poster.src = companionPortrait
  const observer = new IntersectionObserver(([entry]) => {
    visible = entry.isIntersecting
    sync()
  })
  observer.observe(el)
  const themeObserver = new MutationObserver(sync)
  themeObserver.observe(theme, { attributes: true, attributeFilter: ['data-theme'] })
  motion.addEventListener('change', sync)
  document.addEventListener('visibilitychange', sync)
  watch(() => props.active, active => {
    if (active && !motion.matches) {
      // The first few frames contain the greeting and wink.
      time = 0
      pulse = 1.15
    }
    if (motion.matches) sync()
  }, { immediate: true })
  watch(() => props.state, () => { if (motion.matches) sync() })
  sync()
  release = () => {
    poster.onload = sheet.onload = null
    cancelAnimationFrame(frame)
    observer.disconnect()
    themeObserver.disconnect()
    motion.removeEventListener('change', sync)
    document.removeEventListener('visibilitychange', sync)
  }
})
onUnmounted(() => release?.())
</script>

<template>
  <span class="companion-avatar" :class="[state, { mini: size < 50, active }]"
    :style="{ width: size + 'px', height: size + 'px' }" aria-hidden="true">
    <canvas ref="canvas"/>
    <svg v-if="state === 'waiting'" class="attention" viewBox="0 0 20 20" fill="none">
      <path d="M3 12l6 4M12 3l3 7" stroke="currentColor" stroke-width="4.5" stroke-linecap="round"/>
    </svg>
  </span>
</template>

<style scoped>
@reference '../../../tailwind.css';
.companion-avatar { @apply relative inline-flex flex-none align-middle isolate pointer-events-none; }
.companion-avatar canvas {
  position: absolute;
  inset: -28%;
  width: 156%;
  height: 156%;
  max-width: none;
}
.mini canvas { inset: -12%; width: 124%; height: 124%; }
.companion-avatar .attention {
  @apply absolute;
  left: 3%;
  top: 8%;
  width: 19%;
  height: 19%;
  color: #ff9124;
}
</style>
