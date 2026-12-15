<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, ref, shallowRef, watch } from 'vue'
import { useI18n } from 'vue-i18n'
import { ArrowRight, ChevronDown, ChevronLeft, ChevronRight, ChevronUp, ChevronsDown, ChevronsUp, ExternalLink, LoaderCircle, Sheet } from '@lucide/vue'
import UiButton from '../../ui/button/Button.vue'
import UiInput from '../../ui/input/Input.vue'
import UiNativeSelect from '../../ui/native-select/NativeSelect.vue'
import UiTextarea from '../../ui/textarea/Textarea.vue'
import { WORKBOOK_PAGE_COLS, WORKBOOK_PAGE_ROWS, type WorkbookPage, type WorkbookSheet } from '../../../../shared/workbook-page'
import { columnLabel } from '../../../../shared/office-edits'

const props = defineProps<{ artifactId: string; sheets: WorkbookSheet[] }>()
const emit = defineEmits<{ (e: 'openOriginal'): void }>()
const { t } = useI18n()
const sheetIndex = ref(0)
const sheet = computed(() => props.sheets[sheetIndex.value])
const cell = ref({ row: 1, column: 1 })
const address = ref('A1')
const invalid = ref(false)
const grid = ref<HTMLElement>()
const page = shallowRef<WorkbookPage>()
const error = ref('')
let requestId = 0

// Only the page containing the current cell is held in the renderer. Neither
// rowCount nor columnCount may drive a v-for directly, even on sparse sheets.
const rowStart = computed(() => 1 + Math.floor((cell.value.row - 1) / WORKBOOK_PAGE_ROWS) * WORKBOOK_PAGE_ROWS)
const columnStart = computed(() => 1 + Math.floor((cell.value.column - 1) / WORKBOOK_PAGE_COLS) * WORKBOOK_PAGE_COLS)
const rowEnd = computed(() => Math.min(sheet.value.rowCount, rowStart.value + WORKBOOK_PAGE_ROWS - 1))
const columnEnd = computed(() => Math.min(sheet.value.columnCount, columnStart.value + WORKBOOK_PAGE_COLS - 1))
const columns = computed(() => Array.from({ length: columnEnd.value - columnStart.value + 1 }, (_, i) => columnLabel(columnStart.value + i)))
const value = computed(() => page.value?.rows[cell.value.row - rowStart.value]?.[cell.value.column - columnStart.value] ?? '')

async function revealCell () {
  await nextTick()
  const viewport = grid.value
  const target = viewport?.querySelector<HTMLElement>('td.active')
  if (!target || !viewport) return
  viewport.scrollTop = target.offsetTop - (viewport.clientHeight - target.offsetHeight) / 2
  viewport.scrollLeft = target.offsetLeft - (viewport.clientWidth - target.offsetWidth) / 2
}

async function loadPage () {
  const token = ++requestId
  page.value = undefined
  error.value = ''
  if (!sheet.value || !window.electronAPI?.loadWorkbookPage) {
    error.value = t('chatUi.workbookPageUnavailable')
    return
  }
  const row = rowStart.value
  const column = columnStart.value
  try {
    const result = await window.electronAPI.loadWorkbookPage(props.artifactId, sheetIndex.value, row, column)
    if (token !== requestId) return
    if (result.rowStart !== row || result.columnStart !== column) {
      error.value = t('chatUi.workbookPageUnavailable')
      return
    }
    page.value = result
    void revealCell()
  } catch (reason) {
    if (token === requestId) error.value = (reason as Error)?.message || t('chatUi.workbookPageUnavailable')
  }
}

watch([sheetIndex, rowStart, columnStart], loadPage, { immediate: true })
onBeforeUnmount(() => { requestId++ })

function goTo (row: number, column: number, reveal = true) {
  const samePage = row >= rowStart.value && row <= rowEnd.value && column >= columnStart.value && column <= columnEnd.value
  invalid.value = false
  address.value = columnLabel(column) + row
  cell.value = { row, column }
  if (reveal && samePage) void revealCell()
}

function changeSheet (index: number) {
  if (!props.sheets[index] || index === sheetIndex.value) return
  sheetIndex.value = index
  goTo(1, 1)
}

function jump () {
  const match = /^\$?([A-Z]{1,3})\$?([1-9]\d{0,6})$/.exec(address.value.trim().toUpperCase())
  const column = match && Array.from(match[1]).reduce((n, c) => n * 26 + c.charCodeAt(0) - 64, 0)
  if (!match || !column || column > sheet.value.columnCount || Number(match[2]) > sheet.value.rowCount) {
    invalid.value = true
    return
  }
  goTo(Number(match[2]), column)
}

function pick (event: MouseEvent) {
  const target = (event.target as HTMLElement).closest('td')
  if (!target) return
  const row = (target.parentElement as HTMLTableRowElement).sectionRowIndex
  goTo(rowStart.value + row, columnStart.value + target.cellIndex - 1, false)
}
</script>

