<script setup lang="ts">
import { computed, ref } from 'vue'
import { useI18n } from 'vue-i18n'
import { fullInput, type UsageSummary, type UsageTotals } from '../../../shared/usage-stats'
import { compactTokens, inputParts, rateLabel } from './usage-display'
import UiButton from '../ui/button/Button.vue'
import UiIcon from '../ui/icon/UiIcon.vue'

const props = defineProps<{ groups: UsageSummary[] }>()
const { t, locale } = useI18n()
const expanded = ref(new Set<string>())
const columns = ['callCount', 'input', 'outputTokens', 'cacheReadTokens', 'cacheHitRate'] as const
type Column = typeof columns[number]
const sort = ref<Column>('input')
const ascending = ref(false)
function value (r: UsageTotals, key: Column) {
  return key === 'input' ? fullInput(r) : r[key]
}
function compare (a: UsageTotals, b: UsageTotals) {
  if (sort.value === 'cacheHitRate' && (!fullInput(a) || !fullInput(b))) return Number(!fullInput(a)) - Number(!fullInput(b))
  return (value(a, sort.value) - value(b, sort.value)) * (ascending.value ? 1 : -1)
}
function toggleSort (key: Column) {
  ascending.value = key === sort.value && !ascending.value
  sort.value = key
}
function toggle (id: string) {
  if (expanded.value.has(id)) expanded.value.delete(id)
  else expanded.value.add(id)
}
function detail (r: UsageTotals) {
  return inputParts.map(key =>
    t('settings.usage.' + key) + ' ' + r[key].toLocaleString(locale.value)
  ).join(' · ')
}

const rows = computed(() => [...props.groups].sort(compare).flatMap(p => {
  const open = expanded.value.has(p.providerId) || props.groups.length === 1
  return [
    { id: p.providerId, label: p.providerName, count: p.models.length, open, item: p as UsageTotals },
    ...open ? [...p.models].sort(compare).map(m => ({
      id: p.providerId + '/' + m.model, label: m.model, count: 0, open: false, item: m
    })) : []
  ]
}))
</script>

<template>
  <section>
    <h3>{{ t('settings.usage.breakdown') }}</h3>
    <div class="breakdown">
      <div class="usage-row headings">
        <span>{{ t('settings.usage.providerModel') }}</span>
        <UiButton v-for="key in columns" :key="key" :data-sort="key" variant="ghost" size="xs"
          :aria-pressed="sort === key" @click="toggleSort(key)">
          {{ t('settings.usage.' + key) }}
          <UiIcon v-if="sort === key" name="arrow-up" :class="{ 'rotate-180': !ascending }" />
        </UiButton>
      </div>
      <div v-for="row in rows" :key="row.id" class="usage-row" :class="row.count ? 'provider' : 'model'">
        <UiButton v-if="row.count && groups.length > 1" variant="ghost" size="row" class="provider-name"
          :title="row.label" :aria-expanded="row.open" @click="toggle(row.id)">
          <UiIcon name="chevron-right" :class="{ 'rotate-90': row.open }" />
          <span class="truncate">{{ row.label }}</span>
          <small>{{ row.count }}</small>
        </UiButton>
        <span v-else class="name" :title="row.label">{{ row.label }}</span>
        <span v-for="key in columns" :key="key" class="number" :class="key"
          :title="key === 'input' || key === 'cacheHitRate' ? detail(row.item) : value(row.item, key).toLocaleString(locale)">
          <span class="mobile-label">{{ t('settings.usage.' + key) }}</span>
          <template v-if="key === 'cacheHitRate'">
            <span class="meter" aria-hidden="true"><i :style="{ width: row.item.cacheHitRate * 100 + '%' }" /></span>
            {{ rateLabel(row.item) }}
          </template>
          <template v-else>{{ key === 'callCount' ? row.item[key].toLocaleString(locale) : compactTokens(value(row.item, key)) }}</template>
        </span>
      </div>
    </div>
  </section>
</template>

<style scoped>
@reference '../../../tailwind.css';
h3 { @apply m-0 mb-3 text-ui-section font-semibold; }
.breakdown { @apply overflow-hidden rounded-[var(--ui-radius-card)] bg-ui-surface; }
.usage-row {
  @apply grid items-center gap-2 px-5 py-2 text-ui-caption;
  grid-template-columns: minmax(0, 2.25fr) .85fr .85fr .85fr 1fr 1.65fr;
}
.usage-row + .usage-row { border-top: 1px solid var(--ui-stroke); }
.headings { @apply py-1.5 text-ui-muted; }
.headings button { @apply min-w-0 justify-self-end gap-1 px-0.5; }
.headings [aria-pressed=true] { @apply text-ui-ink; }
.provider { @apply min-h-12 font-medium; }
.provider-name { @apply -ml-2 min-w-0 px-2 py-1 font-medium text-ui-ink; }
.provider-name small { @apply rounded-md bg-ui-field px-1.5 text-ui-caption text-ui-muted; }
.model { @apply min-h-10 bg-ui-field/40; }
.name { @apply truncate; }
.model .name { @apply pl-6 text-ui-muted; }
.number { @apply whitespace-nowrap text-right; }
.cacheHitRate { @apply flex items-center justify-end gap-2 font-medium; }
.meter { @apply h-1.5 w-[42%] max-w-20 overflow-hidden rounded-full bg-ui-field; }
.meter i { @apply block h-full rounded-full; background: var(--read); }
.mobile-label { display: none; }
@container settings-content (max-width: 760px) {
  .usage-row { grid-template-columns: minmax(0, 2fr) .8fr .9fr .9fr 1fr 1fr; padding-inline: 14px; }
  .meter { display: none; }
}
@container settings-content (max-width: 660px) {
  .usage-row { grid-template-columns: repeat(4, minmax(0, 1fr)); gap: 6px; padding-block: 12px; }
  .headings { @apply flex flex-wrap gap-2 py-1.5; }
  .headings > span { display: none; }
  .headings button { @apply flex-auto justify-center; }
  .provider-name, .name { grid-area: 1 / 1 / 2 / 4; }
  .model .name { @apply pl-0; }
  .number { @apply text-left; }
  .cacheHitRate { grid-area: 1 / 4; }
  .mobile-label { @apply block text-ui-muted; }
  .cacheHitRate .mobile-label { display: none; }
  .provider-name { @apply text-ui-caption; }
}
</style>
