<script setup lang="ts">
import { persistentSkillOptions, skillLabel } from '../../../shared/skill-types'
import { languageModels } from '../../../shared/generation-models'
import AgentBuilder from './AgentBuilder.vue'
import type { AgentBlueprint } from './agent-creation'
import UiIcon from '../ui/icon/UiIcon.vue'
import ConfirmDialog from '../launchpad/ConfirmDialog.vue'
import UiIconPicker from '../ui/icon/UiIconPicker.vue'
import AgentAvatar from '../ui/icon/AgentAvatar.vue'
import { normalizeUiIcon } from '../../lib/ui-icons'
import UiCheckbox from '../ui/checkbox/Checkbox.vue'
import UiButton from '../ui/button/Button.vue'
import UiInput from '../ui/input/Input.vue'
import UiNativeSelect from '../ui/native-select/NativeSelect.vue'
import UiTextarea from '../ui/textarea/Textarea.vue'
import { computed, onMounted, onUnmounted, reactive, ref, watch } from 'vue'
import { useI18n } from 'vue-i18n'
import MultiSelectDropdown from './MultiSelectDropdown.vue'
import type { LocalAgentProfile, LocalAgentSessionSummary } from '../../../shared/local-agent-types'

interface ToolCatalogEntry {
  name: string
  description: string
}

type WorkspaceSection = 'agents' | 'groups' | 'bindings'
type WorkspaceEntity = 'agent' | 'group' | 'binding'

const props = defineProps<{ section?: WorkspaceSection; createAgent?: boolean; createGroup?: boolean }>()
const emit = defineEmits<{ 'start-chat': [agentId: string] }>()
const { t } = useI18n()
// AISettings keys each page by category. Drafts and subscriptions belong to
// that page for the lifetime of the component.
const section = props.section ?? 'agents'
const page = {
  agents: { title: 'settings.nav.agentWorkspace', create: 'settings.agentWorkspace.newAgent' },
  groups: { title: 'settings.nav.groupChats', create: 'settings.agentWorkspace.newGroup' },
  bindings: { title: 'settings.nav.imBindings', create: 'settings.agentWorkspace.newBinding' }
}[section]
const showBuilder = ref(section === 'agents' && !!props.createAgent)
const newGroupOnOpen = section === 'groups' && !!props.createGroup
const brief = ref('')
const query = ref('')
const busy = ref(false)
const loading = ref(true)
const confirmRemoval = ref(false)
const scopeLabels = {
  user: 'settings.agentWorkspace.scopeUser',
  agent: 'settings.agentWorkspace.scopeAgent',
  project: 'settings.agentWorkspace.scopeProject',
  group: 'settings.agentWorkspace.scopeGroup',
  channel: 'settings.agentWorkspace.scopeChannel'
}
const reasoningOptions = {
  none: 'settings.agentWorkspace.none',
  minimal: 'settings.agentWorkspace.reasoningMinimal',
  low: 'chatUi.reasoningLow',
  medium: 'chatUi.reasoningMedium',
  high: 'chatUi.reasoningHigh',
  xhigh: 'settings.agentWorkspace.reasoningXHigh',
  max: 'chatUi.reasoningMax',
  ultra: 'settings.agentWorkspace.reasoningUltra'
}

const agents = ref<AgentDefinition[]>([])
const groups = ref<AgentGroupDefinition[]>([])
const localAgents = ref<LocalAgentProfile[]>([])
const localAgentsLoading = ref(false)
const localSessions = ref<LocalAgentSessionSummary[]>([])
const localSessionsLoading = ref(false)
const localSessionAgentId = ref('')
const localSessionWorkspace = ref('')
const localSessionId = ref('')
const bindings = ref<ChannelBinding[]>([])
const connectors = ref<ConnectorDefinition[]>([])
const providersConfig = ref<AIProvidersConfig>({
  providers: [],
  activeProviderId: '',
  enabledProviderIds: []
})
const skills = ref<SkillInfo[]>([])
const agentTools = ref<ToolCatalogEntry[]>([])
const statusMessage = ref('')
let providerChangeCleanup: (() => void) | null = null
let skillsChangeCleanup: (() => void) | null = null
let workspaceChangeCleanup: (() => void) | null = null

const draftAgent = reactive({
  id: '',
  name: '',
  icon: 'svg:bot',
  description: '',
  systemPrompt: '',
  providerId: '',
  modelId: '',
  reasoningStrength: 'medium' as AgentReasoningStrength,
  skillIds: [] as string[],
  allowedTools: [] as string[],
  deniedTools: [] as string[],
  memoryScopes: ['user', 'agent', 'project'] as AgentMemoryScope[],
  allowUserTraits: true,
  allowAgentSkills: true,
  allowSteps: true,
  allowKnowledge: true,
  autoReplyEnabled: false,
  autoReplyRequireMention: true
})

const draftGroup = reactive({
  id: '',
  name: '',
  icon: 'svg:users',
  description: '',
  coordinatorAgentId: '',
  memberAgentIds: [] as string[],
  maxRounds: 3,
  maxParallelWorkers: 2,
  sharedMemoryScopes: ['group'] as Array<'group' | 'project' | 'channel'>
})

const draftBinding = reactive({
  id: '',
  connectorType: 'custom' as ConnectorType,
  name: '',
  externalChannelId: '',
  externalThreadId: '',
  boundConversationId: '',
  boundGroupId: '',
  defaultAgentId: '',
  targetProjectId: '',
  incomingSecret: '',
  outgoingWebhookUrl: '',
  appId: '',
  appSecret: '',
  verificationToken: '',
  encryptKey: '',
  botUserId: '',
  autoReply: false,
  requireApprovalForRiskyTools: true
})

const bindingTest = reactive({
  text: t('settings.agentWorkspace.bindingTestDefaultText'),
  running: false,
  result: ''
})

const currentDraft = { agents: draftAgent, groups: draftGroup, bindings: draftBinding }[section]
const initialDraft = ref(JSON.stringify(currentDraft))
const draftModified = computed(() => JSON.stringify(currentDraft) !== initialDraft.value)
const agentModified = computed(() => section === 'agents' && draftModified.value)

function rememberDraft () {
  initialDraft.value = JSON.stringify(currentDraft)
}

function canLeave (): boolean {
  const modified = showBuilder.value ? Boolean(brief.value.trim()) : draftModified.value
  return loading.value || !modified || window.confirm(t('settings.agentWorkspace.discardChanges'))
}

defineExpose({ canLeave })

const selectedConnector = computed(() => {
  return connectors.value.find(connector => connector.id === draftBinding.connectorType) || null
})

const bindingWebhookUrl = computed(() => {
  const bindingPart = draftBinding.id || ':bindingId'
  return `http://localhost:19527/api/im/webhook/${draftBinding.connectorType}/${bindingPart}`
})

const bindingOpenClawUrl = computed(() => {
  const bindingPart = draftBinding.id || ':bindingId'
  return `http://localhost:19527/api/im/openclaw/${bindingPart}`
})

let statusTimeout: ReturnType<typeof setTimeout> | undefined
function setStatus (message: string) {
  clearTimeout(statusTimeout)
  statusMessage.value = message
  if (message) statusTimeout = setTimeout(() => { statusMessage.value = '' }, 5000)
}

async function runAction (action: () => Promise<void>) {
  if (busy.value) return
  busy.value = true
  setStatus('')
  try {
    await action()
  } catch (error) {
    setStatus(error instanceof Error ? error.message : String(error))
  } finally {
    busy.value = false
  }
}

const entries = computed(() => {
  if (section === 'agents') {
    return agents.value.map(agent => ({
      id: agent.id, name: agent.name, icon: agent.icon || 'svg:bot',
      description: agent.description || agent.modelId || t('settings.agentWorkspace.defaultModel'),
      active: !showBuilder.value && draftAgent.id === agent.id,
      select: () => { if (canLeave()) loadAgentIntoDraft(agent) }
    }))
  }
  if (section === 'groups') {
    return groups.value.map(group => ({
      id: group.id, name: group.name, icon: group.icon || 'svg:users',
      description: group.description || t('settings.agentWorkspace.noDescription'),
      active: draftGroup.id === group.id, select: () => { if (canLeave()) loadGroupIntoDraft(group) }
    }))
  }
  return bindings.value.map(binding => ({
    id: binding.id, name: binding.name || binding.externalChannelId || binding.id, icon: 'svg:plug',
    description: [binding.connectorType, t(binding.autoReply ? 'settings.agentWorkspace.autoReply' : 'settings.agentWorkspace.receiveOnly'),
      agents.value.find(agent => agent.id === binding.defaultAgentId)?.name ||
      groups.value.find(group => group.id === binding.boundGroupId)?.name].filter(Boolean).join(' · '),
    active: draftBinding.id === binding.id, select: () => { if (canLeave()) loadBindingIntoDraft(binding) }
  }))
})
const visibleEntries = computed(() => {
  const term = query.value.trim().toLowerCase()
  return term ? entries.value.filter(row => (row.name + ' ' + row.description).toLowerCase().includes(term)) : entries.value
})

