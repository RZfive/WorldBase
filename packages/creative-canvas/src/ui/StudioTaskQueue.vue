<script setup lang="ts">
import { computed, ref, watch } from 'vue'
import { Check, ChevronDown, ChevronUp, Clock3, Image, ListChecks, LoaderCircle, Mic, Play, Plus, RotateCw, Video, X } from '@lucide/vue'
import { useI18n } from 'vue-i18n'
import type { ImageStudioTask, StudioMediaTask } from '../contracts/image-studio-types'
import { batchRetryable } from '../generation-recovery'
import { automaticRepairLabel } from './studio-auto-repair'
import StudioTaskRecovery from './StudioTaskRecovery.vue'
import { useCanvasHost } from '../host-ui'

const props = defineProps<{
  open: boolean
  actionLabel?: string
  tasks: ImageStudioTask[]
  mediaTasks: StudioMediaTask[]
}>()

const emit = defineEmits<{
  (e: 'update:open', open: boolean): void
  (e: 'open', task: ImageStudioTask): void
  (e: 'send', task: StudioMediaTask): void
  (e: 'remove', id: string): void
  (e: 'dismissMedia', task: StudioMediaTask): void
  (e: 'retryAllFailed'): void
  (e: 'clearFinished'): void
}>()

const { t, locale } = useI18n()
const { ui: { UiButton, UiPopover, UiPopoverTrigger, UiPopoverContent } } = useCanvasHost()

const filter = ref<'all' | 'active' | 'failed'>('all')
const selectedMedia = ref<string>()
const zh = computed(() => locale.value.startsWith('zh'))
const items = computed(() => [
  ...props.tasks.map(task => ({
    kind: 'image' as const, id: task.id, title: task.label, status: task.status, error: task.error, task,
    notice: task.status === 'success' && automaticRepairLabel(task.entries.flatMap(entry => entry.autoRepair ?? []), zh.value),
  })),
  ...props.mediaTasks.map(task => ({
    ...task, notice: task.status === 'success' && task.autoRepair && automaticRepairLabel([task.autoRepair], zh.value),
  })),
])
const active = computed(() => items.value.filter(item => isActive(item)))
const failed = computed(() => items.value.filter(item => item.status === 'error'))
const retryCount = computed(() => failed.value.filter(batchRetryable).length)
const hasFinished = computed(() => items.value.some(item => item.status === 'success'))
const visible = computed(() => {
  if (filter.value === 'active') return active.value
  if (filter.value === 'failed') return failed.value
  return [...active.value, ...failed.value, ...items.value.filter(item => item.status === 'success')]
})
const filters = computed(() => [
  { key: 'all', name: t('studioUi.queueAll'), count: items.value.length },
  { key: 'active', name: t('studioUi.queueActive'), count: active.value.length },
  { key: 'failed', name: t('studioUi.queueFailed'), count: failed.value.length },
] as const)
const summary = computed(() => [
  t('studioUi.taskQueue'),
  active.value.length && t('studioUi.queueActiveCount', { count: active.value.length }),
  failed.value.length && t('studioUi.queueFailedCount', { count: failed.value.length }),
].filter(Boolean).join(' · '))

watch(() => props.open, open => {
  if (open) {
    filter.value = 'all'
    selectedMedia.value = undefined
  }
})
watch(filter, () => { selectedMedia.value = undefined })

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
  return entry?.thumbUrl || entry?.fullUrl || entry?.dataUrl || task.inputPreview || ''
}

function isSelected (item: StudioMediaTask) {
  return selectedMedia.value === item.kind + ':' + item.id
}
function preview (item: StudioMediaTask) {
  if (item.src) selectedMedia.value = isSelected(item) ? undefined : item.kind + ':' + item.id
}
</script>

