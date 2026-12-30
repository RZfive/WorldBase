<script setup lang="ts">
import { computed, ref, watch } from 'vue'
import { useElementSize } from '@vueuse/core'
import { useI18n } from 'vue-i18n'
import { fullInput, type UsageTotals } from '../../../shared/usage-stats'
import { compactTokens, inputParts, rateLabel } from './usage-display'
import UiButton from '../ui/button/Button.vue'

type Point = UsageTotals & { key: string }
const props = defineProps<{ points: Point[], hourly: boolean }>()
const emit = defineEmits<{ day: [date: string] }>()
const { t, locale } = useI18n()
const views = ['tokens', 'cacheHitRate', 'calls'] as const
const view = ref<typeof views[number]>('tokens')
const plot = ref<HTMLElement>()
const { width } = useElementSize(plot)
const active = ref<number>()
const focus = ref(0)
watch(() => props.points, () => {
  active.value = undefined
  focus.value = Math.max(0, props.points.findIndex(p => p.callCount > 0))
}, { immediate: true })

const parts = computed(() => [...inputParts.filter(key => props.points.some(p => p[key] > 0)), 'outputTokens'] as const)
const series = computed(() => view.value === 'tokens' ? parts.value
  : view.value === 'calls' ? ['callCount'] as const : ['cacheHitRate'] as const)
const ceiling = computed(() => {
  if (view.value === 'cacheHitRate') return 1
  const peak = Math.max(1, ...props.points.map(p => view.value === 'calls' ? p.callCount : fullInput(p) + p.outputTokens))
  const step = 10 ** Math.floor(Math.log10(peak / 4))
  return Math.max(4, 4 * Math.ceil(peak / 4 / step) * step)
})
const step = computed(() => Math.ceil(props.points.length / Math.max(2, Math.floor(width.value / 56))))
const tooltip = computed(() => {
  if (active.value === undefined || !props.points[active.value]) return
  const x = (active.value + 0.5) / props.points.length * width.value
  const left = x > width.value / 2 ? x - 222 : x + 12
  return { point: props.points[active.value], left: Math.max(0, Math.min(width.value - 210, left)) + 'px' }
})

function label (point: Point) {
  if (props.hourly) return point.key
  return point.key.slice(5).replace('-', '/')
}

function describe (point: Point) {
  return [
    point.key, t('settings.usage.calls') + ' ' + point.callCount,
    t('settings.usage.totalInput') + ' ' + fullInput(point), t('settings.usage.totalOutput') + ' ' + point.outputTokens,
    t('settings.usage.cacheHitRate') + ' ' + rateLabel(point)
  ].join(' · ')
}

function move (index: number) {
  focus.value = Math.max(0, Math.min(props.points.length - 1, index))
  plot.value?.querySelectorAll('button')[focus.value]?.focus()
}
</script>

<template>
  <section class="trend">
    <div class="trend-head">
      <h3>{{ t('settings.usage.trend') }}</h3>
      <div class="toggle">
        <UiButton v-for="mode in views" :key="mode" size="xs" variant="ghost" :data-view="mode"
          :aria-pressed="view === mode" @click="view = mode">
          {{ t('settings.usage.' + mode) }}
        </UiButton>
      </div>
    </div>
    <div class="legend">
      <span v-for="part in series" :key="part"><i :class="part" />{{ t('settings.usage.' + part) }}</span>
      <span v-if="!hourly" class="hint">{{ t('settings.usage.hourHint') }}</span>
    </div>
    <div class="graph">
      <div v-for="tick in [0, 1, 2, 3, 4]" :key="tick" class="grid-line" :style="{ bottom: tick * 25 + '%' }">
        <span>{{ view === 'cacheHitRate' ? tick * 25 + '%' : compactTokens(ceiling * tick / 4) }}</span>
      </div>
      <div ref="plot" class="plot" @pointerleave="active = undefined" @keydown.esc="active = undefined">
        <UiButton v-for="(point, i) in points" :key="point.key" type="button" variant="ghost" size="inline" class="bucket block"
          :class="{ active: active === i, clickable: !hourly && point.callCount }"
          :tabindex="i === focus ? 0 : -1" :aria-label="describe(point)"
          :aria-disabled="hourly || !point.callCount" :data-bucket="point.key"
          @pointerenter="active = i" @focus="active = i; focus = i" @blur="active = undefined"
          @keydown.left.prevent="move(i - 1)" @keydown.right.prevent="move(i + 1)"
          @keydown.home.prevent="move(0)" @keydown.end.prevent="move(points.length - 1)"
          @click="!hourly && point.callCount && emit('day', point.key)">
          <span class="bar">
            <i v-for="key in series" :key="key" :class="key" :style="{ height: (point[key] / ceiling * 100) + '%' }" />
            <i v-if="view === 'cacheHitRate' && fullInput(point) > 0 && !point.cacheReadTokens" class="zero" />
          </span>
          <span v-if="i % step === 0 && points.length - 1 - i >= step * 0.7 || i === points.length - 1"
            class="tick">{{ label(point) }}</span>
        </UiButton>
      </div>
      <div v-if="tooltip" class="trend-tip" :style="{ left: tooltip.left }" aria-hidden="true">
        <strong>{{ tooltip.point.key }}</strong>
        <template v-if="tooltip.point.callCount">
          <div v-for="key in [...inputParts, 'outputTokens', 'callCount'] as const" :key="key">
            {{ t('settings.usage.' + key) }}<b>{{ tooltip.point[key].toLocaleString(locale) }}</b>
          </div>
          <div>{{ t('settings.usage.cacheHitRate') }}<b>{{ rateLabel(tooltip.point) }}</b></div>
        </template>
        <div v-else>{{ t('settings.usage.noCalls') }}</div>
      </div>
    </div>
  </section>