function changeEntry (event: Event) {
  const select = event.target as HTMLSelectElement
  entries.value.find(entry => entry.id === select.value)?.select()
  // Restore the visible selection if the user cancelled discarding changes.
  select.value = entries.value.find(entry => entry.active)?.id || ''
}

function createEntry () {
  if (!canLeave()) return
  if (section === 'agents') {
    showBuilder.value = true
  } else if (section === 'groups') {
    resetGroupDraft()
  } else {
    resetBindingDraft()
  }
  query.value = ''
  setStatus('')
}

function editBlueprint (draft?: AgentBlueprint) {
  resetAgentDraft()
  if (draft) Object.assign(draftAgent, draft)
  else draftAgent.systemPrompt = brief.value.trim()
  showBuilder.value = false
}

function duplicateAgent () {
  draftAgent.id = ''
  draftAgent.name = t('settings.agentWorkspace.copyName', { name: draftAgent.name })
}

function confirmDelete () {
  confirmRemoval.value = false
  void runAction({ agents: removeAgent, groups: removeGroup, bindings: removeBinding }[section])
}

function toggleStringValue<T extends string> (collection: T[], value: T): T[] {
  return collection.includes(value)
    ? collection.filter(item => item !== value)
    : [...collection, value]
}

const selectedProvider = computed(() => {
  return languageProviders.value.find(provider => provider.id === draftAgent.providerId) || null
})
const languageProviders = computed(() => providersConfig.value.providers.flatMap(provider => {
  const models = languageModels(provider)
  return models.length ? [{ ...provider, models, activeModel: models.includes(provider.activeModel) ? provider.activeModel : models[0] }] : []
}))
const draftIsLocalAgent = computed(() => agents.value.some(agent => agent.id === draftAgent.id && agent.providerId === 'local-cli'))

const availableModels = computed(() => {
  return selectedProvider.value?.models || []
})

// Keep saved restrictions visible and editable while catalogs are unavailable.
function includeSavedOptions (options: { value: string; label: string; description?: string }[], saved: string[]) {
  const known = new Set(options.map(item => item.value))
  for (const value of new Set(saved)) {
    if (!known.has(value)) options.push({ value, label: value })
  }
  return options
}

const skillOptions = computed(() => {
  return includeSavedOptions(skills.value.map(skill => ({
    value: skill.id,
    label: skillLabel(skill),
    description: skill.description
  })), draftAgent.skillIds)
})

const toolOptions = computed(() => {
  return includeSavedOptions(agentTools.value.map(tool => ({
    value: tool.name,
    label: tool.name,
    description: tool.description
  })), [...draftAgent.allowedTools, ...draftAgent.deniedTools])
})

function getDefaultProviderSelection (): { providerId: string; modelId: string } {
  const provider = languageProviders.value.find(item => item.id === providersConfig.value.activeProviderId)
    || languageProviders.value.find(item => providersConfig.value.enabledProviderIds.includes(item.id))
    || languageProviders.value[0]

  if (!provider) {
    return { providerId: '', modelId: '' }
  }

  return {
    providerId: provider.id,
    modelId: provider.activeModel || provider.models[0] || ''
  }
}

function resetAgentDraft () {
  const defaults = getDefaultProviderSelection()
  draftAgent.id = ''
  draftAgent.name = ''
  draftAgent.icon = 'svg:bot'
  draftAgent.description = ''
  draftAgent.systemPrompt = ''
  draftAgent.providerId = defaults.providerId
  draftAgent.modelId = defaults.modelId
  draftAgent.reasoningStrength = 'medium'
  draftAgent.skillIds = []
  draftAgent.allowedTools = []
  draftAgent.deniedTools = []
  draftAgent.memoryScopes = ['user', 'agent', 'project']
  draftAgent.allowUserTraits = true
  draftAgent.allowAgentSkills = true
  draftAgent.allowSteps = true
  draftAgent.allowKnowledge = true
  draftAgent.autoReplyEnabled = false
  draftAgent.autoReplyRequireMention = true
  rememberDraft()
}

function loadAgentIntoDraft (agent: AgentDefinition) {
  showBuilder.value = false
  brief.value = ''

  draftAgent.id = agent.id
  draftAgent.name = agent.name
  draftAgent.icon = normalizeUiIcon(agent.icon || 'svg:bot')
  draftAgent.description = agent.description
  draftAgent.systemPrompt = agent.systemPrompt
  draftAgent.providerId = agent.providerId || ''
  draftAgent.modelId = agent.modelId || ''
  draftAgent.reasoningStrength = agent.reasoningStrength || 'medium'
  draftAgent.skillIds = [...agent.skillIds]
  draftAgent.allowedTools = [...(agent.allowedTools || [])]
  draftAgent.deniedTools = [...(agent.deniedTools || [])]
  draftAgent.memoryScopes = [...agent.memoryScopes]
  draftAgent.allowUserTraits = agent.memoryWritePolicy.allowUserTraits
  draftAgent.allowAgentSkills = agent.memoryWritePolicy.allowAgentSkills
  draftAgent.allowSteps = agent.memoryWritePolicy.allowSteps
  draftAgent.allowKnowledge = agent.memoryWritePolicy.allowKnowledge
  draftAgent.autoReplyEnabled = agent.autoReplyPolicy?.enabled ?? false
  draftAgent.autoReplyRequireMention = agent.autoReplyPolicy?.requireMention ?? true
  rememberDraft()
}

function resetGroupDraft () {
  draftGroup.id = ''
  draftGroup.name = ''
  draftGroup.icon = 'svg:users'
  draftGroup.description = ''
  draftGroup.coordinatorAgentId = ''
  draftGroup.memberAgentIds = []
  draftGroup.maxRounds = 3
  draftGroup.maxParallelWorkers = 2
  draftGroup.sharedMemoryScopes = ['group']
  rememberDraft()
}

function loadGroupIntoDraft (group?: AgentGroupDefinition | null) {
  if (!group) {
    resetGroupDraft()
    return
  }

  draftGroup.id = group.id
  draftGroup.name = group.name
  draftGroup.icon = normalizeUiIcon(group.icon || 'svg:users')
  draftGroup.description = group.description || ''
  draftGroup.coordinatorAgentId = group.coordinatorAgentId
  draftGroup.memberAgentIds = [...group.memberAgentIds]
  draftGroup.maxRounds = group.maxRounds
  draftGroup.maxParallelWorkers = group.maxParallelWorkers
  draftGroup.sharedMemoryScopes = [...group.sharedMemoryScopes]
  rememberDraft()
}

function resetBindingDraft () {
  draftBinding.id = ''
  draftBinding.connectorType = 'custom'
  draftBinding.name = ''
  draftBinding.externalChannelId = ''
  draftBinding.externalThreadId = ''
  draftBinding.boundConversationId = ''
  draftBinding.boundGroupId = ''
  draftBinding.defaultAgentId = ''
  draftBinding.targetProjectId = ''
  draftBinding.incomingSecret = ''
  draftBinding.outgoingWebhookUrl = ''
  draftBinding.appId = ''
  draftBinding.appSecret = ''
  draftBinding.verificationToken = ''
  draftBinding.encryptKey = ''
  draftBinding.botUserId = ''
  draftBinding.autoReply = false
  draftBinding.requireApprovalForRiskyTools = true
  bindingTest.result = ''
  rememberDraft()
}

function loadBindingIntoDraft (binding?: ChannelBinding | null) {
  if (!binding) {
    resetBindingDraft()
    return
  }

  draftBinding.id = binding.id
  draftBinding.connectorType = binding.connectorType
  draftBinding.name = binding.name || ''
  draftBinding.externalChannelId = binding.externalChannelId
  draftBinding.externalThreadId = binding.externalThreadId || ''
  draftBinding.boundConversationId = binding.boundConversationId || ''
  draftBinding.boundGroupId = binding.boundGroupId || ''
  draftBinding.defaultAgentId = binding.defaultAgentId || ''
  draftBinding.targetProjectId = binding.targetProjectId || ''
  draftBinding.incomingSecret = binding.incomingSecret || ''
  draftBinding.outgoingWebhookUrl = binding.outgoingWebhookUrl || ''
  draftBinding.appId = binding.appId || ''
  draftBinding.appSecret = binding.appSecret || ''
  draftBinding.verificationToken = binding.verificationToken || ''
  draftBinding.encryptKey = binding.encryptKey || ''
  draftBinding.botUserId = binding.botUserId || ''
  draftBinding.autoReply = binding.autoReply
  draftBinding.requireApprovalForRiskyTools = binding.requireApprovalForRiskyTools
  bindingTest.result = ''
  rememberDraft()
}

