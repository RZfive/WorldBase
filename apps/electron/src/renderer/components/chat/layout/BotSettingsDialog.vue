<script setup lang="ts">
import { persistentSkillOptions, skillLabel } from '../../../../shared/skill-types'
import UiPageTeleport from '../../ui/PageTeleport.vue'
import { computed, inject, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import { openWorkspaceFileKey } from '../../workspace/workspace-file'
import type { BotProject } from '../panel/bot-workspace'
import { useI18n } from 'vue-i18n'
import { computerUsePermissions } from '../../../utils/computer-use-permissions'
import ComputerUsePermissionDialog from '../../ComputerUsePermissionDialog.vue'
import UiButton from '../../ui/button/Button.vue'
import UiCheckbox from '../../ui/checkbox/Checkbox.vue'
import UiDialogFrame from '../../ui/dialog/DialogFrame.vue'
import UiDialogSurface from '../../ui/dialog/DialogSurface.vue'
import UiIcon from '../../ui/icon/UiIcon.vue'
import UiInput from '../../ui/input/Input.vue'
import UiRadio from '../../ui/radio/Radio.vue'
import UiSwitch from '../../ui/switch/Switch.vue'
import NumberStepper from '../../ui/number-stepper/NumberStepper.vue'
import { normalizeSubagentOptions } from '../../../../shared/subagents.js'
import UiTextarea from '../../ui/textarea/Textarea.vue'
import LightAppPicker from '../../lightapps/LightAppPicker.vue'
import { useBotApplicationDisplay } from '../panel/bot-application-display'
import { normalizeBotApplicationActions, type BotApplicationAction } from '../../../../shared/bot-application-actions'
import ProviderModelDropdown from './ProviderModelDropdown.vue'
import ModelTuningBar from './ModelTuningBar.vue'
import BotAcceptanceChecksSection from './BotAcceptanceChecksSection.vue'
import BotTriggersSection from './BotTriggersSection.vue'
import UiNativeSelect from '../../ui/native-select/NativeSelect.vue'
import { botModelTuning, botSettings, type BotModelProvider, type BotSettings } from '../panel/bot-settings'
import { normalizeReasoningEffortLevel, normalizeTemperatureSetting } from '../../../../shared/reasoning-effort'
import { languageModels } from '../../../../shared/generation-models'
import type { BotWorkspaceInfo } from '../../../../shared/bot-workspace'
import type {
  BotAcceptanceCheck,
  BotCommandCheck,
  BotFileContainsCheck,
  BotFileExistsCheck,
  BotHttpCheck,
  BotJsonEqualsCheck
} from '../../../../shared/bot-acceptance-types'

const props = defineProps<{
  value: Partial<LongTermGoalDefinition>
  projects?: BotProject[]
  running?: boolean
  providers?: BotModelProvider[]
  activeProviderId?: string
  selectedModel?: string
  save: (changes: BotSettings) => Promise<void>
}>()
const emit = defineEmits<{ (event: 'close'): void }>()
const { t } = useI18n()

type ExtraFolderEntry = { path: string; mode: 'read' | 'read-write' }
type MemoryShareScopeEntry = 'agent' | 'project' | 'user'
interface ExtendedSettings {
  teamEnabled: boolean
  teamMaxParallel?: number
  localAgentWriteEnabled: boolean
  extraWorkspaceFolders: ExtraFolderEntry[]
  memoryShareScopes: MemoryShareScopeEntry[]
  acceptanceChecks: BotAcceptanceCheck[]
}
type BotSettingsDraft = ReturnType<typeof botSettings> & ExtendedSettings & {
  acceptanceValueTexts: Record<string, string>
}

const memoryScopes: MemoryShareScopeEntry[] = ['agent', 'project', 'user']

function normalizeExtraFolders (value: unknown): ExtraFolderEntry[] {
  if (!Array.isArray(value)) return []
  const byPath = new Map<string, ExtraFolderEntry>()
  for (const item of value) {
    if (!item || typeof item !== 'object') continue
    const candidate = item as { path?: unknown; mode?: unknown }
    const path = typeof candidate.path === 'string' ? candidate.path.trim() : ''
    if (!path) continue
    const mode: 'read' | 'read-write' = candidate.mode === 'read-write' ? 'read-write' : 'read'
    byPath.set(path, { path, mode })
  }
  return [...byPath.values()]
}

function normalizeMemoryScopes (value: unknown): MemoryShareScopeEntry[] {
  if (!Array.isArray(value)) return ['agent', 'project']
  const selected = new Set(value.filter((item): item is MemoryShareScopeEntry =>
    item === 'agent' || item === 'project' || item === 'user'))
  return memoryScopes.filter(scope => selected.has(scope))
}

function cloneAcceptanceCheck (check: BotAcceptanceCheck): BotAcceptanceCheck {
  try {
    return JSON.parse(JSON.stringify(check)) as BotAcceptanceCheck
  } catch {
    return { ...check }
  }
}

function extendedSettingsFrom (source: Partial<LongTermGoalDefinition>): ExtendedSettings {
  return {
    teamEnabled: source.teamEnabled === true,
    teamMaxParallel: source.teamMaxParallel,
    localAgentWriteEnabled: source.localAgentWriteEnabled === true,
    extraWorkspaceFolders: normalizeExtraFolders(source.extraWorkspaceFolders),
    memoryShareScopes: normalizeMemoryScopes(source.memoryShareScopes),
    acceptanceChecks: Array.isArray(source.acceptanceChecks) ? source.acceptanceChecks.map(cloneAcceptanceCheck) : []
  }
}

function createDraft (source: Partial<LongTermGoalDefinition>): BotSettingsDraft {
  const extended = extendedSettingsFrom(source)
  const acceptanceValueTexts: Record<string, string> = {}
  for (const check of extended.acceptanceChecks) {
    if (check.kind === 'json_equals') acceptanceValueTexts[check.id] = JSON.stringify(check.value ?? null)
  }
  return { ...botSettings(source), ...extended, acceptanceValueTexts }
}

const draft = ref<BotSettingsDraft>(createDraft(props.value))
const parallel = ref(normalizeSubagentOptions(undefined))
const saving = ref(false)
const error = ref('')
const { status, granted } = computerUsePermissions
const computerPermissionDialogOpen = ref(false)

const pages = ['mode', 'model', 'workspace', 'triggers', 'access', 'local', 'integrations'] as const
type Page = typeof pages[number]
const page = ref<Page>('mode')
const search = ref('')
const selectedOnly = ref(false)
const isResourcePage = computed(() => page.value === 'local' || page.value === 'integrations')
const preferences = 'chatUi.bot.preferences.'
const approvalModes = [
  { value: 'strict', label: 'chatUi.authModeStrict', hint: 'chatUi.strictAuthTooltip' },
  { value: 'review', label: preferences + 'authModeReview', hint: preferences + 'reviewAuthHint' },
  { value: 'auto', label: preferences + 'authModeAuto', hint: preferences + 'autoAuthHint' }
] as const
const groups = [
  { page: 'local', key: 'selectedLocalAgentIds', label: 'chatUi.bot.localAgents', hint: 'chatUi.bot.localHint', empty: 'chatUi.bot.noAgents' },
  { page: 'local', key: 'targetProjectIds', label: 'chatUi.bindProjects', hint: 'chatUi.bindProjectsHint', empty: 'chatUi.noProjectsToBind' },
  { page: 'integrations', key: 'selectedMcpServerIds', label: 'chatUi.bot.mcp', hint: 'chatUi.bot.mcpHint', empty: 'chatUi.bot.noMcp' },
  { page: 'integrations', key: 'selectedSkillIds', label: 'chatUi.bindSkills', hint: 'chatUi.bindSkillsHint', empty: 'chatUi.noSkillsToBind' }
] as const
type ListKey = typeof groups[number]['key']
interface Entry {
  serverId?: string
  serverName?: string
  id: string
  name: string
  description?: string
  unavailable?: boolean
  state?: 'disabled' | 'enabled' | 'removed' | 'uninstalled' | 'readOnly'
}

const entries = ref<Partial<Record<ListKey, Entry[]>>>({})
const loading = ref<Partial<Record<ListKey, boolean>>>({})
const failed = ref<Partial<Record<ListKey, boolean>>>({})
const providerConfigs = ref<BotModelProvider[]>([])
const goalId = computed(() => typeof props.value?.id === 'string' ? props.value.id.trim() : '')
const { label: actionLabel } = useBotApplicationDisplay()
const applicationRows = computed(() => {
  if (!goalId.value || page.value !== 'integrations') return []
  const query = search.value.trim().toLowerCase()
  return (draft.value.applicationActions ?? []).map((action, index) => ({
    id: action.appId + '/' + action.capabilityId, index, label: actionLabel(action)
  })).filter(row => !query || [row.id, row.label].some(value => value.toLowerCase().includes(query)))
})
const showApplications = computed(() => goalId.value && page.value === 'integrations' &&
  (applicationRows.value.length > 0 || (!search.value.trim() && !selectedOnly.value)))
function addApplication (_text: string, action?: BotApplicationAction) {
  if (!goalId.value || saving.value || !action) return
  draft.value.applicationActions = normalizeBotApplicationActions([...(draft.value.applicationActions ?? []), action])
}
function removeApplication (index: number) {
  if (!saving.value) draft.value.applicationActions?.splice(index, 1)
}
function pageLabel (item: Page) {
  return t(preferences + (goalId.value && item === 'integrations' ? 'appIntegrations' : item))
}
const searchLabel = computed(() => t(preferences + (page.value === 'local'
  ? 'searchLocal' : goalId.value ? 'searchAppsAndIntegrations' : 'searchIntegrations')))
const workspace = ref<BotWorkspaceInfo | null>(null)
const fileHost = inject(openWorkspaceFileKey, null)
const collapsed = ref(new Set<string>())
function selectWorkspaceEntry (entry: WorkspaceEntry) {
  if (entry.type === 'file') return fileHost?.follow(entry.path, { exact: true })
  if (collapsed.value.has(entry.path)) collapsed.value.delete(entry.path)
  else collapsed.value.add(entry.path)
}
const workspaceLoading = ref(false)
const workspaceFailed = ref(false)
const workspaceBusy = ref(false)
const workspaceNotice = ref('')
const workspaceError = ref('')
let workspaceRequest = 0
type WorkspaceEntry = BotWorkspaceInfo['entries'][number]
const workspaceRows = computed<Array<{ entry: WorkspaceEntry; depth: number }>>(() => {
  const rows: Array<{ entry: WorkspaceEntry; depth: number }> = []
  const walk = (entries: WorkspaceEntry[] | undefined, depth: number): void => {
    for (const entry of entries || []) {
      rows.push({ entry, depth })
      if (entry.type === 'directory' && !collapsed.value.has(entry.path)) walk(entry.children, depth + 1)
    }
  }
  walk(workspace.value?.entries, 0)
  return rows
})
let alive = true
onBeforeUnmount(() => { alive = false })
const modelProviders = computed<BotModelProvider[]>(() => {
  if (providerConfigs.value.length) {
    return providerConfigs.value.map(({ id, name, models, activeModel }) => ({ id, name, models, activeModel }))
  }
  return props.providers || []
})
// Saved values may point at a provider/model that is no longer available.
// Only prefer them while they are selectable; otherwise use the active
// selection the panel already resolved against its own provider list.
const selectedProviderId = computed(() => {
  const available = (id?: string | null) => typeof id === 'string' && id.length > 0 &&
    modelProviders.value.some(item => item.id === id)
  if (available(draft.value.providerId)) return draft.value.providerId as string
  if (available(props.activeProviderId)) return props.activeProviderId as string
  return modelProviders.value[0]?.id || ''
})
const selectedModelId = computed(() => {
  const provider = modelProviders.value.find(item => item.id === selectedProviderId.value)
  const available = (model?: string | null) => typeof model === 'string' && model.length > 0 &&
    (!provider || provider.models.includes(model))
  if (available(draft.value.modelId)) return draft.value.modelId as string
  if (available(props.selectedModel)) return props.selectedModel as string
  return provider?.activeModel || provider?.models[0] || ''
})
const tuning = computed(() => botModelTuning(
  (providerConfigs.value.length ? providerConfigs.value : modelProviders.value).find(item => item.id === selectedProviderId.value),
  selectedModelId.value, draft.value.reasoningEffort
))
const effectiveStrength = computed(() => tuning.value.reasoningStrength ?? 'max')
const reasoningLevels = computed(() => tuning.value.reasoningEffortOptions)
const defaultTemperature = computed(() => tuning.value.providerDefaultTemperature)
const temperatureValue = computed(() => draft.value.temperature ?? defaultTemperature.value)

function selectProviderModel (payload: { providerId: string; model: string }): void {
  if (saving.value) return
  draft.value.providerId = payload.providerId || null
  draft.value.modelId = payload.model || null
  draft.value.reasoningEffort = tuning.value.reasoningStrength ?? null
}

function setReasoningStrength (value: string): void {
  if (saving.value) return
  const level = normalizeReasoningEffortLevel(value)
  if (level) draft.value.reasoningEffort = level
}

function setTemperature (value: number | null): void {
  if (saving.value) return
  draft.value.temperature = normalizeTemperatureSetting(value) ?? null
}

const counts = computed(() => ({
  access: Number(draft.value.browserUseEnabled) + Number(draft.value.computerUseEnabled),
  local: draft.value.selectedLocalAgentIds.length + draft.value.targetProjectIds.length,
  integrations: draft.value.selectedMcpServerIds.length + draft.value.selectedSkillIds.length + (draft.value.applicationActions?.length ?? 0)
}))
const lists = computed(() => groups.map(group => {
  const selected = new Set(draft.value[group.key])
  const items = entries.value[group.key]?.map(item =>
    item.serverId && !draft.value.selectedMcpServerIds.includes(item.serverId)
      ? { ...item, unavailable: true, description: t('chatUi.skillNeedsServer', { server: item.serverName }) }
      : item)
  const knownIds = new Set(items?.map(item => item.id))
  // A temporarily missing installation must never silently widen or clear a
  // saved scope. Keep its selected row visible so it can be removed explicitly.
  const missing: Entry[] = [...selected].filter(id => !knownIds.has(id)).map(id => ({
    id, name: id, unavailable: true, state: 'removed'
  }))
  return {
    ...group,
    selected,
    items: items ? [...missing, ...items] : undefined
  }
}))

const currentLists = computed(() => lists.value.filter(group => group.page === page.value))
const refreshing = computed(() => currentLists.value.some(group => loading.value[group.key]))
const filteredLists = computed(() => {
  const query = search.value.trim().toLowerCase()
  return currentLists.value.map(group => {
    const rows = group.items?.filter(item =>
      (!selectedOnly.value || group.selected.has(item.id)) &&
      (!query || [item.name, item.description, item.id].some(value => value?.toLowerCase().includes(query)))
    )
    return { ...group, rows }
  }).filter(group => group.rows?.length || loading.value[group.key] || failed.value[group.key] || (!query && !selectedOnly.value))
})

function clearFilters (): void {
  search.value = ''
  selectedOnly.value = false
}

function navigate (next: Page): void {
  if (next === page.value) return
  clearFilters()
  page.value = next
}

async function readList (key: ListKey): Promise<Entry[]> {
  const api = window.electronAPI
  if (!api) throw new Error('Desktop API unavailable')
  switch (key) {
    case 'selectedLocalAgentIds':
      return (await api.discoverLocalAgents()).map(item => ({
        id: item.agentId, name: item.name, description: item.version,
        unavailable: !item.available, state: item.available ? 'readOnly' : 'uninstalled'
      }))
    case 'targetProjectIds':
      return (await api.listProjects()).filter(item => item.id).map(item => ({
        id: String(item.id), name: String(item.name || item.id),
        description: props.projects?.find(project => project.id === item.id)?.rootPath ||
          (item.name && item.name !== item.id ? String(item.id) : undefined)
      }))
    case 'selectedSkillIds':
      return persistentSkillOptions(await api.listSkills()).map(skill => ({
        id: skill.id, name: skillLabel(skill), description: skill.description,
        serverId: skill.mcp?.serverId, serverName: skill.mcp?.serverName
      }))
    case 'selectedMcpServerIds':
      return (await api.getMcpServers()).map(({ id, name, enabled, transport }) => ({
        id, name, description: transport, unavailable: !enabled, state: enabled ? 'enabled' : 'disabled'
      }))
  }
}

async function load (key: ListKey): Promise<void> {
  if (loading.value[key]) return
  loading.value[key] = true
  failed.value[key] = false
  try {
    const items = await readList(key)
    const selected = new Set(draft.value[key])
    // Sort once on load. Users can check adjacent rows without them moving.
    entries.value[key] = items.sort((a, b) => Number(selected.has(b.id)) - Number(selected.has(a.id)) ||
      Number(!!a.unavailable) - Number(!!b.unavailable) || a.name.localeCompare(b.name))
  } catch {
    failed.value[key] = true
    entries.value[key] ??= []
  } finally {
    loading.value[key] = false
  }
}

function refreshPage (): void {
  for (const group of currentLists.value) void load(group.key)
}

onMounted(() => {
  void computerUsePermissions.initialize()
  void window.electronAPI?.getAIExecutionPreferences?.().then(settings => {
    if (alive) parallel.value = normalizeSubagentOptions(settings.subagents)
  }).catch(() => {})
  for (const group of groups) void load(group.key)
  void (async () => {
    try {
      const api = window.electronAPI as unknown as {
        getProviders?: () => Promise<{
          providers?: BotModelProvider[]
          enabledProviderIds?: string[]
          activeProviderId?: string
        }>
      } | undefined
      if (!api?.getProviders) return
      const config = await api.getProviders()
      if (!alive) return
      const providers = (config.providers || [])
        .map(provider => {
          const models = languageModels(provider)
          return {
            ...provider,
            models,
            activeModel: typeof provider.activeModel === 'string' && models.includes(provider.activeModel)
              ? provider.activeModel
              : models[0] ?? ''
          }
        })
        .filter(provider => provider.models.length > 0)
      const enabledIds = new Set(
        (config.enabledProviderIds?.length ? config.enabledProviderIds : [config.activeProviderId || ''])
          .filter(Boolean)
      )
      const enabled = providers.filter(provider => enabledIds.has(provider.id))
      providerConfigs.value = enabled.length ? enabled : providers
    } catch {
      // Fall back to the provider list supplied by the panel.
    }
  })()
})

async function loadWorkspace (clearMessages = false): Promise<void> {
  const id = goalId.value
  if (!id) return
  if (clearMessages) {
    workspaceNotice.value = ''
    workspaceError.value = ''
  }
  const request = ++workspaceRequest
  workspaceLoading.value = true
  workspaceFailed.value = false
  try {
    const api = window.electronAPI
    if (!api) throw new Error('Desktop API unavailable')
    const info = await api.getBotWorkspaceInfo(id)
    if (!alive || request !== workspaceRequest) return
    workspace.value = info
  } catch {
    if (!alive || request !== workspaceRequest) return
    workspaceFailed.value = true
  } finally {
    if (request === workspaceRequest) workspaceLoading.value = false
  }
}

async function openWorkspaceFolder (): Promise<void> {
  const id = goalId.value
  if (!id || workspaceBusy.value) return
  workspaceBusy.value = true
  workspaceNotice.value = ''
  workspaceError.value = ''
  try {
    const api = window.electronAPI
    if (!api) throw new Error('Desktop API unavailable')
    const result = await api.openBotWorkspaceFolder(id)
    if (!alive) return
    if (!result?.ok) workspaceError.value = t(preferences + 'workspaceOpenFailed', { error: result?.error || '' })
  } catch (cause) {
    if (!alive) return
    workspaceError.value = t(preferences + 'workspaceOpenFailed', { error: cause instanceof Error ? cause.message : String(cause) })
  } finally {
    if (alive) workspaceBusy.value = false
  }
}

async function importWorkspaceFiles (): Promise<void> {
  const id = goalId.value
  if (!id || workspaceBusy.value) return
  workspaceBusy.value = true
  workspaceNotice.value = ''
  workspaceError.value = ''
  try {
    const api = window.electronAPI
    if (!api) throw new Error('Desktop API unavailable')
    const result = await api.pickBotWorkspaceFiles(id)
    if (!alive) return
    if (result?.canceled) return
    if (result?.info) workspace.value = result.info
    else await loadWorkspace()
    const notices: string[] = []
    if (result?.imported?.length) notices.push(t(preferences + 'workspaceImported', { count: result.imported.length }))
    if (result?.skipped?.length) notices.push(t(preferences + 'workspaceSkipped', { count: result.skipped.length }))
    workspaceNotice.value = notices.join(' ')
    if (result?.failed?.length) {
      workspaceError.value = t(preferences + 'workspaceImportFailed', {
        error: result.failed.map(item => `${item.name}: ${item.error}`).join('; ')
      })
    }
  } catch (cause) {
    if (!alive) return
    workspaceError.value = t(preferences + 'workspaceImportFailed', { error: cause instanceof Error ? cause.message : String(cause) })
  } finally {
    if (alive) workspaceBusy.value = false
  }
}

function formatFileSize (bytes?: number): string {
  if (typeof bytes !== 'number' || !Number.isFinite(bytes)) return ''
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / 1024 / 1024).toFixed(1)} MB`
  return `${(bytes / 1024 / 1024 / 1024).toFixed(1)} GB`
}

watch(page, next => {
  if (next === 'workspace' && goalId.value) void loadWorkspace(true)
})

watch(goalId, () => {
  workspaceRequest += 1
  workspace.value = null
  collapsed.value.clear()
  workspaceLoading.value = false
  workspaceFailed.value = false
  workspaceBusy.value = false
  workspaceNotice.value = ''
  workspaceError.value = ''
  if (page.value === 'workspace' && goalId.value) void loadWorkspace(true)
})

function toggle (key: ListKey, item: Entry): void {
  if (saving.value) return
  const ids = draft.value[key]
  if (ids.includes(item.id)) draft.value[key] = ids.filter(id => id !== item.id)
  else if (!item.unavailable && !failed.value[key]) ids.push(item.id)
}

const extraFolderError = ref('')
const extraFolderBusy = ref(false)
const extraFolderApiAvailable = computed(() => {
  const api = window.electronAPI as unknown as { pickBotExtraFolder?: () => Promise<string | null> } | undefined
  return typeof api?.pickBotExtraFolder === 'function'
})

async function addExtraFolder (): Promise<void> {
  if (saving.value || extraFolderBusy.value) return
  const api = window.electronAPI as unknown as { pickBotExtraFolder?: () => Promise<string | null> } | undefined
  if (typeof api?.pickBotExtraFolder !== 'function') return
  extraFolderBusy.value = true
  extraFolderError.value = ''
  try {
    const picked = await api.pickBotExtraFolder()
    if (!alive) return
    const path = typeof picked === 'string' ? picked.trim() : ''
    if (!path) return
    if (!draft.value.extraWorkspaceFolders.some(item => item.path === path)) {
      draft.value.extraWorkspaceFolders = [...draft.value.extraWorkspaceFolders, { path, mode: 'read' }]
    }
  } catch (cause) {
    if (!alive) return
    extraFolderError.value = t(preferences + 'extraFolderPickFailed', { error: cause instanceof Error ? cause.message : String(cause) })
  } finally {
    if (alive) extraFolderBusy.value = false
  }
}

function removeExtraFolder (path: string): void {
  if (saving.value) return
  draft.value.extraWorkspaceFolders = draft.value.extraWorkspaceFolders.filter(item => item.path !== path)
}

function setExtraFolderMode (path: string, mode: string): void {
  if (saving.value) return
  const normalized: 'read' | 'read-write' = mode === 'read-write' ? 'read-write' : 'read'
  draft.value.extraWorkspaceFolders = draft.value.extraWorkspaceFolders.map(item =>
    item.path === path ? { ...item, mode: normalized } : item)
}

function toggleMemoryScope (scope: MemoryShareScopeEntry): void {
  if (saving.value) return
  const selected = new Set(draft.value.memoryShareScopes)
  if (selected.has(scope)) selected.delete(scope)
  else selected.add(scope)
  draft.value.memoryShareScopes = memoryScopes.filter(item => selected.has(item))
}

function updateAcceptanceChecks (value: BotAcceptanceCheck[]): void {
  draft.value.acceptanceChecks = value
}

function updateAcceptanceValueTexts (value: Record<string, string>): void {
  draft.value.acceptanceValueTexts = value
}

function finiteNumber (value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined
}

function buildAcceptanceChecks (): BotAcceptanceCheck[] {
  return draft.value.acceptanceChecks.map(check => {
    const name = (check.description || '').trim() || check.id
    const description = (check.description || '').trim() || undefined
    if (check.kind === 'file_exists') {
      const path = check.path.trim()
      if (!path) throw new Error(t(preferences + 'acceptanceRequired', { name }))
      const built: BotFileExistsCheck = { id: check.id, kind: 'file_exists', path }
      if (description) built.description = description
      return built
    }
    if (check.kind === 'file_contains') {
      const path = check.path.trim()
      const pattern = check.pattern.trim()
      const flags = (check.flags || '').trim()
      if (!path || !pattern) throw new Error(t(preferences + 'acceptanceRequired', { name }))
      if (!/^[ims]*$/.test(flags)) throw new Error(t(preferences + 'acceptanceInvalidPattern', { name }))
      try {
        new RegExp(pattern, flags)
      } catch {
        throw new Error(t(preferences + 'acceptanceInvalidPattern', { name }))
      }
      const built: BotFileContainsCheck = { id: check.id, kind: 'file_contains', path, pattern }
      if (description) built.description = description
      if (flags) built.flags = flags
      return built
    }
    if (check.kind === 'json_equals') {
      const path = check.path.trim()
      if (!path) throw new Error(t(preferences + 'acceptanceRequired', { name }))
      const text = draft.value.acceptanceValueTexts[check.id] ?? JSON.stringify(check.value ?? null)
      let value: unknown
      try {
        value = JSON.parse(text)
      } catch {
        throw new Error(t(preferences + 'acceptanceInvalidJson', { name }))
      }
      const built: BotJsonEqualsCheck = { id: check.id, kind: 'json_equals', path, value }
      if (description) built.description = description
      const jsonPath = (check.jsonPath || '').trim()
      if (jsonPath) built.jsonPath = jsonPath
      return built
    }
    if (check.kind === 'command') {
      const command = check.command.trim()
      if (!command) throw new Error(t(preferences + 'acceptanceRequired', { name }))
      const built: BotCommandCheck = { id: check.id, kind: 'command', command }
      if (description) built.description = description
      const cwd = (check.cwd || '').trim()
      if (cwd) built.cwd = cwd
      const expectExitCode = finiteNumber(check.expectExitCode)
      if (expectExitCode !== undefined) built.expectExitCode = expectExitCode
      const stdoutContains = (check.stdoutContains || '').trim()
      if (stdoutContains) built.stdoutContains = stdoutContains
      const timeoutSeconds = finiteNumber(check.timeoutSeconds)
      if (timeoutSeconds !== undefined) built.timeoutSeconds = timeoutSeconds
      return built
    }
    const rawUrl = check.url.trim()
    if (!rawUrl) throw new Error(t(preferences + 'acceptanceRequired', { name }))
    try {
      const parsed = new URL(rawUrl)
      if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') throw new Error('unsupported protocol')
    } catch {
      throw new Error(t(preferences + 'acceptanceInvalidUrl', { name }))
    }
    const built: BotHttpCheck = { id: check.id, kind: 'http', url: rawUrl }
    if (description) built.description = description
    built.method = check.method === 'HEAD' ? 'HEAD' : 'GET'
    const expectStatus = finiteNumber(check.expectStatus)
    if (expectStatus !== undefined) built.expectStatus = expectStatus
    const bodyContains = (check.bodyContains || '').trim()
    if (bodyContains) built.bodyContains = bodyContains
    const timeoutSeconds = finiteNumber(check.timeoutSeconds)
    if (timeoutSeconds !== undefined) built.timeoutSeconds = timeoutSeconds
    return built
  })
}

async function commit (): Promise<void> {
  if (saving.value) return
  saving.value = true
  error.value = ''
  try {
    const changes: ReturnType<typeof botSettings> & Partial<ExtendedSettings> = botSettings(draft.value)
    const initialExtended = extendedSettingsFrom(props.value)
    const nextExtended = extendedSettingsFrom(draft.value)
    if (nextExtended.teamEnabled !== initialExtended.teamEnabled) changes.teamEnabled = nextExtended.teamEnabled
    if (nextExtended.teamMaxParallel !== initialExtended.teamMaxParallel) changes.teamMaxParallel = nextExtended.teamMaxParallel
    if (nextExtended.localAgentWriteEnabled !== initialExtended.localAgentWriteEnabled) {
      changes.localAgentWriteEnabled = nextExtended.localAgentWriteEnabled
    }
    if (JSON.stringify(nextExtended.extraWorkspaceFolders) !== JSON.stringify(initialExtended.extraWorkspaceFolders)) {
      changes.extraWorkspaceFolders = nextExtended.extraWorkspaceFolders
    }
    if (JSON.stringify(nextExtended.memoryShareScopes) !== JSON.stringify(initialExtended.memoryShareScopes)) {
      changes.memoryShareScopes = nextExtended.memoryShareScopes
    }
    const acceptanceChecks = buildAcceptanceChecks()
    if (JSON.stringify(acceptanceChecks) !== JSON.stringify(initialExtended.acceptanceChecks)) {
      changes.acceptanceChecks = acceptanceChecks
    }
    // A saved provider/model that is no longer selectable was shown as the
    // resolved selection; persist what the user actually saw. Unset values
    // keep following the active provider/model.
    if (changes.providerId && selectedProviderId.value && changes.providerId !== selectedProviderId.value) {
      changes.providerId = selectedProviderId.value
    }
    if (changes.modelId && selectedModelId.value && changes.modelId !== selectedModelId.value) {
      changes.modelId = selectedModelId.value
    }
    if (changes.reasoningEffort) {
      // Persist the level the control actually shows when a saved strength is
      // outside what the selected model accepts.
      changes.reasoningEffort = normalizeReasoningEffortLevel(effectiveStrength.value) ?? changes.reasoningEffort
    }
    await props.save(changes)
    emit('close')
  } catch (cause) {
    error.value = cause instanceof Error ? cause.message : String(cause)
  } finally {
    saving.value = false
  }
}
</script>

<template>
  <UiPageTeleport>
    <UiDialogFrame open @close="!saving && emit('close')">
      <template #title>{{ t(preferences + 'pageTitle') }}</template>
      <div class="bot-scrim" @click.self="!saving && emit('close')">
        <UiDialogSurface>
          <section class="bot-settings" :aria-busy="saving">
            <header class="dialog-header">
              <h2>{{ t('chatUi.bot.settings') }}</h2>
              <span v-if="value.title" :title="value.title">{{ value.title }}</span>
              <UiButton type="button" variant="ghost" size="icon-sm" :disabled="saving" :aria-label="t('common.close')" @click="emit('close')"><UiIcon name="x" /></UiButton>
            </header>
            <div class="workspace" :inert="saving">
              <nav :aria-label="t(preferences + 'pageTitle')">
                <UiButton
                  v-for="item in pages" :key="item"
                  variant="ghost" size="row" type="button" class="nav-item"
                  :data-bot-page="item" :aria-current="page === item ? 'page' : undefined"
                  @click="navigate(item)"
                >
                  <span>{{ pageLabel(item) }}</span>
                  <small v-if="item === 'access' || item === 'local' || item === 'integrations'" :aria-label="item === 'access' ? t(preferences + 'accessSummary', { count: counts.access }) : t(preferences + 'selection', { count: counts[item] })">
                    {{ counts[item] }}{{ item === 'access' ? '/2' : '' }}
                  </small>
                </UiButton>
              </nav>

              <div :key="page" class="page" :aria-label="pageLabel(page)" role="region">
                <div v-if="isResourcePage" class="filters">
                  <UiInput
                    v-model="search" variant="search"
                    :placeholder="searchLabel" :aria-label="searchLabel"
                  >
                    <template #trailing>
                      <UiButton v-if="search" type="button" size="icon-xs" variant="ghost" :aria-label="t('common.clear')" @click="search = ''"><UiIcon name="x" /></UiButton>
                    </template>
                  </UiInput>
                  <UiButton class="selected-filter" type="button" variant="ghost" size="sm" :aria-pressed="selectedOnly" @click="selectedOnly = !selectedOnly">
                    {{ t(preferences + 'showSelected') }}
                  </UiButton>
                  <UiButton type="button" size="icon-sm" variant="ghost" :disabled="refreshing" :title="t(preferences + 'reload')" :aria-label="t(preferences + 'reload')" @click="refreshPage">
                    <UiIcon name="refresh" />
                  </UiButton>
                </div>
                <div class="page-scroll">
                  <template v-if="page === 'mode'">
                    <section class="bot-team-settings">
                      <label class="tool">
                        <span class="copy">
                          <strong>{{ t('team.teamName') }}</strong>
                          <small>{{ t('team.botTeamHint') }}</small>
                        </span>
                        <UiSwitch v-model="draft.teamEnabled" :disabled="saving || parallel.mode === 'off' && !draft.teamEnabled"
                          :aria-label="t('team.teamName')" />
                      </label>
                      <small v-if="parallel.mode === 'off'">{{ t('team.disabled') }}</small>
                      <div v-else-if="draft.teamEnabled" class="tool">
                        <span class="copy">
                          <strong>{{ t('team.parallel') }}</strong>
                          <small>{{ t('team.globalCeiling', { n: parallel.maxParallel }) }}</small>
                          <small v-if="parallel.sharedMaxParallel">{{ t('team.sharedCount', { n: parallel.sharedMaxParallel }) }}</small>
                        </span>
                        <NumberStepper editable :model-value="Math.min(draft.teamMaxParallel ?? parallel.maxParallel, parallel.maxParallel)"
                          :disabled="saving" :max="parallel.maxParallel" :label="t('team.parallel')"
                          :decrease-label="t('settings.general.execution.decrease')" :increase-label="t('settings.general.execution.increase')"
                          @update:model-value="draft.teamMaxParallel = $event" />
                      </div>
                    </section>
                    <fieldset class="policy-group">
                      <legend>{{ t(preferences + 'completion') }}</legend>
                      <label v-for="policy in (['continuous', 'until_verified'] as const)" :key="policy" class="policy">
                        <UiRadio as-child><input v-model="draft.completionPolicy" type="radio" name="bot-completion" :value="policy"></UiRadio>
                        <span class="copy">
                          <strong>{{ t('chatUi.bot.' + policy) }}</strong>
                          <small>{{ t('chatUi.bot.' + policy + 'Hint') }}</small>
                        </span>
                      </label>
                    </fieldset>
                    <label class="criteria">
                      <strong>{{ t('chatUi.bot.criteria') }}</strong>
                      <UiTextarea v-model="draft.successCriteria" rows="3" :placeholder="t('chatUi.bot.criteriaHint')" />
                    </label>
                    <label class="tool">
                      <span class="copy">
                        <strong>{{ t('chatUi.bot.keepAppOpen') }}</strong>
                        <small>{{ t('chatUi.bot.keepAppOpenHint') }}</small>
                      </span>
                      <UiSwitch v-model="draft.keepAppOpen" :aria-label="t('chatUi.bot.keepAppOpen')" />
                    </label>
                    <fieldset class="policy-group memory-scopes">
                      <legend>{{ t(preferences + 'memoryScopesTitle') }}</legend>
                      <small>{{ t(preferences + 'memoryScopesHint') }}</small>
                      <div class="scope-choices">
                        <label v-for="scope in memoryScopes" :key="scope" class="choice scope-choice">
                          <UiCheckbox as-child><input
                            type="checkbox" :checked="draft.memoryShareScopes.includes(scope)" :disabled="saving"
                            @change="toggleMemoryScope(scope)"
                          ></UiCheckbox>
                          <span class="copy"><strong>{{ t(preferences + 'memoryScope_' + scope) }}</strong></span>
                        </label>
                      </div>
                    </fieldset>
                    <BotAcceptanceChecksSection
                      :checks="draft.acceptanceChecks"
                      :texts="draft.acceptanceValueTexts"
                      :disabled="saving"
                      @update:checks="updateAcceptanceChecks"
                      @update:texts="updateAcceptanceValueTexts"
                    />
                  </template>

                  <template v-else-if="page === 'model'">
                    <section class="model-settings">
                      <div class="model-field">
                        <strong>{{ t(preferences + 'model') }}</strong>
                        <small>{{ t(preferences + 'modelHint') }}</small>
                        <ProviderModelDropdown
                          v-if="modelProviders.length"
                          :providers="modelProviders"
                          :active-provider-id="selectedProviderId"
                          :selected-model="selectedModelId"
                          :disabled="saving"
                          :title="t(preferences + 'modelTitle')"
                          @select="selectProviderModel"
                        />
                        <small v-else class="empty">{{ t(preferences + 'noProviders') }}</small>
                      </div>
                      <div class="model-field tuning">
                        <ModelTuningBar
                          :strength="effectiveStrength"
                          :levels="reasoningLevels"
                          :persistent-available="false"
                          :persistent="false"
                          :group="false"
                          :temperature="temperatureValue"
                          :default-temperature="defaultTemperature"
                          :can-reset="draft.temperature != null"
                          @update:strength="setReasoningStrength"
                          @update:temperature="setTemperature"
                        />
                      </div>
                    </section>
                  </template>

                  <template v-else-if="page === 'access'">
                    <fieldset class="policy-group approval-modes">
                      <legend>{{ t(preferences + 'authModeTitle') }}</legend>
                      <label v-for="mode in approvalModes" :key="mode.value" class="policy">
                        <UiRadio as-child><input v-model="draft.authMode" type="radio" name="bot-auth-mode" :value="mode.value"></UiRadio>
                        <span class="copy">
                          <strong>{{ t(mode.label) }}</strong>
                          <small>{{ t(mode.hint) }}</small>
                        </span>
                      </label>
                    </fieldset>
                    <label class="tool">
                      <span class="copy">
                        <strong>{{ t('chatUi.bot.browser') }}</strong>
                        <small>{{ t('chatUi.bot.browserHint') }}</small>
                      </span>
                      <UiSwitch v-model="draft.browserUseEnabled" :aria-label="t('chatUi.bot.browser')" />
                    </label>
                    <label class="tool">
                      <span class="copy">
                        <strong>{{ t('chatUi.computerUseLabel') }}</strong>
                        <small>{{ t('chatUi.bot.computerHint') }}</small>
                      </span>
                      <UiSwitch v-model="draft.computerUseEnabled" :aria-label="t('chatUi.computerUseLabel')" />
                    </label>
                    <div v-if="draft.computerUseEnabled" class="permission">
                      <div class="row">
                        <strong>{{ t(preferences + 'availability') }}</strong>
                        <small :class="{ warning: granted === false }" role="status">
                          {{ status?.inactive?.length ? t('computerPermissions.inactive') : granted === null ? t('common.unknown')
                            : granted ? t('settings.general.execution.computerUseGranted') : t(preferences + 'accessNeeded') }}
                        </small>
                      </div>
                      <UiButton v-if="!status || status.platform === 'darwin'" type="button" size="sm"
                        variant="outline" aria-haspopup="dialog" @click="computerPermissionDialogOpen = true">
                        {{ t(granted === false && !status?.inactive?.length ? 'settings.general.execution.computerUseGrant' : 'computerPermissions.manage') }}
                      </UiButton>
                      <ComputerUsePermissionDialog v-if="computerPermissionDialogOpen" @close="computerPermissionDialogOpen = false" />
                    </div>
                    <p class="access-note">{{ t(preferences + 'accessNote') }}</p>
                  </template>

                  <template v-else-if="page === 'workspace'">
                    <div v-if="!goalId" class="workspace-panel" role="status">
                      <strong>{{ t(preferences + 'workspace') }}</strong>
                      <small>{{ t(preferences + 'workspaceAfterCreate') }}</small>
                    </div>
                    <div v-else class="workspace-panel">
                      <div class="copy">
                        <strong>{{ t(preferences + 'workspace') }}</strong>
                        <small>{{ t(preferences + 'workspaceHint') }}</small>
                      </div>
                      <div class="workspace-path">
                        <small>{{ t(preferences + 'workspacePath') }}</small>
                        <code :title="workspace?.rootPath">{{ workspace?.rootPath || '…' }}</code>
                      </div>
                      <div class="workspace-actions">
                        <UiButton type="button" size="sm" variant="outline" :disabled="workspaceBusy" @click="openWorkspaceFolder">
                          <UiIcon name="folder-open" />{{ t(preferences + 'workspaceOpen') }}
                        </UiButton>
                        <UiButton type="button" size="sm" :disabled="workspaceBusy" @click="importWorkspaceFiles">
                          <UiIcon name="paperclip" />{{ t(preferences + 'workspaceAdd') }}
                        </UiButton>
                        <UiButton
                          type="button" size="icon-sm" variant="ghost" :disabled="workspaceLoading || workspaceBusy"
                          :title="t(preferences + 'workspaceRefresh')" :aria-label="t(preferences + 'workspaceRefresh')"
                          @click="loadWorkspace(true)"
                        >
                          <UiIcon name="refresh" />
                        </UiButton>
                      </div>
                      <small v-if="workspaceNotice" role="status">{{ workspaceNotice }}</small>
                      <small v-if="workspaceError" role="alert">{{ workspaceError }}</small>
                      <small v-if="workspaceLoading && !workspace" class="empty" role="status">{{ t('common.loading') }}</small>
                      <div v-else-if="workspaceFailed" class="row empty" role="alert">
                        <small>{{ t(preferences + 'workspaceLoadFailed') }}</small>
                        <UiButton type="button" size="xs" variant="outline" @click="loadWorkspace(true)">{{ t('common.retry') }}</UiButton>
                      </div>
                      <div v-else-if="!workspaceRows.length" class="empty" role="status">
                        <small>{{ t(preferences + 'workspaceEmpty') }}</small>
                      </div>
                      <ul v-else class="workspace-files" :aria-label="t(preferences + 'workspaceFiles')">
                        <li v-for="row in workspaceRows" :key="row.entry.path" :style="{ paddingLeft: `${8 + row.depth * 16}px` }">
                          <UiButton variant="ghost" type="button" size="row" :title="row.entry.path"
                            :aria-expanded="row.entry.type === 'directory' ? !collapsed.has(row.entry.path) : undefined"
                            @click="selectWorkspaceEntry(row.entry)" @contextmenu.prevent="fileHost?.follow(row.entry.path, { menu: true, exact: true })">
                            <UiIcon :name="row.entry.type === 'file' ? 'file' : collapsed.has(row.entry.path) ? 'folder' : 'folder-open'" />
                            <span class="name">{{ row.entry.name }}</span>
                            <small v-if="row.entry.type === 'file'">{{ formatFileSize(row.entry.size) }}</small>
                          </UiButton>
                        </li>
                      </ul>
                      <small v-if="workspace?.truncated">{{ t(preferences + 'workspaceTruncated', { count: workspace.totalEntries }) }}</small>
                    </div>
                    <div class="extra-folders">
                      <div class="copy">
                        <strong>{{ t(preferences + 'extraFolders') }}</strong>
                        <small>{{ t(preferences + 'extraFoldersHint') }}</small>
                      </div>
                      <div class="workspace-actions">
                        <UiButton type="button" size="sm" variant="outline" :disabled="saving || extraFolderBusy || !extraFolderApiAvailable" @click="addExtraFolder">
                          <UiIcon name="folder-open" />{{ t(preferences + 'extraFolderAdd') }}
                        </UiButton>
                      </div>
                      <small v-if="extraFolderError" role="alert">{{ extraFolderError }}</small>
                      <small v-if="!draft.extraWorkspaceFolders.length" class="empty">{{ t(preferences + 'extraFolderEmpty') }}</small>
                      <ul v-else class="extra-folder-list">
                        <li v-for="folder in draft.extraWorkspaceFolders" :key="folder.path">
                          <code :title="folder.path">{{ folder.path }}</code>
                          <UiNativeSelect as-child>
                            <select :value="folder.mode" :disabled="saving" :aria-label="t(preferences + 'extraFolderMode')"
                              @change="setExtraFolderMode(folder.path, ($event.target as HTMLSelectElement).value)">
                              <option value="read">{{ t(preferences + 'extraFolderModeRead') }}</option>
                              <option value="read-write">{{ t(preferences + 'extraFolderModeReadWrite') }}</option>
                            </select>
                          </UiNativeSelect>
                          <UiButton type="button" size="icon-xs" variant="ghost" :disabled="saving"
                            :aria-label="t(preferences + 'extraFolderRemove')" :title="t(preferences + 'extraFolderRemove')"
                            @click="removeExtraFolder(folder.path)">
                            <UiIcon name="x" />
                          </UiButton>
                        </li>
                      </ul>
                    </div>
                  </template>

                  <template v-else-if="page === 'triggers'">
                    <div v-if="!goalId" class="workspace-panel" role="status">
                      <strong>{{ t(preferences + 'triggers') }}</strong>
                      <small>{{ t(preferences + 'triggersAfterCreate') }}</small>
                    </div>
                    <BotTriggersSection v-else :goal-id="goalId" />
                  </template>

                  <template v-else>
                    <label v-if="page === 'local'" class="tool local-write">
                      <span class="copy">
                        <strong>{{ t(preferences + 'localWrite') }}</strong>
                        <small>{{ draft.teamEnabled ? t('team.botDraftHint') : t(preferences + 'localWriteHint') }}</small>
                      </span>
                      <UiSwitch v-model="draft.localAgentWriteEnabled" :disabled="saving" :aria-label="t(preferences + 'localWrite')" />
                    </label>
                    <section v-if="showApplications" class="resource" data-scope="applicationActions">
                      <div class="row">
                        <h3>{{ t(preferences + 'appActions') }}</h3>
                        <LightAppPicker surface="bot-settings" @insert="addApplication" />
                      </div>
                      <small>{{ t(preferences + 'appActionsHint') }}</small>
                      <div v-if="applicationRows.length" class="action-chips">
                        <UiButton v-for="row in applicationRows" :key="row.id" size="xs" variant="secondary" type="button"
                          :title="row.label + ' · ' + row.id" :aria-label="t('common.remove') + ' ' + row.label"
                          @click="removeApplication(row.index)">
                          <UiIcon name="puzzle" /><span>{{ row.label }}</span><UiIcon name="x" />
                        </UiButton>
                      </div>
                    </section>
                    <div v-if="!filteredLists.length && !showApplications" class="no-results" role="status">
                      <strong>{{ t(preferences + (search.trim() ? 'noMatches' : 'noSelected')) }}</strong>
                      <UiButton type="button" size="sm" variant="ghost" @click="clearFilters">{{ t(preferences + 'reset') }}</UiButton>
                    </div>
                    <section v-for="group in filteredLists" :key="group.key" class="resource" :data-scope="group.key">
                      <div class="row">
                        <h3>{{ t(group.label) }}</h3>
                        <small v-if="group.items && !failed[group.key] && !loading[group.key]">
                          {{ t(preferences + 'resourceCount', { count: group.selected.size, total: group.items.length }) }}
                        </small>
                      </div>
                      <small>{{ t(group.hint) }}</small>
                      <small v-if="loading[group.key]" class="empty" role="status">{{ t('common.loading') }}</small>
                      <div v-else-if="failed[group.key]" class="row empty" role="alert">
                        <small>{{ t(preferences + 'retry') }}</small>
                        <UiButton type="button" size="xs" variant="outline" @click="load(group.key)">{{ t('common.retry') }}</UiButton>
                      </div>
                      <small v-else-if="!group.items?.length" class="empty">{{ t(group.empty) }}</small>
                      <div v-if="group.rows?.length" class="choices">
                        <label v-for="item in group.rows" :key="item.id" class="choice" :title="item.description || item.name">
                          <UiCheckbox as-child><input
                            type="checkbox" :checked="group.selected.has(item.id)"
                            :disabled="(item.unavailable || failed[group.key]) && !group.selected.has(item.id)"
                            @change="toggle(group.key, item)"
                          ></UiCheckbox>
                          <span class="copy">
                            <strong>{{ item.name }}</strong>
                            <small v-if="item.description">{{ item.description }}</small>
                          </span>
                          <small v-if="item.state && !failed[group.key]" :class="{ warning: item.unavailable && group.selected.has(item.id) }">{{ t(preferences + item.state) }}</small>
                        </label>
                      </div>
                    </section>
                  </template>
                </div>
              </div>
            </div>
            <footer>
              <small v-if="error" role="alert">{{ error }}</small>
              <small v-else :class="{ warning: running }">{{ t(running ? 'chatUi.bot.interruptRun' : 'chatUi.bot.nextRunHint') }}</small>
              <UiButton type="button" size="sm" variant="ghost" :disabled="saving" @click="emit('close')">{{ t('common.cancel') }}</UiButton>
              <UiButton type="button" size="sm" :disabled="saving" @click="commit">{{ t(saving ? 'common.saving' : 'common.save') }}</UiButton>
            </footer>
          </section>
        </UiDialogSurface>
      </div>
    </UiDialogFrame>
  </UiPageTeleport>
</template>

<style scoped>
@reference '../../../../tailwind.css';
.bot-scrim {
  position: fixed;
  inset: 0;
  z-index: 2100;
  display: grid;
  place-items: center;
  background: rgb(0 0 0 / 34%);
}
.bot-settings {
  --inset: 24px;
  width: min(820px, calc(100vw - 32px));
  height: min(592px, calc(100dvh - 32px));
  display: grid;
  grid-template-rows: auto minmax(0, 1fr) auto;
  overflow: hidden;
}
.dialog-header, footer, .filters, .row, .tool, .choice {
  display: flex;
  align-items: center;
  gap: 8px;
}
.dialog-header, footer { padding: 12px 18px 12px var(--inset); }
.dialog-header { border-bottom: 1px solid var(--app-border); gap: 14px; }
h2, h3, legend, strong, p { margin: 0; }
h2, h3, legend { font-weight: 600; }
h2 { flex-shrink: 0; @apply text-ui-section; }
h3, legend { @apply text-ui-body; }
.dialog-header > span { overflow: hidden; white-space: nowrap; text-overflow: ellipsis; color: var(--app-text-muted); }
.dialog-header > button { margin-left: auto; }
small, .access-note { @apply text-ui-caption text-muted-foreground; line-height: 1.5; overflow-wrap: anywhere; }
.workspace { display: grid; grid-template-columns: 188px minmax(0, 1fr); min-height: 0; }
nav {
  display: flex;
  flex-direction: column;
  gap: 3px;
  background: var(--ui-content-surface);
  padding: 14px 10px;
  overflow: auto;
}
.nav-item { width: 100%; gap: 8px; justify-content: space-between; padding: 9px 12px; color: var(--app-text-soft); }
.nav-item small, .row small { font-variant-numeric: tabular-nums; }
.nav-item[aria-current], .selected-filter[aria-pressed="true"] { background: var(--app-accent-wash); color: var(--app-accent-strong); font-weight: 600; }
.nav-item[aria-current] small { color: inherit; }
.page { min-height: 0; display: flex; flex-direction: column; background: var(--app-panel); }
.page-scroll { min-height: 0; flex: 1; overflow-y: auto; overscroll-behavior: contain; padding: 18px var(--inset) 22px; }
.policy-group { min-width: 0; padding: 0; margin: 0; border: 0; }
.policy-group legend { padding: 0; margin-bottom: 3px; }
.approval-modes { margin-bottom: 12px; }
.approval-modes .policy { display: flex; align-items: center; gap: 8px; cursor: pointer; }
.policy, .choice { margin: 0 -8px; padding: 9px 8px; border-radius: var(--ui-radius-control); }
.policy:hover, .choice:hover { background: var(--app-panel-subtle); }
.policy:has(:checked) strong, .choice:has(:checked) strong { color: var(--app-accent-strong); }
.choice:has(:disabled) { cursor: default; color: var(--app-text-muted); }
.copy { display: grid; gap: 2px; min-width: 0; flex: 1; overflow-wrap: anywhere; }
strong { font-weight: 500; }
.criteria { display: grid; gap: 8px; margin-top: 12px; padding-bottom: 19px; }
.criteria strong { font-weight: 600; }
.criteria :deep(textarea) { min-height: 88px; resize: vertical; }
.tool, .permission { display: flex; gap: 18px; padding: 17px 0; border-top: 1px solid var(--app-border); }
.tool:first-child { border-top: 0; padding-top: 0; }
.tool { cursor: pointer; }
.tool > .copy { gap: 5px; }
.permission { flex-direction: column; align-items: flex-start; gap: 6px; }
.permission .row { width: 100%; }
.access-note { padding-top: 14px; border-top: 1px solid var(--app-border); }
.model-settings { display: grid; gap: 18px; }
.model-field { display: grid; gap: 6px; }
.model-field strong { font-weight: 600; }
.model-field.tuning { margin: 0 -8px; }
.model-field.tuning :deep(.provider-model-tuning) { border-bottom: 0; border-radius: var(--ui-radius-control); }

.workspace-panel { display: grid; gap: 10px; align-content: start; }
.workspace-panel > .empty { padding: 12px 0; }
.workspace-panel .copy { gap: 4px; }
.workspace-panel .copy strong { font-weight: 600; }
.workspace-panel > small[role="status"] { color: var(--app-text-soft); }
.extra-folders {
  display: grid;
  gap: 8px;
  margin-top: 16px;
  padding-top: 14px;
  border-top: 1px solid var(--app-border);
}
.extra-folders .copy { gap: 4px; }
.extra-folders .copy strong { font-weight: 600; }
.extra-folders > .empty { padding: 0; }
.extra-folder-list { list-style: none; margin: 0; padding: 0; display: grid; gap: 6px; }
.extra-folder-list li {
  display: flex;
  align-items: center;
  gap: 8px;
  min-width: 0;
  padding: 6px 8px;
  border: 1px solid var(--app-border);
  border-radius: var(--ui-radius-control);
  background: var(--ui-content-surface);
}
.extra-folder-list code { flex: 1; min-width: 0; overflow: hidden; white-space: nowrap; text-overflow: ellipsis; @apply text-ui-caption; }
.extra-folder-list select { height: 28px; padding-block: 0; @apply text-ui-caption; }
.memory-scopes { margin-top: 16px; padding-top: 14px; border-top: 1px solid var(--app-border); }
.memory-scopes > small { display: block; margin-top: 4px; }
.scope-choices { display: flex; flex-wrap: wrap; gap: 2px 12px; margin-top: 8px; }
.scope-choice { margin: 0; padding: 6px 8px; flex: 1 1 140px; }
.scope-choice:has(:checked) strong { color: var(--app-accent-strong); }
.workspace-path {
  display: grid;
  gap: 2px;
  padding: 8px 10px;
  background: var(--ui-content-surface);
  border: 1px solid var(--app-border);
  border-radius: var(--ui-radius-control);
}
.workspace-path code { @apply text-ui-caption; overflow-wrap: anywhere; color: var(--app-text-soft); }
.workspace-actions { display: flex; flex-wrap: wrap; align-items: center; gap: 8px; }
.workspace-actions button { gap: 6px; }
.workspace-files { list-style: none; margin: 0; padding: 0; display: grid; gap: 2px; }
.workspace-files li {
  display: flex;
  align-items: center;
  gap: 8px;
  min-width: 0;
  padding-block: 6px;
  padding-right: 8px;
  border-radius: var(--ui-radius-control);
}
.workspace-files li:hover { background: var(--app-panel-subtle); }
.workspace-files li button { min-width: 0; width: 100%; padding: 2px; }
.workspace-files .name { flex: 1; min-width: 0; overflow: hidden; white-space: nowrap; text-overflow: ellipsis; }
.workspace-files small { flex-shrink: 0; font-variant-numeric: tabular-nums; }
.filters { padding: 14px var(--inset) 10px; border-bottom: 1px solid var(--app-border); }
.filters :deep([data-slot="search-field"]) { flex: 1 1 0; }
.row { justify-content: space-between; flex-wrap: wrap; gap: 4px 8px; }
.resource > small { display: block; margin-top: 5px; }
.resource + .resource { margin-top: 16px; padding-top: 18px; border-top: 1px solid var(--app-border); }
.resource .empty { margin-top: 12px; }
.action-chips { @apply flex flex-wrap gap-1.5 mt-2; }
.action-chips button { @apply min-w-0 max-w-full; }
.action-chips span { @apply min-w-0 truncate; }
.choices { margin-top: 6px; }
.choice > small { flex-shrink: 0; }
.choice .copy small { display: -webkit-box; -webkit-line-clamp: 2; -webkit-box-orient: vertical; overflow: hidden; }
.no-results { display: grid; place-content: center; justify-items: center; gap: 8px; min-height: 60%; }
footer { border-top: 1px solid var(--app-border); }
footer > small { flex: 1; max-height: 64px; overflow: auto; }
small[role="alert"] { color: var(--app-danger); }
.warning { color: var(--app-warning); }
@media (max-width: 680px) {
  .bot-settings { --inset: 16px; width: calc(100vw - 16px); height: calc(100dvh - 16px); max-height: 680px; }
  .workspace { grid-template-columns: minmax(0, 1fr); grid-template-rows: auto minmax(0, 1fr); }
  nav { display: grid; grid-template-columns: 1fr 1fr; gap: 2px; padding: 6px 8px; }
  .nav-item { padding: 6px 8px; line-height: 1.25; }
  .dialog-header, footer { padding: 8px var(--inset); }
  .filters { gap: 4px; padding: 8px var(--inset); }
  .selected-filter { padding-inline: 6px; }
  .tool { gap: 12px; }
}
@media (max-width: 385px) {
  .nav-item { font-size: var(--text-ui-caption); }
  .nav-item small { display: none; }
  .filters { flex-wrap: wrap; }
  .filters :deep([data-slot="search-field"]) { flex-basis: 100%; }
}
</style>
