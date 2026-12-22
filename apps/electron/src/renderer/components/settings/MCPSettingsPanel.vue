<script setup lang="ts">
import { computed, nextTick, onMounted, onUnmounted, ref, watch } from 'vue'
import { useI18n } from 'vue-i18n'
import UiSwitch from '../ui/switch/Switch.vue'
import UiButton from '../ui/button/Button.vue'
import UiButtonGroup from '../ui/button-group/ButtonGroup.vue'
import UiInput from '../ui/input/Input.vue'
import UiIcon from '../ui/icon/UiIcon.vue'
import UiNativeSelect from '../ui/native-select/NativeSelect.vue'
import UiTextarea from '../ui/textarea/Textarea.vue'
import MCPServerCatalog from './MCPServerCatalog.vue'
import { buildDraft, materializeDraft, validateDraft, type MCPServerDraft } from './mcp-server-draft'

const props = defineProps<{ initialServerId?: string | null }>()
const emit = defineEmits<{ 'open-skill': [id: string] }>()
const { t, locale } = useI18n()
const root = ref<HTMLElement>()
const form = ref<HTMLFormElement>()
const servers = ref<MCPServerConfig[]>([])
const state = ref<MCPStateSnapshot>({ servers: [], updatedAt: '' })
const selectedServerId = ref('')
const search = ref('')
const filter = ref<'all' | 'connected' | 'attention' | 'disabled'>('all')
const loading = ref(false)
const loadError = ref('')
const draft = ref<MCPServerDraft | null>(null)
const editing = computed(() => !!draft.value)
const saving = ref(false)
const refreshing = ref(false)
const lookingUp = ref(false)
const busy = computed(() => loading.value || saving.value || refreshing.value || lookingUp.value)
const statusMessage = ref('')
const statusError = ref(false)
const submitted = ref(false)
const invalid = computed(() => submitted.value && draft.value ? validateDraft(draft.value) : undefined)
const validationMessage = computed(() => invalid.value
  ? t('settings.mcp.' + invalid.value.key, { line: invalid.value.line }) : '')
let originalDraft = ''
let cleanupMcpState: (() => void) | undefined
let statusTimer: number | undefined
let disposed = false

const stateMap = computed(() => new Map(state.value.servers.map(item => [item.id, item])))
const selectedConfig = computed(() => servers.value.find(server => server.id === selectedServerId.value) ?? null)
const selectedSnapshot = computed(() => stateMap.value.get(selectedServerId.value))
const selectedIsLive = computed(() => !!selectedConfig.value?.enabled && (selectedSnapshot.value?.status === 'connected' || selectedSnapshot.value?.status === 'connecting'))

function endpoint (config: MCPServerConfig) {
  // Credentials, query parameters and command arguments belong in the editor only.
  if (config.transport === 'stdio') return config.command
  try { return new URL(config.url).origin } catch { return '' }
}

const serverCards = computed(() => servers.value.map(config => {
  const snapshot = config.enabled ? stateMap.value.get(config.id) : undefined
  const status: MCPServerSnapshot['status'] | 'disabled' = config.enabled ? snapshot?.status ?? 'disconnected' : 'disabled'
  return {
    config, snapshot, status, target: endpoint(config),
    attention: status === 'error' || status === 'disconnected' || !!snapshot?.skillsError
  } as const
}))

const filterOptions = computed(() => [
  { id: 'all', label: 'all', count: serverCards.value.length },
  { id: 'connected', label: 'statusConnected', count: serverCards.value.filter(item => item.status === 'connected').length },
  { id: 'attention', label: 'attention', count: serverCards.value.filter(item => item.attention).length },
  { id: 'disabled', label: 'disabled', count: serverCards.value.filter(item => item.status === 'disabled').length }
] as const)

const filteredServers = computed(() => {
  const query = search.value.trim().toLowerCase()
  return serverCards.value.filter(({ config, status, target, snapshot, attention }) => {
    if (filter.value === 'attention' ? !attention : filter.value !== 'all' && filter.value !== status) return false
    if (!query || [config.id, config.name, config.transport, target].some(value => value.toLowerCase().includes(query))) return true
    return snapshot?.status === 'connected' && (
      snapshot.skills?.some(skill => skill.name.toLowerCase().includes(query) || skill.uri.toLowerCase().includes(query)) ||
      snapshot.tools.some(tool => tool.name.toLowerCase().includes(query) || tool.localName.toLowerCase().includes(query))
    )
  })
})

