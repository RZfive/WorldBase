<script setup lang="ts">
import UiIconText from '../ui/icon/UiIconText.vue'
import UiButton from '../ui/button/Button.vue'
import UiInput from '../ui/input/Input.vue'
import { ref, computed, watch, onMounted } from 'vue'

interface DatabaseTableColumn {
  name: string
  type: string
  primaryKey: boolean
}

interface DatabaseTable {
  name: string
  rowCount: number
  columns: DatabaseTableColumn[]
}

interface DatabaseInfo {
  projectId: string
  projectName: string
  database: string
  dbPath: string
  fullPath: string
  tables: DatabaseTable[]
}

const props = defineProps<{
  active: boolean
}>()

const databases = ref<DatabaseInfo[]>([])
const dbLoading = ref(false)
const dbError = ref<string | null>(null)
const selectedDb = ref<DatabaseInfo | null>(null)
const selectedTable = ref<string | null>(null)
const tableRows = ref<Record<string, unknown>[]>([])
const tableTotal = ref(0)
const tablePage = ref(1)
const tablePageSize = ref(50)
const tableLoading = ref(false)
const dbSearchQuery = ref('')

const filteredDatabases = computed(() => {
  const q = dbSearchQuery.value.trim().toLowerCase()
  if (!q) return databases.value
  return databases.value.filter(db =>
    db.projectName.toLowerCase().includes(q) ||
    db.projectId.toLowerCase().includes(q) ||
    db.tables.some(t => t.name.toLowerCase().includes(q))
  )
})

const tableColumns = computed(() => {
  if (!selectedDb.value || !selectedTable.value) return []
  const table = selectedDb.value.tables.find(t => t.name === selectedTable.value)
  return table?.columns || []
})

const totalPages = computed(() => Math.max(1, Math.ceil(tableTotal.value / tablePageSize.value)))

// Watch active prop to trigger lazy loading on first tab visit
watch(() => props.active, (val) => {
  if (val && databases.value.length === 0) {
    loadDatabases()
  }
})

async function loadDatabases () {
  if (!window.electronAPI?.listAllDatabases) return
  dbLoading.value = true
  dbError.value = null
  try {
    databases.value = await window.electronAPI.listAllDatabases() as unknown as DatabaseInfo[]
  } catch (err) {
    dbError.value = (err as Error).message
  } finally {
    dbLoading.value = false
  }
}

async function selectDatabase (db: DatabaseInfo) {
  selectedDb.value = db
  selectedTable.value = null
  tableRows.value = []
  tableTotal.value = 0
}

async function selectTable (tableName: string) {
  selectedTable.value = tableName
  tablePage.value = 1
  await loadTableData()
}

async function loadTableData () {
  if (!window.electronAPI?.queryTable || !selectedDb.value || !selectedTable.value) return
  tableLoading.value = true
  try {
    const result = await window.electronAPI.queryTable(
      selectedDb.value.projectId,
      selectedTable.value,
      tablePage.value,
      tablePageSize.value
    )
    tableRows.value = result.rows
    tableTotal.value = result.total
  } catch (err) {
    console.error('Failed to load table data:', err)
    tableRows.value = []
    tableTotal.value = 0
  } finally {
    tableLoading.value = false
  }
}

async function prevPage () {
  if (tablePage.value > 1) {
    tablePage.value--
    await loadTableData()
  }
}

async function nextPage () {
  if (tablePage.value < totalPages.value) {
    tablePage.value++
    await loadTableData()
  }
}

function backToDbList () {
  selectedDb.value = null
  selectedTable.value = null
  tableRows.value = []
}

onMounted(() => {
  if (props.active) {
    loadDatabases()
  }
})
</script>

