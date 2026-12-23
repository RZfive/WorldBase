<script setup lang="ts">
import { computed, ref, shallowRef, watch } from 'vue'
import { useI18n } from 'vue-i18n'
import type { DatabaseInfo, DatabaseTable } from '../../../shared/database-viewer'
import UiButton from '../ui/button/Button.vue'
import UiIcon from '../ui/icon/UiIcon.vue'
import UiNativeSelect from '../ui/native-select/NativeSelect.vue'
import { Dialog, DialogContent, DialogDescription, DialogTitle } from '../ui/dialog'
import DatabaseCopy from './DatabaseCopy.vue'
import DatabaseFields from './DatabaseFields.vue'

const props = defineProps<{ title: string, table?: DatabaseTable, project?: DatabaseInfo }>()
const { t } = useI18n()
const selectedTable = ref('')
watch(() => props.table?.name, () => { selectedTable.value = '' })
const table = computed(() => props.project?.tables.find(item => item.name === selectedTable.value)
  ?? props.table ?? props.project?.tables[0])
const projectTable = computed({
  get: () => table.value?.name ?? '',
  set: name => { selectedTable.value = name }
})
const page = ref(1)
const pageSize = 50
const total = ref(0)
const pages = computed(() => Math.max(1, Math.ceil(total.value / pageSize)))
const loading = ref(false)
const failed = ref(false)
const rows = shallowRef<Record<string, unknown>[]>([])
const rowIds = shallowRef<number[]>([])
const selected = ref<number>()
const record = shallowRef<Record<string, unknown> | null>()
const isOpen = computed({
  get: () => selected.value != null,
  set: open => { if (!open) selected.value = undefined }
})

watch(() => table.value?.name, () => { page.value = 1 })
watch([table, page], async ([target, number], _, onCleanup) => {
  let cancelled = false
  onCleanup(() => { cancelled = true })
  selected.value = undefined
  rows.value = []
  total.value = target?.rowCount ?? 0
  failed.value = false
  loading.value = Boolean(target)
  if (!target) return
  try {
    const api = window.electronAPI!
    const result = props.project
      ? { ...await api.queryTable(props.project.projectId, target.name, number, pageSize), rowIds: [] }
      : await api.appDatabase.page(target.name, number, pageSize)
    if (cancelled) return
    total.value = result.total
    if (number > pages.value) {
      page.value = pages.value
      return
    }
    rows.value = result.rows
    rowIds.value = result.rowIds
  } catch {
    if (!cancelled) failed.value = true
  } finally {
    if (!cancelled) loading.value = false
  }
}, { immediate: true })

watch(selected, async (index, _, onCleanup) => {
  let cancelled = false
  onCleanup(() => { cancelled = true })
  record.value = undefined
  if (index == null || !table.value) return
  try {
    const result = props.project ? rows.value[index]
      : await window.electronAPI!.appDatabase.record(table.value.name, rowIds.value[index])
    if (!cancelled) record.value = result
  } catch {
    if (!cancelled) record.value = null
  }
})

function preview (value: unknown) {
  if (value == null) return 'NULL'
  if (value === '') return '""'
  const text = typeof value === 'object' ? JSON.stringify(value) : String(value)
  return text.length > 256 ? text.slice(0, 256) + '…' : text
}
</script>