<template>
  <section class="workbook-pages">
    <header class="page-toolbar">
      <span class="mode"><Sheet class="size-4" />{{ t('chatUi.workbookPageMode') }}</span>
      <span v-if="sheet" class="dimensions">{{ t('chatUi.workbookPageSize', { rows: sheet.rowCount.toLocaleString(), cols: sheet.columnCount.toLocaleString() }) }}</span>
      <UiButton size="xs" variant="ghost" class="open" :aria-label="t('chatUi.openOriginalFile')" :title="t('chatUi.openOriginalFile')" @click="emit('openOriginal')">
        <ExternalLink /><span>{{ t('chatUi.openOriginalFile') }}</span>
      </UiButton>
    </header>
    <div v-if="sheet" class="address-bar">
      <UiInput as-child class="address">
        <input v-model="address" spellcheck="false" :aria-invalid="invalid" :aria-label="t('chatUi.workbookPageAddress')"
          :title="t('chatUi.workbookPageAddress')" @focus="($event.target as HTMLInputElement).select()"
          @input="invalid = false" @keydown.enter.prevent="jump" @keydown.esc="goTo(cell.row, cell.column, false)" />
      </UiInput>
      <UiButton variant="ghost" size="icon-xs" :title="t('chatUi.workbookPageGo')" :aria-label="t('chatUi.workbookPageGo')" @click="jump"><ArrowRight /></UiButton>
      <UiTextarea as-child class="cell-value">
        <textarea readonly rows="1" wrap="off" :value="value" :aria-label="t('chatUi.workbookPageValue')"
          @focus="($event.target as HTMLTextAreaElement).select()"></textarea>
      </UiTextarea>
    </div>
    <div v-if="invalid" class="notice" role="alert">{{ t('chatUi.workbookPageInvalid') }}</div>
    <div v-if="page?.truncated" class="notice" role="status">{{ t('chatUi.workbookPageExcerpt') }}</div>
    <div v-if="error" class="page-state" role="alert">
      <strong>{{ t('chatUi.workbookPageFailed') }}</strong>
      <span>{{ error }}</span>
      <UiButton size="sm" variant="secondary" @click="loadPage">{{ t('chatUi.docRetry') }}</UiButton>
    </div>
    <div v-else-if="!page" class="page-state" role="status">
      <LoaderCircle class="size-5 animate-spin" />{{ t('chatUi.workbookPageLoading') }}
    </div>
    <div v-else ref="grid" class="grid-viewport" tabindex="0" :aria-label="sheet.name">
      <table v-memo="[page, cell.row, cell.column]" :aria-label="sheet.name" @click="pick">
        <colgroup>
          <col class="row-nums" />
          <col v-for="column in columns" :key="column" />
        </colgroup>
        <thead>
          <tr>
            <th class="corner"></th>
            <th v-for="(column, c) in columns" :key="column" scope="col" :class="{ active: columnStart + c === cell.column }">{{ column }}</th>
          </tr>
        </thead>
        <tbody>
          <tr v-for="n in rowEnd - rowStart + 1" :key="rowStart + n - 1">
            <th scope="row" :class="{ active: rowStart + n - 1 === cell.row }">{{ rowStart + n - 1 }}</th>
            <td v-for="(column, c) in columns" :key="column" :class="{ active: rowStart + n - 1 === cell.row && columnStart + c === cell.column }">{{ page.rows[n - 1]?.[c] }}</td>
          </tr>
        </tbody>
      </table>
    </div>
    <footer v-if="sheet" class="page-footer">
      <UiNativeSelect class="sheet-select" :model-value="sheetIndex" :aria-label="t('chatUi.workbookPageSheet')"
        :title="sheet.name" @update:model-value="changeSheet(Number($event))">
        <option v-for="(item, index) in sheets" :key="index" :value="index">{{ item.name }}</option>
      </UiNativeSelect>
      <div v-if="sheet.columnCount > WORKBOOK_PAGE_COLS" class="pager">
        <UiButton variant="ghost" size="icon-xs" :disabled="columnStart === 1" :title="t('chatUi.workbookPageLeft')"
          :aria-label="t('chatUi.workbookPageLeft')" @click="goTo(cell.row, columnStart - WORKBOOK_PAGE_COLS)"><ChevronLeft /></UiButton>
        <span aria-live="polite">{{ columnLabel(columnStart) }}–{{ columnLabel(columnEnd) }} / {{ columnLabel(sheet.columnCount) }}</span>
        <UiButton variant="ghost" size="icon-xs" :disabled="columnEnd === sheet.columnCount" :title="t('chatUi.workbookPageRight')"
          :aria-label="t('chatUi.workbookPageRight')" @click="goTo(cell.row, columnEnd + 1)"><ChevronRight /></UiButton>
      </div>
      <div class="pager">
        <UiButton variant="ghost" size="icon-xs" :disabled="cell.row === 1" :title="t('chatUi.workbookPageFirst')"
          :aria-label="t('chatUi.workbookPageFirst')" @click="goTo(1, cell.column)"><ChevronsUp /></UiButton>
        <UiButton variant="ghost" size="icon-xs" :disabled="rowStart === 1" :title="t('chatUi.workbookPageUp')"
          :aria-label="t('chatUi.workbookPageUp')" @click="goTo(rowStart - WORKBOOK_PAGE_ROWS, cell.column)"><ChevronUp /></UiButton>
        <span aria-live="polite">{{ rowStart }}–{{ rowEnd }} / {{ sheet.rowCount }}</span>
        <UiButton variant="ghost" size="icon-xs" :disabled="rowEnd === sheet.rowCount" :title="t('chatUi.workbookPageDown')"
          :aria-label="t('chatUi.workbookPageDown')" @click="goTo(rowEnd + 1, cell.column)"><ChevronDown /></UiButton>
        <UiButton variant="ghost" size="icon-xs" :disabled="cell.row === sheet.rowCount" :title="t('chatUi.workbookPageLast')"
          :aria-label="t('chatUi.workbookPageLast')" @click="goTo(sheet.rowCount, cell.column)"><ChevronsDown /></UiButton>
      </div>
    </footer>
  </section>
