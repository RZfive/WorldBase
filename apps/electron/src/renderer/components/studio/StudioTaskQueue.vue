<script setup lang="ts">
import UiIcon from '../ui/icon/UiIcon.vue'
import UiIconText from '../ui/icon/UiIconText.vue'
import UiButton from '../ui/button/Button.vue'
import { computed } from 'vue'
import { useI18n } from 'vue-i18n'
import type { ImageStudioTask } from '../../../shared/image-studio-types'

const props = defineProps<{
  tasks: ImageStudioTask[]
}>()

const emit = defineEmits<{
  (e: 'open', task: ImageStudioTask): void
  (e: 'remove', id: string): void
  (e: 'retry', id: string): void
  (e: 'retryAllFailed'): void
  (e: 'clearFinished'): void
}>()

const hasFinished = computed(() => props.tasks.some(t => t.status === 'success' || t.status === 'error'))
const failedCount = computed(() => props.tasks.filter(t => t.status === 'error').length)
const { t } = useI18n()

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

    <p v-if="tasks.length === 0" class="queue-empty">{{ $t('studioUi.emptyQueue') }}</p>

    <ul v-else class="queue-list">
      <li
        v-for="task in tasks"
        :key="task.id"
        class="queue-item"
        :class="`is-${task.status}`"
        @click="emit('open', task)"
      >
        <img v-if="task.inputPreview" :src="task.inputPreview" class="queue-thumb" alt="" />
        <img v-else-if="task.entries[0]" :src="taskEntryThumbSrc(task)" class="queue-thumb" alt="" />
        <span v-else class="queue-thumb queue-thumb-placeholder"><UiIconText :text="task.request.mode === 'edit' ? 'svg:pencil' : 'svg:palette'" /></span>

        <div class="queue-body">
          <span class="queue-label" :title="task.label">{{ task.label || $t('studioUi.noPrompt') }}</span>
          <span class="queue-status" :class="`status-${task.status}`">
            <span v-if="task.createdByAgent" class="queue-agent-tag" :title="$t('studioUi.createdByAi')">AI</span>
            <span v-if="task.status === 'running'" class="queue-spinner"><UiIcon name="hourglass" /></span>
            {{ task.request.mode === 'edit' ? $t('studioUi.editModeShort') : $t('studioUi.generateModeShort') }} · {{ statusLabel(task.status) }}
          </span>
          <span
            v-if="task.status === 'error' && task.error"
            class="queue-error"
            :title="task.error"
            @click.stop="emit('open', task)"
          >{{ task.error }}</span>
        </div>

        <UiButton variant="ghost" size="icon-sm"
          v-if="task.status === 'error'"
          class="queue-icon-btn"
          type="button"
          :title="$t('common.retry')"
          @click.stop="emit('retry', task.id)"
        >↻</UiButton>
        <UiButton variant="ghost" size="icon-sm"
          v-if="task.status !== 'running'"
          class="queue-icon-btn"
          type="button"
          :title="$t('studioUi.remove')"
          @click.stop="emit('remove', task.id)"
        >✕</UiButton>
      </li>
    </ul>
  </div>
</template>

<style scoped>
@reference '../../../tailwind.css';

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
  @apply [background:var(--app-panel)] cursor-pointer;
  transition: all 0.12s ease;
}

.queue-item:hover { border-color: var(--app-border-strong); @apply [background:var(--app-panel-muted)]; }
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
  @apply text-(--app-danger) cursor-pointer;
  display: -webkit-box;
  -webkit-line-clamp: 2;
  line-clamp: 2;
  -webkit-box-orient: vertical;
  overflow: hidden;
  @apply text-ellipsis;
  word-break: break-word;
  white-space: pre-wrap;
}
.queue-error:hover { text-decoration: underline; }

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
