<script setup lang="ts">
import { computed, inject, ref, watch } from 'vue'
import { useI18n } from 'vue-i18n'
import { generatedMediaKind, isGeneratedMediaId, type GeneratedMedia } from '../../../../shared/generated-media'
import { CREATIVE_CANVAS_AUDIO_SCHEME } from '../../../../shared/creative-canvas-audio'
import { buildCreativeCanvasVideoAssetUrl } from '../../../../shared/creative-canvas-video'
import { chatMediaKey } from '../../../plugins/chat-media'
import UiButton from '../../ui/button/Button.vue'
import UiIcon from '../../ui/icon/UiIcon.vue'
import ImageGallery from '../media/ImageGallery.vue'
import type { ImageSelection } from '../media/image-gallery'
import { describeRun } from '../tool-presentation'
import ExecutionDisclosure from './ExecutionDisclosure.vue'
import ToolRunDetails from './ToolRunDetails.vue'
import type { ToolRun } from '../types'

const props = defineProps<{ run: ToolRun, streaming: boolean }>()
const emit = defineEmits<{ openImage: [selection: ImageSelection] }>()
const { t } = useI18n()
const media = inject(chatMediaKey, null)
const kind = computed(() => generatedMediaKind(props.run.name))
const expanded = ref(false)
const label = computed(() => describeRun(props.run, t))
const title = computed(() => label.value.action)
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
const images = computed(() => kind.value === 'image'
  ? rows.value.filter(row => row.src).map(row => ({ url: row.src, thumbnail: row.src.replace(/\/full$/, '/thumb') }))
  : [])
const otherRows = computed(() => kind.value === 'image' ? rows.value.filter(row => !row.src) : rows.value)
</script>

<template>
  <section class="generated-media" :aria-label="title">
    <ExecutionDisclosure v-model:expanded="expanded" class="media-header" :title="title" :icon="kind && icons[kind]"
      :detail="label.target" :hint="expanded ? undefined : label.hint"
      :status="run.status === 'running' && !streaming ? 'neutral' : run.status">
      <template #meta>
        <span v-if="!rows.length" role="status" class="media-state">
          {{ t(streaming ? 'chatUi.toolStatusRunning' : 'chatUi.toolStageStopped') }}
        </span>
      </template>
      <template #actions>
        <UiButton v-if="media && rows.length" size="xs" variant="ghost" type="button" class="queue-link" @click="media.openQueue">
          {{ t('studioUi.taskQueue') }} <UiIcon name="arrow-up-right" />
        </UiButton>
      </template>
      <ToolRunDetails :run="run" />
    </ExecutionDisclosure>
    <div v-if="rows.length" class="media-results">
      <ImageGallery v-if="images.length" :images="images" @open="emit('openImage', $event)" />
      <template v-for="(row, index) in otherRows" :key="row.src || index">
        <span v-if="!row.src" role="status" class="media-status" :class="row.status">
          <UiIcon :name="row.status === 'error' ? 'alert' : 'clock'" /> {{ row.label }}
        </span>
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
.media-status { display: flex; align-items: center; gap: 7px; }
.media-header { container-type: inline-size; }
.media-state { grid-column: 4; margin-left: auto; font-size: var(--text-ui-caption); }
.queue-link { margin-left: auto; }
.media-status { padding: 6px 0; overflow-wrap: anywhere; }
.media-status.error { color: var(--app-danger); white-space: pre-line; }
.media-results { display: grid; grid-template-columns: minmax(0, 1fr); gap: 8px; margin-top: 6px; }
video, audio { display: block; max-width: 100%; width: 100%; }
video { max-height: 400px; object-fit: contain; border-radius: var(--ui-radius-control); }
</style>