<template>
  <div class="dv-root">
    <!-- DB List view -->
    <div v-if="!selectedDb" class="dv-list">
      <div class="dv-list-header">
        <div>
          <h3 class="dv-title">{{ $t('settings.database.title') }}</h3>
          <p class="dv-desc">{{ $t('settings.database.description') }}</p>
        </div>
        <div class="dv-list-actions">
          <UiInput as-child><input
            v-model="dbSearchQuery"
            type="text"
            :placeholder="$t('settings.database.searchPlaceholder')"
            class="dv-search"
          /></UiInput>
          <UiButton variant="secondary" size="sm" class="dv-btn" @click="loadDatabases" :disabled="dbLoading">{{ $t('settings.database.refresh') }}</UiButton>
        </div>
      </div>

      <div class="dv-separator" />

      <div v-if="dbLoading" class="dv-empty">{{ $t('settings.database.loading') }}</div>
      <div v-else-if="dbError" class="dv-empty dv-error">{{ dbError }}</div>
      <div v-else-if="filteredDatabases.length === 0" class="dv-empty">
        <p>{{ $t('settings.database.emptyTitle') }}</p>
        <p class="dv-empty-hint">{{ $t('settings.database.emptyHint') }}</p>
      </div>

      <div v-else class="dv-items">
        <div
          v-for="db in filteredDatabases"
          :key="db.projectId"
          class="dv-item"
          @click="selectDatabase(db)"
        >
          <div class="dv-item-top">
            <span class="dv-item-icon"><UiIconText :text="db.database === 'sqlite' ? 'svg:database' : 'svg:document'" /></span>
            <div class="dv-item-info">
              <span class="dv-item-name">{{ db.projectName }}</span>
              <span class="dv-item-type">{{ db.database }} · {{ db.dbPath }}</span>
            </div>
            <span class="dv-item-arrow">›</span>
          </div>
          <div class="dv-item-tables" v-if="db.tables.length">
            <span
              v-for="table in db.tables.slice(0, 5)"
              :key="table.name"
              class="dv-tag"
            >{{ table.name }}<small v-if="table.rowCount >= 0"> ({{ table.rowCount }})</small></span>
            <span v-if="db.tables.length > 5" class="dv-tag dv-tag-more">+{{ db.tables.length - 5 }}</span>
          </div>
          <div v-else class="dv-item-no-tables">{{ $t('settings.database.noTables') }}</div>
        </div>
      </div>
    </div>

    <!-- DB Detail / Table viewer -->
    <div v-else class="dv-detail">
      <div class="dv-detail-header">
        <UiButton variant="secondary" size="sm" class="dv-back" @click="backToDbList">{{ $t('settings.database.back') }}</UiButton>
        <div>
          <h3 class="dv-title">{{ selectedDb.projectName }}</h3>
          <span class="dv-detail-sub">{{ selectedDb.database }} · {{ selectedDb.dbPath }}</span>
        </div>
      </div>

      <div class="dv-detail-layout">
        <!-- Table list sidebar -->
        <div class="dv-sidebar">
          <div class="dv-sidebar-title">{{ $t('settings.database.tableListTitle', { count: selectedDb.tables.length }) }}</div>
          <div
            v-for="table in selectedDb.tables"
            :key="table.name"
            :class="['dv-sidebar-item', { active: selectedTable === table.name }]"
            @click="selectTable(table.name)"
          >
            <span class="dv-sidebar-name">{{ table.name }}</span>
            <span class="dv-sidebar-count" v-if="table.rowCount >= 0">{{ table.rowCount }}</span>
          </div>
          <div v-if="selectedDb.tables.length === 0" class="dv-sidebar-empty">{{ $t('settings.database.emptyTables') }}</div>
        </div>

        <!-- Table data -->
        <div class="dv-content">
          <div v-if="!selectedTable" class="dv-placeholder">
            <span>{{ $t('settings.database.selectTableHint') }}</span>
          </div>
          <template v-else>
            <div class="dv-schema">
              <span class="dv-schema-label">{{ $t('settings.database.fieldsLabel') }}</span>
              <span
                v-for="col in tableColumns"
                :key="col.name"
                :class="['dv-col', { pk: col.primaryKey }]"
                :title="col.type + (col.primaryKey ? ' [PK]' : '')"
              >{{ col.name }}<small>{{ col.type }}</small></span>
            </div>

            <div v-if="tableLoading" class="dv-loading">{{ $t('settings.database.loading') }}</div>
            <div v-else-if="tableRows.length === 0" class="dv-loading">{{ $t('settings.database.noData') }}</div>
            <div v-else class="dv-table-wrap">
              <table class="dv-table">
                <thead>
                  <tr>
                    <th v-for="col in tableColumns" :key="col.name">{{ col.name }}</th>
                  </tr>
                </thead>
                <tbody>
                  <tr v-for="(row, i) in tableRows" :key="i">
                    <td v-for="col in tableColumns" :key="col.name">{{ row[col.name] ?? '' }}</td>
                  </tr>
                </tbody>
              </table>
            </div>

            <div class="dv-pagination">
              <span class="dv-page-info">{{ $t('settings.database.pageInfo', { total: tableTotal, page: tablePage, pages: totalPages }) }}</span>
              <div class="dv-page-btns">
                <UiButton variant="secondary" size="sm" class="dv-page-btn" :disabled="tablePage <= 1" @click="prevPage">{{ $t('settings.database.previousPage') }}</UiButton>
                <UiButton variant="secondary" size="sm" class="dv-page-btn" :disabled="tablePage >= totalPages" @click="nextPage">{{ $t('settings.database.nextPage') }}</UiButton>
              </div>
            </div>
          </template>
        </div>
      </div>
    </div>
  </div>