async function loadAgents () {
  if (!window.electronAPI?.listAgents) return
  agents.value = await window.electronAPI.listAgents()
  if (section !== 'agents' || !draftAgent.id || showBuilder.value || draftModified.value) return
  const updated = agents.value.find(agent => agent.id === draftAgent.id)
  if (updated) loadAgentIntoDraft(updated)
  else selectInitialAgent()
}

async function loadGroups () {
  if (!window.electronAPI?.listAgentGroups) return
  const next = await window.electronAPI.listAgentGroups()
  const previous = groups.value.find(group => group.id === draftGroup.id)
  const updated = next.find(group => group.id === draftGroup.id)
  groups.value = next
  if (section !== 'groups' || !draftGroup.id) return
  if (!draftModified.value) {
    loadGroupIntoDraft(updated ?? next[0])
  } else if (previous && updated) {
    // Joining a local agent also changes the roster outside this form. Merge
    // just the changed members so an in-progress name or settings edit survives.
    const added = updated.memberAgentIds.filter(id => !previous.memberAgentIds.includes(id))
    draftGroup.memberAgentIds = [...new Set([
      ...draftGroup.memberAgentIds.filter(id => !previous.memberAgentIds.includes(id) || updated.memberAgentIds.includes(id)),
      ...added
    ])]
    const baseline = JSON.parse(initialDraft.value) as typeof draftGroup
    baseline.memberAgentIds = updated.memberAgentIds
    initialDraft.value = JSON.stringify(baseline)
  }
}

function onLocalAgentsToggle (event: Event) {
  if ((event.target as HTMLDetailsElement).open && !localAgents.value.length && !localAgentsLoading.value) {
    void discoverLocalAgents()
  }
}

async function discoverLocalAgents () {
  if (!window.electronAPI?.discoverLocalAgents) return
  localAgentsLoading.value = true
  try {
    localAgents.value = await window.electronAPI.discoverLocalAgents()
  } catch (error) {
    setStatus((error as Error).message)
  } finally {
    localAgentsLoading.value = false
  }
}

async function joinLocalAgent (agentId: string) {
  if (!draftGroup.id || !window.electronAPI?.joinLocalAgentGroup) return
  try {
    const result = await window.electronAPI.joinLocalAgentGroup(agentId, draftGroup.id)
    await Promise.all([loadAgents(), loadGroups()])
    setStatus(t('settings.agentWorkspace.localAgentJoined', { name: result.agent.name }))
  } catch (error) {
    setStatus((error as Error).message)
  }
}

async function discoverSessionsForAgent (agentId: string) {
  if (!window.electronAPI?.listLocalAgentSessions) return
  localSessionAgentId.value = agentId
  localSessions.value = []
  localSessionId.value = ''
  const workspace = localSessionWorkspace.value.trim()
  if (!workspace) {
    setStatus(t('settings.agentWorkspace.localSessionWorkspaceRequired'))
    return
  }
  localSessionsLoading.value = true
  try {
    const sessions = await window.electronAPI.listLocalAgentSessions(agentId, workspace)
    if (localSessionAgentId.value !== agentId || localSessionWorkspace.value.trim() !== workspace) return
    localSessions.value = sessions
    if (localSessions.value.length === 0) setStatus(t('settings.agentWorkspace.noLocalSessions'))
  } catch (error) {
    setStatus((error as Error).message)
  } finally {
    localSessionsLoading.value = false
  }
}

async function resumeLocalSession () {
  if (!draftGroup.id || !localSessionId.value || !window.electronAPI?.resumeLocalAgentInGroup) return
  try {
    const result = await window.electronAPI.resumeLocalAgentInGroup(localSessionAgentId.value, draftGroup.id, localSessionId.value, localSessionWorkspace.value.trim())
    await Promise.all([loadAgents(), loadGroups()])
    setStatus(t('settings.agentWorkspace.localSessionJoined', { name: result.agent.name }))
  } catch (error) {
    setStatus((error as Error).message)
  }
}

async function pickLocalSessionWorkspace () {
  const result = await window.electronAPI?.pickFolderWorkspace?.()
  if (!result?.rootPath) return
  localSessionWorkspace.value = result.rootPath
  if (localSessionAgentId.value) await discoverSessionsForAgent(localSessionAgentId.value)
}

async function loadBindings () {
  if (!window.electronAPI?.listChannelBindings) return
  bindings.value = await window.electronAPI.listChannelBindings()
  if (!draftBinding.id || draftModified.value) return
  loadBindingIntoDraft(bindings.value.find(binding => binding.id === draftBinding.id) ?? bindings.value[0])
}

async function loadConnectors () {
  if (window.electronAPI?.listImConnectors) connectors.value = await window.electronAPI.listImConnectors()
}

async function loadProvidersCatalog () {
  if (!window.electronAPI?.getProviders) return
  providersConfig.value = await window.electronAPI.getProviders()
  if (!draftAgent.id && !draftAgent.providerId && !draftModified.value) {
    const defaults = getDefaultProviderSelection()
    draftAgent.providerId = defaults.providerId
    draftAgent.modelId = defaults.modelId
    rememberDraft()
  }
}

async function loadSkillsCatalog () {
  if (!window.electronAPI?.listSkills) return
  skills.value = persistentSkillOptions(await window.electronAPI.listSkills())
}

async function loadToolCatalog () {
  if (!window.electronAPI?.listAgentToolDefinitions) return
  agentTools.value = await window.electronAPI.listAgentToolDefinitions()
}

async function loadPage (entity?: WorkspaceEntity) {
  const tasks: Promise<void>[] = []
  if (!entity || entity === 'agent') tasks.push(loadAgents())
  if (section !== 'agents' && (!entity || entity === 'group')) tasks.push(loadGroups())
  if (section === 'bindings') {
    if (!entity || entity === 'binding') tasks.push(loadBindings())
    if (!entity) tasks.push(loadConnectors())
  }
  if (section === 'agents' && !entity) {
    tasks.push(loadProvidersCatalog(), loadSkillsCatalog(), loadToolCatalog())
  }
  const results = await Promise.allSettled(tasks)
  const failure = results.find(result => result.status === 'rejected')
  if (failure) throw failure.reason
}

function reportLoadError (error: unknown) {
  setStatus(error instanceof Error ? error.message : String(error))
}

async function saveAgent (chat = false) {
  if (!draftAgent.name.trim()) {
    setStatus(t('settings.agentWorkspace.nameRequired'))
    return
  }
  if (chat && draftAgent.id && !agentModified.value) {
    emit('start-chat', draftAgent.id)
    return
  }
  if (!window.electronAPI?.saveAgent) return
  const saved = await window.electronAPI.saveAgent({
    id: draftAgent.id || undefined,
    name: draftAgent.name.trim(),
    icon: draftAgent.icon.trim() || undefined,
    description: draftAgent.description,
    systemPrompt: draftAgent.systemPrompt,
    providerId: draftAgent.providerId || undefined,
    modelId: draftAgent.modelId || undefined,
    reasoningStrength: draftAgent.reasoningStrength,
    skillIds: [...draftAgent.skillIds],
    allowedTools: [...draftAgent.allowedTools],
    deniedTools: [...draftAgent.deniedTools],
    memoryScopes: [...draftAgent.memoryScopes],
    memoryWritePolicy: {
      allowUserTraits: draftAgent.allowUserTraits,
      allowAgentSkills: draftAgent.allowAgentSkills,
      allowSteps: draftAgent.allowSteps,
      allowKnowledge: draftAgent.allowKnowledge
    },
    autoReplyPolicy: {
      enabled: draftAgent.autoReplyEnabled,
      requireMention: draftAgent.autoReplyRequireMention
    }
  })
  loadAgentIntoDraft(saved)
  query.value = ''
  if (chat) {
    emit('start-chat', saved.id)
    return
  }
  await loadAgents()
  setStatus(t('settings.agentWorkspace.agentSaved', { name: saved.name }))
}

async function removeAgent () {
  if (!draftAgent.id || !window.electronAPI?.deleteAgent) return
  const deleted = await window.electronAPI.deleteAgent(draftAgent.id)
  if (!deleted) {
    setStatus(t('settings.agentWorkspace.agentDeleteBlocked'))
    return
  }
  await loadAgents()
  query.value = ''
  selectInitialAgent()
  setStatus(t('settings.agentWorkspace.agentDeleted'))
}