</template>

<style scoped>
@reference '../../../../tailwind.css';

.workbook-pages {
  @apply flex flex-col flex-1 min-h-0 min-w-0 text-ui-caption;
  --grid-line: color-mix(in srgb, var(--app-text) 12%, var(--app-panel));
  --header: color-mix(in srgb, var(--app-text) 4%, var(--app-panel));
  --green: #70deb4;
  --tint: color-mix(in srgb, var(--green) 14%, var(--app-panel));
  background: var(--app-panel);
  color: var(--app-text);
  font-variant-numeric: tabular-nums;
  container: pages / inline-size;
}
:root[data-theme=light] .workbook-pages { --green: #097653; }
.page-toolbar, .address-bar, .page-footer, .mode, .pager { @apply flex items-center shrink-0; }
.page-toolbar, .address-bar, .page-footer { gap: 6px; padding: 5px 10px; }
.page-toolbar, .address-bar { border-bottom: 1px solid var(--grid-line); }
.page-toolbar { gap: 12px; }
.mode { color: var(--green); font-weight: 600; gap: 6px; }
.dimensions, .pager, .page-state { @apply text-muted-foreground; }
.open { margin-inline-start: auto; }
.address-bar { gap: 2px; padding-block: 4px; }
.address-bar .address, .address-bar .cell-value { @apply text-ui-caption; padding: 4px 8px; height: 28px; min-height: 0; }
.address-bar .address { width: 100px; text-align: center; font-weight: 550; text-transform: uppercase; }
.address-bar .cell-value { flex: 1; resize: none; line-height: 20px; background: transparent; scrollbar-width: thin; user-select: text; }
.notice { padding: 5px 12px; background: color-mix(in srgb, orange 12%, var(--app-panel)); }
.notice[role=alert] { color: var(--app-danger); }
.page-state { @apply flex flex-col flex-1 min-h-0 items-center justify-center gap-3 text-center; overflow: auto; padding: 16px; overflow-wrap: anywhere; }
.page-state strong { color: var(--app-text); }
.grid-viewport {
  flex: 1;
  min-height: 0;
  overflow: auto;
  overscroll-behavior: contain;
  scrollbar-width: thin;
  user-select: text;
}
table { min-width: 100%; width: 1px; position: relative; table-layout: fixed; border-spacing: 0; border-collapse: separate; }
col { width: 138px; }
.row-nums { width: 68px; }
th, td {
  border-right: 1px solid var(--grid-line);
  border-bottom: 1px solid var(--grid-line);
  background: var(--app-panel);
  height: 27px;
  line-height: 18px;
  padding: 4px 8px;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
td { font-size: 13px; cursor: text; }
th { position: sticky; z-index: 1; user-select: none; font-weight: 500; background: var(--header); padding-inline: 3px; }
tbody th { font-size: 11px; }
thead th { top: 0; }
tbody th, .corner { left: 0; }
.corner { z-index: 2; }
th.active { background: var(--tint); color: var(--green); font-weight: 650; }
td.active { box-shadow: inset 0 0 0 2px var(--green); }
.page-footer { flex-wrap: wrap; justify-content: center; border-top: 1px solid var(--grid-line); }
.page-footer :deep([data-slot=native-select-wrapper]) { min-width: 90px; flex: 1; }
.page-footer :deep(.sheet-select) {
  @apply text-ui-caption;
  width: 100%;
  height: 28px;
  max-width: 100%;
  padding-block: 2px;
  color: var(--green);
  font-weight: 600;
  text-overflow: ellipsis;
}
.pager { white-space: nowrap; }
@container pages (max-width: 520px) {
  .dimensions { display: none; }
  .page-toolbar, .address-bar, .page-footer { padding-inline: 6px; gap: 2px; }
  .pager { font-size: 11px; }
  .pager :deep(button) { width: 23px; }
}
@container pages (max-width: 325px) {
  .open span { display: none; }
  .open { padding-inline: 7px; }
  .mode { font-size: 11px; }
  .page-footer { padding-inline: 2px; }
  .pager :deep(button) { width: 20px; }
}
</style>
