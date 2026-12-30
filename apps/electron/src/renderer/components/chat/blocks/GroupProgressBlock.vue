<script setup lang="ts">
import { computed } from 'vue'
import { useI18n } from 'vue-i18n'
import type { ChatMessageBlock } from '../types'
import { toolProgress } from '../tool-presentation'
import ExecutionDisclosure from './ExecutionDisclosure.vue'

const props = defineProps<{
  block: Extract<ChatMessageBlock, { kind: 'group_progress' }>
}>()

const { t, locale } = useI18n()
const snapshot = computed(() => props.block.snapshot)

const orderedItems = computed(() => {
  const rank: Record<typeof snapshot.value.items[number]['status'], number> = {
    running: 0,
    queued: 1,
    failed: 2,
    completed: 3
  }

  return [...snapshot.value.items].sort((left, right) => {
    const statusDelta = rank[left.status] - rank[right.status]
    if (statusDelta !== 0) return statusDelta
    return left.agentName.localeCompare(right.agentName, locale.value)
  })
})

function getStatusLabel (status: typeof snapshot.value.status | typeof snapshot.value.items[number]['status']): string {
  if (status === 'running') return t('chatUi.groupStatusRunning')
  if (status === 'queued') return t('chatUi.groupStatusQueued')
  if (status === 'failed') return t('chatUi.groupStatusFailed')
  return t('chatUi.groupStatusCompleted')
}

function getSummaryStatusLabel (status: typeof snapshot.value.status): string {
  if (status === 'completed') return ''
  return getStatusLabel(status)
}

function getProgressPercent (item: typeof snapshot.value.items[number]): number {
  if (item.totalRounds <= 0) return 0
  const completed = Math.min(item.completedRounds, item.totalRounds)
  if (item.status === 'running' && item.currentRound > completed) {
    return Math.min(100, ((completed + 0.5) / item.totalRounds) * 100)
  }
  return Math.min(100, (completed / item.totalRounds) * 100)
}

function getRecentProgressText (item: typeof snapshot.value.items[number]): string {
  const steps = item.progress.slice(-2)
  return steps
    .map(step => {
      const { stage, detail } = toolProgress(step, t)
      return [stage, detail].filter(Boolean).join(t('chatUi.progressColonSeparator'))
    })
    .join(t('chatUi.progressSlashSeparator'))
}

function getItemProgressText (item: typeof snapshot.value.items[number]): string {
  const { stage, detail } = toolProgress(item, t)
  return [stage, detail].filter(Boolean).join(t('chatUi.progressDotSeparator'))
}

const summaryText = computed(() => {
  const { runningCount, queuedCount, completedCount, failedCount } = snapshot.value
  return [
    runningCount && t('chatUi.groupCounterRunning', { count: runningCount }),
    queuedCount && t('chatUi.groupCounterQueued', { count: queuedCount }),
    completedCount && t('chatUi.groupCounterCompleted', { count: completedCount }),
    failedCount && t('chatUi.groupCounterFailed', { count: failedCount })
  ].filter(Boolean).join(t('chatUi.progressSlashSeparator'))
})
const hint = computed(() => {
  const state = snapshot.value.status
  if (state === 'completed') return ''
  const member = snapshot.value.items.find(item => item.status === state)
  return member && [member.agentName, getItemProgressText(member)].filter(Boolean).join(' · ')
})
</script>

<template>
  <ExecutionDisclosure
    :title="$t('chatUi.groupProgressLabel')"
    :meta="getSummaryStatusLabel(snapshot.status)"
    :detail="[snapshot.groupName, summaryText].filter(Boolean).join(' · ')"
    :hint="hint"
    :status="snapshot.status === 'failed' ? 'failed' : snapshot.status === 'running' ? 'running' : 'completed'"
  >
    <section class="group-progress-card">
    <div class="group-progress-header">
      <div class="group-progress-header-main">
        <h4 class="group-progress-title">{{ snapshot.groupName }}</h4>
        <div class="group-progress-meta">
          <span>{{ $t('chatUi.groupStatusMeta', { status: getStatusLabel(snapshot.status) }) }}</span>
          <span>{{ $t('chatUi.groupRoundMeta', { current: Math.max(snapshot.activeRound, snapshot.status === 'running' ? 1 : snapshot.totalRounds), total: snapshot.totalRounds }) }}</span>
          <span>{{ $t('chatUi.groupMaxParallelMeta', { count: snapshot.maxParallelWorkers }) }}</span>
          <span>{{ $t('chatUi.groupSidebarSubtitle', { count: snapshot.items.length }) }}</span>
        </div>
        <div v-if="snapshot.request" class="group-progress-request">
          <span class="group-progress-request-label">{{ $t('chatUi.groupDiscussionContent') }}</span>
          <p>{{ snapshot.request }}</p>
        </div>
      </div>

      <div class="group-progress-counters">
        <span class="group-progress-counter running">{{ $t('chatUi.groupCounterRunning', { count: snapshot.runningCount }) }}</span>
        <span class="group-progress-counter queued">{{ $t('chatUi.groupCounterQueued', { count: snapshot.queuedCount }) }}</span>
        <span class="group-progress-counter completed">{{ $t('chatUi.groupCounterCompleted', { count: snapshot.completedCount }) }}</span>
        <span class="group-progress-counter failed">{{ $t('chatUi.groupCounterFailed', { count: snapshot.failedCount }) }}</span>
      </div>
    </div>

    <div class="group-progress-list">
      <article
        v-for="item in orderedItems"
        :key="item.id"
        class="group-progress-item"
        :class="item.status"
      >
        <div class="group-progress-item-top">
          <div class="group-progress-item-copy">
            <div class="group-progress-item-name">{{ item.agentName }}</div>
            <div class="group-progress-item-meta">
              {{ $t('chatUi.groupItemRoundMeta', { current: item.currentRound || 0, total: item.totalRounds, completed: item.completedRounds }) }}
            </div>
          </div>

          <span class="group-progress-item-status" :class="item.status">{{ getStatusLabel(item.status) }}</span>
        </div>

        <div class="group-progress-track" aria-hidden="true">
          <div class="group-progress-bar" :style="{ width: `${getProgressPercent(item)}%` }" />
        </div>

        <div class="group-progress-stage">
          {{ getItemProgressText(item) }}
        </div>

        <div v-if="item.summary" class="group-progress-summary">{{ item.summary }}</div>
        <div v-if="item.progress.length > 0" class="group-progress-recent">{{ getRecentProgressText(item) }}</div>
      </article>
    </div>
  </section>
  </ExecutionDisclosure>