async function saveGroup () {
  if (!draftGroup.name.trim()) {
    setStatus(t('settings.agentWorkspace.groupNameRequired'))
    return
  }
  if (![draftGroup.maxRounds, draftGroup.maxParallelWorkers].every(n => Number.isInteger(n) && n >= 1 && n <= 5)) {
    setStatus(t('settings.agentWorkspace.groupLimits'))
    return
  }
  if (!window.electronAPI?.saveAgentGroup) return
  const saved = await window.electronAPI.saveAgentGroup({
    id: draftGroup.id || undefined,
    name: draftGroup.name.trim(),
    icon: draftGroup.icon.trim() || undefined,
    description: draftGroup.description.trim(),
    coordinatorAgentId: draftGroup.coordinatorAgentId,
    memberAgentIds: [...draftGroup.memberAgentIds],
    maxRounds: draftGroup.maxRounds,
    maxParallelWorkers: draftGroup.maxParallelWorkers,
    sharedMemoryScopes: [...draftGroup.sharedMemoryScopes]
  })
  query.value = ''
  loadGroupIntoDraft(saved)
  await loadGroups()
  setStatus(t('settings.agentWorkspace.groupSaved', { name: saved.name }))
}

async function removeGroup () {
  if (!draftGroup.id || !window.electronAPI?.deleteAgentGroup) return
  try {
    if (!await window.electronAPI.deleteAgentGroup(draftGroup.id)) {
      setStatus(t('settings.agentWorkspace.groupDeleteFailed'))
      return
    }
    await loadGroups()
    loadGroupIntoDraft(groups.value[0])
    query.value = ''
    setStatus(t('settings.agentWorkspace.groupDeleted'))
  } catch (error) {
    setStatus(error instanceof Error ? error.message : t('settings.agentWorkspace.groupDeleteFailed'))
  }
}

async function saveBinding () {
  if (!draftBinding.externalChannelId.trim()) {
    setStatus(t('settings.agentWorkspace.channelRequired'))
    return
  }
  if (!window.electronAPI?.saveChannelBinding) return
  const saved = await window.electronAPI.saveChannelBinding({
    id: draftBinding.id || undefined,
    connectorType: draftBinding.connectorType,
    name: draftBinding.name || undefined,
    externalChannelId: draftBinding.externalChannelId.trim(),
    externalThreadId: draftBinding.externalThreadId || undefined,
    boundConversationId: draftBinding.boundConversationId || undefined,
    boundGroupId: draftBinding.boundGroupId || undefined,
    defaultAgentId: draftBinding.defaultAgentId || undefined,
    targetProjectId: draftBinding.targetProjectId || undefined,
    incomingSecret: draftBinding.incomingSecret || undefined,
    outgoingWebhookUrl: draftBinding.outgoingWebhookUrl || undefined,
    appId: draftBinding.appId || undefined,
    appSecret: draftBinding.appSecret || undefined,
    verificationToken: draftBinding.verificationToken || undefined,
    encryptKey: draftBinding.encryptKey || undefined,
    botUserId: draftBinding.botUserId || undefined,
    autoReply: draftBinding.autoReply,
    requireApprovalForRiskyTools: draftBinding.requireApprovalForRiskyTools
  })
  query.value = ''
  loadBindingIntoDraft(saved)
  await loadBindings()
  setStatus(t('settings.agentWorkspace.bindingSaved', { channel: saved.externalChannelId }))
}

async function removeBinding () {
  if (!draftBinding.id || !window.electronAPI?.deleteChannelBinding) return
  const deleted = await window.electronAPI.deleteChannelBinding(draftBinding.id)
  if (!deleted) {
    setStatus(t('settings.agentWorkspace.bindingDeleteFailed'))
    return
  }
  await loadBindings()
  loadBindingIntoDraft(bindings.value[0])
  query.value = ''
  setStatus(t('settings.agentWorkspace.bindingDeleted'))
}

async function testBindingReply () {
  if (!draftBinding.id || !window.electronAPI?.testChannelBinding || bindingTest.running || draftModified.value) return
  const id = draftBinding.id
  bindingTest.running = true
  bindingTest.result = ''
  try {
    const result = await window.electronAPI.testChannelBinding(id, bindingTest.text)
    if (id !== draftBinding.id) return
    bindingTest.result = result.reply || t('settings.agentWorkspace.noReplyGenerated')
    setStatus(t('settings.agentWorkspace.bindingTestDone'))
  } catch (error) {
    if (id !== draftBinding.id) return
    bindingTest.result = t('settings.agentWorkspace.bindingTestFailedWithMessage', { message: (error as Error).message })
    setStatus(t('settings.agentWorkspace.bindingTestFailed'))
  } finally {
    bindingTest.running = false
  }
}


function selectInitialAgent () {
  const first = agents.value.find(agent => agent.id !== 'agent_default')
  if (first) loadAgentIntoDraft(first)
  else {
    resetAgentDraft()
    showBuilder.value = true
  }
}

onMounted(() => {
  void runAction(loadPage).then(() => {
    if (section === 'agents' && !showBuilder.value) selectInitialAgent()
    if (section === 'groups') {
      if (newGroupOnOpen) resetGroupDraft()
      else loadGroupIntoDraft(groups.value[0])
    }
    if (section === 'bindings') loadBindingIntoDraft(bindings.value[0])
    loading.value = false
  })

  if (section === 'agents' && window.electronAPI?.onProvidersChanged) {
    providerChangeCleanup = window.electronAPI.onProvidersChanged(() => {
      void loadProvidersCatalog().catch(reportLoadError)
    })
  }

  if (section === 'agents' && window.electronAPI?.onSkillsChanged) {
    skillsChangeCleanup = window.electronAPI.onSkillsChanged(() => {
      void loadSkillsCatalog().catch(reportLoadError)
    })
  }

  if (window.electronAPI?.onAgentWorkspaceChanged) {
    workspaceChangeCleanup = window.electronAPI.onAgentWorkspaceChanged((event) => {
      void loadPage(event.entity).catch(reportLoadError)
    })
  }

})

onUnmounted(() => {
  clearTimeout(statusTimeout)
  providerChangeCleanup?.()
  skillsChangeCleanup?.()
  workspaceChangeCleanup?.()
})

if (section === 'agents') {
  // Apply a provider's default before loadAgentIntoDraft restores the saved model.
  watch(() => draftAgent.providerId, () => {
    if (!draftIsLocalAgent.value) draftAgent.modelId = selectedProvider.value?.activeModel || ''
  }, { flush: 'sync' })
} else if (section === 'groups') {
  watch(() => draftGroup.id, () => {
    localSessionAgentId.value = ''
    localSessionWorkspace.value = ''
  })
  watch(localSessionWorkspace, () => {
    localSessionId.value = ''
    localSessions.value = []
  })
} else {
  watch(() => draftBinding.id, () => {
    bindingTest.text = t('settings.agentWorkspace.bindingTestDefaultText')
  })
}

</script>