</template>

<style scoped>
@reference '../../../tailwind.css';
.trend { @apply rounded-[var(--ui-radius-card)] bg-ui-surface p-6; }
.trend-head, .legend, .toggle, .legend span { @apply flex flex-wrap items-center; }
.trend-head { @apply justify-between gap-2; }
h3 { @apply m-0 text-ui-section font-semibold; }
.toggle { @apply gap-0.5; }
.toggle button[aria-pressed=true] { @apply bg-ui-field text-ui-ink; }
.legend { @apply mt-2 gap-x-4 gap-y-1 text-ui-caption text-ui-muted; }
.legend span { gap: 5px; }
.legend i { @apply size-2 rounded-full; }
.hint { margin-left: auto; }
.cacheReadTokens, .cacheHitRate, .zero { background: var(--read); }
.uncachedInputTokens, .callCount { background: var(--new); }
.cacheCreationTokens { background: var(--write); }
.outputTokens { background: var(--out); }
.graph { position: relative; height: 156px; margin: 24px 12px 26px 46px; }
.grid-line { position: absolute; width: 100%; border-top: 1px dashed var(--ui-stroke); pointer-events: none; }
.grid-line:first-child { border-top-style: solid; }
.grid-line span, .tick { @apply absolute whitespace-nowrap text-ui-caption text-ui-muted; }
.grid-line span { right: calc(100% + 10px); transform: translateY(-50%); }
.plot { @apply absolute inset-0 flex; }
.plot .bucket {
  position: relative; flex: 1 1 0; min-width: 0; height: 100%; border: 0; padding: 0;
  background: transparent; border-radius: 3px; outline-offset: 2px; cursor: default;
}
.plot .clickable { cursor: pointer; }
.plot .active { background: var(--ui-field); }
.bar { @apply mx-auto flex h-full w-[65%] max-w-12 flex-col-reverse overflow-hidden rounded-t-[4px]; }
.bar i { flex-shrink: 0; }
.zero { height: 2px; }
.tick { top: calc(100% + 9px); left: 50%; transform: translateX(-50%); }
.bucket:last-child .tick { right: -10px; left: auto; transform: none; }
.trend-tip {
  @apply pointer-events-none absolute top-0 z-10 grid max-w-full gap-0.5 rounded-[var(--ui-radius-card)] border border-ui-stroke bg-ui-floating px-3 py-2 text-ui-caption text-ui-muted shadow-(--ui-shadow-floating);
  width: 210px;
}
.trend-tip div { @apply flex justify-between gap-2; }
.trend-tip strong, .trend-tip b { @apply font-medium text-ui-ink; }
@container settings-content (max-width: 590px) {
  .trend { @apply px-4 py-4; }
  .legend { @apply gap-x-3; }
  .hint { width: 100%; }
  .graph { margin-left: 39px; }
  .toggle button { padding-inline: 7px; }
  .trend-tip { margin-left: -12px; }
}
</style>
