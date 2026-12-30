<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, reactive, ref } from 'vue'
import { useI18n } from 'vue-i18n'
import UiIcon from '../ui/icon/UiIcon.vue'
import UiButton from '../ui/button/Button.vue'
import UiCheckbox from '../ui/checkbox/Checkbox.vue'
import UiInput from '../ui/input/Input.vue'
import UiNativeSelect from '../ui/native-select/NativeSelect.vue'
import ConfirmDialog from '../launchpad/ConfirmDialog.vue'

interface ConfigSchemaProperty {
  type?: string
  title?: string
  description?: string
  default?: unknown
  enum?: unknown[]
  minimum?: number
  maximum?: number
}

interface ConfigSchema {
  type?: string
  properties?: Record<string, ConfigSchemaProperty>
  required?: string[]
}

type ConfigDraftValue = string | number | boolean

interface PluginTestState {
  mode: 'offline' | 'live'
  running: boolean
  finished: boolean
  ok: boolean
  checks: Array<{ name: string; ok: boolean; message: string }>
  errors: string[]
  reply: string
  error: string
}

const { t, locale } = useI18n()
const emit = defineEmits<{
  (e: 'authorPlugin', request: { id: string | null; name: string | null }): void
}>()

const plugins = ref<PluginSummary[]>([])
const search = ref('')
const loading = ref(false)
const loadError = ref('')
const status = ref('')
const errors = ref<string[]>([])
const pendingRemoval = ref<PluginSummary>()
const deleting = ref(false)
const toggling = ref('')

const detailId = ref('')
const detail = ref<PluginDetail | null>(null)
const detailLoading = ref(false)
const detailError = ref('')
const sourceOpen = ref(false)
const selectedSourcePath = ref('')
const configOpen = ref(false)
const configDraft = reactive<Record<string, ConfigDraftValue>>({})
const configErrors = ref<Record<string, string>>({})
const configError = ref('')
const configSavedId = ref('')
const configSaving = ref('')
const logsOpen = ref(false)
const logs = ref<PluginLogEntry[]>([])
const logsLoading = ref(false)
const logsError = ref('')
const tests = reactive<Record<string, PluginTestState>>({})

let unsubscribe: (() => void) | undefined
let refreshPending = false
let request = 0
let detailRequest = 0
let logsRequest = 0

const filteredPlugins = computed(() => {
  const query = search.value.trim().toLowerCase()
  if (!query) return plugins.value
  return plugins.value.filter(plugin => {
    const values = [plugin.name, plugin.id, plugin.description, plugin.version, plugin.kind, ...(plugin.capabilities || [])]
    return values.some(value => String(value ?? '').toLowerCase().includes(query))
  })
})

const cards = computed(() => filteredPlugins.value.map(plugin => {
  const open = detailId.value === plugin.id
  return {
    plugin,
    test: tests[plugin.id] || null,
    sourceOpen: open && sourceOpen.value,
    configOpen: open && configOpen.value,
    logsOpen: open && logsOpen.value,
    toggling: toggling.value === plugin.id
  }
}))

const sourceFiles = computed(() => detail.value?.files || [])
const selectedSourceFile = computed(() =>
  sourceFiles.value.find(file => file.path === selectedSourcePath.value) || sourceFiles.value[0]
)

const configFields = computed(() => {
  const schema = schemaOf(detail.value)
  const properties = schemaProperties(schema)
  const required = Array.isArray(schema?.required) ? schema.required : []
  return Object.entries(properties).flatMap(([key, raw]) => {
    if (!raw || typeof raw !== 'object') return []
    const field = raw as ConfigSchemaProperty
    return [{
      key,
      type: field.type || 'string',
      isEnum: isEnumField(field),
      title: field.title || key,
      description: field.description || '',
      required: required.includes(key),
      enumOptions: Array.isArray(field.enum) ? field.enum : [],
      minimum: typeof field.minimum === 'number' ? field.minimum : undefined,
      maximum: typeof field.maximum === 'number' ? field.maximum : undefined
    }]
  })
})

function errorMessage (error: unknown) {
  if (error instanceof Error) return error.message
  if (typeof error === 'string') return error
  return t('common.unknown')
}

function schemaOf (plugin: PluginDetail | null): ConfigSchema | null {
  const raw = plugin?.configSchema
  return raw && typeof raw === 'object' ? raw as unknown as ConfigSchema : null
}