<template>
  <div class="workspace-panel" :data-section="section" :aria-busy="busy">
    <div class="panel-header">
      <h2>{{ $t(page.title) }}</h2>
      <div v-if="!loading" class="header-actions">
        <UiButton variant="ghost" size="icon-sm" :title="$t('settings.agentWorkspace.refresh')"
          :aria-label="$t('settings.agentWorkspace.refresh')" :disabled="busy"
          @click="runAction(loadPage)">
          <UiIcon name="refresh" />
        </UiButton>
        <UiButton v-if="showBuilder && agents.length" variant="secondary"
          size="sm" :disabled="busy" @click="canLeave() && loadAgentIntoDraft(agents.find(agent => agent.id === draftAgent.id) || agents[0])">
          <UiIcon name="arrow-left" />{{ $t('settings.agentWorkspace.viewAgents') }}
        </UiButton>
        <UiButton v-else-if="currentDraft.id" variant="default" size="sm"
          :class="{ 'new-agent-btn': section === 'agents' }" :disabled="busy" @click="createEntry">
          <UiIcon :name="section === 'agents' ? 'sparkles' : 'pencil'" />{{ $t(page.create) }}
        </UiButton>
      </div>
    </div>

    <p v-if="statusMessage" class="workspace-status" role="status">{{ statusMessage }}</p>
    <p v-if="loading" role="status">{{ $t('common.loading') }}</p>
    <div v-else class="workspace-grid" :class="{ 'has-entries': entries.length }" :inert="busy">
      <aside v-if="entries.length" class="list-panel">
        <UiInput v-if="entries.length > 4 || query" v-model="query" variant="search"
          :placeholder="$t('settings.agentWorkspace.searchItems')" :aria-label="$t('settings.agentWorkspace.searchItems')" />
        <div class="entry-list">
          <UiButton v-for="entry in visibleEntries" :key="entry.id" variant="ghost" size="row"
            class="list-item" :class="{ active: entry.active }" :aria-pressed="entry.active"
            :title="entry.name + ' · ' + entry.description" @click="!entry.active && entry.select()">
            <AgentAvatar :icon="entry.icon" />
            <span class="list-item-copy">
              <strong>{{ entry.name }}</strong>
              <span>{{ entry.description }}</span>
            </span>
          </UiButton>
          <p v-if="!visibleEntries.length" class="empty-search">{{ $t('settings.agentWorkspace.emptySearch') }}</p>
        </div>
      </aside>
      <div v-if="entries.length" class="compact-list">
        <UiNativeSelect as-child>
          <select :aria-label="$t(page.title)" :value="entries.find(entry => entry.active)?.id || ''" @change="changeEntry">
            <option value="" disabled>{{ $t(page.create) }}</option>
            <option v-for="entry in entries" :key="entry.id" :value="entry.id">{{ entry.name }}</option>
          </select>
        </UiNativeSelect>
      </div>

      <AgentBuilder v-if="showBuilder" v-model="brief"
        :selection="getDefaultProviderSelection()" @edit="editBlueprint" />
      <section v-else-if="section === 'agents'" :key="'Agent-' + draftAgent.id" class="editor-panel agent-editor">
        <div class="editor-fields">
          <div class="editor-title">
            <UiButton v-if="!draftAgent.id" variant="ghost" size="sm" class="builder-back"
              @click="createEntry">
              <UiIcon name="arrow-left" />{{ $t('settings.agentWorkspace.backToBuilder') }}
            </UiButton>
            <template v-else>
              <h3>{{ draftAgent.name }}</h3>
              <UiButton v-if="!draftIsLocalAgent" variant="ghost" size="sm" @click="duplicateAgent">
                <UiIcon name="copy" />{{ $t('settings.agentWorkspace.copyAgent') }}
              </UiButton>
            </template>
          </div>
          <div class="identity-fields">
            <div class="icon-field">
              <span>{{ $t('settings.agentWorkspace.icon') }}</span>
              <UiIconPicker v-model="draftAgent.icon" />
            </div>
            <label class="agent-name">
              <span>{{ $t('settings.agentWorkspace.name') }}</span>
              <UiInput v-model="draftAgent.name" required :placeholder="$t('settings.agentWorkspace.agentNamePlaceholder')" />
            </label>
          </div>
          <label>
            <span>{{ $t('settings.agentWorkspace.descriptionLabel') }}</span>
            <UiInput v-model="draftAgent.description" :placeholder="$t('settings.agentWorkspace.agentDescriptionPlaceholder')" />
          </label>
          <label class="agent-prompt">
            <span>{{ $t('settings.agentWorkspace.systemPrompt') }}</span>
            <UiTextarea v-model="draftAgent.systemPrompt" rows="6" :placeholder="$t('settings.agentWorkspace.systemPromptPlaceholder')" />
          </label>

          <details class="agent-advanced">
            <summary>
              <UiIcon name="settings" />
              {{ $t('settings.agentWorkspace.advanced') }}
              <span>{{ draftAgent.modelId || $t('settings.agentWorkspace.defaultModel') }}</span>
              <UiIcon name="chevron-right" class="disclosure-icon" />
            </summary>
            <div class="advanced-fields">
              <h3>{{ $t('settings.agentWorkspace.modelSettings') }}</h3>
              <div class="form-grid three-col">
                <label>
                  <span>{{ $t('settings.agentWorkspace.reasoningStrength') }}</span>
                  <UiNativeSelect as-child><select v-model="draftAgent.reasoningStrength" class="input">
                    <option v-for="(key, value) in reasoningOptions" :key="value" :value="value">{{ $t(key) }}</option>
                  </select></UiNativeSelect>
                </label>
                <label>
                  <span>{{ $t('settings.agentWorkspace.modelProvider') }}</span>
                  <UiNativeSelect as-child><select v-model="draftAgent.providerId" class="input" :disabled="draftIsLocalAgent">
                    <option v-if="draftIsLocalAgent" value="local-cli">{{ $t('settings.agentWorkspace.localAgents') }}</option>
                    <option v-else-if="draftAgent.providerId && !selectedProvider" :value="draftAgent.providerId">{{ draftAgent.providerId }}</option>
                    <option value="">{{ $t('settings.agentWorkspace.selectProvider') }}</option>
                    <option v-for="provider in languageProviders" :key="provider.id" :value="provider.id">{{ provider.name }}</option>
                  </select></UiNativeSelect>
                </label>
                <label>
                  <span>{{ $t('settings.agentWorkspace.model') }}</span>
                  <UiNativeSelect as-child><select v-model="draftAgent.modelId" class="input" :disabled="!draftAgent.providerId || draftIsLocalAgent">
                    <option v-if="draftAgent.modelId && !availableModels.includes(draftAgent.modelId)" :value="draftAgent.modelId">{{ draftAgent.modelId }}</option>
                    <option value="">{{ $t('settings.agentWorkspace.selectModel') }}</option>
                    <option v-for="model in availableModels" :key="model" :value="model">{{ model }}</option>
                  </select></UiNativeSelect>
                </label>
              </div>
              <h3>{{ $t('settings.agentWorkspace.accessSettings') }}</h3>
              <div class="form-grid three-col multi-select-grid">
                <MultiSelectDropdown
                  v-model="draftAgent.skillIds"
                  :label="$t('settings.agentWorkspace.defaultSkills')"
                  :placeholder="$t('settings.agentWorkspace.selectSkills')"
                  :search-placeholder="$t('settings.agentWorkspace.searchSkill')"
                  :empty-text="$t('settings.agentWorkspace.noInstalledSkills')"
                  :options="skillOptions"
                />
                <MultiSelectDropdown
                  v-model="draftAgent.allowedTools"
                  :label="$t('settings.agentWorkspace.allowedTools')"
                  :placeholder="$t('settings.agentWorkspace.emptyMeansUnlimited')"
                  :search-placeholder="$t('settings.agentWorkspace.searchTool')"
                  :empty-text="$t('settings.agentWorkspace.noTools')"
                  :options="toolOptions"
                />
                <MultiSelectDropdown
                  v-model="draftAgent.deniedTools"
                  :label="$t('settings.agentWorkspace.deniedTools')"
                  :placeholder="$t('settings.agentWorkspace.selectDisabledTools')"
                  :search-placeholder="$t('settings.agentWorkspace.searchTool')"
                  :empty-text="$t('settings.agentWorkspace.noTools')"
                  :options="toolOptions"
                />
              </div>
              <h3>{{ $t('settings.agentWorkspace.memorySettings') }}</h3>
              <p class="text-ui-caption text-ui-muted leading-relaxed">{{ $t('settings.agentWorkspace.memoryScopeHelp') }}</p>
              <div class="check-grid">
                <div>
                  <h3>{{ $t('settings.agentWorkspace.memoryScopes') }}</h3>
                  <label v-for="scope in ['user', 'agent', 'project', 'group', 'channel']" :key="scope" class="check-row">
                    <UiCheckbox as-child><input
                      :checked="draftAgent.memoryScopes.includes(scope as AgentMemoryScope)"
                      type="checkbox"
                      @change="draftAgent.memoryScopes = toggleStringValue(draftAgent.memoryScopes, scope as AgentMemoryScope)"
                    ></UiCheckbox>
                    <span>{{ $t(scopeLabels[scope as AgentMemoryScope]) }}</span>
                  </label>
                </div>

                <div>
                  <h3>{{ $t('settings.agentWorkspace.memoryWritePolicy') }}</h3>
                  <label class="check-row"><UiCheckbox as-child><input v-model="draftAgent.allowUserTraits" type="checkbox"></UiCheckbox><span>{{ $t('settings.agentWorkspace.keepUserTraits') }}</span></label>
                  <label class="check-row"><UiCheckbox as-child><input v-model="draftAgent.allowAgentSkills" type="checkbox"></UiCheckbox><span>{{ $t('settings.agentWorkspace.keepAgentSkills') }}</span></label>
                  <label class="check-row"><UiCheckbox as-child><input v-model="draftAgent.allowSteps" type="checkbox"></UiCheckbox><span>{{ $t('settings.agentWorkspace.keepImportantSteps') }}</span></label>
                  <label class="check-row"><UiCheckbox as-child><input v-model="draftAgent.allowKnowledge" type="checkbox"></UiCheckbox><span>{{ $t('settings.agentWorkspace.keepKnowledge') }}</span></label>
                </div>

                <div>
                  <h3>{{ $t('settings.agentWorkspace.autoReply') }}</h3>
                  <label class="check-row"><UiCheckbox as-child><input v-model="draftAgent.autoReplyEnabled" type="checkbox"></UiCheckbox><span>{{ $t('settings.agentWorkspace.enableAutoReply') }}</span></label>
                  <label class="check-row"><UiCheckbox as-child><input v-model="draftAgent.autoReplyRequireMention" :disabled="!draftAgent.autoReplyEnabled" type="checkbox"></UiCheckbox><span>{{ $t('settings.agentWorkspace.requireMention') }}</span></label>
                </div>
              </div>
              <p class="text-ui-caption text-ui-muted leading-relaxed">{{ $t('settings.agentWorkspace.memoryScopeOrder') }}</p>
            </div>
          </details>
        </div>
        <div class="action-row">
          <UiButton v-if="draftAgent.id && draftAgent.id !== 'agent_default'" variant="ghost" size="icon-sm"
            class="delete-btn" :title="$t('settings.agentWorkspace.deleteAgent')" :aria-label="$t('settings.agentWorkspace.deleteAgent')"
            @click="confirmRemoval = true"><UiIcon name="trash" /></UiButton>
          <UiButton variant="secondary" size="sm" class="save-chat-btn" :disabled="!draftAgent.name.trim()"
            @click="runAction(() => saveAgent(true))">
            <UiIcon name="message" />
            {{ $t(draftAgent.id && !agentModified ? 'settings.agentWorkspace.startChat' : 'settings.agentWorkspace.saveAndChat') }}
          </UiButton>
          <UiButton variant="default" size="sm" class="save-agent-btn" :disabled="!draftAgent.name.trim()"
            @click="runAction(saveAgent)">{{ $t('settings.agentWorkspace.saveAgent') }}</UiButton>
        </div>
      </section>

      <section v-else-if="section === 'groups'" :key="'Group-' + draftGroup.id" class="editor-panel group-editor">
        <div class="editor-fields">
          <div v-if="!draftGroup.id" class="new-entry-intro">
            <h3>{{ $t(page.create) }}</h3>
            <p>{{ $t('settings.agentWorkspace.groupIntro') }}</p>
          </div>
          <div class="identity-fields">
            <div class="icon-field">
              <span>{{ $t('settings.agentWorkspace.icon') }}</span>
              <UiIconPicker v-model="draftGroup.icon" />
            </div>
            <label>
              <span>{{ $t('settings.agentWorkspace.groupName') }}</span>
              <UiInput v-model="draftGroup.name" required :placeholder="$t('settings.agentWorkspace.groupNamePlaceholder')" />
            </label>
          </div>
          <label>
            <span>{{ $t('settings.agentWorkspace.descriptionLabel') }}</span>
            <UiInput v-model="draftGroup.description" :placeholder="$t('settings.agentWorkspace.groupDescriptionPlaceholder')" />
          </label>
          <label>
            <span>{{ $t('settings.agentWorkspace.roomDefaultReplyAgent') }}</span>
            <UiNativeSelect as-child><select v-model="draftGroup.coordinatorAgentId" class="input">
              <option value="">{{ $t('settings.agentWorkspace.pleaseSelect') }}</option>
              <option v-for="agent in agents" :key="agent.id" :value="agent.id">{{ agent.name }}</option>
            </select></UiNativeSelect>
          </label>
          <div v-if="agents.length" class="group-members">
            <h3>{{ $t('settings.agentWorkspace.members') }} · {{ draftGroup.memberAgentIds.length }}</h3>
            <div class="member-list">
              <label v-for="agent in agents" :key="agent.id" class="check-row" :title="agent.name">
                <UiCheckbox as-child><input v-model="draftGroup.memberAgentIds" type="checkbox" :value="agent.id"></UiCheckbox>
                <UiIcon :name="agent.icon || 'bot'" />
                <span>{{ agent.name }}</span>
              </label>
            </div>
          </div>
          <details v-if="draftGroup.id" class="agent-advanced" @toggle="onLocalAgentsToggle">
            <summary>
              <UiIcon name="laptop" />
              {{ $t('settings.agentWorkspace.localAgents') }}
              <UiIcon name="chevron-right" class="disclosure-icon" />
            </summary>
            <div class="local-agent-card">
              <div class="local-agent-head">
                <div>
                  <p>{{ $t('settings.agentWorkspace.localAgentsHint') }}</p>
                </div>
                <UiButton variant="ghost" size="sm" class="ghost-btn small" type="button" :disabled="localAgentsLoading" @click="discoverLocalAgents">{{ $t('settings.agentWorkspace.discoverLocalAgents') }}</UiButton>
              </div>
              <div v-for="agent in localAgents" :key="agent.agentId" class="local-agent-row">
                <div>
                  <strong>{{ agent.name }}</strong>
                  <span>{{ agent.available ? (agent.version || $t('settings.agentWorkspace.localAgentAvailable')) : $t('settings.agentWorkspace.localAgentNotFound') }}</span>
                  <code v-if="agent.executablePath">{{ agent.executablePath }}</code>
                </div>
                <div class="local-agent-actions">
                  <UiButton variant="ghost" size="sm" v-if="agent.available && agent.supportsSessionDiscovery" class="ghost-btn small" type="button" :disabled="!draftGroup.id || localSessionsLoading" @click="discoverSessionsForAgent(agent.agentId)">{{ $t('settings.agentWorkspace.findLocalSessions') }}</UiButton>
                  <UiButton variant="ghost" size="sm"
                    class="ghost-btn small"
                    type="button"
                    :disabled="!agent.available || !draftGroup.id || draftGroup.memberAgentIds.includes(agent.agentId)"
                    @click="runAction(() => joinLocalAgent(agent.agentId))"
                  >
                    {{ draftGroup.memberAgentIds.includes(agent.agentId) ? $t('settings.agentWorkspace.localAgentInGroup') : $t('settings.agentWorkspace.addLocalAgent') }}
                  </UiButton>
                </div>
              </div>
              <div v-if="localSessionAgentId" class="local-session-picker">
                <strong>{{ $t('settings.agentWorkspace.resumeLocalSession') }}</strong>
                <div class="local-session-actions">
                  <UiInput as-child><input v-model="localSessionWorkspace" class="input" type="text" :placeholder="$t('settings.agentWorkspace.localSessionWorkspacePlaceholder')"></UiInput>
                  <UiButton variant="ghost" size="sm" class="ghost-btn small" type="button" @click="pickLocalSessionWorkspace">{{ $t('settings.agentWorkspace.chooseLocalSessionWorkspace') }}</UiButton>
                </div>
                <div class="local-session-actions">
                  <UiNativeSelect as-child><select v-model="localSessionId" class="input" :disabled="localSessionsLoading">
                    <option value="">{{ $t('settings.agentWorkspace.selectLocalSession') }}</option>
                    <option v-for="session in localSessions" :key="`${session.agentId}:${session.sessionId}`" :value="session.sessionId">{{ session.title }} · {{ session.sessionId }}</option>
                  </select></UiNativeSelect>
                  <UiButton variant="ghost" size="sm" class="ghost-btn small" type="button" :disabled="localSessionsLoading" @click="discoverSessionsForAgent(localSessionAgentId)">{{ $t('settings.agentWorkspace.refresh') }}</UiButton>
                  <UiButton variant="default" size="sm" class="primary-btn" type="button" :disabled="!localSessionId || !localSessionWorkspace.trim()" @click="runAction(resumeLocalSession)">{{ $t('settings.agentWorkspace.resumeAndJoin') }}</UiButton>
                </div>
              </div>
            </div>
          </details>
          <details class="agent-advanced">
            <summary>
              <UiIcon name="settings" />
              {{ $t('settings.agentWorkspace.advanced') }}
              <UiIcon name="chevron-right" class="disclosure-icon" />
            </summary>
            <div class="advanced-fields">
              <div class="form-grid two-col">
                <label>
                  <span>{{ $t('settings.agentWorkspace.maxRounds') }}</span>
                  <UiInput as-child><input v-model.number="draftGroup.maxRounds" class="input" min="1" max="5" type="number"></UiInput>
                </label>
                <label>
                  <span>{{ $t('settings.agentWorkspace.maxParallelWorkers') }}</span>
                  <UiInput as-child><input v-model.number="draftGroup.maxParallelWorkers" class="input" min="1" max="5" type="number"></UiInput>
                </label>
              </div>
              <h3>{{ $t('settings.agentWorkspace.sharedMemoryScopes') }}</h3>
              <div class="check-grid">
                <label v-for="scope in ['group', 'project', 'channel']" :key="scope" class="check-row">
                  <UiCheckbox as-child><input v-model="draftGroup.sharedMemoryScopes" type="checkbox" :value="scope"></UiCheckbox>
                  <span>{{ $t(scopeLabels[scope as AgentMemoryScope]) }}</span>
                </label>
              </div>
            </div>
          </details>
        </div>
        <div class="action-row">
          <UiButton v-if="draftGroup.id" variant="ghost" size="sm" class="delete-btn" @click="confirmRemoval = true">
            <UiIcon name="trash" />{{ $t('settings.agentWorkspace.deleteGroup') }}
          </UiButton>
          <UiButton variant="default" size="sm" class="save-group-btn" :disabled="!draftGroup.name.trim()" @click="runAction(saveGroup)">
            {{ $t('settings.agentWorkspace.saveGroup') }}
          </UiButton>
        </div>
      </section>

      <section v-else :key="'Binding-' + draftBinding.id" class="editor-panel binding-editor">
        <div class="editor-fields">
          <div v-if="!draftBinding.id" class="new-entry-intro">
            <h3>{{ $t(page.create) }}</h3>
            <p>{{ $t('settings.agentWorkspace.bindingIntro') }}</p>
          </div>
          <div class="form-grid two-col">
            <label>
              <span>{{ $t('settings.agentWorkspace.connector') }}</span>
              <UiNativeSelect as-child><select v-model="draftBinding.connectorType" class="input">
                <option v-if="!selectedConnector" :value="draftBinding.connectorType">{{ draftBinding.connectorType }}</option>
                <option v-for="connector in connectors" :key="connector.id" :value="connector.id">{{ connector.name }}</option>
              </select></UiNativeSelect>
            </label>
            <label>
              <span>{{ $t('settings.agentWorkspace.bindingName') }}</span>
              <UiInput v-model="draftBinding.name" :placeholder="$t('settings.agentWorkspace.bindingNamePlaceholder')" />
            </label>
          </div>
          <p v-if="selectedConnector" class="connector-description">{{ selectedConnector.description }}</p>
          <div class="form-grid two-col">
            <label>
              <span>{{ $t('settings.agentWorkspace.externalChannelId') }}</span>
              <UiInput v-model="draftBinding.externalChannelId" required :placeholder="$t('settings.agentWorkspace.required')" />
            </label>
            <label>
              <span>{{ $t('settings.agentWorkspace.externalThreadId') }}</span>
              <UiInput v-model="draftBinding.externalThreadId" :placeholder="$t('settings.agentWorkspace.optional')" />
            </label>
          </div>

          <div v-if="selectedConnector?.credentialFields.length" class="form-grid two-col">
            <label v-for="field in selectedConnector.credentialFields" :key="field.key">
              <span>{{ field.label }}</span>
              <UiInput as-child><input
                v-model="draftBinding[field.key]"
                class="input"
                :type="field.secret ? 'password' : 'text'"
                :autocomplete="field.secret ? 'new-password' : 'off'"
                :placeholder="field.placeholder || $t('settings.agentWorkspace.optional')"
              ></UiInput>
            </label>
          </div>
          <div class="form-grid two-col">
            <label>
              <span>{{ $t('settings.agentWorkspace.defaultAgent') }}</span>
              <UiNativeSelect as-child><select v-model="draftBinding.defaultAgentId" class="input">
                <option value="">{{ $t('settings.agentWorkspace.none') }}</option>
                <option v-for="agent in agents" :key="agent.id" :value="agent.id">{{ agent.name }}</option>
              </select></UiNativeSelect>
            </label>
            <label>
              <span>{{ $t('settings.agentWorkspace.boundGroup') }}</span>
              <UiNativeSelect as-child><select v-model="draftBinding.boundGroupId" class="input">
                <option value="">{{ $t('settings.agentWorkspace.none') }}</option>
                <option v-for="group in groups" :key="group.id" :value="group.id">{{ group.name }}</option>
              </select></UiNativeSelect>
            </label>
          </div>
          <details class="agent-advanced">
            <summary>
              <UiIcon name="settings" />
              {{ $t('settings.agentWorkspace.routingOptions') }}
              <span>{{ $t(draftBinding.autoReply ? 'settings.agentWorkspace.autoReply' : 'settings.agentWorkspace.receiveOnly') }}</span>
              <UiIcon name="chevron-right" class="disclosure-icon" />
            </summary>
            <div class="advanced-fields">
              <label>
                <span>{{ $t('settings.agentWorkspace.boundConversationId') }}</span>
                <UiInput v-model="draftBinding.boundConversationId" :placeholder="$t('settings.agentWorkspace.optional')" />
              </label>
              <div class="form-grid two-col">
                <label>
                  <span>{{ $t('settings.agentWorkspace.targetProjectId') }}</span>
                  <UiInput v-model="draftBinding.targetProjectId" :placeholder="$t('settings.agentWorkspace.optional')" />
                </label>
                <label>
                  <span>{{ $t('settings.agentWorkspace.botUserId') }}</span>
                  <UiInput v-model="draftBinding.botUserId" :placeholder="$t('settings.agentWorkspace.botUserIdPlaceholder')" />
                </label>
              </div>
              <label class="check-row">
                <UiCheckbox as-child><input v-model="draftBinding.autoReply" type="checkbox"></UiCheckbox>
                <span>{{ $t('settings.agentWorkspace.autoReply') }}</span>
              </label>
              <label class="check-row">
                <UiCheckbox as-child><input v-model="draftBinding.requireApprovalForRiskyTools" type="checkbox"></UiCheckbox>
                <span>{{ $t('settings.agentWorkspace.requireRiskyApproval') }}</span>
              </label>
            </div>
          </details>
          <details v-if="draftBinding.id" class="agent-advanced">
            <summary>
              <UiIcon name="link" />
              {{ $t('settings.agentWorkspace.callbackUrls') }}
              <UiIcon name="chevron-right" class="disclosure-icon" />
            </summary>
            <div class="binding-endpoint-list">
              <code>{{ bindingWebhookUrl }}</code>
              <code v-if="draftBinding.connectorType === 'custom'">{{ bindingOpenClawUrl }}</code>
            </div>
          </details>
          <div v-if="draftBinding.id" class="binding-test-card">
            <div class="binding-test-head">
              <strong>{{ $t('settings.agentWorkspace.localTest') }}</strong>
              <span>{{ $t(draftModified ? 'settings.agentWorkspace.saveBeforeTest' : 'settings.agentWorkspace.localTestHint') }}</span>
            </div>
            <div class="binding-test-row">
              <UiInput v-model="bindingTest.text" :placeholder="$t('settings.agentWorkspace.bindingTestPlaceholder')" />
              <UiButton variant="secondary" size="sm" type="button" :disabled="draftModified || bindingTest.running" @click="testBindingReply">
                {{ bindingTest.running ? $t('settings.agentWorkspace.testing') : $t('settings.agentWorkspace.sendTest') }}
              </UiButton>
            </div>
            <p v-if="bindingTest.result && !draftModified" class="binding-test-result" role="status">{{ bindingTest.result }}</p>
          </div>
        </div>
        <div class="action-row">
          <UiButton v-if="draftBinding.id" variant="ghost" size="sm" class="delete-btn" @click="confirmRemoval = true">
            <UiIcon name="trash" />{{ $t('settings.agentWorkspace.deleteBinding') }}
          </UiButton>
          <UiButton variant="default" size="sm" class="save-binding-btn" :disabled="!draftBinding.externalChannelId.trim()" @click="runAction(saveBinding)">
            {{ $t('settings.agentWorkspace.saveBinding') }}
          </UiButton>
        </div>
      </section>
    </div>
    <ConfirmDialog :visible="confirmRemoval"
      :message="$t('settings.agentWorkspace.confirmRemove', { name: entries.find(entry => entry.active)?.name })"
      @confirm="confirmDelete" @cancel="confirmRemoval = false" />
  </div>
