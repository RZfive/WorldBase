import type {
  AgentDefinition,
  AgentGroupDefinition,
  ConversationSummary,
  ProviderOption,
  ProvidersConfig
} from './types'
import { languageModels } from '../../../../shared/generation-models'
import { isCompanionThread } from '../../../../shared/companion'
import { resolveModelStrength, supportsPersistentReasoning } from '../../../../shared/reasoning-effort'

/** Use the same declared levels and persistent-mode eligibility in every composer. */
export function composerReasoning (
  provider: Pick<ProviderOption, 'modelCapabilities' | 'enableThinking' | 'apiProtocol' | 'detectedApiProtocol'> | undefined,
  model: string,
  current = 'max',
  allowPersistent = true
) {
  const caps = provider?.modelCapabilities?.[model]
  const { active, levels: choices } = resolveModelStrength(caps, { current })
  if (allowPersistent && provider?.enableThinking === true && caps?.persistentReasoning === true &&
    supportsPersistentReasoning(model, provider.apiProtocol || provider.detectedApiProtocol)) choices.push('persistent')
  return { active, choices }
}

export function languageProvider (provider: ProviderOption): ProviderOption {
  const models = languageModels(provider)
  return { ...provider, models, activeModel: models.includes(provider.activeModel) ? provider.activeModel : models[0] ?? '' }
}

export function getEnabledProviders (config: ProvidersConfig): ProviderOption[] {
  const enabledIds = new Set(
    (config.enabledProviderIds.length > 0 ? config.enabledProviderIds : [config.activeProviderId])
      .filter(Boolean)
  )
  const providers = config.providers.map(languageProvider).filter(provider => provider.models.length > 0)
  const enabledProviders = providers.filter(provider => enabledIds.has(provider.id))
  return enabledProviders.length > 0 ? enabledProviders : providers
}

export function getAgentIcon (agent?: Pick<AgentDefinition, 'icon'> | null): string {
  return agent?.icon?.trim() || '🤖'
}

export function getGroupIcon (group?: Pick<AgentGroupDefinition, 'icon'> | null): string {
  return group?.icon?.trim() || '👥'
}

export function getAgentModelSelection (
  agent: AgentDefinition | null | undefined,
  providersById: Map<string, ProviderOption>,
  activeProviderId: string,
  fallbackProviderName = ''
): {
  providerName: string
  modelId: string
  modelOptions: string[]
} {
  const provider = agent?.providerId
    ? providersById.get(agent.providerId) || null
    : (activeProviderId ? providersById.get(activeProviderId) || null : null)
  const modelOptions = provider ? languageModels(provider) : []
  const modelId = [agent?.modelId, provider?.activeModel].find(model => model && modelOptions.includes(model)) || modelOptions[0] || ''

  return {
    providerName: provider?.name || fallbackProviderName,
    modelId,
    modelOptions
  }
}

export function resolveConversationIcon (
  conversation: ConversationSummary,
  groupsById: Map<string, AgentGroupDefinition>,
  agentsById: Map<string, AgentDefinition>
): string {
  if (conversation.groupId) {
    return getGroupIcon(groupsById.get(conversation.groupId) || null)
  }

  if (conversation.agentId) {
    return getAgentIcon(agentsById.get(conversation.agentId) || null)
  }

  return '💬'
}

const subtitleFormatters = new Map<string, Intl.DateTimeFormat>()

export function formatConversationSubtitle (updatedAt: string, locale: string): string {
  try {
    let formatter = subtitleFormatters.get(locale)
    if (!formatter) {
      formatter = new Intl.DateTimeFormat(locale, {
        month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit'
      })
      // Reuse ICU formatters instead of constructing two per sidebar row.
      if (subtitleFormatters.size >= 8) subtitleFormatters.clear()
      subtitleFormatters.set(locale, formatter)
    }
    const date = new Date(updatedAt)
    return Number.isNaN(date.getTime()) ? date.toString() : formatter.format(date)
  } catch {
    return updatedAt
  }
}

export function getPinnedAgentConversation (
  conversations: ConversationSummary[],
  agentId: string
): ConversationSummary | null {
  return conversations.find(conversation => {
    return conversation.agentId === agentId && !conversation.groupId && !conversation.channelBindingId && !isCompanionThread(conversation.id)
  }) || null
}

export function getPinnedGroupConversation (
  conversations: ConversationSummary[],
  groupId: string
): ConversationSummary | null {
  return conversations.find(conversation => conversation.groupId === groupId && !isCompanionThread(conversation.id)) || null
}