function schemaProperties (schema: ConfigSchema | null) {
  const properties = schema?.properties
  return properties && typeof properties === 'object' ? properties : {}
}

function isEnumField (field: ConfigSchemaProperty) {
  return field.type === 'enum' || Array.isArray(field.enum)
}

function kindLabel (kind: string) {
  return kind === 'provider' ? t('settings.plugins.pluginKindProvider') : kind
}

function clearFeedback () {
  status.value = ''
  errors.value = []
}

function authorCreate () {
  emit('authorPlugin', { id: null, name: null })
}

function authorUpdate (plugin: PluginSummary) {
  emit('authorPlugin', { id: plugin.id, name: plugin.name })
}

function updatePlugin (plugin: PluginSummary) {
  plugins.value = plugins.value.map(item => item.id === plugin.id ? plugin : item)
}

async function loadPlugins () {
  if (!window.electronAPI?.plugins) return
  refreshPending = false
  const current = ++request
  loading.value = true
  try {
    const result = await window.electronAPI.plugins.list()
    if (current !== request) return
    const next = Array.isArray(result?.plugins) ? result.plugins : []
    plugins.value = next
    loadError.value = ''
    if (pendingRemoval.value && !next.some(plugin => plugin.id === pendingRemoval.value?.id)) {
      pendingRemoval.value = undefined
    }
    await refreshOpenDetail(next)
  } catch (error) {
    if (current === request) loadError.value = errorMessage(error)
  } finally {
    if (current === request) loading.value = false
  }
}

function onPluginsChanged () {
  if (deleting.value || toggling.value) {
    refreshPending = true
    return
  }
  void loadPlugins()
}

function closeDetail () {
  detailId.value = ''
  detail.value = null
  detailError.value = ''
  detailLoading.value = false
  detailRequest++
  sourceOpen.value = false
  selectedSourcePath.value = ''
  configOpen.value = false
  resetConfigFeedback()
  for (const key of Object.keys(configDraft)) delete configDraft[key]
  logsOpen.value = false
  logs.value = []
  logsError.value = ''
  logsLoading.value = false
  logsRequest++
}

function resetConfigFeedback () {
  configErrors.value = {}
  configError.value = ''
  configSavedId.value = ''
}

function openPanelFor (id: string, panel: 'source' | 'config' | 'logs') {
  if (detailId.value !== id) {
    closeDetail()
    detailId.value = id
  }
  if (panel === 'source') sourceOpen.value = true
  if (panel === 'config') configOpen.value = true
  if (panel === 'logs') logsOpen.value = true
}

async function fetchDetail (id: string): Promise<PluginDetail | null> {
  if (!window.electronAPI?.plugins) return null
  const current = ++detailRequest
  detailLoading.value = true
  detailError.value = ''
  try {
    const result = await window.electronAPI.plugins.get(id)
    if (current !== detailRequest || detailId.value !== id) return null
    const plugin = result?.plugin || null
    detail.value = plugin
    if (plugin && !(plugin.files || []).some(file => file.path === selectedSourcePath.value)) {
      selectedSourcePath.value = plugin.files?.[0]?.path || ''
    }
    return plugin
  } catch (error) {
    if (current === detailRequest) detailError.value = errorMessage(error)
    return null
  } finally {
    if (current === detailRequest) detailLoading.value = false
  }
}

async function refreshOpenDetail (next: PluginSummary[]) {
  const id = detailId.value
  if (!id) return
  if (!next.some(plugin => plugin.id === id)) {
    closeDetail()
    return
  }
  if (sourceOpen.value || configOpen.value) await fetchDetail(id)
  if (logsOpen.value && detailId.value === id) await loadLogs(id)
}

async function toggleSource (id: string) {
  if (detailId.value === id && sourceOpen.value) {
    sourceOpen.value = false
    return
  }
  openPanelFor(id, 'source')
  if (!detail.value) await fetchDetail(id)
}

