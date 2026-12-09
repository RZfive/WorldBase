import { clampReasoningEffort } from '../../shared/reasoning-effort.js'

export { clampReasoningEffort }

/** Header style for the model catalog — both OpenAI wire protocols share Bearer auth. */
export type ModelCatalogStyle = 'openai' | 'anthropic'

export function buildProviderModelsUrl (baseUrl: string, protocol: ModelCatalogStyle): string {
  const url = new URL(baseUrl.trim())
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new Error('Base URL must use HTTP or HTTPS')
  }

  const path = url.pathname.replace(/\/+$/, '')
  url.pathname = protocol === 'anthropic' && !path.endsWith('/v1')
    ? `${path}/v1/models`
    : `${path}/models`
  url.search = ''
  url.hash = ''
  return url.toString()
}

export function parseProviderModels (payload: unknown): string[] {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return []
  const models = catalogEntries(payload).flatMap(entry => {
    if (typeof entry === 'string') return [entry.trim()]
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) return []
    const record = entry as Record<string, unknown>
    // Zhipu-style catalogs key entries by `slug`; OpenAI-style by `id`.
    const id = typeof record.id === 'string'
      ? record.id
      : typeof record.slug === 'string' ? record.slug : typeof record.ModelID === 'string' ? record.ModelID : ''
    return id.trim() ? [id.trim()] : []
  }).filter(Boolean)

  return [...new Set(models)].sort((left, right) => left.localeCompare(right))
}

/** Model facts a gateway declares about one model via its /models catalog. */
export interface ProviderModelMetadata {
  /** The only effort values this model accepts; empty means unknown. */
  supportedReasoningEfforts: string[]
  defaultReasoningEffort?: string
  /** Declared context window in tokens, when the catalog reports one. */
  contextWindow?: number
}

/**
 * Extract per-model metadata from a catalog payload. Zhipu declares
 * `supported_reasoning_levels` + `default_reasoning_level` + `context_window`
 * (glm-5.3 only accepts low/high/max); deepseek nests the same facts under
 * `effort: { supported_levels, default_level }`; gateways without the fields
 * yield no entry, which callers must treat as "unknown, keep current values".
 */
export function parseProviderModelMetadata (payload: unknown): Record<string, ProviderModelMetadata> {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return {}
  const metadata: Record<string, ProviderModelMetadata> = {}
  for (const entry of catalogEntries(payload)) {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry) || typeof entry === 'string') continue
    const record = entry as Record<string, unknown>
    const id = typeof record.id === 'string'
      ? record.id
      : typeof record.slug === 'string' ? record.slug : typeof record.ModelID === 'string' ? record.ModelID : ''
    if (!id.trim()) continue
    const efforts = declaredEfforts(record)
    const contextWindow = declaredContextWindow(record)
    if (efforts.length === 0 && contextWindow === undefined) continue
    const declaredDefault = record.default_reasoning_level ?? record.defaultReasoningLevel
      ?? (record.effort && typeof record.effort === 'object' ? (record.effort as Record<string, unknown>).default_level : undefined)
    metadata[id.trim()] = {
      supportedReasoningEfforts: efforts,
      ...(typeof declaredDefault === 'string' && declaredDefault.trim() && efforts.includes(declaredDefault.trim())
        ? { defaultReasoningEffort: declaredDefault.trim() }
        : {}),
      ...(contextWindow !== undefined ? { contextWindow } : {})
    }
  }
  return metadata
}

function declaredEfforts (record: Record<string, unknown>): string[] {
  const levels = record.supported_reasoning_levels ?? record.supportedReasoningLevels
  if (Array.isArray(levels)) {
    return [...new Set(levels.map(level => {
      if (typeof level === 'string') return level.trim()
      const effort = (level as Record<string, unknown> | null)?.effort
      return typeof effort === 'string' ? effort.trim() : ''
    }).filter(Boolean))]
  }
  // deepseek-style: effort: { supported_levels: ["low", ...], default_level: "high" }
  const nested = record.effort
  if (nested && typeof nested === 'object' && !Array.isArray(nested)) {
    const supported = (nested as Record<string, unknown>).supported_levels
    if (Array.isArray(supported)) {
      return [...new Set(supported.filter((level): level is string => typeof level === 'string' && level.trim().length > 0).map(level => level.trim()))]
    }
  }
  return []
}

function declaredContextWindow (record: Record<string, unknown>): number | undefined {
  for (const key of ['context_window', 'context_length', 'max_context_window']) {
    const value = record[key]
    if (typeof value === 'number' && Number.isFinite(value) && value > 0) return Math.floor(value)
  }
  return undefined
}

function catalogEntries (payload: unknown): unknown[] {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return []
  const record = payload as Record<string, unknown>
  const entries = Array.isArray(record.data)
    ? record.data
    : Array.isArray(record.models)
      ? record.models
      : record.Result && typeof record.Result === 'object' && Array.isArray((record.Result as Record<string, unknown>).Datas)
        ? (record.Result as Record<string, unknown>).Datas as unknown[]
        : []
  return entries
}

/**
 * Parse the model catalog fetched by the Rust provider transport. Keeping
 * network access in the harness ensures catalog requests share the same
 * HTTP client and protocol authentication as model execution.
 */
export function parseProviderCatalog (payload: unknown): {
  models: string[]
  modelMetadata: Record<string, ProviderModelMetadata>
} {
  return {
    models: parseProviderModels(payload),
    modelMetadata: parseProviderModelMetadata(payload)
  }
}
