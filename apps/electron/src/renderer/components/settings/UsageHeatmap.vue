<script setup lang="ts">
import { computed, ref } from 'vue'
import { useI18n } from 'vue-i18n'
import { fullInput, type UsageTotals } from '../../../shared/usage-stats'
import { compactTokens, rateLabel } from './usage-display'
import UiButton from '../ui/button/Button.vue'

type Point = UsageTotals & { key: string }
const props = defineProps<{ points: Point[], selected: string }>()
const emit = defineEmits<{ day: [date: string] }>()
const { t, locale } = useI18n()
const grid = ref<HTMLElement>()
const hovered = ref<number>()
const tabStop = ref(props.points.length - 1)
const active = computed(() => hovered.value === undefined ? undefined : props.points[hovered.value])
const start = computed(() => (new Date(props.points[0].key + 'T12:00:00').getDay() + 6) % 7)
const weeks = computed(() => Math.ceil((start.value + props.points.length) / 7))
const weekdays = computed(() => [0, 2, 4].map(i =>
  new Date(2024, 0, 1 + i).toLocaleDateString(locale.value, { weekday: 'short' })))
const months = computed(() => {
  const labels: { week: number, text: string }[] = []
  props.points.forEach((p, index) => {
    if (index && !p.key.endsWith('-01')) return
    const week = Math.floor((index + start.value) / 7) + 1
    if (week > weeks.value - 1) return
    if (labels.length && week - labels[0].week < 3) labels.shift()
    labels.push({ week, text: new Date(p.key + 'T12:00:00').toLocaleDateString(locale.value, { month: 'short' }) })
  })
  return labels
})

function amount (p: Point) { return fullInput(p) + p.outputTokens }
// Quantiles of active days keep ordinary days distinguishable even when
// a single long run accounts for most of the last three months.
const levels = computed(() => {
  const values = props.points.map(amount).filter(Boolean).sort((a, b) => a - b)
  const cuts = [1, 2, 3].map(q => values[Math.floor(values.length * q / 4)])
  return props.points.map(p => amount(p) ? 1 + cuts.filter(cut => amount(p) >= cut).length : 0)
})
function move (index: number) {
  grid.value?.querySelectorAll('button')[Math.max(0, Math.min(index, props.points.length - 1))]?.focus()
}
</script>

<template>
  <section class="heatmap" :style="{ '--weeks': weeks }">
    <div class="heat-head">
      <h3>{{ t('settings.usage.heatTitle') }}</h3>
      <span class="scale" aria-hidden="true">
        {{ t('settings.usage.less') }}<i v-for="n in 5" :key="n" :data-level="n-1" />{{ t('settings.usage.more') }}
      </span>
    </div>
    <div class="calendar">
      <div class="months">
        <span v-for="m in months" :key="m.week" :style="{ gridColumn: m.week + ' / span 2' }">{{ m.text }}</span>
      </div>
      <div class="weekdays">
        <span v-for="(day, i) in weekdays" :key="day" :style="{ gridRow: 1 + i * 2 }">{{ day }}</span>
      </div>
      <div ref="grid" class="days" role="group" :aria-label="t('settings.usage.heatTitle')"
        @pointerleave="hovered = undefined" @keydown.esc="hovered = undefined">
        <UiButton v-for="(p, i) in points" :key="p.key" type="button" variant="ghost" size="inline" class="day" :data-date="p.key"
          :data-level="levels[i]" :tabindex="i === tabStop ? 0 : -1" :aria-pressed="selected === p.key"
          :aria-label="p.key + ' · ' + amount(p).toLocaleString(locale) + ' Tokens · ' + t('settings.usage.cacheHitRate') + ' ' + rateLabel(p)"
          :style="{ gridColumn: Math.floor((start + i) / 7) + 1, gridRow: (start + i) % 7 + 1 }"
          @pointerenter="hovered = i" @focus="hovered = i; tabStop = i" @blur="hovered = undefined"
          @keydown.left.prevent="move(i - 7)" @keydown.right.prevent="move(i + 7)"
          @keydown.up.prevent="move(i - 1)" @keydown.down.prevent="move(i + 1)"
          @keydown.home.prevent="move(0)" @keydown.end.prevent="move(points.length - 1)"
          @click="emit('day', selected === p.key ? '' : p.key)" />
      </div>
    </div>
    <div class="heat-caption">
      <template v-if="active">{{ active.key }} · {{ compactTokens(amount(active)) }} · {{ t('settings.usage.cacheHitRate') }} {{ rateLabel(active) }}</template>
      <template v-else>{{ t('settings.usage.heatHint') }}</template>
    </div>
  </section>
</template>

<style scoped>
@reference '../../../tailwind.css';
.heatmap { @apply grid content-center gap-2 rounded-[var(--ui-radius-card)] bg-ui-surface px-5 py-4 text-ui-caption text-ui-muted; }
.heat-head, .scale { @apply flex items-center justify-between gap-1; }
h3 { @apply m-0 font-medium text-ui-ink; }
.scale i { @apply size-2.5 rounded-[2px]; }
.calendar {
  display: grid; grid-template-columns: auto minmax(0, 1fr); align-items: stretch;
  gap: 4px 8px; font-size: 11px; line-height: 1; user-select: none;
}
.months, .days { display: grid; grid-template-columns: repeat(var(--weeks), minmax(0, 1fr)); gap: 4px; }
.months { grid-column: 2; }
.months span { white-space: nowrap; }
.weekdays { display: grid; align-items: center; grid-template-rows: repeat(7, 1fr); gap: 4px; }
.days .day { width: 100%; aspect-ratio: 1; cursor: pointer; border-radius: 3px; padding: 0; border: 0; }
.heatmap [data-level="0"] { background: var(--ui-field); }
.heatmap [data-level="1"] { background: color-mix(in srgb, #38c994 30%, var(--ui-field)); }
.heatmap [data-level="2"] { background: #68d0a4; }
.heatmap [data-level="3"] { background: #26ae7e; }
.heatmap [data-level="4"] { background: #0c805f; }
.day:is(:hover, :focus-visible, [aria-pressed=true]) { outline: 1.5px solid var(--ui-ink); outline-offset: 1px; }
.heat-caption { @apply truncate text-center; }
</style>
