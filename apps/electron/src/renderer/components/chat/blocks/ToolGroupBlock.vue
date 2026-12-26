<script setup lang="ts">
import { computed, ref, watch } from 'vue'
import { useI18n } from 'vue-i18n'
import type { RoomReplyStatus } from '../../../../shared/agent-workspace-types.js'
import type { ToolRun } from '../types'
import { deriveWorkGroupStatus } from '../message-utils'
import type { WorkBurstEntry } from '../message-segments'
import { describeWork } from '../work-presentation'
import { foldImageRetries, summarizeWork } from '../work-summary'
import UiButton from '../../ui/button/Button.vue'
import UiIcon from '../../ui/icon/UiIcon.vue'
import ExecutionDisclosure from './ExecutionDisclosure.vue'
import FilePreviewBlock from './FilePreviewBlock.vue'
import ThinkingBlock from './ThinkingBlock.vue'
import ToolRunBlock from './ToolRunBlock.vue'
import WebSearchBlock from './WebSearchBlock.vue'
import WebFetchBlock from './WebFetchBlock.vue'
import { useWorkElapsed } from './useWorkElapsed'
import ImageGallery from '../media/ImageGallery.vue'
import { toolPreviewImage, type ImageSelection } from '../media/image-gallery'

const props = defineProps<{
  entries: WorkBurstEntry[]
  messageStreaming?: boolean
  roomStatus?: RoomReplyStatus
}>()
const emit = defineEmits<{
  (e: 'openFilePath', filePath: string): void
  (e: 'openImageGroup', selection: ImageSelection): void
}>()
const slots = defineSlots<{
  'tool-action'?: (props: { run: ToolRun }) => unknown
}>()
const { t } = useI18n()

const summary = computed(() => summarizeWork(props.entries))
// The image results stay available even with the activity log closed or filtered.
const previews = computed(() => props.entries.flatMap(({ block }) => {
  if (block.kind !== 'tool') return []
  const image = toolPreviewImage(block.toolRun, t('chatUi.screenshot'))
  return image ? [image] : []
}))
const single = computed(() => {
  const { visible, files } = summary.value
  if (!visible.length && files.length === 1) return files[0]
  if (files.length || slots['tool-action'] || visible.length !== 1) return
  const { block } = visible[0]
  if (block.kind !== 'thinking') return block
})
// Canvas operations can finish individually while their agent is still
// producing more steps. The owner knows when the whole turn has settled.
const live = computed(() => Boolean(props.messageStreaming && props.entries.length))
const status = computed(() => {
  if (live.value) return 'running'
  if (props.roomStatus === 'stopped' || summary.value.counts.running || summary.value.stopped) return 'neutral'
  return deriveWorkGroupStatus(summary.value.counts)
})
const elapsed = useWorkElapsed(() => ({
  startedAt: summary.value.startedAt,
  endedAt: summary.value.endedAt,
  running: live.value && !single.value
}))

const fileCountLabel = computed(() => t('chatUi.workFileCount', { count: summary.value.files.length }))
const title = computed(() => {
  if (summary.value.total) return t('chatUi.workActionCount', { count: summary.value.total })
  if (summary.value.files.length) return fileCountLabel.value
  return t(live.value ? 'chatUi.thinkingStreaming' : 'chatUi.thoughtDoneLabel')
})

const description = computed(() => describeWork(summary.value, live.value, t))

// Keep deliberate choices through streaming updates, re-filtering and the
// transition from a single action to a group. New failures never open a row.
const expanded = ref(false)
const expandedSteps = ref<Record<string, boolean>>(Object.create(null))
type Filter = 'files' | 'failures'
const filter = ref<Filter>()
const visibleEntries = computed(() => {
  if (filter.value === 'files') return []
  const steps = filter.value === 'failures' ? summary.value.failures : summary.value.visible
  return slots['tool-action'] || summary.value.counts.failed < 2 ? steps : foldImageRetries(steps)
})
const visibleFiles = computed(() => filter.value === 'failures' ? [] : summary.value.files)
const failureLabel = computed(() => filter.value === 'failures'
  ? t('chatUi.workShowAll')
  : t('chatUi.workShowFailed', { count: summary.value.counts.failed }))
const filesLabel = computed(() => filter.value === 'files'
  ? t('chatUi.workShowAll')
  : t('chatUi.workShowFiles', { count: summary.value.files.length }))

