<script setup lang="ts">
import { computed, ref, watch } from 'vue'
import { useI18n } from 'vue-i18n'
import { useIntervalFn, useNow } from '@vueuse/core'
import UiButton from '../../ui/button/Button.vue'
import UiIcon from '../../ui/icon/UiIcon.vue'
import UiInput from '../../ui/input/Input.vue'
import BotFileText from './BotFileText.vue'
import BotOutputFiles from './BotOutputFiles.vue'
import { botAgentName, useBotActionLabel } from '../panel/bot-display'
import { botRunStopped, botRunSummary } from '../panel/bot-report'
import type { LongTermGoalDefinition, LongTermGoalRun, LongTermGoalDailyReview } from '../../../../shared/long-term-goal-types'

const props = defineProps<{
  goal: LongTermGoalDefinition
  runs: LongTermGoalRun[]
  reviews: LongTermGoalDailyReview[]
  running: boolean
}>()
const emit = defineEmits<{ report: [id: string] }>()
const { t, locale } = useI18n()
const actionLabel = useBotActionLabel()
const limit = ref(8)
const query = ref('')
const moreSteps = ref(false)
const now = useNow({ scheduler: cb => useIntervalFn(cb, 30_000) })
const current = computed(() => props.runs[0])
const stopped = computed(() => botRunStopped(current.value))
const live = computed(() => props.running && (current.value?.status === 'running' || current.value?.status === 'reviewing'))
const reviewIds = computed(() => new Set(props.reviews.map(item => item.runId)))
const steps = computed(() => current.value?.toolRuns ?? [])
const visibleSteps = computed(() => moreSteps.value ? steps.value : steps.value.slice(-4))
const summary = computed(() => {
  const run = current.value
  if (live.value) {
    const step = run.toolRuns?.findLast(item => item.status === 'running')
    const stage = step?.progress?.at(-1)?.stage || run.progress?.findLast(item => item.kind === 'progress')?.stage
    if (step) return [actionLabel(step.name), stage && botAgentName(stage)].filter(Boolean).join(' · ')
    return stage || run.progressSummary || t('chatUi.longTermGoalRunningNow')
  }
  if (props.running) return t('chatUi.botDesk.starting')
  if (run?.status === 'failed') return botRunSummary(run) || phase(run)
  if (!run) return props.goal.progressSummary || t('chatUi.botDesk.firstRun')
  return run.progressSummary || props.goal.progressSummary || t('chatUi.executionCompleted')
})
const previous = computed(() => {
  const list = props.runs.slice(1)
  const search = query.value.toLocaleLowerCase().trim()
  if (!search) return list
  return list.filter(run => [
    run.progressSummary, run.error, run.gapToGoal, formatTime(run.startedAt), run.startedAt,
    run.resultText, ...(run.evidence ?? []), ...(run.outputFiles ?? []).map(file => file.path),
    ...(run.toolRuns ?? []).flatMap(step => [step.name, actionLabel(step.name)])
  ].some(value => value?.toLocaleLowerCase().includes(search)))
})

watch(query, () => { limit.value = 8 })
watch(() => current.value?.id, () => { moreSteps.value = false })

function formatTime (value?: string): string {
  if (!value) return ''
  const date = new Date(value)
  if (Number.isNaN(+date)) return ''
  const today = date.toDateString() === now.value.toDateString()
  return date.toLocaleString(locale.value, {
    year: date.getFullYear() !== now.value.getFullYear() ? 'numeric' : undefined,
    month: today ? undefined : 'short', day: today ? undefined : 'numeric', hour: '2-digit', minute: '2-digit', hour12: false
  })
}

function duration (run: LongTermGoalRun) {
  if (!run.finishedAt) return ''
  const seconds = Math.round((Date.parse(run.finishedAt) - Date.parse(run.startedAt)) / 1000)
  if (seconds < 0 || !Number.isFinite(seconds)) return ''
  return seconds < 60 ? t('chatUi.botDesk.seconds', { n: seconds }) : t('chatUi.botDesk.minutes', { n: Math.round(seconds / 60) })
}

function phase (run?: LongTermGoalRun) {
  if (!run) return t('chatUi.botDesk.ready')
  if (botRunStopped(run)) return t('chatUi.toolStageStopped')
  if (run.status === 'reviewing' || reviewIds.value.has(run.id)) return t('chatUi.dailyReview')
  if (run.status === 'running') return t('chatUi.longTermGoalRunning')
  if (run.status === 'failed') return t('chatUi.executionFailed')
  return t('chatUi.botDesk.progress')
}
</script>

