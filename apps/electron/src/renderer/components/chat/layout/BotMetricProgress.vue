<script setup lang="ts">
import { computed } from 'vue'
import { useI18n } from 'vue-i18n'
import type { BotMetricReading, BotMetricTarget, LongTermGoalRun } from '../../../../shared/long-term-goal-types'
import { botMetricGap, sameBotMetricTarget } from '../../../../shared/bot-metric'
import UiButton from '../../ui/button/Button.vue'
import UiIcon from '../../ui/icon/UiIcon.vue'
import BotFileText from './BotFileText.vue'

const props = defineProps<{
  target: BotMetricTarget
  reading?: BotMetricReading & { measuredAt?: string }
  runs?: LongTermGoalRun[]
  targetChangedAt?: string
  compact?: boolean
}>()
const emit = defineEmits<{ details: []; report: [id: string]; edit: [] }>()
const { t, locale } = useI18n()
const key = 'chatUi.botAutomation.'
const number = computed(() => new Intl.NumberFormat(locale.value, { maximumSignificantDigits: 12 }))
const format = (value: number) => number.value.format(value) + (props.target.unit || '')
const formatDate = (at: string) => new Date(at).toLocaleString(locale.value, {
  month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit', hourCycle: 'h23'
})
const goal = computed(() => (props.target.direction === 'at_least' ? '≥ ' : '≤ ') + format(props.target.target))
const gap = computed(() => props.reading && botMetricGap(props.target, props.reading.value))
const gapText = computed(() => gap.value === undefined ? '' : gap.value === 0 ? t(key + 'met')
  : t(key + (props.target.direction === 'at_least' ? 'gap' : 'above'), { value: format(gap.value) }))
// Skipped measurements are missing data, never zeros. Each point links to its own report.
const attempts = computed(() => props.runs?.filter(run => run.finishedAt &&
  (!props.targetChangedAt || run.startedAt >= props.targetChangedAt) && sameBotMetricTarget(run.metricTarget, props.target)) || [])
const stale = computed(() => !!props.reading && !!attempts.value.length && !attempts.value[0].metricReading)
const samples = computed(() => attempts.value.flatMap(run => run.metricReading
  ? [{ id: run.id, at: formatDate(run.finishedAt!), value: run.metricReading.value }] : []).slice(0, 12))
const delta = computed(() => {
  const [last, previous] = samples.value
  if (!previous || last.value !== props.reading?.value) return ''
  const change = last.value - previous.value
  return t(key + 'delta', { change: (change > 0 ? '+' : '') + format(change) })
})
const graph = computed(() => {
  const list = [...samples.value].reverse()
  if (list.length < 2) return
  const values = [...list.map(item => item.value), props.target.target]
  const min = Math.min(...values)
  const range = Math.max(...values) - min
  const y = (value: number) => range ? 62 - ((value - min) / range) * 52 : 36
  const points = list.map((item, index) => ({ ...item, x: (index + .5) * 360 / list.length, y: y(item.value) }))
  return { points, line: points.map(item => [item.x, item.y].join(',')).join(' '), goal: y(props.target.target) }
})
</script>