watch(single, (next, previous) => {
  if (previous && !next && expanded.value) expandedSteps.value[previous.id] = true
})
watch([expanded, () => summary.value.counts.failed, () => summary.value.files.length], ([open, failed, files]) => {
  if (!open || (filter.value === 'failures' && !failed) || (filter.value === 'files' && files < 2)) {
    filter.value = undefined
  }
})
function toggleFilter (next: Filter) {
  filter.value = filter.value === next ? undefined : next
  expanded.value = true
}
</script>

<template>
  <FilePreviewBlock v-if="single?.kind === 'file_preview'" class="tool-group" :block="single" />
  <ToolRunBlock
    v-else-if="single?.kind === 'tool'"
    v-model:expanded="expanded"
    class="tool-group"
    :block="single"
    :stopped="!messageStreaming"
    @open-file-path="emit('openFilePath', $event)"
  />
  <WebFetchBlock v-else-if="single?.kind === 'web_fetch'" v-model:expanded="expanded" class="tool-group" :block="single" :source-run="summary.visible[0].sourceRun" />
  <WebSearchBlock v-else-if="single?.kind === 'web_search'" v-model:expanded="expanded" class="tool-group" :block="single" :source-run="summary.visible[0].sourceRun" />
  <ExecutionDisclosure
    v-else
    v-model:expanded="expanded"
    class="tool-group tool-batch"
    :title="title"
    :detail="description.detail"
    :hint="expanded ? undefined : description.hint"
    :icon="summary.total ? 'layers' : summary.files.length ? 'document' : 'brain'"
    :status="status"
  >
    <template #meta>
      <span v-if="live || elapsed || status === 'neutral'" class="work-time">
        <span v-if="live && summary.total" class="work-running">{{ t('chatUi.toolStatusRunning') }}</span>
        <span v-if="status === 'neutral'">{{ t('chatUi.toolStageStopped') }}</span>
        <span v-if="elapsed" class="work-duration"><UiIcon name="clock" />{{ elapsed }}</span>
      </span>
    </template>
    <template #actions>
      <div v-if="summary.counts.failed || (summary.total && summary.files.length)" class="work-shortcuts">
        <FilePreviewBlock
          v-if="summary.total && summary.files.length === 1"
          inline :block="summary.files[0]"
        />
        <UiButton
          v-else-if="summary.total && summary.files.length > 1"
          type="button" variant="ghost" size="xs" class="work-files"
          :aria-label="filesLabel" :title="filesLabel" :aria-pressed="filter === 'files'"
          @click="toggleFilter('files')"
        >
          <UiIcon :name="filter === 'files' ? 'x' : 'document'" />
          {{ fileCountLabel }}
        </UiButton>
        <UiButton
          v-if="summary.counts.failed"
          type="button" variant="ghost" size="xs" class="work-failures"
          :aria-label="failureLabel" :title="failureLabel" :aria-pressed="filter === 'failures'"
          @click="toggleFilter('failures')"
        >
          <UiIcon :name="filter === 'failures' ? 'x' : 'alert'" />
          {{ t('chatUi.toolFailuresCount', { count: summary.counts.failed }) }}
        </UiButton>
      </div>
    </template>
    <template v-if="summary.visible.length || summary.files.length" #default>
      <div class="tool-group-body" :class="{ 'long-list': visibleEntries.length + visibleFiles.length > 10 }">
        <div v-if="visibleFiles.length" class="work-results">
          <FilePreviewBlock v-for="file in visibleFiles" :key="file.filePath" :block="file" />
        </div>
        <template v-for="{ block, repeat, sourceRun } in visibleEntries" :key="block.id">
          <ThinkingBlock
            v-if="block.kind === 'thinking'"
            :block="block"
            :is-streaming="live && summary.current === block"
            :is-collapsed="!expandedSteps[block.id]"
            @toggle="expandedSteps[block.id] = !expandedSteps[block.id]"
          />
          <WebSearchBlock v-else-if="block.kind === 'web_search'" v-model:expanded="expandedSteps[block.id]" :block="block" :source-run="sourceRun" />
          <WebFetchBlock v-else-if="block.kind === 'web_fetch'" v-model:expanded="expandedSteps[block.id]" :block="block" :source-run="sourceRun" />
          <div v-else class="tool-group-action-row">
            <ToolRunBlock
              :repeat="repeat"
              v-model:expanded="expandedSteps[block.id]"
              :block="block"
              :stopped="!messageStreaming"
              @open-file-path="emit('openFilePath', $event)"
            />
            <slot name="tool-action" :run="block.toolRun" />
          </div>
        </template>
      </div>
    </template>
  </ExecutionDisclosure>
  <ImageGallery v-if="previews.length" class="tool-previews" compact :images="previews"
    @open="emit('openImageGroup', $event)" />