function clearFilters () {
  search.value = ''
  filter.value = 'all'
}

function statusLabel (status: MCPServerSnapshot['status'] | 'disabled') {
  return t('settings.mcp.' + ({
    connected: 'statusConnected', connecting: 'statusConnecting', error: 'statusError',
    disconnected: 'statusDisconnected', disabled: 'disabled'
  })[status])
}

function formatTimestamp (value?: string | null) {
  if (!value || !Number.isFinite(Date.parse(value))) return t('settings.mcp.neverRefreshed')
  const time = new Date(value).toLocaleString(locale.value, { dateStyle: 'short', timeStyle: 'short' })
  return t('settings.mcp.lastRefresh', { time })
}

function clearStatus () {
  if (statusTimer != null) window.clearTimeout(statusTimer)
  statusMessage.value = ''
  statusError.value = false
}

function setStatus (message: string, error = false) {
  if (disposed) return
  clearStatus()
  statusMessage.value = message
  statusError.value = error
  if (!error) statusTimer = window.setTimeout(clearStatus, 3000)
}

function errorMessage (error: unknown) {
  return error instanceof Error ? error.message : String(error || t('common.unknown'))
}

function sortedServers (items: MCPServerConfig[]) {
  return [...items].sort((left, right) => left.name.localeCompare(right.name, locale.value))
}

function mergeServerSnapshot (snapshot: MCPServerSnapshot) {
  state.value = {
    updatedAt: new Date().toISOString(),
    servers: state.value.servers.filter(server => server.id !== snapshot.id).concat(snapshot)
  }
}

// A newer discovery notification can arrive while the IPC reply is in flight.
async function readState () {
  const previous = state.value
  if (!window.electronAPI) return
  const next = await window.electronAPI.getMcpState()
  if (state.value === previous) state.value = next
}

async function loadData () {
  if (!window.electronAPI?.getMcpServers || loading.value) return
  loading.value = true
  loadError.value = ''
  clearStatus()
  try {
    servers.value = sortedServers(await window.electronAPI.getMcpServers())
    const desiredId = props.initialServerId || selectedServerId.value
    selectedServerId.value = servers.value.find(item => item.id === desiredId)?.id || servers.value[0]?.id || ''
    try {
      await readState()
    } catch (error) {
      // The saved configurations are still editable if discovery is offline.
      setStatus(t('settings.mcp.refreshFailed', { message: errorMessage(error) }), true)
    }
  } catch (error) {
    // Never offer to overwrite a list that failed to load.
    loadError.value = t('settings.mcp.loadFailed', { message: errorMessage(error) })
  } finally {
    loading.value = false
    if (props.initialServerId) revealSelection()
  }
}

function revealSelection () {
  void nextTick(() => root.value?.querySelector('.server.open')?.scrollIntoView({ block: 'nearest' }))
}

function selectServer (id: string) {
  if (editing.value || busy.value) return
  clearStatus()
  selectedServerId.value = selectedServerId.value === id ? '' : id
}

watch(() => props.initialServerId, id => {
  if (!id || editing.value || !servers.value.some(item => item.id === id)) return
  clearFilters()
  selectedServerId.value = id
  revealSelection()
})

onMounted(() => {
  cleanupMcpState = window.electronAPI?.onMcpStateChanged?.(next => { state.value = next })
  void loadData()
})

onUnmounted(() => {
  disposed = true
  cleanupMcpState?.()
  clearStatus()
})

function openEditor (server?: MCPServerConfig) {
  if (busy.value || loadError.value || editing.value) return
  clearStatus()
  submitted.value = false
  draft.value = buildDraft(server)
  originalDraft = JSON.stringify(draft.value)
  void nextTick(() => form.value?.querySelector('input')?.focus())
}

function startAdd () { openEditor() }
function startEdit () { if (selectedConfig.value) openEditor(selectedConfig.value) }

function cancelEdit () {
  if (saving.value) return
  draft.value = null
  originalDraft = ''
  clearStatus()
  revealSelection()
}

function canLeave () {
  if (!draft.value) return true
  return !saving.value && (originalDraft === JSON.stringify(draft.value) || window.confirm(t('settings.agentWorkspace.discardChanges')))
}
defineExpose({ canLeave })

