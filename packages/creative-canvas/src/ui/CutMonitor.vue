<script setup lang="ts">
import { computed, onDeactivated, watchPostEffect } from 'vue'
import { useI18n } from 'vue-i18n'
import { Film } from '@lucide/vue'
import type { TimelineClip } from '../timeline'

const props = defineProps<{
  clips: TimelineClip[]
  total: number
  position: number
  playing: boolean
  aspect: '16:9' | '9:16' | '1:1'
  music?: { src: string; volume: number }
}>()
const emit = defineEmits<{ toggle: []; error: [message: string] }>()
const { locale } = useI18n()
const say = (zh: string, en: string) => locale.value.startsWith('zh') ? zh : en

// Intervals are half-open. At the end keep the last frame on the monitor.
const time = computed(() => props.position >= props.total ? Math.max(0, props.total - .001) : props.position)
// Only rebuild the set of layers on crossing a cut, even on a long timeline.
const cuts = computed(() => props.clips.flatMap(clip => [clip.offset, clip.offset + clip.length]).sort((a, b) => a - b))
const boundary = computed(() => {
  const points = cuts.value
  let low = 0
  let high = points.length
  while (low < high) {
    const mid = Math.floor((low + high) / 2)
    if (points[mid] <= time.value) low = mid + 1
    else high = mid
  }
  return points[low - 1] ?? -1
})
const active = computed(() => {
  const at = boundary.value
  return props.clips.filter(clip => !clip.disabled && clip.offset <= at && at < clip.offset + clip.length)
})
function placement ({ scale, x, y, opacity, track }: TimelineClip) {
  return {
    width: scale * 100 + '%', height: scale * 100 + '%',
    left: (1 - scale) * x * 100 + '%', top: (1 - scale) * y * 100 + '%',
    opacity, zIndex: track,
  }
}

// Each placement owns a decoder, including repeated uses of the same source.
// The optional looping music bed has no placement id.
const players = new Map<string | undefined, HTMLMediaElement>()
function bindPlayer (id: string | undefined, element: unknown) {
  const old = players.get(id)
  if (old === element) return
  if (old) {
    players.delete(id)
    old.pause()
    old.removeAttribute('src')
    old.load()
  }
  if (element instanceof HTMLMediaElement) players.set(id, element)
}
function failed (clip?: TimelineClip) {
  emit('error', clip
    ? say(`无法播放「${clip.title}」，请检查素材。`, `Cannot play “${clip.title}”. Check the source.`)
    : say('配乐播放失败，请更换音频。', 'The music could not play. Choose another audio source.'))
}
function sync (clip?: TimelineClip) {
  const player = players.get(clip?.id)
  if (!player) return
  const play = props.position < props.total && props.playing
  if (!play && !player.paused) player.pause()
  if (player.error) {
    if (play) failed(clip)
    return
  }
  player.muted = !!clip?.muted
  player.volume = clip?.volume ?? props.music?.volume ?? 1
  if (!player.readyState) return
  const target = clip ? clip.start + (time.value - clip.offset)
    : player.duration > 0 ? time.value % player.duration : 0
  // Let the decoders run between corrections. Seeking every frame can starve
  // decoding, but a paused scrub must always land on the requested frame.
  if ((!play || !player.seeking) && Math.abs(player.currentTime - target) > (play && !player.paused ? .08 : .0001)) {
    player.currentTime = target
  }
  if (play && player.paused && !player.ended) {
    void player.play().catch(reason => {
      if (reason.name !== 'AbortError' && props.playing && players.get(clip?.id) === player) failed(clip)
    })
  }
}
watchPostEffect(() => {
  for (const clip of active.value) if (!clip.still) sync(clip)
  if (props.music && props.total) sync()
})
onDeactivated(() => { for (const player of players.values()) player.pause() })
</script>

<template>
  <div class="matte">
    <div v-if="!total" class="empty-screen">
      <Film :size="34" :stroke-width="1.3" />
      <strong>{{ say('添加视频、图片或音频开始剪辑', 'Add video, images or audio to start') }}</strong>
      <span>{{ say('素材可重复使用，剪辑会保留原件。', 'Reuse media freely. Your originals stay intact.') }}</span>
    </div>
    <div v-else class="frame" :style="{ '--ratio': aspect.replace(':', ' / ') }" role="button" tabindex="0"
      :aria-label="playing ? say('暂停', 'Pause') : say('播放', 'Play')" @click="emit('toggle')" @keydown.enter.prevent="emit('toggle')">
      <template v-for="clip in active" :key="clip.id">
        <img v-if="clip.still" :src="clip.src" :alt="clip.title" :style="placement(clip)" draggable="false" @error="failed(clip)">
        <component v-else :is="clip.audioOnly ? 'audio' : 'video'" :key="clip.src" :ref="(el: unknown) => bindPlayer(clip.id, el)"
          :src="clip.src" :style="clip.audioOnly ? undefined : placement(clip)" playsinline preload="auto"
          @loadedmetadata="sync(clip)" @error="failed(clip)" />
      </template>
      <audio v-if="music" :key="music.src" :ref="el => bindPlayer(undefined, el)" :src="music.src" loop preload="auto"
        @loadedmetadata="sync()" @error="failed()" />
    </div>
  </div>
</template>

<style scoped>
.empty-screen { display: grid; justify-items: center; gap: 8px; font-size: 12px; text-align: center; color: var(--ui-muted); padding-inline: 12px; }
.empty-screen strong { color: var(--ui-ink); font-size: 15px; font-weight: 550; }
.matte { display: grid; place-items: center; flex: 1; min-height: 0; background: var(--studio-matte); border-radius: 6px; overflow: hidden; container-type: size; }
.frame { position: relative; isolation: isolate; aspect-ratio: var(--ratio); width: min(100cqw, calc(100cqh * (var(--ratio)))); overflow: hidden; background: #000; cursor: pointer; }
.frame :is(video, img) { position: absolute; object-fit: contain; max-width: none; max-height: none; background: transparent; }
</style>