<template>
  <UiPopover :open="open" @update:open="emit('update:open', $event)">
    <UiPopoverTrigger as-child>
      <UiButton type="button" variant="ghost" size="sm" class="task-trigger" :aria-label="summary" :title="summary"
        :class="{ 'has-active': active.length, 'has-failures': failed.length }">
        <LoaderCircle v-if="active.length" class="queue-spinner" /><ListChecks v-else />
        <span class="task-trigger-label">{{ $t('studioUi.taskQueue') }}</span>
        <span v-if="active.length || failed.length" class="task-trigger-badge" aria-live="polite">{{ active.length || failed.length }}</span>
        <ChevronDown v-else class="task-chevron" />
      </UiButton>
    </UiPopoverTrigger>
    <UiPopoverContent class="studio-portal task-panel" align="end" :side-offset="9" :collision-padding="10" :aria-label="$t('studioUi.taskQueue')">
      <div class="queue" @keydown.stop @keydown.esc.prevent="emit('update:open', false)">
        <header class="queue-header">
          <h2>{{ $t('studioUi.taskQueue') }}</h2>
          <UiButton v-if="retryCount && filter !== 'active'" variant="ghost" size="xs" class="queue-retry-all" type="button"
            :title="$t('studioUi.retryAllFailedTitle', { count: retryCount })" @click="emit('retryAllFailed')">
            <RotateCw />{{ $t('studioUi.retryAllFailed') }}
          </UiButton>
          <UiButton v-if="hasFinished && filter === 'all'" variant="ghost" size="xs" class="queue-clear" type="button"
            @click="emit('clearFinished')">{{ $t('studioUi.clearFinished') }}</UiButton>
          <UiButton variant="ghost" size="icon-xs" class="queue-close" type="button" :aria-label="$t('studioUi.queueClose')"
            @click="emit('update:open', false)"><X /></UiButton>
        </header>

        <div v-if="items.length" class="queue-filter" role="group" :aria-label="$t('studioUi.taskQueue')">
          <UiButton v-for="option in filters" :key="option.key" variant="ghost" size="sm" type="button" :aria-pressed="filter === option.key"
            :data-filter="option.key" @click="filter = option.key">{{ option.name }}<span>{{ option.count }}</span></UiButton>
        </div>

        <div v-if="!visible.length" class="queue-empty">
          <ListChecks />
          <strong>{{ $t(!items.length || filter === 'all' ? 'studioUi.emptyQueue' : filter === 'active' ? 'studioUi.queueNoActive' : 'studioUi.queueNoFailed') }}</strong>
          <span v-if="!items.length">{{ $t('studioUi.queueHint') }}</span>
        </div>

        <ul v-else class="queue-list">
          <li v-for="item in visible" :key="item.kind + ':' + item.id" class="queue-item" :class="'is-' + item.status" :data-kind="item.kind">
            <div class="queue-row">
              <UiButton variant="custom" type="button" class="queue-details" :title="item.title || $t('studioUi.noPrompt')"
                :disabled="item.kind !== 'image' && !item.src"
                :aria-expanded="item.kind !== 'image' && item.src ? isSelected(item) : undefined"
                @click="item.kind === 'image' ? emit('open', item.task) : preview(item)">
                <img v-if="item.kind === 'image' && taskEntryThumbSrc(item.task)" :src="taskEntryThumbSrc(item.task)" class="queue-thumb" loading="lazy" alt="" />
                <span v-else class="queue-thumb">
                  <Image v-if="item.kind === 'image'" /><Video v-else-if="item.kind === 'video'" /><Mic v-else />
                </span>
                <span class="queue-body">
                  <span class="queue-label">{{ item.title || $t('studioUi.noPrompt') }}</span>
                  <span class="queue-status">
                    <span v-if="item.kind === 'image' && item.task.createdByAgent" class="queue-agent-tag" :title="$t('studioUi.createdByAi')">AI</span>
                    {{ item.kind === 'image' ? $t(item.task.request.mode === 'edit' ? 'studioUi.queueEdit' : 'studioUi.queueImage') : $t(item.kind === 'video' ? 'studioUi.queueVideo' : 'studioUi.queueAudio') }}
                    <span :class="'status-' + item.status">
                      <LoaderCircle v-if="item.status === 'running'" class="queue-spinner" /><Clock3 v-else-if="item.status === 'queued'" />
                      <Check v-else-if="item.status === 'success'" />
                      {{ statusLabel(item.status) }}
                    </span>
                  </span>
                  <span v-if="item.notice" class="queue-repaired">{{ item.notice }}</span>
                </span>
              </UiButton>
              <UiButton v-if="item.kind !== 'image' && item.src" variant="ghost" size="icon-xs" type="button" class="queue-icon-btn"
                :aria-label="$t('studioUi.view') + ' ' + item.title" :aria-expanded="isSelected(item)" @click="preview(item)">
                <ChevronUp v-if="isSelected(item)" /><Play v-else />
              </UiButton>
              <UiButton v-if="item.kind === 'image' ? item.status !== 'running' : !isActive(item)" variant="ghost" size="icon-xs"
                type="button" class="queue-icon-btn" :title="$t('studioUi.remove')" :aria-label="$t('studioUi.remove')"
                @click="item.kind === 'image' ? emit('remove', item.id) : emit('dismissMedia', item)">
                <X />
              </UiButton>
            </div>
            <StudioTaskRecovery v-if="item.status === 'error'" class="queue-error" :kind="item.kind" :job-id="item.id" :error="item.error" />
            <template v-if="item.kind !== 'image' && item.src && isSelected(item)">
              <video v-if="item.kind === 'video'" :src="item.src" controls playsinline preload="metadata" :aria-label="item.title" />
              <audio v-else :src="item.src" controls preload="metadata" :aria-label="item.title" />
              <UiButton v-if="actionLabel && item.status === 'success'" type="button" class="queue-add" variant="secondary" size="sm"
                @click="emit('send', item)"><Plus />{{ actionLabel }}</UiButton>
            </template>
          </li>
        </ul>
        <footer class="task-concurrency" :title="$t('studioUi.concurrencyTitle')">
          <span class="task-concurrency-label">{{ $t('studioUi.concurrency') }}</span>
          <slot name="settings" />
        </footer>
      </div>
    </UiPopoverContent>
  </UiPopover>