async function persistServers (next: MCPServerConfig[], message: string) {
  if (busy.value || loadError.value || !window.electronAPI?.saveMcpServers) return false
  saving.value = true
  clearStatus()
  let saved = false
  try {
    const result = await window.electronAPI.saveMcpServers(JSON.parse(JSON.stringify(next)))
    if (!result.success) throw new Error(t('common.unknown'))
    // Every save writes the whole list. Keep failed changes out of later saves.
    servers.value = next
    saved = true
    await readState()
    setStatus(message)
  } catch (error) {
    setStatus(t(saved ? 'settings.mcp.refreshFailed' : 'settings.mcp.saveFailed', {
      message: errorMessage(error)
    }), true)
  } finally {
    saving.value = false
  }
  return saved
}

async function toggleSelectedEnabled (server: MCPServerConfig | null = selectedConfig.value) {
  if (!server || busy.value || editing.value) return
  const enabled = !server.enabled
  const next = servers.value.map(item => item.id === server.id ? { ...item, enabled } : item)
  await persistServers(next, t(enabled ? 'settings.mcp.enabledOne' : 'settings.mcp.disabledOne', { name: server.name }))
}

async function saveDraft () {
  if (!draft.value || busy.value) return
  submitted.value = true
  if (invalid.value) {
    clearStatus()
    await nextTick()
    form.value?.querySelector<HTMLElement>('[aria-invalid="true"]')?.focus()
    return
  }
  const current = servers.value.find(item => item.id === draft.value?.id)
  const server = materializeDraft(draft.value, current)
  const next = sortedServers(servers.value.filter(item => item.id !== server.id).concat(server))
  if (!await persistServers(next, t('settings.mcp.saved'))) return
  clearFilters()
  selectedServerId.value = server.id
  draft.value = null
  originalDraft = ''
  revealSelection()
}

async function deleteSelected () {
  const server = selectedConfig.value
  if (!server || busy.value || !window.confirm(t('settings.mcp.deleteConfirm', { name: server.name }))) return
  const next = servers.value.filter(item => item.id !== server.id)
  if (await persistServers(next, t('settings.mcp.deleted'))) selectedServerId.value = filteredServers.value[0]?.config.id || ''
}

async function refreshSelected (all = false) {
  const server = all ? null : selectedConfig.value
  if (!window.electronAPI?.refreshMcpServer || busy.value || (!all && !server?.enabled)) return
  const connecting = !all && !selectedIsLive.value
  refreshing.value = true
  clearStatus()
  try {
    const result = await window.electronAPI.refreshMcpServer(server?.id)
    if ('servers' in result) state.value = result
    else mergeServerSnapshot(result)
    if (server) {
      const snapshot = stateMap.value.get(server.id)
      if (snapshot?.status === 'error' || snapshot?.status === 'disconnected' || !snapshot) {
        throw new Error(snapshot?.error || statusLabel(snapshot?.status ?? 'disconnected'))
      }
      if (snapshot.status === 'connected') {
        setStatus(t(connecting ? 'settings.mcp.connected' : 'settings.mcp.refreshedOne', { name: server.name }))
      }
    } else {
      const failed = serverCards.value.filter(item => item.attention).length
      setStatus(failed ? t('settings.mcp.refreshIssues', { count: failed }) : t('settings.mcp.refreshedAll'), !!failed)
    }
  } catch (error) {
    setStatus(t(connecting ? 'settings.mcp.connectFailed' : 'settings.mcp.refreshFailed', { message: errorMessage(error) }), true)
  } finally {
    refreshing.value = false
  }
}

async function connectSelected () { await refreshSelected() }

async function disconnectSelected () {
  if (!window.electronAPI?.disconnectMcpServer || !selectedConfig.value || busy.value) return
  refreshing.value = true
  clearStatus()
  try {
    const snapshot = await window.electronAPI.disconnectMcpServer(selectedConfig.value.id)
    mergeServerSnapshot(snapshot)
    setStatus(t('settings.mcp.disconnected', { name: snapshot.name }))
  } catch (error) {
    setStatus(t('settings.mcp.disconnectFailed', { message: errorMessage(error) }), true)
  } finally {
    refreshing.value = false
  }
}

