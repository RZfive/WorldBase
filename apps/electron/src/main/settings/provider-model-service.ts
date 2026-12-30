import { isCatalogTokenCount } from '../../shared/model-calibration.js'
import { clampReasoningEffort } from '../../shared/reasoning-effort.js'
import type { ModelPricing } from '../ai-harness/cost-tracker.js'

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
  /** Per-response output capacity, independent of the context window. */
  maxOutputTokens?: number
  /** Flat text rates normalized to USD per million tokens, if unambiguous. */
  pricing?: ModelPricing
}

/**
 * Extract per-model metadata from a catalog payload. Zhipu declares
 * `supported_reasoning_levels` + `default_reasoning_level` + `context_window`
 * (glm-5.3 only accepts low/high/max); deepseek nests the same facts under
 * `effort: { supported_levels, default_level }`; gateways without the fields
 * yield no entry, which callers must treat as "unknown, keep current values".
 */
export function parseProviderModelMetadata (payload: unknown, baseUrl?: string): Record<string, ProviderModelMetadata> {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return {}
  const metadata = new Map<string, ProviderModelMetadata>()
  const conflicting = new Set<string>()
  const openRouter = !!baseUrl && /^https:\/\/openrouter\.ai\/api\/v1\/?$/i.test(baseUrl.trim())
  for (const entry of catalogEntries(payload)) {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry) || typeof entry === 'string') continue
    const record = entry as Record<string, unknown>
    const id = typeof record.id === 'string'
      ? record.id
      : typeof record.slug === 'string' ? record.slug : typeof record.ModelID === 'string' ? record.ModelID : ''
    const model = id.trim()
    if (!model || conflicting.has(model)) continue
    const efforts = declaredEfforts(record)
    const contextWindow = declaredContextWindow(record)
    const maxOutputTokens = declaredMaxOutputTokens(record)
    const pricing = declaredPricing(record, openRouter, payload as Fields)
    if (efforts.length === 0 && contextWindow === undefined && maxOutputTokens === undefined && !pricing) continue
    const declaredDefault = record.default_reasoning_level ?? record.defaultReasoningLevel
      ?? (record.effort && typeof record.effort === 'object' ? (record.effort as Record<string, unknown>).default_level : undefined)
    const facts = {
      supportedReasoningEfforts: efforts,
      ...(typeof declaredDefault === 'string' && declaredDefault.trim() && efforts.includes(declaredDefault.trim())
        ? { defaultReasoningEffort: declaredDefault.trim() }
        : {}),
      ...(contextWindow !== undefined ? { contextWindow } : {}),
      ...(maxOutputTokens !== undefined ? { maxOutputTokens } : {}),
      ...(pricing && { pricing })
    }
    // The same model ID can appear under several routes or tiers. Do not
    // pick one silently if the catalog gives incompatible declarations.
    if (metadata.has(model) && JSON.stringify(metadata.get(model)) !== JSON.stringify(facts)) {
      metadata.delete(model)
      conflicting.add(model)
    } else {
      metadata.set(model, facts)
    }
  }
  return Object.fromEntries(metadata)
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

type Fields = Record<string, unknown>
function fields (value: unknown): Fields | undefined {
  if (value && typeof value === 'object' && !Array.isArray(value)) return value as Fields
}

function tokenCount (raw: unknown, key: string): number | undefined {
  if (typeof raw !== 'number' && (typeof raw !== 'string' || raw.length > 64)) return
  const match = /^(\d+(?:\.\d+)?)\s*(ki|mi|k|m)?(?:\s*tokens?)?$/i.exec(String(raw).trim())
  if (!match) return
  const unit = match[2]?.toLowerCase() || (/_k$/i.test(key) || key.endsWith('K') ? 'k' : '')
  const scale = unit === 'k' ? 1000 : unit === 'm' ? 1_000_000 : unit === 'ki' ? 1024 : unit === 'mi' ? 1048576 : 1
  const tokens = Number(match[1]) * scale
  if (isCatalogTokenCount(tokens)) return tokens
}

function declaredContextWindow (record: Fields): number | undefined {
  const values = new Set<number>()
  for (const source of [record, fields(record.model_info), fields(record.limits), fields(record.metadata)]) {
    if (!source) continue
    for (const [key, raw] of Object.entries(source)) {
      // max_tokens often limits completion only. It is not a context window.
      if (!/^(?:max_?)?context_?(?:window|length|tokens)(?:_?(?:size|tokens|k))?$/i.test(key)) continue
      const tokens = tokenCount(raw, key)
      if (tokens !== undefined) values.add(tokens)
    }
  }
  return values.size === 1 ? [...values][0] : undefined
}

