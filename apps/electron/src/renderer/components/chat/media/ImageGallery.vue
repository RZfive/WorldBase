<script setup lang="ts">
import { computed, ref } from 'vue'
import { useI18n } from 'vue-i18n'
import { ImageOff, Maximize2 } from '@lucide/vue'
import UiButton from '../../ui/button/Button.vue'
import UiIcon from '../../ui/icon/UiIcon.vue'
import type { ChatImage } from '../types'
import type { ImageSelection } from './image-gallery'
import { vStableImage } from './image-stability'

const props = defineProps<{ images: ChatImage[]; compact?: boolean }>()
const emit = defineEmits<{ open: [selection: ImageSelection] }>()
const { t } = useI18n()
const limit = 4
const expanded = ref(false)
const failed = ref(new Set<string>())
const stacked = computed(() => props.images.length > limit && !expanded.value)
const visible = computed(() => stacked.value ? props.images.slice(0, limit) : props.images)
const label = computed(() => t('chatUi.imageGroupCount', { count: props.images.length }))
const expandLabel = computed(() => t('chatUi.showAllImages', { count: props.images.length }))

function select (index: number) {
  if (stacked.value && index === limit - 1) expanded.value = true
  else emit('open', { images: props.images, index })
}
</script>

<template>
  <div v-if="images.length" class="image-gallery" :class="{ compact, single: images.length === 1 }"
    role="group" :aria-label="images.length > 1 ? label : t('chatUi.imagePreview')">
    <div class="gallery-grid" :style="{ '--columns': Math.min(images.length, limit) }">
      <UiButton v-for="(image, index) in visible" :key="index" type="button" variant="ghost" size="inline"
        class="gallery-tile" :class="{ more: stacked && index === limit - 1 }"
        :aria-label="stacked && index === limit - 1 ? expandLabel : (image.title || t('chatUi.imageNumber', { index: index + 1 }))"
        :title="stacked && index === limit - 1 ? expandLabel : image.title || t('chatUi.viewLargeImage')"
        @click="select(index)">
        <span v-if="failed.has(image.url)" class="gallery-error" :title="t(compact ? 'chatUi.imagePreviewExpired' : 'chatUi.mediaLoadFailed')">
          <ImageOff /><span>{{ compact ? t('chatUi.imagePreviewExpired') : t('chatUi.mediaLoadFailed') }}</span>
        </span>
        <img v-else v-stable-image="images.length === 1" :src="image.thumbnail || image.url" :alt="image.title || ''"
          loading="lazy" decoding="async" @error="failed.add(image.url)" />
        <span v-if="stacked && index === limit - 1" class="gallery-more">+{{ images.length - limit + 1 }}</span>
        <span v-else class="gallery-zoom" aria-hidden="true"><Maximize2 /></span>
      </UiButton>
    </div>
    <UiButton v-if="images.length > limit" type="button" size="xs" variant="ghost"
      class="gallery-toggle" :aria-expanded="expanded" :aria-label="expanded ? t('chatUi.collapseImages') : expandLabel"
      data-export-ignore="true" @click="expanded = !expanded">
      {{ expanded ? t('chatUi.collapseImages') : label }} <UiIcon name="chevron-right" />
    </UiButton>
  </div>
</template>

<style scoped>
@reference '../../../../tailwind.css';

.image-gallery {
  max-width: 100%;
  min-width: 0;
  width: fit-content;
}
.gallery-grid {
  display: grid;
  grid-template-columns: repeat(var(--columns), minmax(0, 1fr));
  width: calc(158px * var(--columns));
  max-width: 100%;
  gap: 6px;
}
.gallery-tile {
  position: relative;
  width: 100%;
  aspect-ratio: 4 / 3;
  min-width: 0;
  overflow: hidden;
  border-radius: var(--ui-radius-control);
  corner-shape: var(--ui-corner-shape);
  background: var(--app-panel-muted);
  cursor: zoom-in;
}
.gallery-tile::after {
  content: '';
  position: absolute;
  inset: 0;
  border: 1px solid var(--app-border);
  border-radius: inherit;
  corner-shape: inherit;
  pointer-events: none;
}
.gallery-tile img {
  display: block;
  margin: 0;
  width: 100%;
  height: 100%;
  object-fit: cover;
  object-position: center;
  border-radius: 0;
}
.compact .gallery-tile img { object-position: center top; }
.single .gallery-grid { display: flex; width: fit-content; }
.single .gallery-tile { aspect-ratio: auto; width: fit-content; max-width: 100%; }
.single .gallery-tile img {
  width: auto;
  max-width: min(100%, 380px);
  height: auto;
  max-height: 280px;
  object-fit: contain;
}
.single.compact .gallery-tile img {
  min-width: min(100%, 100px);
  max-width: min(100%, 288px);
  max-height: 174px;
  object-fit: cover;
}
.gallery-zoom, .gallery-more {
  position: absolute;
  display: grid;
  place-items: center;
  color: white;
  background: rgb(0 0 0 / 45%);
  backdrop-filter: blur(4px);
}
.gallery-zoom {
  top: 7px;
  right: 7px;
  width: 26px;
  height: 26px;
  border-radius: 50%;
  opacity: 0;
  transition: opacity .14s ease;
}
.gallery-tile:is(:hover, :focus-visible) .gallery-zoom { opacity: 1; }
.gallery-tile.more { cursor: pointer; }
.gallery-more { inset: 0; font-size: 18px; font-weight: 550; font-variant-numeric: tabular-nums; }
.gallery-toggle {
  display: flex;
  margin: 3px 0 0 auto;
  padding: 0 4px;
  @apply text-ui-caption text-muted-foreground;
}
.gallery-toggle .ui-icon { transform: rotate(90deg); }
.gallery-toggle[aria-expanded=true] .ui-icon { transform: rotate(-90deg); }
.gallery-error {
  display: grid;
  justify-items: center;
  align-content: center;
  gap: 6px;
  min-height: 60px;
  padding: 10px;
  white-space: normal;
  @apply text-ui-caption text-muted-foreground;
}
.image-gallery:not(.single) .gallery-error span { display: none; }
</style>