</template>

<style scoped>
@reference '../../../tailwind.css';

.dv-root { height: 100%; display: flex; flex-direction: column; overflow: hidden; @apply text-foreground; }

/* ── List View ── */
.dv-list { flex: 1; display: flex; flex-direction: column; overflow: hidden; }
.dv-list-header {
  display: flex; align-items: flex-start; justify-content: space-between;
  padding: 20px 24px 0; flex-shrink: 0; gap: 16px; flex-wrap: wrap;
}
.dv-title { margin: 0 0 4px; @apply text-ui-title font-semibold text-(--app-text-strong); }
.dv-desc { margin: 0; @apply text-ui-caption text-muted-foreground; }
.dv-list-actions { display: flex; gap: 8px; align-items: center; flex-shrink: 0; }

.dv-search {
  width: 200px; transition: border-color 0.15s;
}

.dv-btn {
  @apply cursor-pointer;
}
.dv-btn:disabled { opacity: 0.5; @apply cursor-not-allowed; }

.dv-separator { height: 1px; @apply [background:var(--app-border)]; margin: 16px 24px; flex-shrink: 0; }

.dv-empty {
  @apply text-center; padding: 40px 20px; @apply text-muted-foreground; flex: 1;
  display: flex; flex-direction: column; align-items: center; justify-content: center; @apply text-ui-caption;
}
.dv-error { color: var(--app-danger, #ef4444); }
.dv-empty-hint { @apply text-ui-caption text-(--app-text-faint); margin-top: 6px; }

.dv-items { flex: 1; overflow-y: auto; padding: 0 24px 20px; display: flex; flex-direction: column; }

.dv-item {
  padding: 12px 4px; border-bottom: 1px solid var(--app-border);
  @apply cursor-pointer; transition: background 0.12s;
}
.dv-item:last-child { border-bottom: none; }
.dv-item:hover { @apply [background:var(--app-panel-muted)]; }

.dv-item-top { display: flex; align-items: center; gap: 12px; }
.dv-item-icon { @apply text-[length:1.3em]; flex-shrink: 0; }
.dv-item-info { flex: 1; display: flex; flex-direction: column; gap: 2px; }
.dv-item-name { @apply text-ui-caption font-medium text-foreground; }
.dv-item-type { @apply text-ui-caption text-muted-foreground; }
.dv-item-arrow { @apply text-ui-dialog text-(--app-text-faint); flex-shrink: 0; }

.dv-item-tables { display: flex; flex-wrap: wrap; gap: 6px; margin-top: 8px; padding-left: 44px; }
.dv-tag {
  @apply [background:var(--app-panel-muted)] rounded-[var(--ui-radius-sm)];
  padding: 2px 8px; @apply text-ui-caption text-(--app-text-soft);
}
.dv-tag small { @apply text-(--app-text-faint); margin-left: 2px; }
.dv-tag-more { @apply text-ui-accent; }
.dv-item-no-tables { @apply text-ui-caption text-(--app-text-faint); margin-top: 6px; padding-left: 44px; }

/* ── Detail View ── */
.dv-detail { flex: 1; display: flex; flex-direction: column; overflow: hidden; }
.dv-detail-header {
  display: flex; align-items: center; gap: 14px;
  padding: 20px 24px; border-bottom: 1px solid var(--app-border); flex-shrink: 0;
  overflow-wrap: anywhere;
}
.dv-detail-sub { @apply text-ui-caption text-muted-foreground; }
.dv-back { @apply cursor-pointer;
}
.dv-back:hover { @apply text-(--app-text-strong); }

.dv-detail-layout { flex: 1; display: flex; overflow: hidden; }

.dv-sidebar {
  width: 200px; border-right: 1px solid var(--app-border);
  overflow-y: auto; flex-shrink: 0;
}
.dv-sidebar-title {
  padding: 12px 16px; @apply text-ui-caption text-muted-foreground font-medium;
  border-bottom: 1px solid var(--app-border);
}
.dv-sidebar-item {
  padding: 10px 16px; @apply cursor-pointer; transition: background 0.12s;
  display: flex; justify-content: space-between; align-items: center;
  border-bottom: 1px solid var(--app-border);
}
.dv-sidebar-item:hover { @apply [background:var(--app-panel-muted)]; }
.dv-sidebar-item.active { @apply [background:var(--app-panel-muted)] text-ui-accent; }
.dv-sidebar-name { @apply text-ui-caption text-foreground; }
.dv-sidebar-item.active .dv-sidebar-name { @apply text-ui-accent; }
.dv-sidebar-count { @apply text-ui-caption text-muted-foreground; }
.dv-sidebar-empty { padding: 20px 16px; @apply text-center text-(--app-text-faint) text-ui-caption; }

.dv-content { flex: 1; display: flex; flex-direction: column; overflow: hidden; }
.dv-placeholder {
  flex: 1; display: flex; align-items: center; justify-content: center;
  @apply text-(--app-text-faint) text-ui-caption;
}

.dv-schema {
  display: flex; align-items: center; gap: 6px; padding: 10px 16px;
  border-bottom: 1px solid var(--app-border); flex-shrink: 0;
  flex-wrap: wrap; overflow-x: auto;
}
.dv-schema-label { @apply text-ui-caption text-muted-foreground; margin-right: 4px; }
.dv-col {
  @apply [background:var(--app-panel-muted)] rounded-[var(--ui-radius-sm)];
  padding: 2px 8px; @apply text-ui-caption text-(--app-text-soft) whitespace-nowrap;
}
.dv-col.pk { @apply text-ui-accent; }
.dv-col small { @apply text-(--app-text-faint); margin-left: 4px; @apply text-ui-caption; }

.dv-loading {
  flex: 1; display: flex; align-items: center; justify-content: center;
  @apply text-muted-foreground text-ui-caption;
}

.dv-table-wrap { flex: 1; overflow: auto; }
.dv-table { width: 100%; border-collapse: collapse; @apply text-ui-caption; }
.dv-table th {
  @apply text-left; padding: 8px 12px; @apply text-muted-foreground;
  border-bottom: 1px solid var(--app-border); @apply font-medium;
  position: sticky; top: 0; @apply [background:var(--app-panel)]; z-index: 1;
}
.dv-table td {
  padding: 7px 12px; border-bottom: 1px solid var(--app-border); @apply text-(--app-text-soft);
  max-width: 300px; overflow: hidden; @apply text-ellipsis whitespace-nowrap;
}
.dv-table tr:hover td { @apply [background:var(--app-panel-muted)]; }

.dv-pagination {
  display: flex; align-items: center; justify-content: space-between;
  padding: 10px 16px; border-top: 1px solid var(--app-border); flex-shrink: 0;
}
.dv-page-info { @apply text-ui-caption text-muted-foreground; }
.dv-page-btns { display: flex; gap: 6px; }
.dv-page-btn {
  @apply cursor-pointer;
}
.dv-page-btn:hover:not(:disabled) { @apply text-(--app-text-strong); }
.dv-page-btn:disabled { opacity: 0.4; @apply cursor-not-allowed; }
</style>