</template>

<style scoped>
@reference '../../../tailwind.css';

.workspace-panel {
  container: workspace / inline-size;
  position: relative;
  box-sizing: border-box;
  height: 100%;
  display: flex;
  flex-direction: column;
  gap: 16px;
  padding: 20px 24px;
  color: var(--ui-ink);
}

.panel-header,
.header-actions,
.editor-title,
.action-row,
.agent-advanced summary {
  display: flex;
  align-items: center;
  gap: 8px;
}

.panel-header,
.editor-title {
  justify-content: space-between;
}

.panel-header h2 {
  @apply font-semibold;
  font-size: 20px;
  line-height: 28px;
  margin: 0;
}

.workspace-status {
  position: absolute;
  z-index: 2;
  inset: auto 24px 86px auto;
  max-width: min(calc(100% - 48px), 460px);
  max-height: 40%;
  overflow-wrap: anywhere;
  overflow: auto;
  margin: 0;
  padding: 10px 14px;
  @apply text-ui-body rounded-[var(--ui-radius-control)] bg-ui-floating shadow-(--ui-shadow-floating);
}

.list-item.active {
  color: var(--ui-accent-ink);
  background: color-mix(in srgb, var(--ui-accent-ink) 11%, transparent);
}

.workspace-grid {
  display: grid;
  grid-template-columns: minmax(0, 1fr);
  grid-template-rows: minmax(0, 1fr);
  gap: 16px;
  min-height: 0;
  flex: 1;
}