</template>

<style>
.canvas-workbench .task-trigger[data-slot] {
  display: inline-flex;
  gap: 8px;
  align-items: center;
  height: 34px;
  padding-inline: 11px;
  border-radius: 9px;
  color: var(--ui-ink);
  font-weight: 500;
  background: transparent;
  -webkit-app-region: no-drag;
}
.studio-home .canvas-header:not(.quick-page-header) .task-trigger[data-slot] {
  height: 38px;
  background: var(--ui-surface);
  box-shadow: 0 1px 2px #10142306, inset 0 0 0 1px var(--ui-stroke);
  border-radius: 11px;
  padding-inline: 14px 11px;
}
.canvas-workbench .task-trigger[data-slot] svg { width: 17px; height: 17px; }
.task-trigger[data-slot] .task-chevron { color: var(--ui-muted); width: 14px; height: 14px; }
.task-trigger[data-slot][aria-expanded=true] .task-chevron { transform: rotate(180deg); }
.canvas-workbench .canvas-header .task-trigger[data-slot]:is(:hover, [aria-expanded=true]) { background: var(--ui-hover); }
.task-trigger.has-active svg, .task-trigger[aria-expanded=true] { color: var(--ui-accent-ink); }
.task-trigger-badge {
  display: grid;
  place-items: center;
  border-radius: 20px;
  min-width: 19px;
  height: 19px;
  padding-inline: 5px;
  font-size: 11px;
  font-weight: 650;
  font-variant-numeric: tabular-nums;
  color: var(--ui-accent-ink);
  background: var(--app-accent-soft);
}
.has-failures:not(.has-active) .task-trigger-badge { background: color-mix(in srgb, var(--app-danger) 13%, transparent); color: var(--app-danger); }
@container (max-width: 840px) {
  .project-header .task-trigger[data-slot] { gap: 4px; padding-inline: 7px; }
  .project-header .task-chevron, .project-header .task-trigger-label { display: none; }
}
@container (max-width: 480px) {
  .canvas-header .task-trigger-label, .canvas-header .task-chevron { display: none; }
  .canvas-header .task-trigger[data-slot] { gap: 4px; padding-inline: 8px; }
}
.task-panel.studio-portal[data-slot=popover-content] {
  -webkit-app-region: no-drag;
  width: min(408px, calc(100vw - 20px));
  padding: 0;
  border: 1px solid var(--ui-stroke);
  border-radius: 16px;
  background: var(--ui-floating);
  color: var(--ui-ink);
  box-shadow: var(--ui-shadow-floating);
  overflow: hidden;
}
.task-panel.studio-portal[data-state=closed] { animation: none; pointer-events: none; }
</style>