function declaredMaxOutputTokens (record: Fields): number | undefined {
  const values = new Set<number>()
  // Anthropic's model object pairs max_input_tokens with max_tokens. Other
  // catalogs often use max_tokens for a context limit or a request default.
  const anthropic = record.type === 'model' && isCatalogTokenCount(record.max_input_tokens)
  for (const source of [record, fields(record.model_info), fields(record.limits), fields(record.metadata),
    fields(record.top_provider), fields(record.topProvider)]) {
    if (!source) continue
    for (const [key, raw] of Object.entries(source)) {
      if (!/^(?:max_?(?:output|completion)_?tokens|output_?token_?limit)$/i.test(key) &&
          !(anthropic && source === record && key === 'max_tokens')) continue
      const tokens = tokenCount(raw, key)
      if (tokens !== undefined) values.add(tokens)
    }
  }
  return values.size === 1 ? [...values][0] : undefined
}

function priceFactor (unit: string): number | undefined {
  const name = unit.toLowerCase().replace(/[\s_-]/g, '').replace(/^(?:usd|us\$)?(?:\/|per)?/, '').replace(/tokens?$/, '')
  if (name === 'million' || name === '1m' || name === '1000000') return 1
  if (name === 'thousand' || name === '1k' || name === '1000') return 1000
  if (name === '1' || (!name && /tokens?$/i.test(unit))) return 1_000_000
}

function declaredPricing (record: Fields, openRouter: boolean, catalog: Fields): ModelPricing | undefined {
  const pricing = fields(record.pricing)
  const rates: Partial<ModelPricing> = {}
  let factor: number | undefined
  for (const source of [catalog, record, fields(record.model_info), pricing]) {
    if (!source) continue
    const currency = source.currency ?? source.price_currency ?? source.pricing_currency ?? source.priceCurrency ?? source.pricingCurrency
    if (currency != null && (typeof currency !== 'string' || !/^(?:USD|US\$)$/i.test(currency.trim()))) return
    if (source.tiers || source.pricing_tiers || source.tiered_pricing) return
    const unit = source.price_unit ?? source.pricing_unit ?? source.priceUnit ?? source.pricingUnit ?? (source === pricing ? source.unit : undefined)
    if (unit != null) {
      const scale = typeof unit === 'string' ? priceFactor(unit.trim()) : undefined
      if (!scale || (factor && scale !== factor)) return
      factor = scale
    }
    if (source === catalog) continue
    for (const [key, raw] of Object.entries(source)) {
      const normalized = key.toLowerCase().replace(/_/g, '')
      if (source === pricing && /^(?:request|perrequest|requestprice|fixed|fee|surcharge|percall|call|minimumfee)$/.test(normalized) &&
        !(raw === 0 || (typeof raw === 'string' && /^0(?:\.0+)?$/.test(raw)))) return
      const match = /^(input|prompt|output|completion|inputcacheread|cachereadinput|cacheread|cachedinput)(?:price|cost)?(?:per(.+))?$/.exec(normalized)
      if (!match && normalized !== 'cachereadinputtokencost') continue
      let multiplier = match?.[2] ? priceFactor(match[2]) : factor
      if (normalized === 'cachereadinputtokencost') multiplier = 1_000_000
      if (!multiplier && openRouter && source === pricing && ['prompt', 'completion', 'inputcacheread'].includes(normalized)) {
        multiplier = 1_000_000
      }
      if (!multiplier || (factor && factor !== multiplier)) {
        if (source === pricing || match?.[2]) return
        continue
      }
      if (typeof raw !== 'number' && (typeof raw !== 'string' || raw.length > 64 ||
          !/^(?:\d+(?:\.\d*)?|\.\d+)(?:e[+-]?\d+)?$/i.test(raw.trim()))) return
      const amount = Number(raw) * multiplier
      if (!Number.isFinite(amount) || amount < 0 || amount > 1_000_000) return
      const field = match?.[1] === 'input' || match?.[1] === 'prompt' ? 'inputPerMillion'
        : match?.[1] === 'output' || match?.[1] === 'completion' ? 'outputPerMillion' : 'cacheReadPerMillion'
      const value = Number(amount.toPrecision(15))
      if (rates[field] !== undefined && rates[field] !== value) return
      rates[field] = value
    }
  }
  if (rates.inputPerMillion === undefined || rates.outputPerMillion === undefined) return
  return { inputPerMillion: rates.inputPerMillion, outputPerMillion: rates.outputPerMillion,
    ...(rates.cacheReadPerMillion !== undefined && { cacheReadPerMillion: rates.cacheReadPerMillion }) }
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
export function parseProviderCatalog (payload: unknown, baseUrl?: string): {
  models: string[]
  modelMetadata: Record<string, ProviderModelMetadata>
} {
  return {
    models: parseProviderModels(payload),
    modelMetadata: parseProviderModelMetadata(payload, baseUrl)
  }
}