<template>
  <article class="table-view">
    <header>
      <h3>{{ title }}</h3>
      <UiNativeSelect v-if="project && project.tables.length > 1" as-child>
        <select v-model="projectTable" :aria-label="t('settings.database.selectTable')">
          <option v-for="item in project.tables" :key="item.name" :value="item.name">{{ item.name }}</option>
        </select>
      </UiNativeSelect>
      <code v-else-if="table && title !== table.name">{{ table.name }}</code>
      <p v-if="!project && table?.name === 'settings'">{{ t('settings.database.keysOnly') }}</p>
    </header>
    <p v-if="!table" class="message">{{ t('settings.database.noTables') }}</p>
    <template v-else>
      <div :key="table.name + page" class="grid-scroll">
        <table :aria-label="table.name">
          <thead>
            <tr>
              <th scope="col" :aria-label="t('settings.database.record')" />
              <th v-for="col in table.columns" :key="col.name" scope="col">
                {{ col.name }}
                <small>{{ col.type }}<span v-if="col.primaryKey" :title="t('settings.database.key')"> PK</span></small>
              </th>
            </tr>
          </thead>
          <tbody>
            <tr v-for="(row, index) in rows" :key="index" @click="selected = index">
              <td>
                <UiButton variant="ghost" size="icon-xs" :aria-label="t('settings.database.openRow', { number: (page - 1) * pageSize + index + 1 })"
                  @click.stop="selected = index"><UiIcon name="chevron-right" /></UiButton>
              </td>
              <td v-for="col in table.columns" :key="col.name" :class="{ missing: row[col.name] == null }">
                {{ preview(row[col.name]) }}
              </td>
            </tr>
          </tbody>
        </table>
        <p v-if="!rows.length" class="message" role="status">
          {{ t(loading ? 'common.loading' : failed ? 'settings.database.readFailed' : 'settings.database.noData') }}
        </p>
      </div>
      <footer v-if="!failed && total > 0">
        <span>{{ t('settings.database.pageInfo', { total, page, pages }) }}</span>
        <div v-if="pages > 1">
          <UiButton size="icon-xs" variant="secondary" :disabled="loading || page === 1"
            :aria-label="t('settings.database.previousPage')" @click="page--"><UiIcon name="arrow-left" /></UiButton>
          <UiButton size="icon-xs" variant="secondary" class="next-page" :disabled="loading || page >= pages"
            :aria-label="t('settings.database.nextPage')" @click="page++"><UiIcon name="arrow-right" /></UiButton>
        </div>
      </footer>
      <Dialog v-model:open="isOpen">
        <DialogContent class="record-view flex max-h-[82vh] min-w-0 flex-col gap-3 sm:max-w-[760px]">
          <div class="record-heading">
            <div class="min-w-0">
              <DialogTitle class="break-all">{{ title }}</DialogTitle>
              <DialogDescription class="break-all">{{ table.name }} · {{ t('settings.database.record') }}</DialogDescription>
            </div>
            <DatabaseCopy v-if="record" :text="JSON.stringify(record, null, 2)" />
          </div>
          <div v-if="record" class="record-body"><DatabaseFields :values="record" database-row /></div>
          <p v-else role="status">{{ t(record === null ? 'settings.database.readFailed' : 'common.loading') }}</p>
        </DialogContent>
      </Dialog>
    </template>
  </article>
</template>

<style scoped>
@reference '../../../tailwind.css';

.table-view { @apply flex min-h-0 flex-1 flex-col; }
header { @apply flex flex-wrap items-center justify-between gap-2 px-5 py-4; overflow-wrap: anywhere; }
h3 { @apply m-0 select-text text-ui-section font-semibold; }
header code, header p, footer, small { @apply m-0 text-ui-caption font-normal text-ui-muted; }
header code { @apply select-text; }
header p { @apply w-full; }
header :deep([data-slot=select-trigger]) { @apply h-8 w-auto max-w-full; }
.grid-scroll { @apply relative min-h-0 flex-1 overflow-auto; }
table { @apply w-full border-separate border-spacing-0 text-left text-ui-caption; }
th, td { @apply max-w-[260px] truncate border-b border-ui-stroke px-3 py-2; }
th { @apply sticky top-0 z-10 bg-ui-field font-medium; }
th:first-child, td:first-child { @apply sticky left-0 w-10 px-1.5; }
th:first-child { @apply z-20; }
td:first-child { @apply bg-ui-surface py-1; }
small { @apply mt-0.5 block; }
small span { @apply text-ui-accent; }
td.missing { @apply italic text-ui-muted; }
tbody tr { @apply cursor-pointer; }
tbody tr:hover td, tbody tr:focus-within td { @apply bg-ui-field; }
.message { @apply sticky left-0 m-0 p-6 text-center text-ui-caption text-ui-muted; }
footer { @apply flex items-center justify-between gap-2 border-t border-ui-stroke px-4 py-3; }
footer > div { @apply flex gap-2; }
.record-heading { @apply flex items-start justify-between gap-3 pr-7; }
.record-body { @apply min-h-0 overflow-auto border-t border-ui-stroke; }
@container settings-content (max-width: 480px) {
  header { @apply px-3 pt-2; }
}
</style>
