<script setup lang="ts">
import { Clapperboard, GalleryHorizontal, ImageSparkles, Music, StickyNote, Video } from '@lucide/vue'
import type { CanvasKind } from '../document'

const icons = {
  image: ImageSparkles,
  video: Video,
  audio: Music,
  note: StickyNote,
  director: Clapperboard,
  sequence: GalleryHorizontal,
} satisfies Record<CanvasKind, typeof Video>
defineProps<{ kind: CanvasKind }>()
</script>

<template>
  <span class="node-kind-icon" :data-kind="kind" aria-hidden="true">
    <component :is="icons[kind]" />
  </span>
</template>

<style scoped>
.node-kind-icon {
  display: grid;
  flex: none;
  place-items: center;
  width: 30px;
  height: 30px;
  border-radius: 10px;
  color: color-mix(in srgb, var(--tone) 68%, var(--ui-ink));
  background: color-mix(in srgb, var(--tone) 16%, transparent);
}
.node-kind-icon[data-kind='image'] { --tone: #1eb694; }
.node-kind-icon[data-kind='video'] { --tone: #8b76f7; }
.node-kind-icon[data-kind='audio'] { --tone: #ef699f; }
.node-kind-icon[data-kind='note'] { --tone: #eda633; }
.node-kind-icon[data-kind='director'] { --tone: #f47d56; }
.node-kind-icon[data-kind='sequence'] { --tone: #509bfa; }
.node-kind-icon svg { width: 18px; height: 18px; stroke-width: 2.1; }
@media (prefers-reduced-motion: no-preference) {
  .node-kind-icon { transition: transform .16s ease-out; }
  button:is(:hover, :focus-visible) .node-kind-icon { transform: rotate(-6deg) scale(1.06); }
}
</style>
