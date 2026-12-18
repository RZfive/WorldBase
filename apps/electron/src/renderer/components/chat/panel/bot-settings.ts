import { normalizeAuthMode } from '../../../../shared/conversation-metadata.js'
import { normalizeReasoningEffortLevel, normalizeTemperatureSetting } from '../../../../shared/reasoning-effort.js'
import type { LongTermGoalDefinition } from '../../../../shared/long-term-goal-types.js'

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
