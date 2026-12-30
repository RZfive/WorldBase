import { languageModels } from '../../shared/generation-models.js'
import { PROVIDER_TEMPLATES } from '../../shared/provider-templates.js'
import { REASONING_EFFORT_ORDER } from '../../shared/reasoning-effort.js'
import { DEFAULT_MODEL_PRICING, type ModelPricing } from '../ai-harness/cost-tracker.js'
import { parseProviderModelMetadata } from './provider-model-service.js'
import { DEFAULT_MODEL_CONTEXT_WINDOW, type AIProvider, type CostSettings } from './settings-store.js'
import type { ModelCapabilityEntry } from './model-capabilities.js'

type Source = 'catalog' | 'builtin'
export interface ProviderCalibration {
  model: string
  contextWindow?: number
  contextSource?: Source
  maxOutputTokens?: number
  pricing?: ModelPricing
  pricingSource?: Source
  supportedReasoningEfforts?: string[]
  defaultReasoningEffort?: ModelCapabilityEntry['reasoningEffort']
}

// The cost estimator also supports fuzzy model names. Calibration must be
// stricter: a reseller can advertise the same ID with different limits/rates.
function officialOrigin (baseUrl: string) {
  try {
    const url = new URL(baseUrl)
    if (url.protocol === 'https:' && !url.username && !url.password && !url.search && !url.hash &&
        !url.port && /^\/(?:v1\/?)?$/.test(url.pathname)) return url.origin
  } catch { /* Invalid settings are not a source for built-in facts. */ }
}

function builtinFacts (origin: string | undefined, model: string) {
  if (!origin) return
  const template = PROVIDER_TEMPLATES.find(entry => entry.source === 'builtin' && officialOrigin(entry.baseUrl) === origin)
  const match = template?.models.find(item => item.id === model)
  if (match) return { contextWindow: match.contextWindow, pricing: match.pricing }
  if ((origin === 'https://api.openai.com' && /^(gpt-|o\d)/.test(model)) ||
      (origin === 'https://api.anthropic.com' && model.startsWith('claude-')) ||
      (origin === 'https://api.deepseek.com' && model.startsWith('deepseek-'))) {
    return { pricing: DEFAULT_MODEL_PRICING.find(([id]) => id === model)?.[1] }
  }
}

function samePrice (a: ModelPricing | undefined, b: ModelPricing) {
  return a?.inputPerMillion === b.inputPerMillion && a.outputPerMillion === b.outputPerMillion &&
    a.cacheReadPerMillion === b.cacheReadPerMillion
}

/**
 * Read the raw catalog supplied by RustHarnessClient.fetchProviderCatalog.
 * Return only changed facts for configured language models. No credentials,
 * endpoints or arbitrary catalog fields are copied into the proposal.
 */
export function suggestProviderCalibration (provider: AIProvider, costs: CostSettings, catalog?: unknown): ProviderCalibration[] {
  const declared = parseProviderModelMetadata(catalog, provider.baseUrl)
  const origin = officialOrigin(provider.baseUrl)
  const overrides = new Set(costs.modelPricing.map(row => row.model))
  const suggestions: ProviderCalibration[] = []
  for (const model of new Set(languageModels(provider))) {
    if (!model || Object.hasOwn(Object.prototype, model) || model === 'prototype') continue
    const facts = declared[model]
    const builtin = builtinFacts(origin, model)
    const previous = provider.modelCalibrations?.[model]
    const next: ProviderCalibration = { model }
    if (facts?.maxOutputTokens && previous?.maxOutputTokens !== facts.maxOutputTokens) {
      next.maxOutputTokens = facts.maxOutputTokens
    }

    // The store materializes its 100k default even for unconfigured models.
    // After calibration, a different current value means the user changed it.
    const current = provider.modelContextWindows?.[model]
    const automatic = previous?.manualContextWindow === undefined &&
      (!current || current < 0 || current === (previous?.contextWindow ?? DEFAULT_MODEL_CONTEXT_WINDOW))
    const contextWindow = facts?.contextWindow ?? builtin?.contextWindow
    const contextSource = facts?.contextWindow ? 'catalog' : 'builtin'
    if (automatic && contextWindow && previous?.contextSource !== 'rejection' &&
        (contextSource === 'catalog' || previous?.contextSource !== 'catalog') &&
        (current !== contextWindow || previous?.contextSource !== contextSource)) {
      next.contextWindow = contextWindow
      next.contextSource = contextSource
    }

    const pricing = facts?.pricing ?? builtin?.pricing
    const pricingSource = facts?.pricing ? 'catalog' : 'builtin'
    if (pricing && !overrides.has(model) && (pricingSource === 'catalog' || previous?.pricingSource !== 'catalog') &&
        (previous?.pricingSource !== pricingSource || !samePrice(previous.pricing, pricing))) {
      next.pricing = { ...pricing }
      next.pricingSource = pricingSource
    }

    // Only gateway declarations are proposed. The chosen strength and any
    // user-selected subset of levels are deliberately absent.
    const levels = facts?.supportedReasoningEfforts.filter(level => REASONING_EFFORT_ORDER.includes(level))
    const caps = provider.modelCapabilities?.[model]
    if (levels?.length) {
      const preferred = facts.defaultReasoningEffort && levels.includes(facts.defaultReasoningEffort)
        ? facts.defaultReasoningEffort as ModelCapabilityEntry['reasoningEffort'] : undefined
      if (JSON.stringify(levels) !== JSON.stringify(caps?.reasoningEfforts) ||
          (preferred && preferred !== caps?.defaultReasoningEffort)) {
        next.supportedReasoningEfforts = levels
        if (preferred) next.defaultReasoningEffort = preferred
      }
    }
    if (next.contextWindow || next.maxOutputTokens || next.pricing || next.supportedReasoningEfforts) suggestions.push(next)
  }
  return suggestions
}