</template>

<style scoped>
@reference '../../../../tailwind.css';

.tool-previews { margin-top: -9px; }
.tool-batch {
  container-type: inline-size;
  grid-template-columns: minmax(0, 1fr) auto;
}
.tool-batch > :deep(.execution-body) {
  contain: inline-size;
  padding: 0 0 0 8px;
}
.work-results:not(:last-child) {
  margin-bottom: 4px;
  padding-bottom: 4px;
  border-bottom: 1px solid var(--app-border);
}
.tool-group-body.long-list {
  max-height: min(60vh, 480px);
  overflow-y: auto;
  padding-right: 2px;
  scrollbar-width: thin;
}
.tool-group-action-row { display: flex; align-items: flex-start; gap: 4px; }
.tool-group-action-row > .tool-run { flex: 1; }
.work-time {
  margin-left: auto;
  grid-column: 4;
  display: inline-flex;
  flex: none;
  align-items: center;
  gap: 8px;
  font-size: var(--text-ui-caption);
  white-space: nowrap;
}
.work-duration { display: inline-flex; align-items: center; gap: 4px; }
.work-running { @apply text-(--app-accent-strong); }
.tool-batch > :deep(.execution-summary:not(:has(.work-time)) .execution-chevron) { margin-left: auto; }
/* The action count and shortcuts take priority over time and category text. */
.tool-batch > :deep(.execution-summary > .execution-title) { max-width: none; }
.tool-batch > :deep(.execution-summary.with-hint) {
  grid-template-columns: auto auto minmax(0, 1fr) auto auto;
}
/* Reserve the shortcuts' width on the first line only. The second line
   spans the full row so a diagnostic also fits on compact screens. */
.tool-batch:has(> .execution-summary.with-hint + .work-shortcuts) {
  grid-template-columns: auto auto minmax(0, 1fr) auto auto auto;
  column-gap: 8px;
}
.tool-batch > :deep(.execution-summary.with-hint:has(+ .work-shortcuts)) {
  grid-area: 1 / 1 / 2 / -1;
  grid-template-columns: subgrid;
}
.tool-batch > :deep(.execution-summary.with-hint:has(+ .work-shortcuts) > .execution-chevron) {
  grid-column: -3;
}
.tool-batch > :deep(.execution-summary.with-hint:has(+ .work-shortcuts) > .execution-hint) {
  grid-column-end: -1;
}
.tool-batch > :deep(.execution-summary.with-hint + .work-shortcuts) {
  grid-area: 1 / -2 / 2 / -1;
  align-self: start;
  margin-top: 3px;
  z-index: 1;
}
@container (max-width: 560px) {
  .work-duration { display: none; }
}
@container (max-width: 410px) {
  .tool-batch:has(> .work-shortcuts) > :deep(.execution-summary > .execution-detail),
  .tool-batch:has(> .work-shortcuts) .work-time { display: none; }
  .work-shortcuts > * { padding-inline: 4px; }
}
@container (max-width: 300px) {
  .tool-batch > :deep(.execution-summary) { gap: 4px; padding-inline: 4px; }
}
@container (max-width: 265px) {
  .tool-batch > :deep(.execution-summary > .execution-icon) { display: none; }
  .tool-batch > :deep(.execution-summary > .execution-title) { flex-shrink: 1; }
  .work-shortcuts { gap: 0; }
}
.work-shortcuts {
  display: flex;
  align-items: center;
  gap: 2px;
  font-variant-numeric: tabular-nums;
}
.work-files[aria-pressed=true] { @apply text-ui-accent bg-(--app-accent-soft); }
.work-failures { color: var(--app-danger); }
.work-failures:hover, .work-failures[aria-pressed=true] {
  color: var(--app-danger);
  background: color-mix(in srgb, var(--app-danger) 9%, transparent);
}
</style>