<template>
  <section class="feed">
    <div class="event primary" :class="running ? 'running' : stopped ? 'stopped' : current?.status">
      <div class="node">
        <UiIcon :name="running ? 'refresh' : stopped ? 'pause' : current?.status === 'failed' ? 'alert' : current ? 'check' : 'clock'" />
      </div>
      <div class="event-content">
        <div class="line">
          <strong>{{ running && !live ? t('chatUi.longTermGoalRunning') : phase(current) }}</strong>
          <time v-if="current && (!running || live)" :datetime="current.startedAt">{{ formatTime(current.startedAt) }}</time>
          <span v-if="current?.finishedAt && !running">{{ duration(current) }}</span>
        </div>
        <p class="summary" :class="{ error: current?.status === 'failed' && !running && !stopped }"><BotFileText :text="summary" :outputs="current?.outputFiles" /></p>
        <BotOutputFiles v-if="current && !running" :source="current" :run="current" />
        <div v-if="current && (!running || live)" class="trace">
          <UiButton v-if="steps.length > 4" size="xs" type="button" variant="ghost" :aria-expanded="moreSteps" @click="moreSteps = !moreSteps">
            {{ moreSteps ? t('chatUi.botRail.less') : t('chatUi.botDesk.steps', { count: steps.length - 4 }) }}
          </UiButton>
          <details v-for="step in visibleSteps" :key="step.id">
            <summary :class="step.status">
              <UiIcon :name="step.status === 'completed' ? 'check' : step.status === 'running' ? 'refresh' : 'error'" />
              <span :title="step.name">{{ actionLabel(step.name) }}</span>
              <small>{{ botAgentName(step.progress?.at(-1)?.stage || '') }}</small>
              <UiIcon name="chevron-right" class="caret" />
            </summary>
            <p v-if="!step.progress?.length">{{ t(step.status === 'completed' ? 'chatUi.executionCompleted' : step.status === 'failed' ? 'chatUi.executionFailed' : 'chatUi.longTermGoalRunning') }}</p>
            <p v-for="(item, index) in step.progress" :key="index"><BotFileText :text="[item.stage, item.detail].filter(Boolean).join(' · ')" /></p>
          </details>
        </div>
        <p v-if="goal.gapSummary && goal.status !== 'completed' && goal.status !== 'archived'" class="gap">
          <UiIcon name="flag" /><span>{{ goal.gapSummary }}</span>
        </p>
        <p v-if="goal.stalledRuns && goal.status === 'active'" class="warning">{{ t('chatUi.bot.stalled', { count: goal.stalledRuns }) }}</p>
        <UiButton v-if="current && (live || !running)" variant="ghost" size="xs" class="report" @click="emit('report', current.id)">
          {{ t(live ? 'chatUi.viewTrace' : 'chatUi.botDesk.report') }} <UiIcon name="arrow-up-right" />
        </UiButton>
      </div>
    </div>
    <template v-if="runs.length > 1">
      <div class="history">
        <span>{{ t('chatUi.botDesk.past') }}</span>
        <div class="search">
          <UiIcon name="search" />
          <UiInput as-child><input v-model="query" type="search" :aria-label="t('chatUi.botDesk.search')" :placeholder="t('chatUi.botDesk.search')"></UiInput>
        </div>
      </div>
      <p v-if="!previous.length" class="no-matches">{{ t('chatUi.bot.preferences.noMatches') }}</p>
      <div v-for="run in previous.slice(0, limit)" :key="run.id" class="event past" :class="botRunStopped(run) ? 'stopped' : run.status">
        <div class="node"><UiIcon :name="botRunStopped(run) ? 'pause' : run.status === 'failed' ? 'x' : reviewIds.has(run.id) ? 'book' : 'check'" /></div>
        <UiButton variant="ghost" size="row" class="open-event" type="button" @click="emit('report', run.id)">
          <span class="event-content">
            <span class="line">
              <time :datetime="run.startedAt">{{ formatTime(run.startedAt) }}</time>
              <span v-if="reviewIds.has(run.id) || run.status === 'failed'">{{ phase(run) }}</span>
              <span>{{ duration(run) }}</span>
              <span v-if="run.outputFiles?.length">{{ t('chatUi.botHistory.fileCount', { count: run.outputFiles.length }) }}</span>
              <span v-if="run.toolRuns?.length">{{ t('chatUi.botDesk.tools', { count: run.toolRuns.length }) }}</span>
            </span>
            <span class="snippet">{{ botRunSummary(run) || phase(run) }}</span>
          </span>
          <UiIcon name="chevron-right" />
        </UiButton>
      </div>
      <UiButton v-if="previous.length > limit" class="more" size="sm" variant="ghost" @click="limit += 8">{{ t('chatUi.botDesk.moreRuns') }}</UiButton>
    </template>
  </section>