function configValue (value: unknown): ConfigDraftValue | undefined {
  if (typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean') return value
  return undefined
}

function fillConfigDraft (plugin: PluginDetail | null) {
  const properties = schemaProperties(schemaOf(plugin))
  const saved = plugin?.config && typeof plugin.config === 'object' ? plugin.config as Record<string, unknown> : {}
  for (const key of Object.keys(configDraft)) delete configDraft[key]
  for (const [key, raw] of Object.entries(properties)) {
    const field = raw && typeof raw === 'object' ? raw as ConfigSchemaProperty : null
    if (!field) continue
    const hasSaved = Object.prototype.hasOwnProperty.call(saved, key) && saved[key] !== null && saved[key] !== undefined
    if (hasSaved) {
      const savedValue = configValue(saved[key])
      configDraft[key] = savedValue !== undefined ? savedValue : String(saved[key])
    } else if (field.default !== undefined && field.default !== null) {
      configDraft[key] = configValue(field.default) ?? ''
    } else if (isEnumField(field) && Array.isArray(field.enum) && field.enum.length) {
      configDraft[key] = String(field.enum[0])
    } else if (field.type === 'boolean') {
      configDraft[key] = false
    } else {
      configDraft[key] = ''
    }
  }
}

async function toggleConfig (id: string) {
  if (detailId.value === id && configOpen.value) {
    configOpen.value = false
    return
  }
  openPanelFor(id, 'config')
  resetConfigFeedback()
  if (detail.value) {
    fillConfigDraft(detail.value)
  } else {
    const plugin = await fetchDetail(id)
    if (plugin && detailId.value === id) fillConfigDraft(plugin)
  }
}

function validateConfig () {
  const config: Record<string, unknown> = {}
  const fieldErrors: Record<string, string> = {}
  for (const field of configFields.value) {
    const label = field.title
    const raw = configDraft[field.key]
    if (field.isEnum) {
      const value = raw === undefined || raw === null ? '' : String(raw)
      if (!value) {
        if (field.required) fieldErrors[field.key] = t('settings.plugins.configRequired', { field: label })
        continue
      }
      const match = field.enumOptions.find(option => String(option) === value)
      if (match === undefined) fieldErrors[field.key] = t('settings.plugins.configInvalidEnum', { field: label })
      else config[field.key] = match
      continue
    }
    if (field.type === 'boolean') {
      config[field.key] = Boolean(raw)
      continue
    }
    if (field.type === 'number' || field.type === 'integer') {
      const blank = raw === undefined || raw === null || (typeof raw === 'string' && raw.trim() === '')
      if (blank) {
        if (field.required) fieldErrors[field.key] = t('settings.plugins.configRequired', { field: label })
        continue
      }
      const value = typeof raw === 'number' ? raw : Number(String(raw).trim())
      const invalidKey = field.type === 'integer' ? 'settings.plugins.configInvalidInteger' : 'settings.plugins.configInvalidNumber'
      if (!Number.isFinite(value) || (field.type === 'integer' && !Number.isInteger(value))) {
        fieldErrors[field.key] = t(invalidKey, { field: label })
        continue
      }
      if ((field.minimum !== undefined && value < field.minimum) || (field.maximum !== undefined && value > field.maximum)) {
        fieldErrors[field.key] = t(invalidKey, { field: label })
        continue
      }
      config[field.key] = value
      continue
    }
    const value = raw === undefined || raw === null ? '' : String(raw)
    if (field.required && value.trim() === '') {
      fieldErrors[field.key] = t('settings.plugins.configRequired', { field: label })
      continue
    }
    config[field.key] = value
  }
  return { config, fieldErrors }
}

async function saveConfig (id: string) {
  if (configSaving.value || !window.electronAPI?.plugins || detailId.value !== id || !detail.value) return
  resetConfigFeedback()
  const { config, fieldErrors } = validateConfig()
  configErrors.value = fieldErrors
  if (Object.keys(fieldErrors).length) return
  configSaving.value = id
  try {
    const result = await window.electronAPI.plugins.setConfig(id, config)
    const saved = result?.plugin
    if (saved) {
      updatePlugin(saved)
      if (detailId.value === id && detail.value) {
        detail.value = { ...detail.value, ...saved }
        fillConfigDraft(detail.value)
      }
    } else if (detail.value) {
      fillConfigDraft({ ...detail.value, config })
    }
    configSavedId.value = id
  } catch (error) {
    configError.value = errorMessage(error)
  } finally {
    configSaving.value = ''
  }
}

async function loadLogs (id: string) {
  if (!window.electronAPI?.plugins) return
  const current = ++logsRequest
  logsLoading.value = true
  logsError.value = ''
  logs.value = []
  try {
    const result = await window.electronAPI.plugins.logs(id)
    if (current !== logsRequest || detailId.value !== id) return
    logs.value = Array.isArray(result?.entries) ? result.entries : []
  } catch (error) {
    if (current === logsRequest && detailId.value === id) logsError.value = errorMessage(error)
  } finally {
    if (current === logsRequest) logsLoading.value = false
  }
}

async function toggleLogs (id: string) {
  if (detailId.value === id && logsOpen.value) {
    logsOpen.value = false
    return
  }
  openPanelFor(id, 'logs')
  await loadLogs(id)
}

async function runTest (id: string, mode: 'offline' | 'live') {
  if (!window.electronAPI?.plugins) return
  const existing = tests[id]
  if (existing?.running) return
  const state: PluginTestState = existing || (tests[id] = {
    mode, running: false, finished: false, ok: false, checks: [], errors: [], reply: '', error: ''
  })
  state.mode = mode
  state.running = true
  state.finished = false
  state.ok = false
  state.checks = []
  state.errors = []
  state.reply = ''
  state.error = ''
  try {
    const result = await window.electronAPI.plugins.test(id, mode)
    state.ok = Boolean(result?.ok)
    state.checks = Array.isArray(result?.checks)
      ? result.checks.map(check => ({ name: check.name, ok: Boolean(check.ok), message: check.message || '' }))
      : []
    state.errors = Array.isArray(result?.errors) ? [...result.errors] : []
    state.reply = typeof result?.reply === 'string' ? result.reply : ''
    state.finished = true
  } catch (error) {
    state.error = errorMessage(error)
  } finally {
    state.running = false
  }
}

async function toggleEnabled (plugin: PluginSummary) {
  if (toggling.value || !window.electronAPI?.plugins) return
  clearFeedback()
  toggling.value = plugin.id
  try {
    const result = await window.electronAPI.plugins.setEnabled(plugin.id, !plugin.enabled)
    if (result?.plugin) updatePlugin(result.plugin)
    else updatePlugin({ ...plugin, enabled: !plugin.enabled })
  } catch (error) {
    errors.value = [t('settings.plugins.toggleError', { error: errorMessage(error) })]
  } finally {
    toggling.value = ''
    if (refreshPending) void loadPlugins()
  }
}

async function reveal (id: string) {
  if (!window.electronAPI?.plugins) return
  clearFeedback()
  try {
    await window.electronAPI.plugins.reveal(id)
  } catch (error) {
    errors.value = [t('settings.plugins.revealError', { error: errorMessage(error) })]
  }
}

async function removePlugin () {
  const plugin = pendingRemoval.value
  if (!plugin || deleting.value || !window.electronAPI?.plugins) return
  pendingRemoval.value = undefined
  deleting.value = true
  clearFeedback()
  try {
    await window.electronAPI.plugins.delete(plugin.id)
    status.value = t('settings.plugins.deleteSuccess', { name: plugin.name })
    if (detailId.value === plugin.id) closeDetail()
    delete tests[plugin.id]
    await loadPlugins()
  } catch (error) {
    errors.value = [t('settings.plugins.deleteError', { error: errorMessage(error) })]
  } finally {
    deleting.value = false
    if (refreshPending) void loadPlugins()
  }
}

function formatLogTime (ts: number) {
  const date = new Date(ts)
  if (!Number.isFinite(date.getTime())) return ''
  return date.toLocaleString(locale.value)
}

onMounted(() => {
  void loadPlugins()
  unsubscribe = window.electronAPI?.plugins?.onChanged?.(onPluginsChanged)
})
onBeforeUnmount(() => unsubscribe?.())
</script>

<template>
  <section class="plugin-panel">
    <div class="plugin-content">
      <header class="heading">
        <div>
          <h2>{{ t('settings.plugins.title') }}</h2>
          <p>{{ t('settings.plugins.description') }}</p>
        </div>
        <div v-if="plugins.length || loadError" class="actions">
          <UiButton size="sm" @click="authorCreate">
            <UiIcon name="wand" />
            {{ t('settings.plugins.authorCreate') }}
          </UiButton>
        </div>
      </header>

      <div v-if="status || errors.length" class="feedback" role="status">
        <div class="min-w-0 flex-1">
          <div v-if="status" class="success"><UiIcon name="success" />{{ status }}</div>
          <ul v-if="errors.length" class="errors" role="alert">
            <li v-for="(error, index) in errors" :key="index"><UiIcon name="alert" />{{ error }}</li>
          </ul>
        </div>
        <UiButton variant="ghost" size="icon-xs" :aria-label="t('common.close')" @click="clearFeedback"><UiIcon name="x" /></UiButton>
      </div>

      <div class="toolbar">
        <h3>{{ t('settings.plugins.installed', { count: plugins.length }) }}</h3>
        <UiInput v-if="plugins.length || search" v-model="search" variant="search" class="plugin-search"
          :placeholder="t('settings.plugins.searchPlaceholder')" :aria-label="t('settings.plugins.searchPlaceholder')">
          <template #trailing>
            <UiButton v-if="search" variant="ghost" size="icon-xs" :aria-label="t('common.clear')" @click="search = ''">
              <UiIcon name="x" />
            </UiButton>
          </template>
        </UiInput>
      </div>

      <div v-if="loadError" class="load-error" role="alert">
        {{ t('settings.plugins.loadError', { error: loadError }) }}
        <UiButton size="xs" variant="secondary" :disabled="loading" @click="loadPlugins">{{ t('common.retry') }}</UiButton>
      </div>
      <div v-if="loading && !plugins.length" class="empty">{{ t('settings.plugins.loading') }}</div>
      <div v-else-if="!plugins.length && !loadError" class="empty">
        <UiIcon name="package" />
        <h3>{{ t('settings.plugins.emptyTitle') }}</h3>
        <p>{{ t('settings.plugins.emptyHint') }}</p>
        <UiButton size="sm" class="empty-action" @click="authorCreate">
          <UiIcon name="wand" />
          {{ t('settings.plugins.authorCreate') }}
        </UiButton>
      </div>
      <div v-else-if="plugins.length && !filteredPlugins.length" class="empty">
        <UiIcon name="search" />
        <h3>{{ t('settings.plugins.noResults') }}</h3>
        <UiButton variant="link" size="sm" @click="search = ''">{{ t('common.clear') }}</UiButton>
      </div>

      <div v-else class="library">
        <article v-for="card in cards" :key="card.plugin.id">
          <div class="plugin-row">
            <span class="mark"><UiIcon name="package" /></span>
            <div class="summary-text">
              <div class="title-line">
                <strong>{{ card.plugin.name }}</strong>
                <span class="badge">{{ t('settings.plugins.version') }} {{ card.plugin.version }}</span>
                <span class="badge kind" :title="t('settings.plugins.kind')">{{ kindLabel(card.plugin.kind) }}</span>
                <span class="badge status" :class="card.plugin.enabled ? 'is-enabled' : 'is-disabled'">
                  {{ card.plugin.enabled ? t('settings.plugins.enabled') : t('settings.plugins.disabled') }}
                </span>
              </div>
              <span v-if="card.plugin.description" class="description">{{ card.plugin.description }}</span>
              <span v-if="card.plugin.capabilities?.length" class="meta capabilities">
                <span class="meta-label">{{ t('settings.plugins.capabilities') }}</span>
                <span v-for="capability in card.plugin.capabilities" :key="capability" class="capability">{{ capability }}</span>
              </span>
              <span v-if="card.plugin.error" class="plugin-error" role="alert">
                <UiIcon name="alert" />{{ t('settings.plugins.statusError', { error: card.plugin.error }) }}
              </span>
            </div>
          </div>

          <div class="plugin-actions">
            <UiButton variant="secondary" size="xs" :disabled="card.toggling"
              :title="card.plugin.enabled ? t('settings.plugins.disable') : t('settings.plugins.enable')"
              @click="toggleEnabled(card.plugin)">
              <UiIcon :name="card.plugin.enabled ? 'x' : 'check'" />
              {{ card.plugin.enabled ? t('settings.plugins.disable') : t('settings.plugins.enable') }}
            </UiButton>
            <UiButton size="xs" @click="authorUpdate(card.plugin)">
              <UiIcon name="wand" />
              {{ t('settings.plugins.authorUpdate') }}
            </UiButton>
            <UiButton variant="ghost" size="xs" :aria-expanded="card.sourceOpen" @click="toggleSource(card.plugin.id)">
              <UiIcon name="code" />
              {{ card.sourceOpen ? t('settings.plugins.hideSource') : t('settings.plugins.source') }}
            </UiButton>
            <UiButton variant="ghost" size="xs" :aria-expanded="card.configOpen" @click="toggleConfig(card.plugin.id)">
              <UiIcon name="settings" />
              {{ card.configOpen ? t('settings.plugins.hideConfig') : t('settings.plugins.config') }}
            </UiButton>
            <div class="test-actions" role="group" :aria-label="t('settings.plugins.test')">
              <UiButton variant="ghost" size="xs" :disabled="card.test?.running" @click="runTest(card.plugin.id, 'offline')">
                <UiIcon name="play" />{{ t('settings.plugins.testOffline') }}
              </UiButton>
              <UiButton variant="ghost" size="xs" :disabled="card.test?.running" @click="runTest(card.plugin.id, 'live')">
                <UiIcon name="zap" />{{ t('settings.plugins.testLive') }}
              </UiButton>
            </div>
            <UiButton variant="ghost" size="xs" :aria-expanded="card.logsOpen" @click="toggleLogs(card.plugin.id)">
              <UiIcon name="document" />
              {{ card.logsOpen ? t('settings.plugins.hideLogs') : t('settings.plugins.logs') }}
            </UiButton>
            <UiButton variant="ghost" size="xs" @click="reveal(card.plugin.id)">
              <UiIcon name="folder-open" />
              {{ t('settings.plugins.reveal') }}
            </UiButton>
            <UiButton variant="ghost" size="xs" class="delete" :disabled="deleting"
              :title="t('settings.plugins.deleteConfirmTitle')"
              :aria-label="t('settings.plugins.delete') + ' ' + card.plugin.name"
              @click="pendingRemoval = card.plugin">
              <UiIcon name="trash" />
              {{ t('settings.plugins.delete') }}
            </UiButton>
          </div>

          <div v-if="card.test" class="panel test-panel" role="status">
            <p v-if="card.test.running" class="panel-note">
              <UiIcon name="hourglass" />{{ t('settings.plugins.testing') }}
            </p>
            <p v-else-if="card.test.error" class="field-error" role="alert">
              {{ t('settings.plugins.testError', { error: card.test.error }) }}
            </p>
            <template v-else-if="card.test.finished">
              <p class="test-status" :class="card.test.ok ? 'success' : 'field-error'">
                <UiIcon :name="card.test.ok ? 'success' : 'alert'" />
                {{ card.test.ok ? t('settings.plugins.testPassed') : t('settings.plugins.testFailed') }}
              </p>
              <ul v-if="card.test.checks.length" class="checks">
                <li v-for="check in card.test.checks" :key="check.name">
                  <UiIcon :name="check.ok ? 'success' : 'alert'" />
                  <code>{{ check.name }}</code>
                  <span v-if="check.message">{{ check.message }}</span>
                </li>
              </ul>
              <p v-if="card.test.reply" class="test-reply">{{ card.test.reply }}</p>
              <ul v-if="card.test.errors.length" class="errors" role="alert">
                <li v-for="(error, index) in card.test.errors" :key="index"><UiIcon name="alert" />{{ error }}</li>
              </ul>
            </template>
          </div>

          <div v-if="card.sourceOpen" class="panel source-panel">
            <p v-if="detailLoading && !detail" class="panel-note">{{ t('settings.plugins.loading') }}</p>
            <p v-else-if="detailError" class="field-error" role="alert">
              {{ t('settings.plugins.sourceLoadError', { error: detailError }) }}
            </p>
            <template v-else-if="detail">
              <p v-if="!sourceFiles.length" class="panel-note">{{ t('settings.plugins.sourceEmpty') }}</p>
              <template v-else>
                <div class="file-list">
                  <UiButton v-for="file in sourceFiles" :key="file.path" size="xs"
                    :variant="selectedSourceFile?.path === file.path ? 'secondary' : 'ghost'"
                    @click="selectedSourcePath = file.path">
                    {{ file.path }}
                  </UiButton>
                </div>
                <pre class="source-view">{{ selectedSourceFile?.content }}</pre>
              </template>
            </template>
          </div>

          <div v-if="card.configOpen" class="panel config-panel">
            <p v-if="detailLoading && !detail" class="panel-note">{{ t('settings.plugins.loading') }}</p>
            <p v-else-if="detailError" class="field-error" role="alert">
              {{ t('settings.plugins.sourceLoadError', { error: detailError }) }}
            </p>
            <template v-else-if="detail">
              <p v-if="!configFields.length" class="panel-note">{{ t('settings.plugins.noConfig') }}</p>
              <form v-else class="config-form" @submit.prevent="saveConfig(card.plugin.id)">
                <label v-for="field in configFields" :key="field.key" class="config-field">
                  <span class="field-label">
                    {{ field.title }}<span v-if="field.required" class="required" aria-hidden="true">*</span>
                  </span>
                  <span v-if="field.description" class="field-hint">{{ field.description }}</span>
                  <UiNativeSelect v-if="field.isEnum" as-child>
                    <select v-model="configDraft[field.key]" class="config-input" :aria-label="field.title"
                      :disabled="configSaving === card.plugin.id">
                      <option v-for="option in field.enumOptions" :key="String(option)" :value="String(option)">{{ option }}</option>
                    </select>
                  </UiNativeSelect>
                  <UiCheckbox v-else-if="field.type === 'boolean'" as-child>
                    <input v-model="configDraft[field.key]" type="checkbox" class="config-checkbox"
                      :disabled="configSaving === card.plugin.id">
                  </UiCheckbox>
                  <UiInput v-else-if="field.type === 'number' || field.type === 'integer'" as-child>
                    <input v-model="configDraft[field.key]" type="number" class="config-input"
                      :min="field.minimum" :max="field.maximum" :step="field.type === 'integer' ? 1 : 'any'"
                      :disabled="configSaving === card.plugin.id">
                  </UiInput>
                  <UiInput v-else as-child>
                    <input v-model="configDraft[field.key]" type="text" class="config-input"
                      :disabled="configSaving === card.plugin.id">
                  </UiInput>
                  <span v-if="configErrors[field.key]" class="field-error" role="alert">{{ configErrors[field.key] }}</span>
                </label>
                <div class="config-actions">
                  <UiButton type="submit" size="sm" :disabled="configSaving === card.plugin.id">
                    {{ configSaving === card.plugin.id ? t('common.saving') : t('settings.plugins.configSave') }}
                  </UiButton>
                  <span v-if="configSavedId === card.plugin.id" class="success" role="status">
                    <UiIcon name="success" />{{ t('settings.plugins.configSaved') }}
                  </span>
                  <span v-if="configError" class="field-error" role="alert">
                    {{ t('settings.plugins.configSaveError', { error: configError }) }}
                  </span>
                </div>
              </form>
            </template>
          </div>

          <div v-if="card.logsOpen" class="panel logs-panel">
            <p v-if="logsLoading" class="panel-note">{{ t('settings.plugins.loading') }}</p>
            <p v-else-if="logsError" class="field-error" role="alert">
              {{ t('settings.plugins.logsLoadError', { error: logsError }) }}
            </p>
            <p v-else-if="!logs.length" class="panel-note">{{ t('settings.plugins.logsEmpty') }}</p>
            <ul v-else class="log-list">
              <li v-for="(entry, index) in logs" :key="index" :class="'log-' + entry.level">
                <span class="log-time">{{ formatLogTime(entry.ts) }}</span>
                <span class="log-level">{{ entry.level }}</span>
                <span class="log-message">{{ entry.message }}</span>
              </li>
            </ul>
          </div>
        </article>
      </div>
    </div>
    <ConfirmDialog :visible="!!pendingRemoval"
      :message="t('settings.plugins.deleteConfirmMessage', { name: pendingRemoval?.name || '' })"
      @cancel="pendingRemoval = undefined" @confirm="removePlugin" />
  </section>
</template>

<style scoped>
@reference '../../../tailwind.css';

.plugin-panel { @apply h-full overflow-auto text-left text-ui-body text-ui-ink; }
.plugin-content { @apply mx-auto max-w-[880px] p-6; overflow-wrap: anywhere; }
.heading, .toolbar, .plugin-row, .title-line, .config-actions, .file-list { @apply flex; }
.heading, .toolbar, .plugin-row { @apply items-center justify-between gap-3; }
.heading { @apply flex-wrap; }
h2 { @apply text-ui-title font-semibold text-(--app-text-strong); }
h3 { @apply text-ui-section font-semibold; }
p, .summary-text, .toolbar span, .feedback, .panel-note { @apply text-ui-caption text-ui-muted; }
h2 + p, h3 + p { @apply mt-1; }
.actions { @apply flex flex-wrap gap-2; }
.feedback, .load-error { @apply mt-3 rounded-[var(--ui-radius-control)] bg-ui-surface py-2 pr-2 pl-4; }
.feedback { @apply flex items-start gap-2; }
.feedback > .min-w-0 { @apply min-w-0 flex-1; }
.success, .errors li, .checks li { @apply flex min-h-7 items-center gap-2; }
.success svg { color: var(--app-success); }
.errors { @apply max-h-28 list-none overflow-auto; }
.errors svg, .field-error, .plugin-error, .delete:hover { color: var(--app-danger); }
.toolbar { @apply mt-6 mb-3 min-h-9 gap-2; }
.toolbar h3 { @apply mr-auto shrink-0; }
.plugin-search { @apply w-[260px]; }
.empty, .library { @apply rounded-[var(--ui-radius-card)] bg-ui-surface; }
.empty { @apply px-6 py-12 text-center; }
.empty > svg { @apply mb-3 size-8 text-ui-accent; }
.empty-action { @apply mt-4; }
article + article { border-top: 1px solid var(--ui-stroke); }
.plugin-row { @apply items-start p-4 pb-2; }
.mark { @apply grid size-9 shrink-0 place-items-center rounded-[var(--ui-radius-sm)] bg-(--app-accent-soft) text-ui-accent; }
.mark :deep(svg) { @apply size-5; }
.summary-text { @apply flex min-w-0 flex-1 flex-col gap-1; }
.summary-text strong { @apply text-ui-body font-semibold text-ui-ink; }
.title-line { @apply flex-wrap items-center gap-2; }
.badge { @apply inline-flex items-center rounded-[var(--ui-radius-sm)] bg-ui-field px-1.5 py-0.5 text-ui-caption text-ui-muted tabular-nums; }
.badge.is-enabled { color: var(--app-success); }
.badge.is-disabled { @apply opacity-70; }
.meta { @apply flex flex-wrap items-center gap-1 text-ui-caption text-ui-muted; }
.meta-label { @apply mr-1; }
.capability { @apply rounded-[var(--ui-radius-sm)] bg-ui-field px-1.5 py-0.5; }
.plugin-error { @apply flex items-start gap-1 text-ui-caption; }
.plugin-error svg { @apply mt-0.5 size-3 shrink-0; }
.plugin-actions { @apply flex flex-wrap items-center gap-1 px-4 pb-3 pl-[64px]; }
.test-actions { @apply flex items-center gap-1; }
.panel { @apply mx-4 mb-4 rounded-[var(--ui-radius-control)] bg-ui-field p-3; }
.panel-note { @apply flex items-center gap-2 py-1; }
.source-panel .file-list { @apply mb-2 flex-wrap gap-1; }
.source-view { @apply max-h-[360px] overflow-auto rounded-[var(--ui-radius-sm)] bg-ui-surface p-3 text-ui-caption text-ui-ink; font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace; white-space: pre; }
.config-form { @apply flex flex-col gap-3; }
.config-field { @apply flex flex-col gap-1; }
.field-label { @apply text-ui-caption font-medium text-ui-ink; }
.required { @apply ml-0.5; color: var(--app-danger); }
.field-hint { @apply text-ui-caption text-ui-muted; }
.config-input, .config-field :deep([data-native-select-trigger]) { @apply h-auto w-full max-w-[420px] rounded-[var(--ui-radius-control)] bg-ui-surface px-2 py-1.5 text-ui-body text-ui-ink; border: 1px solid var(--ui-stroke); }
.config-checkbox { @apply size-4 self-start; }
.field-error { @apply text-ui-caption; }
.config-actions { @apply flex-wrap items-center gap-3; }
.test-panel .test-status { @apply flex items-center gap-2; }
.checks { @apply mt-2 flex list-none flex-col gap-1 text-ui-caption text-ui-muted; }
.checks code { @apply text-ui-caption text-ui-ink; font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace; }
.test-reply { @apply mt-2 rounded-[var(--ui-radius-sm)] bg-ui-surface p-2 text-ui-caption text-ui-ink whitespace-pre-wrap; }
.log-list { @apply flex list-none flex-col gap-1 text-ui-caption; }
.log-list li { @apply flex items-start gap-2; }
.log-time { @apply shrink-0 text-ui-muted tabular-nums; }
.log-level { @apply w-10 shrink-0 uppercase text-ui-muted; }
.log-warn .log-level { color: var(--app-warning, var(--app-text-strong)); }
.log-error .log-level { color: var(--app-danger); }
.log-message { @apply min-w-0 flex-1 whitespace-pre-wrap break-words; }
@container settings-content (width < 540px) {
  .plugin-content { @apply p-4; }
  .plugin-actions { @apply pl-4; }
  .mark { display: none; }
}
</style>
