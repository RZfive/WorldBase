<script setup lang="ts">
import { computed, onMounted, ref, shallowRef, watch } from 'vue'
import { useI18n } from 'vue-i18n'
import { fullInput, summarizeUsage, usageDates, usageTimeline, usageTotals, type UsageRecord } from '../../../shared/usage-stats'
import { compactTokens, inputParts, rateLabel } from './usage-display'
import UsageHeatmap from './UsageHeatmap.vue'
import UsageTrend from './UsageTrend.vue'
import UsageBreakdown from './UsageBreakdown.vue'
import UiIcon from '../ui/icon/UiIcon.vue'
import UiButton from '../ui/button/Button.vue'
import UiCheckbox from '../ui/checkbox/Checkbox.vue'
import UiNativeSelect from '../ui/native-select/NativeSelect.vue'
import { Popover, PopoverContent, PopoverTrigger } from '../ui/popover'
import {
  AlertDialog, AlertDialogAction, AlertDialogCancel, AlertDialogContent,
  AlertDialogDescription, AlertDialogFooter, AlertDialogHeader, AlertDialogTitle
} from '../ui/alert-dialog'

const { t, locale } = useI18n()
const records = shallowRef<UsageRecord[]>([])
const now = ref(new Date())
const loading = ref(false)
const error = ref('')
const confirming = ref(false)
const days = ref(7)
const focusedDay = ref('')
const selected = ref<string[]>([])
const model = ref('')

// Use one snapshot. A call arriving between two IPC reads must never cause
// different totals in the chart, headline and provider rows.
const providers = computed(() => summarizeUsage(records.value))
const providerLabel = computed(() => {
  if (!selected.value.length) return t('settings.usage.allProviders')
  if (selected.value.length === 1) return providers.value.find(p => p.providerId === selected.value[0])?.providerName
  return t('settings.usage.selectedProviders', { count: selected.value.length })
})
const allowed = computed(() => providers.value.filter(p => !selected.value.length || selected.value.includes(p.providerId)))
const models = computed(() => [...new Set(allowed.value.flatMap(p => p.models.map(m => m.model)))].sort())
const dates = computed(() => focusedDay.value ? [focusedDay.value] : usageDates(now.value, days.value))
watch(models, names => {
  if (!names.includes(model.value)) model.value = ''
})
const matching = computed(() => {
  const ids = new Set(allowed.value.map(p => p.providerId))
  return records.value.filter(r => ids.has(r.providerId) && (!model.value || model.value === r.model))
})
const heatmap = computed(() => usageTimeline(matching.value, usageDates(now.value, 90)))
const filtered = computed(() => {
  const period = new Set(dates.value)
  return matching.value.filter(r => period.has(r.date))
})
const totals = computed(() => usageTotals(filtered.value))
const input = computed(() => fullInput(totals.value))
const periodLabel = computed(() => {
  const format = new Intl.DateTimeFormat(locale.value, { month: 'short', day: 'numeric' })
  const range = dates.value
  return format.formatRange(new Date(range[0] + 'T12:00:00'), new Date(range[range.length - 1] + 'T12:00:00'))
})
const metrics = computed(() => [
  ['totalInput', input.value], ['totalOutput', totals.value.outputTokens], ['calls', totals.value.callCount]
] as const)
const timeline = computed(() => usageTimeline(filtered.value, dates.value))
const summaries = computed(() => summarizeUsage(filtered.value))

function setDays (value: number) {
  days.value = value
  focusedDay.value = ''
}

function resetFilters () {
  selected.value = []
  model.value = ''
  focusedDay.value = ''
}

async function load (clear = false) {
  if (loading.value) return
  loading.value = true
  error.value = ''
  try {
    const api = window.electronAPI
    if (!api) throw new Error(t('settings.usage.unavailable'))
    if (clear) {
      await api.clearUsage()
      records.value = []
      resetFilters()
    }
    const clock = new Date()
    const range = usageDates(clock, 90)
    records.value = await api.getUsageDaily(range[0], range.at(-1))
    now.value = clock
    selected.value = selected.value.filter(id => providers.value.some(p => p.providerId === id))
    if (!range.includes(focusedDay.value)) focusedDay.value = ''
  } catch (err) {
    error.value = err instanceof Error ? err.message : String(err)
  } finally {
    loading.value = false
  }
}