async function lookupSkill (uri: string) {
  const server = selectedSnapshot.value
  if (!window.electronAPI?.lookupMcpSkill || !selectedConfig.value?.enabled || !server?.capabilities.skills || server.status !== 'connected' || busy.value) {
    throw new Error(t('settings.mcp.skillsUnsupported'))
  }
  lookingUp.value = true
  clearStatus()
  try {
    const result = await window.electronAPI.lookupMcpSkill(server.id, uri)
    if (result.id !== server.id || selectedServerId.value !== server.id || result.status !== 'connected' || selectedSnapshot.value?.status !== 'connected' ||
      !result.skills?.some(skill => skill.uri === uri)) throw new Error(result.skillsError || t('settings.mcp.skillNotFound'))
    mergeServerSnapshot(result)
  } finally {
    lookingUp.value = false
  }
}
</script>

<template>
  <section class="mcp-root" ref="root">
    <div class="content">
      <header class="heading">
        <div>
          <h2>{{ t('settings.mcp.title') }}</h2>
          <p>{{ t('settings.mcp.description') }}</p>
        </div>
        <UiButton v-if="!editing && serverCards.length && !loadError" size="sm" :disabled="busy" @click="startAdd">
          <UiIcon name="plug" />{{ t('settings.mcp.add') }}
        </UiButton>
      </header>

      <div v-if="loadError" class="feedback error" role="alert">
        <UiIcon name="alert" /><span>{{ loadError }}</span>
        <UiButton variant="secondary" size="sm" @click="loadData">{{ t('common.retry') }}</UiButton>
      </div>
      <div v-else-if="loading" class="empty">{{ t('common.loading') }}</div>

      <form v-else-if="draft" ref="form" class="editor" novalidate @submit.prevent="saveDraft">
        <div class="editor-heading">
          <h3>{{ t(servers.some(s => s.id === draft?.id) ? 'settings.mcp.editTitle' : 'settings.mcp.addTitle') }}</h3>
          <label class="toggle">
            {{ t('settings.mcp.enableServer') }}
            <UiSwitch v-model="draft.enabled" :aria-label="t('settings.mcp.enableServer')" :disabled="saving" />
          </label>
        </div>
        <div class="fields" :inert="saving">
          <label>
            {{ t('settings.mcp.name') }}
            <UiInput v-model="draft.name" :placeholder="t('settings.mcp.namePlaceholder')" :aria-invalid="invalid?.field === 'name'" />
            <span v-if="invalid?.field === 'name'" role="alert" class="error-label">{{ validationMessage }}</span>
          </label>
          <label>
            {{ t('settings.mcp.transport') }}
            <UiNativeSelect as-child>
              <select v-model="draft.transport">
                <option value="stdio">{{ t('settings.mcp.stdio') }}</option>
                <option value="streamable-http">Streamable HTTP</option>
                <option value="sse">SSE</option>
              </select>
            </UiNativeSelect>
          </label>
          <template v-if="draft.transport === 'stdio'">
            <label>
              {{ t('settings.mcp.command') }}
              <UiInput v-model="draft.command" :placeholder="t('settings.mcp.commandPlaceholder')"
                :aria-invalid="invalid?.field === 'command'" spellcheck="false" />
              <span v-if="invalid?.field === 'command'" role="alert" class="error-label">{{ validationMessage }}</span>
            </label>
            <label>
              {{ t('settings.mcp.cwd') }}
              <UiInput v-model="draft.cwd" :placeholder="t('settings.mcp.cwdPlaceholder')" spellcheck="false" />
            </label>
            <label>
              {{ t('settings.mcp.args') }}
              <UiTextarea v-model="draft.argsText" :placeholder="t('settings.mcp.argsPlaceholder')" rows="4" spellcheck="false" />
            </label>
            <label>
              {{ t('settings.mcp.env') }}
              <UiTextarea v-model="draft.envText" :placeholder="t('settings.mcp.envPlaceholder')" rows="4" spellcheck="false"
                :aria-invalid="invalid?.field === 'envText'" />
              <span v-if="invalid?.field === 'envText'" role="alert" class="error-label">{{ validationMessage }}</span>
            </label>
          </template>
          <template v-else>
            <label class="full">
              {{ t('settings.mcp.url') }}
              <UiInput type="url" v-model="draft.url" :placeholder="t('settings.mcp.urlPlaceholder')"
                :aria-invalid="invalid?.field === 'url'" spellcheck="false" />
              <span v-if="invalid?.field === 'url'" role="alert" class="error-label">{{ validationMessage }}</span>
            </label>
            <label class="full">
              {{ t('settings.mcp.headers') }}
              <UiTextarea v-model="draft.headersText" :placeholder="t('settings.mcp.headersPlaceholder')" rows="4" spellcheck="false"
                :aria-invalid="invalid?.field === 'headersText'" />
              <span v-if="invalid?.field === 'headersText'" role="alert" class="error-label">{{ validationMessage }}</span>
            </label>
          </template>
          <label>
            {{ t('settings.mcp.timeoutMs') }}
            <UiInput as-child>
              <input v-model.number="draft.timeoutMs" type="number" min="1000" max="300000" :aria-invalid="invalid?.field === 'timeoutMs'" />
            </UiInput>
            <span v-if="invalid?.field === 'timeoutMs'" role="alert" class="error-label">{{ validationMessage }}</span>
          </label>
        </div>
        <p v-if="!invalid && statusMessage" class="form-error" role="alert">
          <UiIcon name="alert" />
          {{ statusMessage }}
        </p>
        <div class="editor-actions">
          <UiButton type="button" variant="ghost" size="sm" :disabled="saving" @click="cancelEdit">{{ t('common.cancel') }}</UiButton>
          <UiButton type="submit" size="sm" :disabled="saving">
            {{ t(saving ? 'common.saving' : draft.enabled ? 'settings.mcp.saveAndConnect' : 'common.save') }}
          </UiButton>
        </div>
      </form>

      <template v-else>
        <div v-if="statusMessage" class="feedback" :class="{ error: statusError }" :role="statusError ? 'alert' : 'status'">
          <UiIcon :name="statusError ? 'alert' : 'success'" /><span>{{ statusMessage }}</span>
          <UiButton variant="ghost" size="icon-xs" :aria-label="t('common.close')" @click="clearStatus"><UiIcon name="x" /></UiButton>
        </div>
        <div v-if="serverCards.length" class="toolbar">
          <UiButtonGroup variant="segmented" class="filters" :aria-label="t('settings.mcp.filter')">
            <UiButton v-for="option in filterOptions" :key="option.id" variant="ghost" size="sm"
              :aria-pressed="filter === option.id" @click="filter = option.id">
              {{ t('settings.mcp.' + option.label) }}<span>{{ option.count }}</span>
            </UiButton>
          </UiButtonGroup>
          <div class="search-actions">
            <UiInput variant="search" v-model="search" class="search" :placeholder="t('settings.mcp.search')" :aria-label="t('settings.mcp.search')">
              <template #trailing>
                <UiButton v-if="search" variant="ghost" size="icon-xs" :aria-label="t('common.clear')" @click="search = ''">
                  <UiIcon name="x" />
                </UiButton>
              </template>
            </UiInput>
            <UiButton variant="ghost" size="icon-sm" :disabled="busy || !servers.some(s => s.enabled)"
              :aria-label="t('settings.mcp.refreshAll')" :title="t('settings.mcp.refreshAll')" @click="refreshSelected(true)">
              <UiIcon name="refresh" :class="{ 'motion-safe:animate-spin': refreshing }" />
            </UiButton>
          </div>
        </div>

        <div v-if="!serverCards.length" class="empty">
          <UiIcon name="plug" /><h3>{{ t('settings.mcp.emptyList') }}</h3>
          <p>{{ t('settings.mcp.setupHint') }}</p>
          <UiButton size="sm" variant="secondary" @click="startAdd">{{ t('settings.mcp.addTitle') }}</UiButton>
        </div>
        <div v-else-if="!filteredServers.length" class="empty">
          <UiIcon name="search" /><h3>{{ t('settings.mcp.noResults') }}</h3>
          <UiButton variant="link" size="sm" @click="clearFilters">{{ t('settings.mcp.reset') }}</UiButton>
        </div>

        <div v-else class="library">
          <article class="server" v-for="{ config, snapshot, status, target } in filteredServers" :key="config.id"
            :class="{ open: selectedServerId === config.id }">
            <div class="row">
              <UiButton variant="ghost" size="row" class="summary" :aria-expanded="selectedServerId === config.id"
                :aria-disabled="busy" @click="selectServer(config.id)">
                <span class="mark"><UiIcon :name="config.transport === 'stdio' ? 'code' : 'globe'" /></span>
                <span class="summary-text">
                  <span class="server-title">
                    <strong>{{ config.name }}</strong>
                    <span class="state" :class="status">{{ statusLabel(status) }}</span>
                    <UiIcon v-if="snapshot?.skillsError" class="warning" name="alert" :title="t('settings.mcp.skillsError')" />
                  </span>
                  <span class="meta">
                    <span>{{ config.transport }}</span>
                    <span v-if="target" class="target" :title="target">{{ target }}</span>
                    <span v-if="status === 'connected' && snapshot">
                      {{ t('settings.mcp.toolsCount', { count: snapshot.tools.length }) }}
                    </span>
                    <span v-if="status === 'connected' && snapshot?.skills?.length" class="skill-count">
                      {{ t('settings.mcp.skillsCount', { count: snapshot.skills.length }) }}
                    </span>
                  </span>
                </span>
                <UiIcon name="chevron-right" class="arrow" :class="{ 'rotate-90': selectedServerId === config.id }" />
              </UiButton>
              <UiSwitch :model-value="config.enabled" :disabled="busy"
                :aria-label="t(config.enabled ? 'settings.mcp.disableServer' : 'settings.mcp.enableServer') + ' ' + config.name"
                :title="t(config.enabled ? 'settings.mcp.disableServer' : 'settings.mcp.enableServer')"
                @update:model-value="toggleSelectedEnabled(config)" />
            </div>
            <div v-if="selectedServerId === config.id" class="details">
              <div class="detail-bar">
                <div class="meta">
                  <span v-if="config.enabled">{{ formatTimestamp(snapshot?.updatedAt) }}</span>
                  <span v-else>{{ t('settings.mcp.connectRequiresEnabled') }}</span>
                  <span>{{ t('settings.mcp.timeout') }} {{ config.timeoutMs }} ms</span>
                </div>
                <div class="actions">
                  <UiButton v-if="selectedIsLive" variant="ghost" size="icon-sm" :disabled="busy || status === 'connecting'"
                    :title="t('settings.mcp.refresh')" :aria-label="t('settings.mcp.refresh')" @click="refreshSelected()">
                    <UiIcon name="refresh" />
                  </UiButton>
                  <UiButton v-if="selectedIsLive" variant="secondary" size="sm" :disabled="busy" @click="disconnectSelected">
                    {{ t('settings.mcp.disconnect') }}
                  </UiButton>
                  <UiButton v-else-if="config.enabled" size="sm" :disabled="busy" @click="connectSelected">
                    {{ t(status === 'error' ? 'common.retry' : 'settings.mcp.connect') }}
                  </UiButton>
                  <UiButton variant="ghost" size="sm" :disabled="busy" @click="startEdit">
                    <UiIcon name="pencil" />{{ t('settings.mcp.edit') }}
                  </UiButton>
                  <UiButton variant="ghost" size="icon-sm" class="delete" :disabled="busy" @click="deleteSelected"
                    :title="t('common.delete')" :aria-label="t('common.delete') + ' ' + config.name"><UiIcon name="trash" /></UiButton>
                </div>
              </div>
              <div v-if="snapshot?.error" role="alert" class="issue">
                <UiIcon name="alert" /><span>{{ snapshot.error }}</span>
              </div>
              <MCPServerCatalog v-if="snapshot?.status === 'connected'" :snapshot="snapshot" :busy="busy"
                :lookup-skill="lookupSkill" :search="search" :focus-skills="config.id === props.initialServerId"
                @open-skill="emit('open-skill', $event)" />
            </div>
          </article>
        </div>
      </template>
    </div>
  </section>