</template>

<style scoped>
@reference '../../../../tailwind.css';

.feed { @apply text-ui-body; padding: 24px 0; line-height: 1.65; overflow-wrap: anywhere; }
.event { display: grid; grid-template-columns: 24px minmax(0, 1fr); column-gap: 13px; position: relative; }
.event:not(:last-child)::before { content: ''; position: absolute; left: 11px; width: 1px; top: 31px; bottom: 6px; background: var(--app-border); }
.node { width: 24px; height: 24px; display: grid; place-items: center; border-radius: 50%; font-size: 15px; color: var(--app-text-muted); background: var(--app-panel-muted); }
.primary.completed .node, summary.completed > :first-child { color: var(--app-success); }
.primary.completed .node { background: var(--app-success-soft); }
.failed .node, .error, summary.failed > :first-child { color: var(--app-danger); }
.running .node { color: var(--app-accent-strong); background: var(--app-accent-soft); }
.line { display: flex; align-items: center; flex-wrap: wrap; gap: 0 10px; color: var(--app-text-muted); font-size: 12px; font-variant-numeric: tabular-nums; }
.line strong { color: var(--app-text-strong); font-size: 14px; font-weight: 600; }
.summary, .gap, .warning { margin: 8px 0 0; white-space: pre-line; }
.summary { max-height: 12em; overflow: auto; }
.gap { display: flex; gap: 8px; color: var(--app-text-soft); font-size: 13px; }
.gap > :first-child { margin-top: 4px; color: var(--app-text-muted); }
.warning { font-size: 13px; color: var(--app-warning); }
.trace:not(:empty) { margin: 12px 0; padding: 5px 10px; border-radius: 10px; background: color-mix(in srgb, var(--app-panel-subtle) 42%, transparent); border: 1px solid var(--app-border); }
.trace summary { list-style: none; cursor: pointer; display: flex; gap: 8px; align-items: center; padding: 4px 0; color: var(--app-text-soft); font-size: 13px; }
.trace summary:hover { color: var(--app-text-strong); }
.trace span, .trace small { overflow: hidden; white-space: nowrap; text-overflow: ellipsis; }
.trace span { max-width: 64%; }
.trace small { flex: 1 3 auto; font-size: 12px; color: var(--app-text-muted); text-align: end; }
.trace details[open] .caret { transform: rotate(90deg); }
.trace p { white-space: pre-wrap; color: var(--app-text-muted); padding: 2px 8px 5px 22px; font-size: 12px; max-height: 140px; overflow: auto; }
.report { margin: 8px 0 0 -9px; color: var(--app-accent-strong); }
.history { display: flex; align-items: center; gap: 10px; margin: 18px 0 12px; font-size: 12px; font-weight: 500; color: var(--app-text-muted); }
.history::after { content: ''; flex: 1; height: 1px; background: var(--app-border); }
.search { order: 1; display: flex; align-items: center; gap: 5px; max-width: 55%; }
.search input { width: 150px; min-width: 0; font-size: 12px; height: 28px; padding: 0 5px; background: transparent; }
.past .node { background: none; color: var(--app-text-muted); border: 1px solid var(--app-border-strong); width: 18px; height: 18px; margin: 8px 3px; font-size: 12px; }
.past.failed .node { color: var(--app-danger); }
.open-event { margin: 0 -9px 8px; padding: 7px 9px; justify-content: space-between; color: var(--app-text-muted); }
.event-content { min-width: 0; }
.snippet { margin-top: 4px; display: -webkit-box; -webkit-line-clamp: 2; -webkit-box-orient: vertical; overflow: hidden; color: var(--app-text); font-size: 13px; }
.more, .no-matches { margin-left: 28px; }
@media (prefers-reduced-motion: no-preference) {
  .running .node svg, summary.running > :first-child { animation: working 2.4s linear infinite; }
}
@keyframes working { to { transform: rotate(360deg); } }
</style>
