<script setup lang="ts">
import { computed, ref } from 'vue'
import { useI18n } from 'vue-i18n'
import type { ImageStudioTask, StudioMediaTask } from '../contracts/image-studio-types'
import { useCanvasHost } from '../host-ui'

const props = defineProps<{
  tasks: ImageStudioTask[]
  mediaTasks: StudioMediaTask[]
}>()

const emit = defineEmits<{
  (e: 'open', task: ImageStudioTask): void
  (e: 'remove', id: string): void
  (e: 'retry', id: string): void
  (e: 'dismissMedia', task: StudioMediaTask): void
  (e: 'retryMedia', task: StudioMediaTask): void
  (e: 'retryAllFailed'): void
  (e: 'clearFinished'): void
}>()

const items = computed(() => [
  ...props.tasks.map(task => ({ kind: 'image' as const, id: task.id, title: task.label, status: task.status, error: task.error, task })),
  ...props.mediaTasks,
].sort((first, second) => Number(isActive(second)) - Number(isActive(first))))
const hasFinished = computed(() => items.value.some(item => !isActive(item)))
const failedCount = computed(() => items.value.filter(item => item.kind !== 'audio' && item.status === 'error').length)
const selectedMedia = ref<string>()
const { t, locale } = useI18n()
const { ui: { UiIcon, UiIconText, UiButton } } = useCanvasHost()
const mediaLabel = (kind: StudioMediaTask['kind']) => locale.value.startsWith('zh')
  ? (kind === 'video' ? '视频' : '音频') : (kind === 'video' ? 'Video' : 'Audio')

function isActive (item: { status: ImageStudioTask['status'] }) {
  return item.status === 'queued' || item.status === 'running'
}

function statusLabel (status: ImageStudioTask['status']): string {
  switch (status) {
    case 'queued': return t('studioUi.statusQueued')
    case 'running': return t('studioUi.statusRunning')
    case 'success': return t('studioUi.statusSuccess')
    case 'error': return t('studioUi.statusError')
  }
}

function taskEntryThumbSrc (task: ImageStudioTask): string {
  const entry = task.entries[0]
  return entry?.thumbUrl || entry?.fullUrl || entry?.dataUrl || ''
}
</script>

<template>
  <div class="queue">
    <header class="queue-header ui-window-drag">
      <span class="queue-title">{{ $t('studioUi.taskQueue') }}</span>
      <div class="queue-header-actions">
        <UiButton variant="ghost" size="icon-sm"
          v-if="failedCount > 0"
          class="queue-clear"
          type="button"
          :title="$t('studioUi.retryAllFailedTitle', { count: failedCount })"
          @click="emit('retryAllFailed')"
        >↻ {{ $t('studioUi.retryAllFailed') }} ({{ failedCount }})</UiButton>
        <UiButton variant="ghost" size="icon-sm" v-if="hasFinished" class="queue-clear" type="button" @click="emit('clearFinished')">{{ $t('studioUi.clearFinished') }}</UiButton>
      </div>
    </header>

    <p v-if="items.length === 0" class="queue-empty">{{ $t('studioUi.emptyQueue') }}</p>

    <ul v-else class="queue-list">
      <li
        v-for="item in items"
        :key="`${item.kind}:${item.id}`"
        class="queue-item"
        :class="[`is-${item.status}`, { 'queue-item-actionable': item.kind === 'image' }]"
        :data-kind="item.kind"
        @click="item.kind === 'image' && emit('open', item.task)"
      >
        <img v-if="item.kind === 'image' && item.task.inputPreview" :src="item.task.inputPreview" class="queue-thumb" alt="" />
        <img v-else-if="item.kind === 'image' && item.task.entries[0]" :src="taskEntryThumbSrc(item.task)" class="queue-thumb" alt="" />
        <span v-else class="queue-thumb queue-thumb-placeholder"><UiIconText :text="item.kind === 'image'
          ? (item.task.request.mode === 'edit' ? 'svg:pencil' : 'svg:palette') : item.kind === 'video' ? 'svg:play' : 'svg:headphones'" /></span>

        <div class="queue-body">
          <span class="queue-label" :title="item.title">{{ item.title || $t('studioUi.noPrompt') }}</span>
          <span class="queue-status" :class="`status-${item.status}`">
            <span v-if="item.kind === 'image' && item.task.createdByAgent" class="queue-agent-tag" :title="$t('studioUi.createdByAi')">AI</span>
            <span v-if="item.status === 'running'" class="queue-spinner"><UiIcon name="hourglass" /></span>
            {{ item.kind === 'image' ? $t(item.task.request.mode === 'edit' ? 'studioUi.editModeShort' : 'studioUi.generateModeShort') : mediaLabel(item.kind) }} · {{ statusLabel(item.status) }}
          </span>
          <span v-if="item.status === 'error' && item.error" class="queue-error" :title="item.error">{{ item.error }}</span>
          <template v-if="item.kind !== 'image' && item.src && selectedMedia === `${item.kind}:${item.id}`">
            <video v-if="item.kind === 'video'" :src="item.src" controls playsinline preload="metadata" :aria-label="item.title" />
            <audio v-else :src="item.src" controls preload="metadata" :aria-label="item.title" />
          </template>
        </div>

        <UiButton v-if="item.kind !== 'image' && item.src" variant="ghost" size="icon-sm" type="button" class="queue-icon-btn"
          :aria-label="`${$t('studioUi.view')}: ${item.title}`" :aria-expanded="selectedMedia === `${item.kind}:${item.id}`"
          @click.stop="selectedMedia = selectedMedia === `${item.kind}:${item.id}` ? undefined : `${item.kind}:${item.id}`"><UiIcon name="play" /></UiButton>
        <UiButton variant="ghost" size="icon-sm"
          v-if="item.kind !== 'audio' && item.status === 'error'"
          class="queue-icon-btn"
          type="button"
          :title="$t('common.retry')"
          @click.stop="item.kind === 'image' ? emit('retry', item.id) : emit('retryMedia', item)"
        >↻</UiButton>
        <UiButton variant="ghost" size="icon-sm"
          v-if="item.kind === 'image' ? item.status !== 'running' : !isActive(item)"
          class="queue-icon-btn"
          type="button"
          :title="$t('studioUi.remove')"
          @click.stop="item.kind === 'image' ? emit('remove', item.id) : emit('dismissMedia', item)"
        >✕</UiButton>
      </li>
    </ul>
  </div>