</template>

<style scoped>
@reference '../../../tailwind.css';

.mcp-root { @apply h-full min-w-0 overflow-auto text-left text-ui-body text-ui-ink; }
.content { @apply mx-auto max-w-[1000px] p-6; overflow-wrap: anywhere; }
.heading, .toolbar, .editor-heading, .detail-bar { @apply flex flex-wrap items-center justify-between gap-3; }
h2 { @apply text-ui-title font-semibold text-(--app-text-strong); }
h3 { @apply text-ui-section font-semibold; }
p, .feedback, .issue, .summary-text, .meta, .toggle { @apply text-ui-caption text-ui-muted; }
h2 + p, h3 + p { @apply mt-1; }
.toolbar { @apply mt-6 mb-3 gap-2; }
.filters { @apply max-w-full flex-wrap; }
.filters span { @apply tabular-nums text-ui-caption; }
.search-actions, .actions, .editor-actions, .toggle, .server-title { @apply flex items-center gap-2; }
.search-actions { @apply min-w-0 flex-1 justify-end; flex-basis: 260px; }
.search-actions :deep(.search) { @apply min-w-0 flex-1 max-w-[280px]; }
.feedback, .issue, .form-error { @apply flex items-start gap-2 rounded-[var(--ui-radius-control)] py-2 pr-2 pl-4; }
.feedback { @apply mt-3 items-center bg-ui-surface; }
.feedback span { @apply min-w-0 flex-1 max-h-28 overflow-y-auto; }
.feedback > svg { color: var(--app-success); }
.feedback.error > svg, .issue > svg, .form-error, .error-label, .delete:hover { color: var(--app-danger); }
.issue, .form-error { @apply mt-3 bg-(--app-danger-soft) p-3; }
.issue > svg, .form-error > svg { @apply mt-0.5; }
.issue > span { @apply max-h-28 overflow-y-auto whitespace-pre-wrap select-text; }
.empty, .library, .editor { @apply rounded-[var(--ui-radius-card)] bg-ui-surface; }
.empty { @apply mt-5 px-6 py-12 text-center text-ui-muted; }
.empty > svg { @apply mb-3 size-8 text-ui-accent; }
.empty > button { @apply mt-3; }
.server { @apply scroll-my-4; }
.server + .server { border-top: 1px solid var(--ui-stroke); }
.row { @apply flex items-center gap-3 p-2 pr-5; }
.summary { @apply min-w-0 flex-1 gap-3 py-3; }
.summary[aria-disabled='true'] { @apply cursor-wait; }
.mark { @apply grid size-9 shrink-0 place-items-center rounded-[var(--ui-radius-sm)] bg-(--app-accent-soft) text-ui-accent; }
.mark :deep(svg) { @apply size-5; }
.summary-text { @apply flex min-w-0 flex-1 flex-col gap-1; }
.server-title { @apply flex-wrap gap-x-3 gap-y-1; }
.server-title strong { @apply text-ui-body font-semibold text-ui-ink; }
.state { @apply inline-flex shrink-0 items-center gap-1.5; }
.state::before { content: ''; @apply size-1.5 rounded-full bg-current; }
.state.connected { color: var(--app-success); }
.state.error { color: var(--app-danger); }
.state.connecting, .warning { color: var(--app-warning); }
.meta { @apply flex flex-wrap items-center gap-x-2 tabular-nums; }
.meta span + span::before { content: '·'; margin-right: 8px; color: var(--ui-muted); }
.target { @apply min-w-0 max-w-full truncate; }
.skill-count { @apply font-medium text-ui-accent; }
.arrow { @apply transition-transform motion-reduce:transition-none; }
.details { @apply px-5 pb-5 pl-[68px]; }
.detail-bar { @apply gap-2; }
.actions { @apply flex-wrap gap-1; }
.editor { @apply mt-6 p-5; }
.fields { @apply mt-5 grid grid-cols-2 gap-4; }
.fields label { @apply flex min-w-0 flex-col gap-2 text-ui-caption font-medium; }
.fields .full { @apply col-span-full; }
.editor-actions { @apply mt-5 flex-wrap justify-end; }
@container settings-content (width < 740px) {
  .search-actions { flex-basis: 100%; }
  .search-actions :deep(.search) { @apply max-w-full; }
  .details { @apply pl-5; }
}
@container settings-content (width < 540px) {
  .content, .editor { @apply p-4; }
  .fields { @apply grid-cols-1; }
  .row { @apply gap-1 pr-4; }
  .summary { @apply gap-2 px-2; }
  .details { @apply px-4; }
  .mark, .target { display: none; }
  .meta { @apply gap-x-3; }
  .meta span + span::before { display: none; }
  .heading > div { display: contents; }
  .heading p { @apply order-last mt-0 basis-full; }
}
</style>
