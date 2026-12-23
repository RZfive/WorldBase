<script setup lang="ts">
import { computed } from 'vue'

const props = defineProps<{ values: Record<string, unknown>, databaseRow?: boolean }>()

function display (value: unknown) {
  if (value === null) return 'null'
  if (value === '') return '""'
  if (typeof value !== 'object') return String(value)
  return JSON.stringify(value, null, 2)
}

// Show short lists of similar records as rows. Keep irregular or large data
// together as text so a single value cannot create thousands of DOM nodes.
function recordList (value: unknown) {
  if (!Array.isArray(value) || !value.length || value.length > 100) return
  const columns = new Set<string>()
  for (const record of value) {
    if (!record || typeof record !== 'object' || Array.isArray(record)) return
    for (const [name, cell] of Object.entries(record)) {
      if (cell !== null && typeof cell === 'object') return
      columns.add(name)
      if (columns.size > 12) return
    }
  }
  if (columns.size) return { columns: [...columns], rows: value }
}

function structuredText (value: unknown) {
  if (typeof value !== 'string' || !/^\s*(?:\{|\[)/.test(value)) return
  try {
    const data = JSON.parse(value)
    return {
      count: Object.keys(data).length,
      label: Array.isArray(data) ? 'settings.jsonTree.arrayItems' : 'settings.jsonTree.objectFields',
      text: JSON.stringify(data, null, 2)
    }
  } catch { /* Non-JSON text remains visible verbatim. */ }
}

const fields = computed(() => Object.entries(props.values).map(([name, value]) => ({
  name, value, list: recordList(value),
  json: props.databaseRow ? structuredText(value) : undefined
})))
</script>

<template>
  <dl class="fields">
    <div v-for="field in fields" :key="field.name" :class="{ stack: field.list }">
      <dt>{{ field.name || '""' }}</dt>
      <dd>
        <table v-if="field.list">
          <thead>
            <tr><th v-for="key in field.list.columns" :key="key" scope="col">{{ key }}</th></tr>
          </thead>
          <tbody>
            <tr v-for="(row, index) in field.list.rows" :key="index">
              <td v-for="key in field.list.columns" :key="key">{{ Object.hasOwn(row, key) ? display(row[key]) : '' }}</td>
            </tr>
          </tbody>
        </table>
        <details v-else-if="field.json" :open="field.json.text.length < 400">
          <summary>JSON · {{ $t(field.json.label, { count: field.json.count }) }}</summary>
          <pre>{{ field.json.text }}</pre>
        </details>
        <pre v-else>{{ display(field.value) }}</pre>
      </dd>
    </div>
  </dl>
</template>

<style scoped>
@reference '../../../tailwind.css';

.fields { @apply m-0 min-w-0 select-text; overflow-wrap: anywhere; }
.fields > div { @apply grid items-start gap-3 py-3; grid-template-columns: minmax(80px, 25%) minmax(0, 1fr); }
.fields > div + div { @apply border-t border-ui-stroke; }
.fields > .stack { @apply grid-cols-1 gap-2; }
dt, dd, pre { @apply m-0; }
dt { @apply font-medium text-ui-muted; }
dd { @apply min-w-0 overflow-auto; }
pre { @apply whitespace-pre-wrap font-ui text-ui-body; }
summary { @apply cursor-pointer text-ui-accent; }
details pre { @apply mt-2 rounded-[var(--ui-radius-sm)] bg-ui-canvas p-3 font-mono text-ui-caption leading-5; }
table { @apply w-full border-collapse text-left text-ui-body; }
th, td { @apply min-w-24 whitespace-pre-wrap px-3 py-2; }
th { @apply bg-ui-field text-ui-caption font-medium text-ui-muted; }
th:first-child { @apply rounded-l-[var(--ui-radius-xs)]; }
th:last-child { @apply rounded-r-[var(--ui-radius-xs)]; }
tr + tr td { @apply border-t border-ui-stroke; }
@media (max-width: 540px) {
  .fields > div { @apply grid-cols-1 gap-1; }
  dt { @apply text-ui-caption; }
}
</style>