.workspace-grid.has-entries {
  grid-template-columns: clamp(188px, 25%, 268px) minmax(0, 1fr);
}

.compact-list {
  display: none;
}

.list-panel,
.editor-panel,
.editor-fields,
.entry-list {
  display: flex;
  flex-direction: column;
  min-height: 0;
  min-width: 0;
}

.list-panel { gap: 10px; }
.list-panel :deep(.ui-search-field) { flex: none; }

.entry-list {
  overflow-y: auto;
  gap: 4px;
}

.list-item {
  display: flex;
  width: 100%;
  padding: 10px;
  gap: 10px;
  color: var(--ui-ink);
}

.list-item-copy {
  display: grid;
  min-width: 0;
  gap: 3px;
}

.list-item-copy > *,
.editor-title h3 {
  @apply truncate;
}

.list-item-copy span,
.empty-search {
  @apply text-ui-caption text-ui-muted;
}

.empty-search {
  text-align: center;
  padding: 16px;
}

.editor-panel {
  container: editor / inline-size;
  background: var(--ui-surface);
  border-radius: var(--ui-radius-panel);
}

.editor-fields {
  flex: 1;
  overflow-y: auto;
  gap: 16px;
  padding: 20px;
}

.editor-fields > * {
  flex-shrink: 0;
}