</template>

<style scoped>
@reference './studio-theme.css';

.queue { display: flex; flex-direction: column; gap: 8px; }

.queue-header {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
}

.queue-header-actions { display: flex; gap: 6px; }

.queue-title { @apply text-ui-caption font-semibold text-(--app-text-strong); }

.queue-clear {
  @apply cursor-pointer;
  transition: all 0.12s ease;
}

.queue-clear:hover { @apply text-(--app-text-strong); }

.queue-empty {
  margin: 0;
  padding: 20px 8px;
  @apply text-center text-ui-caption text-(--app-text-faint);
}

.queue-list {
  list-style: none;
  margin: 0;
  padding: 0;
  display: flex;
  flex-direction: column;
  gap: 6px;
  max-height: 380px;
  overflow-y: auto;
}

.queue-item {
  display: flex;
  align-items: center;
  gap: 10px;
  padding: 8px;
  @apply rounded-[var(--ui-radius-control)];
  border: 1px solid var(--app-border);
  @apply [background:var(--app-panel)];
  transition: all 0.12s ease;
}

.queue-item-actionable { cursor: pointer; }
.queue-item-actionable:hover { border-color: var(--app-border-strong); @apply [background:var(--app-panel-muted)]; }
.queue-item.is-error { border-color: rgba(220, 38, 38, 0.4); }
.queue-item.is-running { border-color: var(--app-accent-glow); }

.queue-thumb {
  width: 40px;
  height: 40px;
  flex-shrink: 0;
  object-fit: cover;
  @apply rounded-sm;
  border: 1px solid var(--app-border);
  @apply [background:var(--app-panel-subtle)];
}

.queue-thumb-placeholder {
  display: flex;
  align-items: center;
  justify-content: center;
  @apply text-ui-dialog;
}

.queue-body { flex: 1; min-width: 0; display: flex; flex-direction: column; gap: 3px; }
.queue-body :is(audio, video) { width: 100%; }

.queue-label {
  @apply text-ui-caption text-(--app-text-soft) whitespace-nowrap;
  overflow: hidden;
  @apply text-ellipsis;
}

.queue-status {
  @apply text-ui-caption;
  display: flex;
  align-items: center;
  gap: 4px;
  @apply text-muted-foreground;
}

.queue-status.status-success { @apply text-(--app-success); }
.queue-status.status-error { @apply text-(--app-danger); }
.queue-status.status-running { @apply text-ui-accent; }

.queue-error {
  margin-top: 2px;
  @apply text-ui-caption;
  line-height: 1.35;
  @apply text-(--app-danger);
  display: -webkit-box;
  -webkit-line-clamp: 2;
  line-clamp: 2;
  -webkit-box-orient: vertical;
  overflow: hidden;
  @apply text-ellipsis;
  word-break: break-word;
  white-space: pre-wrap;
}
.queue-item-actionable .queue-error:hover { text-decoration: underline; }

.queue-agent-tag {
  flex-shrink: 0;
  padding: 1px 5px;
  @apply rounded-[var(--ui-radius-sm)] [background:var(--app-accent-soft)] text-(--app-text-strong) text-ui-caption font-semibold;
  letter-spacing: normal;
}

.queue-icon-btn {
  flex-shrink: 0;
  width: 24px;
  @apply cursor-pointer;
  display: flex;
  transition: all 0.12s ease;
}

.queue-icon-btn:hover { @apply text-(--app-text-strong); }

.queue-spinner { display: inline-block; animation: queue-spin 1.2s linear infinite; }
@keyframes queue-spin { from { transform: rotate(0); } to { transform: rotate(360deg); } }
</style>
