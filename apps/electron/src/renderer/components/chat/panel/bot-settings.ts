import { normalizeAuthMode } from '../../../../shared/conversation-metadata.js'
import { normalizeBotApplicationActions } from '../../../../shared/bot-application-actions.js'
import { normalizeReasoningEffortLevel, normalizeTemperatureSetting, resolveModelStrength, type ReasoningCapabilityFields } from '../../../../shared/reasoning-effort.js'
import type { LongTermGoalDefinition } from '../../../../shared/long-term-goal-types.js'
import type { GenerationCapabilities } from '../../../../shared/generation-models.js'

export interface BotModelProvider {
  id: string
  name: string
  models: string[]
  activeModel?: string
  temperature?: number
  modelCapabilities?: Record<string, GenerationCapabilities & ReasoningCapabilityFields>
}

/** Keep the Bot composer and its settings dialog on the same per-Bot defaults. */
export function botModelTuning (provider: BotModelProvider | undefined, model: string, effort?: string | null) {
  const { active, levels } = resolveModelStrength(provider?.modelCapabilities?.[model], {
    remembered: effort || undefined,
    current: effort || 'max'
  })
  return {
    reasoningStrength: normalizeReasoningEffortLevel(active),
    reasoningEffortOptions: levels.filter(level => normalizeReasoningEffortLevel(level)),
    providerDefaultTemperature: normalizeTemperatureSetting(provider?.temperature) ?? 0.3
  }
}

/** Only fields the operator can configure. Never copy a live run into a save. */
export function botSettings (source: Partial<LongTermGoalDefinition> = {}) {
  return {
    authMode: normalizeAuthMode(source.authMode),
    completionPolicy: source.completionPolicy ?? 'continuous',
    successCriteria: source.successCriteria?.trim() || '',
    browserUseEnabled: source.browserUseEnabled !== false,
    computerUseEnabled: source.computerUseEnabled === true,
    keepAppOpen: source.keepAppOpen === true,
    selectedLocalAgentIds: [...(source.selectedLocalAgentIds || [])],
    targetProjectIds: [...(source.targetProjectIds || [])],
    selectedSkillIds: [...(source.selectedSkillIds || [])],
    selectedMcpServerIds: [...(source.selectedMcpServerIds || [])],
    ...(Array.isArray(source.applicationActions) ? { applicationActions: normalizeBotApplicationActions(source.applicationActions) } : {}),
    providerId: source.providerId || null,
    modelId: source.modelId || null,
    reasoningEffort: normalizeReasoningEffortLevel(source.reasoningEffort) ?? null,
    temperature: normalizeTemperatureSetting(source.temperature) ?? null
  }
}

export type BotSettings = ReturnType<typeof botSettings>

export function isBotRunning (goal: LongTermGoalDefinition): boolean {
  return goal.status === 'active' && (goal.lastRunStatus === 'running' || goal.lastRunStatus === 'reviewing')
}

export function canRunBot (goal: LongTermGoalDefinition): boolean {
  return goal.status === 'active' && !isBotRunning(goal) && !goal.openInterventions.some(item => item.status === 'open')
}
