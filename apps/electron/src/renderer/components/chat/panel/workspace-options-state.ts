import { skillSelectionId } from '../../../../shared/skill-types'
import type { Ref } from 'vue'
import type {
  AgentDefinition,
  AgentGroupDefinition,
  ChannelBinding,
  SkillItem
} from './types'
import { mergeAgentGroupCatalog, onlineGroupCatalog, readOnlineGroupCatalog } from './online-group-catalog'

interface ChatWorkspaceOptionsStateOptions {
  availableSkills: Ref<SkillItem[]>
  activeSkillIds: Ref<Set<string>>
  availableAgents: Ref<AgentDefinition[]>
  availableAgentGroups: Ref<AgentGroupDefinition[]>
  availableChannelBindings: Ref<ChannelBinding[]>
  selectedAgentId: Ref<string>
  selectedGroupId: Ref<string>
  selectedChannelBindingId: Ref<string>
  currentConversationId: Ref<string | null>
  getDefaultAgentId: () => string
  syncProviderSelectionForAgent: (agentId: string) => void
}

export function createChatWorkspaceOptionsState (options: ChatWorkspaceOptionsStateOptions) {
  const {
    availableSkills,
    activeSkillIds,
    availableAgents,
    availableAgentGroups,
    availableChannelBindings,
    selectedAgentId,
    selectedGroupId,
    selectedChannelBindingId,
    currentConversationId,
    getDefaultAgentId,
    syncProviderSelectionForAgent
  } = options

  let skillRequest = 0

  async function syncActiveSkills (): Promise<void> {
    if (!window.electronAPI?.setActiveSkills) return
    try {
      const selected = availableSkills.value.filter(skill => activeSkillIds.value.has(skill.id))
      await window.electronAPI.setActiveSkills(selected.map(skillSelectionId))
    } catch {
      /* ignore */
    }
  }

  async function loadSkills (): Promise<void> {
    if (!window.electronAPI?.listSkills) return
    try {
      const current = ++skillRequest
      const nextSkills = await window.electronAPI.listSkills() as SkillItem[]
      if (current !== skillRequest) return
      const previous = new Map(availableSkills.value.map(skill => [skill.id, skillSelectionId(skill)]))
      availableSkills.value = nextSkills

      const availableIds = new Map(nextSkills.map(skill => [skill.id, skillSelectionId(skill)]))
      const nextActiveIds = Array.from(activeSkillIds.value).filter(id =>
        availableIds.has(id) && (!previous.has(id) || previous.get(id) === availableIds.get(id)))
      if (nextActiveIds.length !== activeSkillIds.value.size) {
        activeSkillIds.value = new Set(nextActiveIds)
        void syncActiveSkills()
      }
    } catch {
      /* ignore */
    }
  }

  async function loadAgentWorkspaceOptions (): Promise<void> {
    if (!window.electronAPI?.listAgents || !window.electronAPI?.listAgentGroups || !window.electronAPI?.listChannelBindings) return

    try {
      const [agents, groups, bindings] = await Promise.all([
        window.electronAPI.listAgents(),
        window.electronAPI.listAgentGroups(),
        window.electronAPI.listChannelBindings()
      ])

      availableAgents.value = agents
      availableChannelBindings.value = bindings
      onlineGroupCatalog.localGroups.value = groups
      availableAgentGroups.value = mergeAgentGroupCatalog(groups, onlineGroupCatalog.state.value)

      if (selectedAgentId.value && !agents.some(agent => agent.id === selectedAgentId.value)) {
        selectedAgentId.value = ''
      }
      if (selectedGroupId.value
        && !selectedGroupId.value.startsWith('online:')
        && !availableAgentGroups.value.some(group => group.id === selectedGroupId.value)) {
        selectedGroupId.value = ''
      }
      if (selectedChannelBindingId.value && !bindings.some(binding => binding.id === selectedChannelBindingId.value)) {
        selectedChannelBindingId.value = ''
      }

      if (!selectedAgentId.value && !selectedGroupId.value && !selectedChannelBindingId.value) {
        selectedAgentId.value = getDefaultAgentId()
      }

      if (!currentConversationId.value && !selectedGroupId.value && !selectedChannelBindingId.value && selectedAgentId.value) {
        syncProviderSelectionForAgent(selectedAgentId.value)
      }
    } catch {
      /* ignore */
    }
  }

  function toggleSkill (id: string): void {
    if (activeSkillIds.value.has(id)) {
      activeSkillIds.value.delete(id)
    } else {
      activeSkillIds.value.add(id)
    }
    void syncActiveSkills()
  }

  function selectAllSkills (): void {
    activeSkillIds.value = new Set(availableSkills.value.map(skill => skill.id))
    void syncActiveSkills()
  }

  function clearSkills (): void {
    activeSkillIds.value = new Set()
    void syncActiveSkills()
  }

  return {
    clearSkills,
    loadAgentWorkspaceOptions,
    refreshOnlineGroupCatalog: () => readOnlineGroupCatalog(availableAgentGroups),
    loadSkills,
    selectAllSkills,
    toggleSkill
  }
}