.editor-title h3,
.new-entry-intro h3,
.advanced-fields > h3 {
  @apply text-ui-body font-semibold;
  margin: 0;
}

.new-entry-intro p,
.connector-description {
  margin: 4px 0 0;
  @apply text-ui-caption text-ui-muted;
  line-height: 1.55;
}

.connector-description {
  margin-top: -8px;
}

.group-members h3 {
  margin: 0 0 6px;
  @apply text-ui-caption text-ui-muted font-medium;
}

.member-list {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(min(160px, 100%), 1fr));
  gap: 4px;
  max-height: 156px;
  overflow-y: auto;
}

.member-list .check-row {
  padding: 8px;
  @apply rounded-[var(--ui-radius-control)] text-ui-body;
}

.member-list .check-row:hover { background: var(--ui-field-hover); }
.member-list .check-row:has(:checked) { background: var(--ui-field); }
.member-list .check-row span { @apply truncate; }

.builder-back {
  margin-inline-start: -10px;
}

.identity-fields {
  display: grid;
  grid-template-columns: auto minmax(0, 1fr);
  gap: 12px;
}

.icon-field :deep(.ui-icon-picker-trigger) { height: 36px; }

.agent-prompt textarea {
  min-height: 120px;
  line-height: 1.65;
}

.agent-advanced {
  border-top: 1px solid var(--ui-stroke);
}

.agent-advanced + .agent-advanced { margin-top: -16px; }
.agent-advanced[open] + .agent-advanced { margin-top: 0; }
.disclosure-icon { margin-inline-start: auto; }

.agent-advanced summary {
  @apply text-ui-body font-medium;
  padding-block: 14px;
  cursor: pointer;
  list-style: none;
}

.agent-advanced summary::-webkit-details-marker { display: none; }

.agent-advanced summary span {
  @apply text-ui-caption text-ui-muted truncate;
  flex: 1;
  text-align: end;
}

.agent-advanced[open] .disclosure-icon { transform: rotate(90deg); }

.advanced-fields {
  display: grid;
  grid-template-columns: minmax(0, 1fr);
  gap: 12px;
  padding-block: 8px;
}

.advanced-fields > h3:not(:first-child) {
  padding-top: 10px;
}

.action-row {
  flex-wrap: wrap;
  flex-shrink: 0;
  justify-content: flex-end;
  gap: 10px;
  padding: 14px 20px;
  border-top: 1px solid var(--ui-stroke);
}

.delete-btn { margin-inline-end: auto; }
.delete-btn:hover { color: var(--app-danger); }

.form-grid {
  display: grid;
  gap: 12px;
}

.form-grid.two-col {
  grid-template-columns: repeat(2, minmax(0, 1fr));
}

.form-grid.three-col {
  grid-template-columns: repeat(3, minmax(0, 1fr));
}

.multi-select-grid {
  align-items: start;
}

label,
.icon-field {
  min-width: 0;
  display: flex;
  flex-direction: column;
  gap: 6px;
  @apply text-(--app-text-soft) text-ui-caption;
}

.input {
  width: 100%;
  box-sizing: border-box;
}

.local-agent-card {
  display: grid;
  gap: 10px;
  padding: 12px;
  border: 1px solid var(--app-border);
  @apply rounded-md [background:var(--app-main-surface)];
}

.local-agent-head,
.local-agent-row {
  display: flex;
  justify-content: space-between;
  align-items: center;
  gap: 12px;
}

.local-agent-actions,
.local-session-actions {
  display: flex;
  gap: 8px;
  align-items: center;
  flex-wrap: wrap;
}

.local-agent-row code {
  display: block;
  margin-top: 4px;
  @apply text-muted-foreground text-ui-caption;
  overflow-wrap: anywhere;
}

.local-session-picker {
  display: grid;
  gap: 8px;
  padding-top: 10px;
  border-top: 1px solid var(--app-border);
}

.local-agent-head p {
  margin: 0;
}

.local-agent-head p,
.local-agent-row span {
  @apply text-(--app-text-soft) text-ui-caption;
  margin-top: 4px;
}

.local-agent-row {
  padding-top: 8px;
  border-top: 1px solid var(--app-border);
}

.local-agent-row strong,
.local-agent-row span {
  display: block;
}

.check-grid {
  display: grid;
  grid-template-columns: repeat(3, minmax(0, 1fr));
  gap: 14px;
}

.check-grid h3 {
  margin: 0 0 8px;
  @apply text-ui-caption text-foreground;
}

.check-row {
  padding-block: 4px;
  cursor: pointer;
  overflow-wrap: anywhere;
  flex-direction: row;
  align-items: center;
  gap: 8px;
}

.binding-endpoint-list code {
  min-width: 0;
  padding: 8px 10px;
  @apply rounded-sm [background:var(--app-panel-subtle)] text-foreground text-ui-caption;
  overflow-wrap: anywhere;
  user-select: all;
}

.binding-endpoint-list {
  display: grid;
  gap: 6px;
  min-width: 0;
}

.binding-test-card {
  display: grid;
  gap: 10px;
  padding: 12px;
  border: 1px solid var(--app-border);
  @apply rounded-md;
  background: color-mix(in srgb, var(--app-accent-soft) 18%, var(--app-main-surface));
}

.binding-test-head {
  display: flex;
  align-items: baseline;
  justify-content: space-between;
  gap: 10px;
}

.binding-test-head span {
  @apply text-(--app-text-soft) text-ui-caption;
}

.binding-test-row {
  display: grid;
  grid-template-columns: minmax(0, 1fr) auto;
  gap: 8px;
}

.binding-test-result {
  margin: 0;
  @apply text-foreground text-ui-caption;
  line-height: 1.5;
  white-space: pre-wrap;
}

@container workspace (max-width: 640px) {
  .workspace-grid.has-entries {
    grid-template-columns: minmax(0, 1fr);
    grid-template-rows: auto minmax(0, 1fr);
    gap: 10px;
  }

  .list-panel { display: none; }
  .compact-list { display: grid; grid-template-columns: minmax(0, 1fr); }
}

@container workspace (max-width: 440px) {
  .panel-header { flex-wrap: wrap; }
}

@container editor (max-width: 640px) {
  .form-grid.three-col { grid-template-columns: minmax(0, 1fr); }
  .local-agent-row,
  .local-agent-head,
  .binding-test-head { flex-wrap: wrap; }
  .check-grid { grid-template-columns: repeat(2, minmax(0, 1fr)); }
}

@container editor (max-width: 460px) {
  .editor-fields,
  .action-row { padding: 14px; }
  .form-grid.two-col,
  .check-grid,
  .binding-test-row { grid-template-columns: minmax(0, 1fr); }
}
</style>
