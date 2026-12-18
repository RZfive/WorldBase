import { DEFAULT_SUBAGENT_OPTIONS, normalizeSubagentOptions, type SubagentOptions } from './subagents.js'

export interface AIExecutionPreferences {
  notifyOnTaskComplete: boolean
  enableAiLogging: boolean
  subagents: SubagentOptions
}

export const DEFAULT_AI_EXECUTION_PREFERENCES: AIExecutionPreferences = {
  notifyOnTaskComplete: true,
  enableAiLogging: false,
  subagents: { ...DEFAULT_SUBAGENT_OPTIONS }
}

export function normalizeAIExecutionPreferences (value: unknown): AIExecutionPreferences {
  const input = (value && typeof value === 'object') ? value as Record<string, unknown> : {}
  return {
    subagents: normalizeSubagentOptions(input.subagents),
    notifyOnTaskComplete: typeof input.notifyOnTaskComplete === 'boolean'
      ? input.notifyOnTaskComplete
      : DEFAULT_AI_EXECUTION_PREFERENCES.notifyOnTaskComplete,
    enableAiLogging: typeof input.enableAiLogging === 'boolean'
      ? input.enableAiLogging
      : DEFAULT_AI_EXECUTION_PREFERENCES.enableAiLogging
  }
}