onMounted(() => load())
</script>

<template>
  <section class="usage-panel" :aria-busy="loading">
    <div class="usage-content">
      <header class="row">
        <h2>{{ t('settings.usage.title') }}</h2>
        <div class="ranges" role="group" :aria-label="t('settings.usage.period')">
          <UiButton v-for="value in [1, 7, 30, 90]" :key="value" size="xs"
            :variant="!focusedDay && days === value ? 'card' : 'ghost'" :aria-pressed="!focusedDay && days === value"
            :data-days="value" @click="setDays(value)">
            {{ value === 1 ? t('settings.usage.today') : t('settings.usage.days', { days: value }) }}
          </UiButton>
        </div>
      </header>

      <div class="filters">
        <Popover>
          <PopoverTrigger as-child>
            <UiButton variant="secondary" size="sm" class="provider-filter" :title="providerLabel">
              <UiIcon name="layers" /><span class="truncate">{{ providerLabel }}</span>
              <UiIcon name="chevron-right" class="rotate-90" />
            </UiButton>
          </PopoverTrigger>
          <PopoverContent class="usage-provider-list max-h-80 overflow-y-auto p-2" align="start">
            <UiButton size="row" variant="ghost" class="w-full" @click="selected = []">
              {{ t('settings.usage.allProviders') }}
              <UiIcon v-if="!selected.length" name="check" class="ml-auto" />
            </UiButton>
            <label v-for="p in providers" :key="p.providerId" class="flex cursor-pointer items-center gap-2 rounded-md px-3 py-2 hover:bg-ui-field">
              <UiCheckbox as-child>
                <input v-model="selected" type="checkbox" :value="p.providerId" />
              </UiCheckbox>
              <span class="truncate" :title="p.providerName">{{ p.providerName }}</span>
            </label>
          </PopoverContent>
        </Popover>
        <UiNativeSelect as-child>
          <select v-model="model" class="model-filter" :aria-label="t('settings.usage.modelFilter')">
            <option value="">{{ t('settings.usage.allModels') }}</option>
            <option v-for="name in models" :key="name" :value="name">{{ name }}</option>
          </select>
        </UiNativeSelect>
        <UiButton v-if="selected.length || model" class="reset" size="xs" variant="ghost"
          @click="resetFilters">{{ t('settings.usage.reset') }}</UiButton>
        <UiButton class="refresh" variant="ghost" size="icon-sm" :disabled="loading" @click="load()"
          :title="t('settings.usage.refresh')" :aria-label="t('settings.usage.refresh')">
          <UiIcon name="refresh" :class="{ 'motion-safe:animate-spin': loading }" />
        </UiButton>
      </div>

      <div v-if="error" class="feedback error" role="alert">
        <UiIcon name="alert" />{{ error }}
        <UiButton size="sm" variant="secondary" @click="load()">{{ t('settings.usage.retry') }}</UiButton>
      </div>
      <div v-if="!records.length && loading" class="feedback" role="status">{{ t('settings.usage.loading') }}</div>
      <div v-else-if="!records.length && !error" class="feedback empty" role="status">
        <UiIcon name="calendar" />
        <p>{{ t('settings.usage.empty') }}</p>
      </div>

      <div v-if="records.length" class="top">
        <section class="overview">
          <div class="row period">
            <UiButton v-if="focusedDay" variant="ghost" size="xs" class="usage-back" @click="focusedDay = ''">
              <UiIcon name="arrow-left" />{{ t('settings.usage.back', { date: periodLabel }) }}
            </UiButton>
            <span v-else><UiIcon name="calendar" />{{ periodLabel }}</span>
            <b :title="(input + totals.outputTokens).toLocaleString(locale)">
              {{ compactTokens(input + totals.outputTokens) }} Tokens
            </b>
          </div>
          <div class="metrics">
            <div class="metric rate">
              <div>
                <div class="label">
                  {{ t('settings.usage.cacheHitRate') }}
                  <Popover>
                    <PopoverTrigger as-child>
                      <UiButton size="icon-xs" variant="ghost" class="explain" :aria-label="t('settings.usage.explain')">
                        <UiIcon name="info" />
                      </UiButton>
                    </PopoverTrigger>
                    <PopoverContent class="text-ui-caption leading-relaxed" align="start">
                      {{ t('settings.usage.cacheRateHint') }}
                    </PopoverContent>
                  </Popover>
                </div>
                <strong>{{ rateLabel(totals) }}</strong>
              </div>
              <svg aria-hidden="true" viewBox="0 0 40 40">
                <circle cx="20" cy="20" r="17" stroke="var(--ui-field)" />
                <circle v-if="totals.cacheReadTokens" cx="20" cy="20" r="17" pathLength="100"
                  stroke="var(--read)" :stroke-dasharray="(totals.cacheHitRate * 100) + ' 100'" transform="rotate(-90 20 20)" />
              </svg>
            </div>
            <div v-for="[label, n] in metrics"
              :key="label" class="metric">
              <div class="label">{{ t('settings.usage.' + label) }}</div>
              <strong :title="n.toLocaleString(locale)">{{ label === 'calls' ? n.toLocaleString(locale) : compactTokens(n) }}</strong>
            </div>
          </div>
          <div class="input-track" aria-hidden="true">
            <i v-for="part in inputParts" :key="part" :class="part" :style="{ flexGrow: totals[part] }" />
          </div>
          <div class="input-legend">
            <div v-for="part in inputParts" :key="part" :title="totals[part].toLocaleString(locale)">
              <i :class="part" />{{ t('settings.usage.' + part) }}
              <b>{{ compactTokens(totals[part]) }}</b>
            </div>
          </div>
        </section>

        <UsageHeatmap :points="heatmap" :selected="focusedDay" @day="focusedDay = $event" />
      </div>

      <template v-if="filtered.length">
        <UsageTrend :points="timeline" :hourly="dates.length === 1" @day="focusedDay = $event" />
        <UsageBreakdown :groups="summaries" />
      </template>

      <div v-else-if="records.length" class="feedback">
        {{ t('settings.usage.noMatch') }}
        <UiButton variant="secondary" size="sm" @click="resetFilters(); setDays(90)">{{ t('settings.usage.showAll') }}</UiButton>
      </div>

      <footer class="row">
        <p>{{ t('settings.usage.retention') }}</p>
        <UiButton v-if="records.length" variant="ghost" size="xs" class="clear" :disabled="loading" @click="confirming = true">
          <UiIcon name="trash" />{{ t('settings.usage.clear') }}
        </UiButton>
      </footer>
      <AlertDialog v-model:open="confirming">
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>{{ t('settings.usage.clearTitle') }}</AlertDialogTitle>
            <AlertDialogDescription>{{ t('settings.usage.clearConfirm') }}</AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>{{ t('common.cancel') }}</AlertDialogCancel>
            <AlertDialogAction class="clear-confirm bg-destructive text-white" @click="load(true)">
              {{ t('settings.usage.clear') }}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </div>
  </section>
