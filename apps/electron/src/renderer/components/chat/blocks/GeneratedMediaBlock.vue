<script setup lang="ts">
import { computed, inject, ref, watch } from 'vue'
import { useI18n } from 'vue-i18n'
import { generatedMediaKind, isGeneratedMediaId, type GeneratedMedia } from '../../../../shared/generated-media'
import { CREATIVE_CANVAS_AUDIO_SCHEME } from '../../../../shared/creative-canvas-audio'
import { buildCreativeCanvasVideoAssetUrl } from '../../../../shared/creative-canvas-video'
import { chatMediaKey } from '../../../plugins/chat-media'
import UiButton from '../../ui/button/Button.vue'
import UiIcon from '../../ui/icon/UiIcon.vue'
import { vStableImage } from '../media/image-stability'
import { describeTool } from '../tool-labels'
import type { ToolRun } from '../types'

const props = defineProps<{ run: ToolRun, streaming: boolean }>()
const emit = defineEmits<{ openImage: [url: string] }>()
const { t } = useI18n()
const media = inject(chatMediaKey, null)
const kind = computed(() => generatedMediaKind(props.run.name))
const title = computed(() => describeTool(props.run, t).action)
const icons = { image: 'image', video: 'play', audio: 'headphones' }
const loadFailures = ref(new Set<string>())
const resolved = ref(new Map<string, GeneratedMedia[]>())

watch(() => props.run.media, (receipts, _, cleanup) => {
  resolved.value = new Map()
  const updates = resolved.value
  const stop: Array<() => void> = []
  cleanup(() => stop.forEach(dispose => dispose()))
  for (const receipt of receipts ?? []) {
    const { id, status } = receipt
    if (!media || !isGeneratedMediaId(id) || receipt.kind !== kind.value ||
        (status !== 'queued' && status !== 'running')) continue
    if (receipt.kind === 'video') {
      stop.push(media.followVideo(id, job => updates.set(id, job ? [job] : [])))
    } else if (receipt.kind === 'image') {
      // A live row takes precedence over a late gallery lookup. Resolve from
      // the library again if the user clears the workbench's completed rows.
      stop.push(watch(() => media.images.value.get(id), async (task, _, invalidate) => {
        if (task) return
        let stale = false
        invalidate(() => { stale = true })
        const ids = await media.lookupImages(id).catch(() => [])
        if (!stale) updates.set(id, ids.map(id => ({ kind: 'image', id, status: 'success' })))
      }, { immediate: true }))
    }
  }
}, { immediate: true })

function entries (receipt: GeneratedMedia): GeneratedMedia[] {
  const { id, status } = receipt
  if (receipt.kind !== kind.value) return []
  if (status === 'error') return [receipt]
  if (!isGeneratedMediaId(id)) return []
  if (status === 'success') return [receipt]
  if (!media) return []
  const task = receipt.kind === 'image' && media.images.value.get(id)
  if (task) {
    if (task.status === 'success') return task.entries.map(entry => ({ kind: 'image', id: entry.id, status: 'success' }))
    return [{ ...receipt, status: task.status, error: task.error }]
  }
  return resolved.value.get(id) ?? [receipt]
}

function assetUrl (item: GeneratedMedia) {
  if (item.status !== 'success' || !isGeneratedMediaId(item.id)) return
  switch (item.kind) {
    case 'image': return `studio-img://i/${item.id}/full`
    case 'audio': return `${CREATIVE_CANVAS_AUDIO_SCHEME}://asset/${item.id}`
    case 'video': return buildCreativeCanvasVideoAssetUrl(item.id)
  }
}

type DisplayRow = { src: string, status: GeneratedMedia['status'], label: string }
const rows = computed(() => (props.run.media ?? []).flatMap<DisplayRow>(receipt => {
  const items = entries(receipt)
  if (!items.length) return [{ status: 'error', label: t('chatUi.mediaUnavailable'), src: '' }]
  return items.map(item => {
    const src = assetUrl(item)
    if (src && !loadFailures.value.has(src)) return { src, status: item.status, label: '' }
    const label = src ? t('chatUi.mediaLoadFailed')
      : item.status === 'queued' ? t('studioUi.statusQueued')
        : item.status === 'running' ? t('studioUi.statusRunning')
          : item.error || t('studioUi.generationFailed')
    return { src: '', status: item.status === 'success' ? 'error' : item.status, label }
  })
}))
</script>

<template>
  <section class="generated-media" :aria-label="title">
    <div class="media-header">
      <UiIcon v-if="kind" :name="icons[kind]" />
      <strong>{{ title }}</strong>
      <span v-if="!rows.length" role="status">{{ streaming ? t('chatUi.toolStatusRunning') : t('chatUi.toolStageStopped') }}</span>
      <UiButton v-if="media && rows.length" size="xs" variant="ghost" type="button" class="queue-link" @click="media.openQueue">
        {{ t('studioUi.taskQueue') }} <UiIcon name="arrow-up-right" />
      </UiButton>
    </div>
    <div v-if="rows.length" class="media-results" :class="{ gallery: kind === 'image' && rows.length > 1 }">
      <template v-for="(row, index) in rows" :key="row.src || index">
        <span v-if="!row.src" role="status" class="media-status" :class="row.status">
          <UiIcon :name="row.status === 'error' ? 'alert' : 'clock'" /> {{ row.label }}
        </span>
        <UiButton v-else-if="kind === 'image'" type="button" variant="ghost" size="inline" class="image-preview"
          :aria-label="t('chatUi.viewLargeImage')" @click="emit('openImage', row.src)">
          <img v-stable-image :src="row.src" :alt="t('studioUi.imageIndexTitle', { index: index + 1 })"
            loading="lazy" @error="loadFailures.add(row.src)" />
        </UiButton>
        <video v-else-if="kind === 'video'" :src="row.src" :aria-label="title" controls playsinline preload="metadata" @error="loadFailures.add(row.src)" />
        <audio v-else-if="kind === 'audio'" :src="row.src" :aria-label="title" controls preload="metadata" @error="loadFailures.add(row.src)" />
      </template>
    </div>
  </section>
</template>

<style scoped>
.generated-media {
  width: min(100%, 440px);
  min-width: 0;
  box-sizing: border-box;
  padding: 10px 12px;
  border-radius: var(--ui-radius-dialog);
  border: 1px solid var(--app-border-strong);
  background: var(--ui-surface);
  color: var(--app-text-muted);
  font-size: var(--text-ui-caption);
}
.media-header, .media-status { display: flex; align-items: center; gap: 7px; }
.media-header strong { color: var(--app-text-strong); font-weight: 500; }
.queue-link { margin-left: auto; }
.media-status { padding: 6px 0; overflow-wrap: anywhere; }
.media-status.error { color: var(--app-danger); white-space: pre-line; }
.media-results { display: grid; grid-template-columns: minmax(0, 1fr); gap: 8px; margin-top: 6px; }
.media-results.gallery { grid-template-columns: repeat(auto-fit, minmax(min(150px, 100%), 1fr)); }
.image-preview { overflow: hidden; cursor: zoom-in; }
img, video, audio { display: block; max-width: 100%; width: 100%; }
img, video { max-height: 400px; object-fit: contain; border-radius: var(--ui-radius-control); }
</style>