<template>
  <UiButton v-if="compact" class="metric-strip" data-bot-progress variant="ghost" size="row" type="button" @click="emit('details')">
    <span class="metric-name">{{ target.name }}</span>
    <strong>{{ reading ? format(reading.value) : t(key + 'unmeasured') }}</strong>
    <span>{{ goal }}</span>
    <span v-if="gapText" class="gap">{{ gapText }}</span>
    <small v-if="stale">{{ t(key + 'stale') }}</small>
    <small v-else-if="delta">{{ delta }}</small>
    <UiIcon name="chevron-right" />
  </UiButton>
  <section v-else class="metric-panel">
    <div class="top">
      <strong>{{ target.name }}</strong>
      <span>{{ goal }}</span>
      <UiButton v-if="runs" size="xs" type="button" variant="ghost" @click="emit('edit')"><UiIcon name="pencil" />{{ t(key + 'changeGoal') }}</UiButton>
    </div>
    <div class="numbers">
      <b>{{ reading ? format(reading.value) : t(key + 'unmeasured') }}</b>
      <span v-if="gapText" class="gap">{{ gapText }}</span>
      <span v-if="delta">{{ delta }}</span>
    </div>
    <small v-if="reading?.measuredAt">{{ t(key + 'latest') }} · {{ formatDate(reading.measuredAt) }}</small>
    <small v-if="stale" class="stale">{{ t(key + 'stale') }}</small>
    <template v-if="graph">
      <div class="graph" role="group" :aria-label="t(key + 'series', { count: samples.length })">
        <svg viewBox="0 0 360 72" preserveAspectRatio="none" aria-hidden="true">
          <line x1="0" :y1="graph.goal" x2="360" :y2="graph.goal" stroke="var(--app-text-muted)" stroke-dasharray="4 4" />
          <polyline :points="graph.line" stroke="currentColor" stroke-width="2" fill="none" vector-effect="non-scaling-stroke" />
        </svg>
        <UiButton v-for="point in graph.points" :key="point.id" variant="ghost" size="inline" type="button"
          :title="point.at + ' · ' + format(point.value)" :aria-label="point.at + ' · ' + format(point.value)"
          @click="emit('report', point.id)">
          <i :style="{ top: point.y / 72 * 100 + '%' }"></i>
        </UiButton>
      </div>
      <div class="axis"><span>{{ graph.points[0].at }}</span><span>{{ t(key + 'series', { count: samples.length }) }}</span><span>{{ graph.points.at(-1)?.at }}</span></div>
    </template>
    <details v-if="reading">
      <summary>{{ t(key + 'data') }}</summary>
      <small>{{ reading.verificationTool }}</small>
      <BotFileText :text="reading.evidence" :outputs="runs?.find(run => run.id === samples[0]?.id)?.outputFiles" />
    </details>
  </section>
</template>

<style scoped>
@reference '../../../../tailwind.css';

.metric-strip, .metric-panel { font-size: 13px; font-variant-numeric: tabular-nums; color: var(--app-text-muted); }
.metric-strip, .top, .numbers, .axis { @apply flex flex-wrap items-center; gap: 10px; }
.metric-strip { flex: none; padding: 10px 12px; margin-top: 12px; background: var(--app-panel-subtle); white-space: normal; justify-content: flex-start; height: auto; }
.metric-strip strong, .numbers b, .top strong { color: var(--app-text-strong); font-weight: 600; }
.metric-name { @apply truncate; max-width: 38%; }
.metric-strip svg, .top button { margin-left: auto; }
.metric-strip strong { font-size: 16px; }
.gap { color: var(--app-accent-strong); }
.metric-panel { margin-block: 14px; padding: 14px 16px; background: var(--app-panel-subtle); border-radius: 12px; overflow-wrap: anywhere; }
.numbers { margin-top: 6px; }
.numbers b { font-size: 22px; }
.axis, small, details { font-size: 12px; }
.stale { color: var(--app-warning-strong); margin-left: 6px; }
.graph { display: flex; position: relative; color: var(--app-accent-strong); height: 72px; margin-top: 8px; }
.graph svg { position: absolute; inset: 0; width: 100%; height: 100%; }
.graph button { position: relative; flex: 1 1 0; height: 100%; padding: 0; min-width: 0; }
.graph i { position: absolute; transform: translate(-50%, -50%); left: 50%; width: 6px; height: 6px; border-radius: 50%; background: var(--app-accent-strong); }
.graph button:hover i, .graph button:focus-visible i { box-shadow: 0 0 0 5px var(--app-accent-soft); }
.axis { justify-content: space-between; }
@container work (max-width: 430px) {
  .axis span:nth-child(2) { display: none; }
}
details { margin-top: 10px; }
details small { display: block; margin-block: 4px; }
summary { cursor: pointer; }
</style>
