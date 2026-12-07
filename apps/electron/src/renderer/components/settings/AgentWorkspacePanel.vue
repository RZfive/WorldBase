<script setup lang="ts">
import { languageModels } from '../../../shared/generation-models'
import UiIconPicker from '../ui/icon/UiIconPicker.vue'
import UiIconText from '../ui/icon/UiIconText.vue'
import { plainUiText, normalizeUiIcon } from '../../lib/ui-icons'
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

type WorkspaceTab = 'agents' | 'groups' | 'bindings'

const { t } = useI18n()

const activeTab = ref<WorkspaceTab>('agents')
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

function setStatus (message: string) {
  statusMessage.value = message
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

const skillOptions = computed(() => {
  return skills.value.map(skill => ({
    value: skill.id,
    label: skill.name,
    description: skill.description
  }))
})

const toolOptions = computed(() => {
  return agentTools.value.map(tool => ({
    value: tool.name,
    label: tool.name,
    description: tool.description
  }))
})

function getDefaultProviderSelection (): { providerId: string; modelId: string } {
  const provider = languageProviders.value.find(item => item.id === providersConfig.value.activeProviderId) || languageProviders.value[0]

  if (!provider) {
    return { providerId: '', modelId: '' }
  }

  return {
    providerId: provider.id,
    modelId: provider.activeModel || provider.models[0] || ''
  }
}

function syncDraftAgentModel (preferProviderDefault = false) {
  if (draftIsLocalAgent.value) return
  const provider = selectedProvider.value
  if (!provider) {
    draftAgent.modelId = ''
    return
  }

  if (preferProviderDefault || !provider.models.includes(draftAgent.modelId)) {
    draftAgent.modelId = provider.activeModel || provider.models[0] || ''
  }
}

function pruneAgentSelections () {
  const validSkillIds = new Set(skills.value.map(skill => skill.id))
  draftAgent.skillIds = draftAgent.skillIds.filter(skillId => validSkillIds.has(skillId))

  const validToolNames = new Set(agentTools.value.map(tool => tool.name))
  draftAgent.allowedTools = draftAgent.allowedTools.filter(toolName => validToolNames.has(toolName))
  draftAgent.deniedTools = draftAgent.deniedTools.filter(toolName => validToolNames.has(toolName))

  const validProviderIds = new Set(languageProviders.value.map(provider => provider.id))
  if (!draftIsLocalAgent.value && draftAgent.providerId && !validProviderIds.has(draftAgent.providerId)) {
    const defaults = getDefaultProviderSelection()
    draftAgent.providerId = defaults.providerId
    draftAgent.modelId = defaults.modelId
  }

  syncDraftAgentModel(false)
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
}

function loadAgentIntoDraft (agent?: AgentDefinition | null) {
  if (!agent) {
    resetAgentDraft()
    return
  }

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
  pruneAgentSelections()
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
}

async function loadAgents () {
  if (!window.electronAPI?.listAgents) return
  agents.value = await window.electronAPI.listAgents()
  if (!draftAgent.id && agents.value.length > 0) {
    loadAgentIntoDraft(agents.value[0])
  }
}

async function loadGroups () {
  if (!window.electronAPI?.listAgentGroups) return
  const next = await window.electronAPI.listAgentGroups()
  const previous = groups.value.find(group => group.id === draftGroup.id)
  const updated = next.find(group => group.id === draftGroup.id)
  if (previous && updated) {
    const added = updated.memberAgentIds.filter(id => !previous.memberAgentIds.includes(id))
    draftGroup.memberAgentIds = [...new Set([
      ...draftGroup.memberAgentIds.filter(id => !previous.memberAgentIds.includes(id) || updated.memberAgentIds.includes(id)),
      ...added
    ])]
  }
  groups.value = next
  if (!draftGroup.id && groups.value.length > 0) {
    loadGroupIntoDraft(groups.value[0])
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
    await Promise.all([loadAgents(), loadGroups(), loadBindings()])
    loadGroupIntoDraft(result.group)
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
  if (!localSessionWorkspace.value.trim()) {
    setStatus(t('settings.agentWorkspace.localSessionWorkspaceRequired'))
    return
  }
  localSessionsLoading.value = true
  try {
    localSessions.value = await window.electronAPI.listLocalAgentSessions(agentId, localSessionWorkspace.value.trim())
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
    await Promise.all([loadAgents(), loadGroups(), loadBindings()])
    loadGroupIntoDraft(result.group)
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
  if (!window.electronAPI?.listChannelBindings || !window.electronAPI?.listImConnectors) return
  const [nextBindings, nextConnectors] = await Promise.all([
    window.electronAPI.listChannelBindings(),
    window.electronAPI.listImConnectors()
  ])
  bindings.value = nextBindings
  connectors.value = nextConnectors
  if (!draftBinding.id && bindings.value.length > 0) {
    loadBindingIntoDraft(bindings.value[0])
  }
}

async function loadProvidersCatalog () {
  if (!window.electronAPI?.getProviders) return
  providersConfig.value = await window.electronAPI.getProviders()
  if (!draftAgent.id && !draftAgent.providerId) {
    const defaults = getDefaultProviderSelection()
    draftAgent.providerId = defaults.providerId
    draftAgent.modelId = defaults.modelId
  }
  pruneAgentSelections()
}

async function loadSkillsCatalog () {
  if (!window.electronAPI?.listSkills) return
  skills.value = await window.electronAPI.listSkills()
  pruneAgentSelections()
}

async function loadToolCatalog () {
  if (!window.electronAPI?.listAgentToolDefinitions) return
  agentTools.value = await window.electronAPI.listAgentToolDefinitions()
  pruneAgentSelections()
}

async function loadAll () {
  await Promise.all([
    loadProvidersCatalog(),
    loadSkillsCatalog(),
    loadToolCatalog(),
    loadAgents(),
    loadGroups(),
    loadBindings(),
    discoverLocalAgents()
  ])
}

async function reloadAgentWorkspaceEntities (entity?: 'agent' | 'group' | 'binding') {
  if (entity === 'agent') {
    await Promise.all([loadAgents(), loadGroups(), loadBindings()])
    return
  }

  if (entity === 'group') {
    await Promise.all([loadGroups(), loadBindings()])
    return
  }

  if (entity === 'binding') {
    await loadBindings()
    return
  }

  await Promise.all([loadAgents(), loadGroups(), loadBindings()])
}

async function saveAgent () {
  if (!window.electronAPI?.saveAgent) return
  const saved = await window.electronAPI.saveAgent({
    id: draftAgent.id || undefined,
    name: draftAgent.name,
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
  await loadAgents()
  loadAgentIntoDraft(saved)
  setStatus(t('settings.agentWorkspace.agentSaved', { name: saved.name }))
}

async function removeAgent () {
  if (!draftAgent.id || !window.electronAPI?.deleteAgent) return
  const deleted = await window.electronAPI.deleteAgent(draftAgent.id)
  if (!deleted) {
    setStatus(t('settings.agentWorkspace.agentDeleteBlocked'))
    return
  }
  resetAgentDraft()
  await loadAgents()
  setStatus(t('settings.agentWorkspace.agentDeleted'))
}

async function saveGroup () {
  if (!window.electronAPI?.saveAgentGroup) return
  const saved = await window.electronAPI.saveAgentGroup({
    id: draftGroup.id || undefined,
    name: draftGroup.name,
    icon: draftGroup.icon.trim() || undefined,
    description: draftGroup.description || undefined,
    coordinatorAgentId: draftGroup.coordinatorAgentId,
    memberAgentIds: [...draftGroup.memberAgentIds],
    maxRounds: draftGroup.maxRounds,
    maxParallelWorkers: draftGroup.maxParallelWorkers,
    sharedMemoryScopes: [...draftGroup.sharedMemoryScopes]
  })
  await loadGroups()
  loadGroupIntoDraft(saved)
  setStatus(t('settings.agentWorkspace.groupSaved', { name: saved.name }))
}

async function removeGroup () {
  if (!draftGroup.id || !window.electronAPI?.deleteAgentGroup) return
  try {
    if (!await window.electronAPI.deleteAgentGroup(draftGroup.id)) {
      setStatus(t('settings.agentWorkspace.groupDeleteFailed'))
      return
    }
    resetGroupDraft()
    await loadGroups()
    setStatus(t('settings.agentWorkspace.groupDeleted'))
  } catch (error) {
    setStatus(error instanceof Error ? error.message : t('settings.agentWorkspace.groupDeleteFailed'))
  }
}

async function saveBinding () {
  if (!window.electronAPI?.saveChannelBinding) return
  const saved = await window.electronAPI.saveChannelBinding({
    id: draftBinding.id || undefined,
    connectorType: draftBinding.connectorType,
    name: draftBinding.name || undefined,
    externalChannelId: draftBinding.externalChannelId,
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
  await loadBindings()
  loadBindingIntoDraft(saved)
  setStatus(t('settings.agentWorkspace.bindingSaved', { channel: saved.externalChannelId }))
}

async function removeBinding () {
  if (!draftBinding.id || !window.electronAPI?.deleteChannelBinding) return
  const deleted = await window.electronAPI.deleteChannelBinding(draftBinding.id)
  if (!deleted) {
    setStatus(t('settings.agentWorkspace.bindingDeleteFailed'))
    return
  }
  resetBindingDraft()
  await loadBindings()
  setStatus(t('settings.agentWorkspace.bindingDeleted'))
}

async function testBindingReply () {
  if (!draftBinding.id || !window.electronAPI?.testChannelBinding || bindingTest.running) return
  bindingTest.running = true
  bindingTest.result = ''
  try {
    const result = await window.electronAPI.testChannelBinding(draftBinding.id, bindingTest.text)
    bindingTest.result = result.reply || t('settings.agentWorkspace.noReplyGenerated')
    setStatus(t('settings.agentWorkspace.bindingTestDone'))
  } catch (error) {
    bindingTest.result = t('settings.agentWorkspace.bindingTestFailedWithMessage', { message: (error as Error).message })
    setStatus(t('settings.agentWorkspace.bindingTestFailed'))
  } finally {
    bindingTest.running = false
  }
}


onMounted(() => {
  void loadAll()

  if (window.electronAPI?.onProvidersChanged) {
    providerChangeCleanup = window.electronAPI.onProvidersChanged(() => {
      void loadProvidersCatalog()
    })
  }

  if (window.electronAPI?.onSkillsChanged) {
    skillsChangeCleanup = window.electronAPI.onSkillsChanged(() => {
      void loadSkillsCatalog()
    })
  }

  if (window.electronAPI?.onAgentWorkspaceChanged) {
    workspaceChangeCleanup = window.electronAPI.onAgentWorkspaceChanged((event) => {
      void reloadAgentWorkspaceEntities(event.entity)
    })
  }

})

onUnmounted(() => {
  providerChangeCleanup?.()
  skillsChangeCleanup?.()
  workspaceChangeCleanup?.()
})

watch(() => draftAgent.providerId, (nextProviderId, previousProviderId) => {
  if (!nextProviderId || nextProviderId === previousProviderId) return
  syncDraftAgentModel(true)
})

</script>

<template>
  <div class="workspace-panel">
    <div class="panel-header">
      <div>
        <h2>{{ $t('settings.agentWorkspace.title') }}</h2>
        <p>{{ $t('settings.agentWorkspace.description') }}</p>
      </div>
      <span v-if="statusMessage" class="status-chip">{{ statusMessage }}</span>
    </div>

    <div class="tab-strip">
      <UiButton variant="ghost" size="row" :class="['tab-btn', { active: activeTab === 'agents' }]" @click="activeTab = 'agents'">Agent</UiButton>
      <UiButton variant="ghost" size="row" :class="['tab-btn', { active: activeTab === 'groups' }]" @click="activeTab = 'groups'">{{ $t('settings.agentWorkspace.tabGroups') }}</UiButton>
      <UiButton variant="ghost" size="row" :class="['tab-btn', { active: activeTab === 'bindings' }]" @click="activeTab = 'bindings'">{{ $t('settings.agentWorkspace.tabBindings') }}</UiButton>
    </div>

    <div v-if="activeTab === 'agents'" class="workspace-grid">
      <aside class="list-panel">
        <div class="list-toolbar">
          <UiButton variant="ghost" size="sm" class="ghost-btn" @click="loadAgentIntoDraft(null)">{{ $t('settings.agentWorkspace.newAgent') }}</UiButton>
          <UiButton variant="ghost" size="sm" class="ghost-btn" @click="loadAgents">{{ $t('settings.agentWorkspace.refresh') }}</UiButton>
        </div>
        <UiButton variant="ghost" size="row"
          v-for="agent in agents"
          :key="agent.id"
          :class="['list-item', { active: draftAgent.id === agent.id }]"
          @click="loadAgentIntoDraft(agent)"
        >
          <div class="list-item-main">
            <span class="list-item-icon"><UiIconText :text="agent.icon || 'svg:bot'" /></span>
            <div>
              <strong>{{ agent.name }}</strong>
              <span>{{ agent.description || $t('settings.agentWorkspace.noDescription') }}</span>
            </div>
          </div>
        </UiButton>
      </aside>

      <section class="editor-panel">
        <div class="form-grid two-col">
          <label>
            <span>{{ $t('settings.agentWorkspace.name') }}</span>
            <UiInput as-child><input v-model="draftAgent.name" class="input" :placeholder="$t('settings.agentWorkspace.agentNamePlaceholder')"></UiInput>
          </label>
          <label>
            <span>{{ $t('settings.agentWorkspace.icon') }}</span>
            <UiIconPicker v-model="draftAgent.icon" />
          </label>
        </div>

        <div class="form-grid two-col">
          <label>
            <span>{{ $t('settings.agentWorkspace.reasoningStrength') }}</span>
            <UiNativeSelect as-child><select v-model="draftAgent.reasoningStrength" class="input">
              <option value="none">none</option>
              <option value="minimal">minimal</option>
              <option value="low">low</option>
              <option value="medium">medium</option>
              <option value="high">high</option>
              <option value="xhigh">xhigh</option>
              <option value="max">max</option>
              <option value="ultra">ultra</option>
            </select></UiNativeSelect>
          </label>
          <label>
            <span>{{ $t('settings.agentWorkspace.modelProvider') }}</span>
            <UiNativeSelect as-child><select v-model="draftAgent.providerId" class="input" :disabled="draftIsLocalAgent">
              <option v-if="draftIsLocalAgent" value="local-cli">{{ $t('settings.agentWorkspace.localAgents') }}</option>
              <option value="">{{ $t('settings.agentWorkspace.selectProvider') }}</option>
              <option v-for="provider in languageProviders" :key="provider.id" :value="provider.id">{{ provider.name }}</option>
            </select></UiNativeSelect>
          </label>
          <label>
            <span>{{ $t('settings.agentWorkspace.model') }}</span>
            <UiNativeSelect as-child><select v-model="draftAgent.modelId" class="input" :disabled="!draftAgent.providerId || draftIsLocalAgent">
              <option v-if="draftIsLocalAgent" :value="draftAgent.modelId">{{ draftAgent.modelId }}</option>
              <option value="">{{ $t('settings.agentWorkspace.selectModel') }}</option>
              <option v-for="model in availableModels" :key="model" :value="model">{{ model }}</option>
            </select></UiNativeSelect>
          </label>
        </div>

        <label>
          <span>{{ $t('settings.agentWorkspace.descriptionLabel') }}</span>
          <UiInput as-child><input v-model="draftAgent.description" class="input" :placeholder="$t('settings.agentWorkspace.agentDescriptionPlaceholder')"></UiInput>
        </label>

        <label>
          <span>{{ $t('settings.agentWorkspace.systemPrompt') }}</span>
          <UiTextarea as-child><textarea v-model="draftAgent.systemPrompt" class="textarea" rows="8" :placeholder="$t('settings.agentWorkspace.systemPromptPlaceholder')"></textarea></UiTextarea>
        </label>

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

        <div class="check-grid">
          <div>
            <h3>{{ $t('settings.agentWorkspace.memoryScopes') }}</h3>
            <label v-for="scope in ['user', 'agent', 'project', 'group', 'channel']" :key="scope" class="check-row">
              <UiCheckbox as-child><input
                :checked="draftAgent.memoryScopes.includes(scope as AgentMemoryScope)"
                type="checkbox"
                @change="draftAgent.memoryScopes = toggleStringValue(draftAgent.memoryScopes, scope as AgentMemoryScope)"
              ></UiCheckbox>
              <span>{{ scope }}</span>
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
            <label class="check-row"><UiCheckbox as-child><input v-model="draftAgent.autoReplyRequireMention" type="checkbox"></UiCheckbox><span>{{ $t('settings.agentWorkspace.requireMention') }}</span></label>
          </div>
        </div>

        <div class="action-row">
          <UiButton variant="default" size="sm" class="primary-btn" @click="saveAgent">{{ $t('settings.agentWorkspace.saveAgent') }}</UiButton>
          <UiButton variant="ghost" size="sm" class="ghost-btn" @click="removeAgent" :disabled="!draftAgent.id">{{ $t('settings.agentWorkspace.deleteAgent') }}</UiButton>
        </div>
      </section>
    </div>

    <div v-else-if="activeTab === 'groups'" class="workspace-grid">
      <aside class="list-panel">
        <div class="list-toolbar">
          <UiButton variant="ghost" size="sm" class="ghost-btn" @click="loadGroupIntoDraft(null)">{{ $t('settings.agentWorkspace.newGroup') }}</UiButton>
          <UiButton variant="ghost" size="sm" class="ghost-btn" @click="loadGroups">{{ $t('settings.agentWorkspace.refresh') }}</UiButton>
        </div>
        <UiButton variant="ghost" size="row"
          v-for="group in groups"
          :key="group.id"
          :class="['list-item', { active: draftGroup.id === group.id }]"
          @click="loadGroupIntoDraft(group)"
        >
          <div class="list-item-main">
            <span class="list-item-icon group"><UiIconText :text="group.icon || 'svg:users'" /></span>
            <div>
              <strong>{{ group.name }}</strong>
              <span>{{ group.description || $t('settings.agentWorkspace.noDescription') }}</span>
            </div>
          </div>
        </UiButton>
      </aside>

      <section class="editor-panel">
        <div class="form-grid two-col">
          <label>
            <span>{{ $t('settings.agentWorkspace.groupName') }}</span>
            <UiInput as-child><input v-model="draftGroup.name" class="input" :placeholder="$t('settings.agentWorkspace.groupNamePlaceholder')"></UiInput>
          </label>
          <label>
            <span>{{ $t('settings.agentWorkspace.icon') }}</span>
            <UiIconPicker v-model="draftGroup.icon" />
          </label>
        </div>

        <div class="form-grid two-col">
          <label>
            <span>{{ $t('settings.agentWorkspace.roomDefaultReplyAgent') }}</span>
            <UiNativeSelect as-child><select v-model="draftGroup.coordinatorAgentId" class="input">
              <option value="">{{ $t('settings.agentWorkspace.pleaseSelect') }}</option>
              <option v-for="agent in agents" :key="agent.id" :value="agent.id">{{ agent.name }}</option>
            </select></UiNativeSelect>
          </label>
        </div>

        <label>
          <span>{{ $t('settings.agentWorkspace.descriptionLabel') }}</span>
          <UiInput as-child><input v-model="draftGroup.description" class="input" :placeholder="$t('settings.agentWorkspace.groupDescriptionPlaceholder')"></UiInput>
        </label>

        <section class="local-agent-card">
          <div class="local-agent-head">
            <div>
              <h3>{{ $t('settings.agentWorkspace.localAgents') }}</h3>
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
                @click="joinLocalAgent(agent.agentId)"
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
              <UiButton variant="default" size="sm" class="primary-btn" type="button" :disabled="!localSessionId || !localSessionWorkspace.trim()" @click="resumeLocalSession">{{ $t('settings.agentWorkspace.resumeAndJoin') }}</UiButton>
            </div>
          </div>
        </section>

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

        <div class="check-grid">
          <div>
            <h3>{{ $t('settings.agentWorkspace.members') }}</h3>
            <label v-for="agent in agents" :key="agent.id" class="check-row">
              <UiCheckbox as-child><input
                :checked="draftGroup.memberAgentIds.includes(agent.id)"
                type="checkbox"
                @change="draftGroup.memberAgentIds = toggleStringValue(draftGroup.memberAgentIds, agent.id)"
              ></UiCheckbox>
              <span>{{ agent.name }}</span>
            </label>
          </div>

          <div>
            <h3>{{ $t('settings.agentWorkspace.sharedMemoryScopes') }}</h3>
            <label v-for="scope in ['group', 'project', 'channel']" :key="scope" class="check-row">
              <UiCheckbox as-child><input
                :checked="draftGroup.sharedMemoryScopes.includes(scope as 'group' | 'project' | 'channel')"
                type="checkbox"
                @change="draftGroup.sharedMemoryScopes = toggleStringValue(draftGroup.sharedMemoryScopes, scope as 'group' | 'project' | 'channel')"
              ></UiCheckbox>
              <span>{{ scope }}</span>
            </label>
          </div>

        </div>

        <div class="action-row">
          <UiButton variant="default" size="sm" class="primary-btn" @click="saveGroup">{{ $t('settings.agentWorkspace.saveGroup') }}</UiButton>
          <UiButton variant="ghost" size="sm" class="ghost-btn" @click="removeGroup" :disabled="!draftGroup.id">{{ $t('settings.agentWorkspace.deleteGroup') }}</UiButton>
        </div>
      </section>
    </div>

    <div v-else-if="activeTab === 'bindings'" class="workspace-grid">
      <aside class="list-panel">
        <div class="list-toolbar">
          <UiButton variant="ghost" size="sm" class="ghost-btn" @click="loadBindingIntoDraft(null)">{{ $t('settings.agentWorkspace.newBinding') }}</UiButton>
          <UiButton variant="ghost" size="sm" class="ghost-btn" @click="loadBindings">{{ $t('settings.agentWorkspace.refresh') }}</UiButton>
        </div>
        <UiButton variant="ghost" size="row"
          v-for="binding in bindings"
          :key="binding.id"
          :class="['list-item', { active: draftBinding.id === binding.id }]"
          @click="loadBindingIntoDraft(binding)"
        >
          <strong>{{ binding.name || `${binding.connectorType} · ${binding.externalChannelId || binding.id}` }}</strong>
          <span>{{ binding.autoReply ? $t('settings.agentWorkspace.autoReply') : $t('settings.agentWorkspace.receiveOnly') }} · {{ binding.defaultAgentId || binding.boundGroupId || $t('settings.agentWorkspace.defaultModel') }}</span>
        </UiButton>
      </aside>

      <section class="editor-panel">
        <div class="form-grid two-col">
          <label>
            <span>{{ $t('settings.agentWorkspace.bindingName') }}</span>
            <UiInput as-child><input v-model="draftBinding.name" class="input" :placeholder="$t('settings.agentWorkspace.bindingNamePlaceholder')"></UiInput>
          </label>
          <label>
            <span>{{ $t('settings.agentWorkspace.connector') }}</span>
            <UiNativeSelect as-child><select v-model="draftBinding.connectorType" class="input">
              <option v-for="connector in connectors" :key="connector.id" :value="connector.id">{{ connector.name }}</option>
            </select></UiNativeSelect>
          </label>
        </div>

        <div class="binding-endpoint-card">
          <div>
            <strong>{{ selectedConnector?.name || draftBinding.connectorType }}</strong>
            <span>{{ selectedConnector?.description }}</span>
          </div>
          <div class="binding-endpoint-list">
            <code>{{ bindingWebhookUrl }}</code>
            <code v-if="draftBinding.connectorType === 'custom'">{{ bindingOpenClawUrl }}</code>
          </div>
        </div>

        <div class="form-grid two-col">
          <label>
            <span>{{ $t('settings.agentWorkspace.defaultAgent') }}</span>
            <UiNativeSelect as-child><select v-model="draftBinding.defaultAgentId" class="input">
              <option value="">{{ $t('settings.agentWorkspace.none') }}</option>
              <option v-for="agent in agents" :key="agent.id" :value="agent.id">{{ agent.name }}</option>
            </select></UiNativeSelect>
          </label>
        </div>

        <div class="form-grid two-col">
          <label>
            <span>{{ $t('settings.agentWorkspace.externalChannelId') }}</span>
            <UiInput as-child><input v-model="draftBinding.externalChannelId" class="input" :placeholder="$t('settings.agentWorkspace.required')"></UiInput>
          </label>
          <label>
            <span>{{ $t('settings.agentWorkspace.externalThreadId') }}</span>
            <UiInput as-child><input v-model="draftBinding.externalThreadId" class="input" :placeholder="$t('settings.agentWorkspace.optional')"></UiInput>
          </label>
        </div>

        <div class="form-grid three-col">
          <label>
            <span>{{ $t('settings.agentWorkspace.boundConversationId') }}</span>
            <UiInput as-child><input v-model="draftBinding.boundConversationId" class="input" :placeholder="$t('settings.agentWorkspace.optional')"></UiInput>
          </label>
          <label>
            <span>{{ $t('settings.agentWorkspace.boundGroup') }}</span>
            <UiNativeSelect as-child><select v-model="draftBinding.boundGroupId" class="input">
              <option value="">{{ $t('settings.agentWorkspace.none') }}</option>
              <option v-for="group in groups" :key="group.id" :value="group.id">{{ group.name }}</option>
            </select></UiNativeSelect>
          </label>
          <label>
            <span>{{ $t('settings.agentWorkspace.targetProjectId') }}</span>
            <UiInput as-child><input v-model="draftBinding.targetProjectId" class="input" :placeholder="$t('settings.agentWorkspace.optional')"></UiInput>
          </label>
        </div>

        <div v-if="selectedConnector?.credentialFields.length" class="form-grid two-col">
          <label v-for="field in selectedConnector.credentialFields" :key="field.key">
            <span>{{ field.label }}</span>
            <UiInput as-child><input
              v-model="draftBinding[field.key]"
              class="input"
              :type="field.secret ? 'password' : 'text'"
              :placeholder="field.placeholder || $t('settings.agentWorkspace.optional')"
            ></UiInput>
          </label>
        </div>

        <div class="form-grid two-col">
          <label>
            <span>{{ $t('settings.agentWorkspace.botUserId') }}</span>
            <UiInput as-child><input v-model="draftBinding.botUserId" class="input" :placeholder="$t('settings.agentWorkspace.botUserIdPlaceholder')"></UiInput>
          </label>
        </div>

        <div class="check-grid single-col">
          <label class="check-row"><UiCheckbox as-child><input v-model="draftBinding.autoReply" type="checkbox"></UiCheckbox><span>{{ $t('settings.agentWorkspace.autoReply') }}</span></label>
          <label class="check-row"><UiCheckbox as-child><input v-model="draftBinding.requireApprovalForRiskyTools" type="checkbox"></UiCheckbox><span>{{ $t('settings.agentWorkspace.requireRiskyApproval') }}</span></label>
        </div>

        <div class="binding-test-card">
          <div class="binding-test-head">
            <strong>{{ $t('settings.agentWorkspace.localTest') }}</strong>
            <span>{{ $t('settings.agentWorkspace.localTestHint') }}</span>
          </div>
          <div class="binding-test-row">
            <UiInput as-child><input v-model="bindingTest.text" class="input" :placeholder="$t('settings.agentWorkspace.bindingTestPlaceholder')"></UiInput>
            <UiButton variant="ghost" size="sm" class="ghost-btn" type="button" :disabled="!draftBinding.id || bindingTest.running" @click="testBindingReply">
              {{ bindingTest.running ? $t('settings.agentWorkspace.testing') : $t('settings.agentWorkspace.sendTest') }}
            </UiButton>
          </div>
          <p v-if="bindingTest.result" class="binding-test-result">{{ bindingTest.result }}</p>
        </div>

        <div class="action-row">
          <UiButton variant="default" size="sm" class="primary-btn" @click="saveBinding">{{ $t('settings.agentWorkspace.saveBinding') }}</UiButton>
          <UiButton variant="ghost" size="sm" class="ghost-btn" @click="removeBinding" :disabled="!draftBinding.id">{{ $t('settings.agentWorkspace.deleteBinding') }}</UiButton>
        </div>
      </section>
    </div>

  </div>
</template>

<style scoped>
@reference '../../../tailwind.css';

.workspace-panel {
  display: flex;
  flex-direction: column;
  height: 100%;
  padding: 18px 20px;
  gap: 14px;
  overflow: hidden;
}

.panel-header {
  display: flex;
  justify-content: space-between;
  align-items: flex-start;
  gap: 12px;
}

.panel-header h2 {
  margin: 0 0 6px;
  @apply text-ui-section;
}

.panel-header p {
  margin: 0;
  @apply text-(--app-text-soft) text-ui-caption;
}

.status-chip {
  padding: 6px 10px;
  @apply rounded-[999px] [background:var(--app-accent-soft)] text-ui-accent text-ui-caption whitespace-nowrap; corner-shape: round;
}

.tab-strip {
  display: flex;
  gap: 8px;
}

.tab-btn,
.ghost-btn,
.primary-btn {
  @apply cursor-pointer;
}

.tab-btn.active,
.ghost-btn.active {
  @apply text-ui-accent;
}

.tab-btn:disabled,
.ghost-btn:disabled,
.primary-btn:disabled {
  @apply cursor-not-allowed;
  opacity: 0.55;
}

.workspace-grid {
  display: grid;
  grid-template-columns: 260px minmax(0, 1fr);
  gap: 14px;
  min-height: 0;
  flex: 1;
}

.list-panel,
.editor-panel {
  min-height: 0;
  @apply [background:var(--app-panel)];
  border: 1px solid var(--app-border);
  @apply rounded-lg;
}

.list-panel {
  display: flex;
  flex-direction: column;
  padding: 10px;
  gap: 8px;
  overflow: auto;
}

.list-toolbar,
.action-row {
  display: flex;
  gap: 8px;
  flex-wrap: wrap;
}

.list-item {
  display: flex;
  flex-direction: column;
  gap: 4px;
  align-items: flex-start;
  padding: 10px 12px;
  @apply cursor-pointer;
}

.list-item-main {
  display: flex;
  align-items: flex-start;
  gap: 10px;
  width: 100%;
}

.list-item-icon {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 30px;
  height: 30px;
  @apply rounded-[var(--ui-radius-control)];
  background: color-mix(in srgb, var(--app-accent) 12%, var(--app-panel));
  @apply text-[length:1rem];
  flex-shrink: 0;
}

.list-item-icon.group {
  background: color-mix(in srgb, #14b8a6 16%, var(--app-panel));
}

.list-item span {
  @apply text-(--app-text-soft) text-ui-caption;
}

.editor-panel {
  display: flex;
  flex-direction: column;
  gap: 14px;
  padding: 16px;
  overflow: auto;
}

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

label {
  display: flex;
  flex-direction: column;
  gap: 6px;
  @apply text-(--app-text-soft) text-ui-caption;
}

.input,
.textarea {
  width: 100%;
  box-sizing: border-box;
}

.textarea {
  resize: vertical;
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

.local-agent-head h3,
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

.check-grid.single-col {
  grid-template-columns: 1fr;
}

.check-grid h3 {
  margin: 0 0 8px;
  @apply text-ui-caption text-foreground;
}

.check-row {
  flex-direction: row;
  align-items: center;
  gap: 8px;
}

.binding-endpoint-card {
  display: grid;
  grid-template-columns: minmax(180px, 0.7fr) minmax(0, 1fr);
  gap: 12px;
  align-items: center;
  padding: 12px;
  border: 1px solid var(--app-border);
  @apply rounded-md [background:var(--app-main-surface)];
}

.binding-endpoint-card strong,
.binding-endpoint-card span {
  display: block;
}

.binding-endpoint-card span {
  margin-top: 4px;
  @apply text-(--app-text-soft) text-ui-caption;
  line-height: 1.45;
}

.binding-endpoint-card code {
  min-width: 0;
  padding: 8px 10px;
  @apply rounded-sm [background:var(--app-panel-subtle)] text-foreground text-ui-caption;
  overflow-wrap: anywhere;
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




@media (max-width: 1100px) {
  .binding-endpoint-card {
    grid-template-columns: 1fr 1fr;
  }

  .binding-endpoint-card code,
  .binding-test-row {
    grid-column: 1 / -1;
  }

  .binding-test-row {
    grid-template-columns: 1fr;
  }
}
</style>