</template>

<style scoped>
@reference '../../../tailwind.css';
.usage-panel {
  --read: #209b87;
  --new: #6886d9;
  --write: #ac85d4;
  --out: #df9e49;
  @apply h-full overflow-auto text-left text-ui-body text-ui-ink;
  font-variant-numeric: tabular-nums;
}
.usage-content { @apply mx-auto grid max-w-[1000px] grid-cols-1 gap-5 p-6; }
.row { @apply flex flex-wrap items-center justify-between gap-2; }
h2 { @apply m-0 text-ui-title font-semibold text-(--app-text-strong); }
.ranges { @apply flex gap-0.5 rounded-[var(--ui-radius-control)] bg-ui-field p-1; }
.ranges button[aria-pressed=true] { @apply border-transparent text-ui-ink shadow-sm; }
.filters { @apply flex flex-wrap items-center gap-2; }
.filters :deep([data-native-select-trigger]), .provider-filter { @apply h-8 w-auto max-w-[38%] min-w-0 gap-2 text-ui-caption; }
.filters :deep([data-native-select-trigger]) { @apply max-w-[42%]; }
.provider-filter { @apply justify-between; }
.refresh { margin-left: auto; }
.usage-back { @apply -ml-1 h-5 w-fit px-1 text-ui-accent; }
.feedback { @apply flex flex-wrap items-center justify-center gap-3 rounded-[var(--ui-radius-card)] bg-ui-surface p-8 text-ui-muted; }
.empty { @apply min-h-64 flex-col text-center; }
.empty > svg { font-size: 26px; }
.error { @apply p-4 text-(--app-danger); overflow-wrap: anywhere; }
.top { @apply grid gap-4; grid-template-columns: minmax(0, 1fr) 300px; }
.overview { @apply grid content-center rounded-[var(--ui-radius-card)] bg-ui-surface p-5; }
.period { @apply mb-5 text-ui-caption text-ui-muted; }
.period span { @apply flex items-center gap-1.5; }
.period b { @apply font-medium text-ui-ink; }
.metrics { @apply grid; grid-template-columns: 1.25fr 1fr 1fr .85fr; }
.metric { @apply min-w-0 px-3; }
.metric + .metric { border-left: 1px solid var(--ui-stroke); }
.metric:last-child { padding-right: 0; }
.rate { @apply flex items-center justify-between gap-2 pl-0; }
.label { @apply flex h-5 items-center whitespace-nowrap gap-1 text-ui-caption text-ui-muted; }
.explain { @apply size-5; }
.metric strong { @apply mt-1 block text-[23px] font-semibold leading-8 tracking-tight; }
.rate > svg { width: 30px; fill: none; stroke-width: 4; }
.input-track { @apply mt-5 flex h-2 overflow-hidden rounded-full bg-ui-field; }
.input-legend { @apply mt-3 flex flex-wrap gap-x-4 gap-y-2 text-ui-caption text-ui-muted; }
.input-legend div { @apply flex items-center gap-1.5; }
.input-legend i { @apply size-2 rounded-full; }
.input-legend b { @apply font-medium text-ui-ink; }
.cacheReadTokens { background: var(--read); }
.uncachedInputTokens { background: var(--new); }
.cacheCreationTokens { background: var(--write); }
footer { @apply text-ui-caption text-ui-muted; }
footer p { @apply m-0; }
.clear:hover { color: var(--app-danger); }
@container settings-content (max-width: 952px) {
  .period { @apply mb-3; }
  .metrics { @apply grid-cols-2 gap-y-3; }
  .metric:nth-child(odd) { border: 0; padding-left: 0; }
  .input-track { @apply mt-3; }
  .input-legend { @apply mt-2 gap-x-3 gap-y-1; }
}
@container settings-content (max-width: 785px) {
  .metric { padding-inline: 12px; }
  .metric:first-child { padding-left: 0; }
  .metric strong { font-size: 22px; }
  .rate > svg { display: none; }
}
@container settings-content (max-width: 730px) {
  .top { grid-template-columns: minmax(0, 1fr); }
  .top :deep(.calendar) { width: min(100%, 320px); justify-self: center; }
}
@container settings-content (max-width: 590px) {
  .usage-content { @apply gap-4 p-4; }
  .overview { @apply p-4; }
  .metrics { @apply grid-cols-2 gap-y-4; }
  .metric:nth-child(odd) { border: 0; padding-left: 0; }
  .input-legend { @apply gap-x-3; }
  .filters :deep([data-native-select-trigger]), .provider-filter { max-width: calc((100% - 48px) / 2); }
  .reset { order: 1; }
}
@container settings-content (max-width: 400px) {
  .ranges { @apply w-full; }
  .ranges button { @apply flex-1 px-1; }
}
</style>