</template>

<style scoped>
@reference '../../../../tailwind.css';

.group-progress-card {
  width: 100%;
  @apply text-foreground;
}

.group-progress-header {
  display: flex;
  justify-content: space-between;
  gap: 16px;
  align-items: flex-start;
}

.group-progress-header-main {
  min-width: 0;
}

.group-progress-title {
  margin: 0;
  @apply text-ui-caption text-(--app-text-strong);
}

.group-progress-meta {
  margin-top: 8px;
  display: flex;
  flex-wrap: wrap;
  gap: 8px;
  @apply text-muted-foreground text-ui-caption;
}

.group-progress-counters {
  display: flex;
  flex-wrap: wrap;
  justify-content: flex-end;
  gap: 8px;
}

.group-progress-request {
  margin-top: 12px;
  padding: 12px 0 0;
  border-top: 1px solid var(--app-border);
}

.group-progress-request-label {
  display: inline-flex;
  align-items: center;
  @apply text-ui-accent text-ui-caption;
  font-weight: 800;
  letter-spacing: normal;
  @apply uppercase;
}

.group-progress-request p {
  margin: 8px 0 0;
  @apply text-foreground text-ui-caption;
  line-height: 1.55;
  white-space: pre-wrap;
}

.group-progress-counter {
  padding: 3px 9px;
  @apply rounded-[999px] text-ui-caption font-bold; corner-shape: round;
  background: transparent;
  border: 1px solid var(--app-border);
}

.group-progress-counter.running {
  @apply text-ui-accent;
}

.group-progress-counter.queued {
  @apply text-[#6b7280];
}

.group-progress-counter.completed {
  @apply text-[#0f766e];
}

.group-progress-counter.failed {
  @apply text-[#b91c1c];
}

.group-progress-list {
  margin-top: 14px;
  display: flex;
  flex-direction: column;
  gap: 0;
}

.group-progress-item {
  padding: 13px 0;
  border-top: 1px solid var(--app-border);
  display: flex;
  flex-direction: column;
  gap: 9px;
}

.group-progress-item.running {
  border-top-color: color-mix(in srgb, var(--ui-accent-ink) 28%, var(--app-border));
}

.group-progress-item.failed {
  border-top-color: color-mix(in srgb, #ef4444 28%, var(--app-border));
}

.group-progress-item.completed {
  border-top-color: color-mix(in srgb, #10b981 26%, var(--app-border));
}

.group-progress-item-top {
  display: flex;
  justify-content: space-between;
  gap: 10px;
  align-items: flex-start;
}

.group-progress-item-copy {
  min-width: 0;
}

.group-progress-item-name {
  @apply text-ui-caption font-bold text-(--app-text-strong);
}

.group-progress-item-meta {
  margin-top: 4px;
  @apply text-ui-caption text-muted-foreground;
}

.group-progress-item-status {
  flex-shrink: 0;
  padding: 3px 9px;
  @apply rounded-[999px] text-ui-caption font-bold; corner-shape: round;
  background: transparent;
  border: 1px solid var(--app-border);
}

.group-progress-item-status.running {
  @apply text-ui-accent;
}

.group-progress-item-status.queued {
  @apply text-[#6b7280];
}

.group-progress-item-status.completed {
  @apply text-[#0f766e];
}

.group-progress-item-status.failed {
  @apply text-[#b91c1c];
}

.group-progress-track {
  height: 7px;
  @apply rounded-[999px]; corner-shape: round;
  background: color-mix(in srgb, var(--app-border) 64%, transparent);
  overflow: hidden;
}

.group-progress-bar {
  height: 100%;
  border-radius: inherit;
  background: linear-gradient(90deg, var(--ui-primary), var(--app-success));
  transition: width 180ms ease;
}

.group-progress-stage {
  @apply text-ui-caption font-semibold text-(--app-text-strong);
}

.group-progress-summary,
.group-progress-recent {
  @apply text-ui-caption;
  line-height: 1.55;
  @apply text-foreground;
}

.group-progress-recent {
  @apply text-muted-foreground;
}

@media (max-width: 760px) {
  .group-progress-header {
    flex-direction: column;
  }

  .group-progress-counters {
    justify-content: flex-start;
  }
}
</style>