<style scoped>
.queue {
  display: flex;
  flex-direction: column;
  max-height: min(570px, var(--reka-popover-content-available-height, 82vh));
  overflow: auto;
  container-type: inline-size;
}
.queue-header, .queue-filter, .queue-row, .queue-details, .queue-status, .task-concurrency { display: flex; align-items: center; }
.queue-header { padding: 16px 15px 12px 19px; gap: 4px; flex: none; }
.queue-header h2 { font-weight: 620; font-size: 16px; margin: 0 auto 0 0; }
.queue-header button[data-slot], .queue-icon-btn[data-slot] { flex: none; color: var(--ui-muted); }
.queue-header button[data-slot]:hover, .queue-icon-btn[data-slot]:hover { color: var(--ui-ink); background: var(--ui-hover); }
.queue-header button.queue-retry-all { color: var(--ui-accent-ink); }
.queue-filter { flex: none; gap: 3px; margin: 0 16px 7px; background: var(--ui-field); padding: 3px; border-radius: 10px; }
.queue-filter button[data-slot] { gap: 7px; height: 29px; padding-inline: 4px; flex: 1; color: var(--ui-muted); font-size: 12px; border-radius: 8px; }
.queue-filter button[aria-pressed=true] { box-shadow: 0 1px 4px #12162914; background: var(--ui-surface); color: var(--ui-accent-ink); font-weight: 600; }
.queue-filter span { font-size: 11px; font-variant-numeric: tabular-nums; }
.queue-empty { display: flex; gap: 6px; padding: 34px 12px 42px; color: var(--ui-muted); font-size: 12px; align-items: center; flex-direction: column; text-align: center; }
.queue-empty svg { width: 28px; height: 28px; color: var(--ui-muted); stroke-width: 1.4; margin-bottom: 6px; }
.queue-empty strong { font-weight: 550; color: var(--ui-ink); font-size: 14px; }
.queue-list { list-style: none; margin: 0; padding: 0 10px 8px; overflow-y: auto; overscroll-behavior: contain; min-height: 76px; }
.queue-item { border-radius: 10px; padding: 4px 6px; }
.queue-item:hover { background: var(--ui-hover); }
.queue-row { gap: 3px; }
.queue-details[data-slot=button] { appearance: none; border: 0; font: inherit; box-shadow: none; flex: 1; justify-content: flex-start; text-align: left; gap: 12px; min-width: 0; padding: 6px 2px; border-radius: 8px; background: transparent; color: inherit; }
.queue-details[data-slot=button]:focus-visible { outline: 2px solid var(--ui-focus); outline-offset: 1px; }
.queue-details[data-slot=button]:not(:disabled) { cursor: pointer; }
.queue-details[data-slot=button]:disabled { opacity: 1; }
.queue-thumb { flex: none; display: grid; place-items: center; width: 44px; height: 44px; border-radius: 8px; background: var(--ui-field); object-fit: cover; color: var(--ui-muted); }
.queue-thumb svg { width: 19px; height: 19px; stroke-width: 1.65; }
.queue-body { flex: 1; min-width: 0; display: flex; flex-direction: column; gap: 4px; }
.queue-label { font-size: 13px; font-weight: 500; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.queue-status { font-size: 12px; color: var(--ui-muted); gap: 8px; }
.queue-repaired { font-size: 11px; line-height: 1.5; color: var(--ui-accent-ink); white-space: normal; }
.queue-status span { display: inline-flex; align-items: center; gap: 4px; }
.queue-status svg { width: 13px; height: 13px; }
.queue-agent-tag { font-size: 10px; font-weight: 600; padding: 1px 4px; border-radius: 5px; background: var(--app-accent-soft); color: var(--ui-accent-ink); }
.status-success svg { color: var(--app-success); }
.status-error { color: var(--app-danger); }
.status-running { color: var(--ui-accent-ink); }
.queue-error { margin: 0 4px 10px 58px; }
@container (max-width: 340px) { .queue-error { margin-left: 6px; } }
.queue-item :is(audio, video) { margin-top: 6px; width: 100%; max-height: 188px; border-radius: 8px; }
.queue-add[data-slot] { width: 100%; margin: 7px 0 3px; color: var(--ui-accent-ink); background: var(--studio-selection); }
.task-concurrency { flex: none; justify-content: space-between; gap: 10px; padding: 13px 18px; border-top: 1px solid var(--ui-stroke); }
.task-concurrency-label { font-size: 13px; font-weight: 500; }
.queue-spinner { animation: queue-spin 1.2s linear infinite; }
@keyframes queue-spin { to { transform: rotate(360deg); } }
@media (prefers-reduced-motion: reduce) { .queue-spinner { animation: none; } }
@container (max-width: 367px) {
  .queue-header { flex-wrap: wrap; gap: 2px; padding: 12px; }
  .queue-header h2 { font-size: 14px; }
  .queue-header button[data-slot] { padding-inline: 5px; }
  .queue-filter { margin-inline: 10px; }
}
</style>
