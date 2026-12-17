import { isPersistentReasoningModel, REASONING_EFFORT_ORDER } from '../../shared/reasoning-effort.js'
import { inferMediaModel, normalizeAudioGenerationAdapter, resolveVideoGenerationAdapter, type GenerationCapabilities } from '../../shared/generation-models.js'

/**
 * Per-model capability record persisted with each provider. Extracted from
 * settings-store so the normalize logic stays electron-free and testable.
 */
export interface ModelCapabilityEntry extends GenerationCapabilities {
  /** Reasoning effort values the gateway declares this model accepts. */
  reasoningEfforts?: string[]
  defaultReasoningEffort?: string
  /** User-chosen default reasoning strength for this model. */
  reasoningEffort?: 'none' | 'minimal' | 'low' | 'medium' | 'high' | 'xhigh' | 'max' | 'ultra'
  /** Levels the user allows for this model (multi-pick in settings).
   *  Absent/empty = all levels allowed. */
  allowedReasoningEfforts?: string[]
  persistentReasoning?: boolean
}

/** Keep non-empty string arrays; anything else (or an empty list) is dropped. */
function normalizeStringArray (value: unknown): string[] | undefined {
  if (!Array.isArray(value)) return undefined
  const items = value.filter((item): item is string => typeof item === 'string' && item.length > 0)
  return items.length > 0 ? items : undefined
}

/**
 * Sanitize per-model capabilities for persistence. Reasoning-effort metadata
 * must survive the save/load round-trip: the gateway-declared levels drive the
 * request-time clamp and the settings UI's multi-select universe, and the
 * user's allowed pick narrows it — dropping them here resets every model to
 * the full canonical enum after the next save.
 */
export function normalizeModelCapabilities (
  value: unknown,
  models: string[]
): Record<string, ModelCapabilityEntry> {
  const input = (value && typeof value === 'object') ? value as Record<string, unknown> : {}
  const normalized: Record<string, ModelCapabilityEntry> = {}

  for (const model of models) {
    const raw = (input[model] && typeof input[model] === 'object')
      ? input[model] as Record<string, unknown>
      : {}
    // Rust Studio reads these booleans directly. Materialize defaults for
    // catalogs without flags, but keep explicit opt-outs on every round trip.
    const inferred = inferMediaModel(model)
    const entry: ModelCapabilityEntry = {
      imageGeneration: raw.imageGeneration === undefined ? !!inferred.imageGeneration : raw.imageGeneration === true,
      imageEditing: raw.imageEditing === undefined ? !!inferred.imageEditing : raw.imageEditing === true
    }
    for (const key of ['languageModel', 'visionUnderstanding', 'videoGeneration', 'videoReferenceInput', 'audioGeneration'] as const) {
      if (typeof raw[key] === 'boolean') entry[key] = raw[key]
    }
    const videoAdapter = resolveVideoGenerationAdapter(raw.videoAdapter)
    const audioAdapter = normalizeAudioGenerationAdapter(raw.audioAdapter)
    if (videoAdapter) entry.videoAdapter = videoAdapter
    if (audioAdapter) entry.audioAdapter = audioAdapter
    const reasoningEfforts = normalizeStringArray(raw.reasoningEfforts)
    if (reasoningEfforts) entry.reasoningEfforts = reasoningEfforts
    if (typeof raw.defaultReasoningEffort === 'string' && raw.defaultReasoningEffort) {
      entry.defaultReasoningEffort = raw.defaultReasoningEffort
    }
    if (typeof raw.reasoningEffort === 'string' && REASONING_EFFORT_ORDER.includes(raw.reasoningEffort)) {
      entry.reasoningEffort = raw.reasoningEffort as ModelCapabilityEntry['reasoningEffort']
    }
    const allowedReasoningEfforts = normalizeStringArray(raw.allowedReasoningEfforts)
    if (allowedReasoningEfforts) entry.allowedReasoningEfforts = allowedReasoningEfforts
    if (raw.persistentReasoning === true && isPersistentReasoningModel(model)) entry.persistentReasoning = true
    normalized[model] = entry
  }

  return normalized
}
