import { GENERATION_CAPABILITIES, hasGenerationCapability, isLanguageModel, languageModels } from '../../shared/generation-models.js'
import { canClassify, inspectProviderModels } from '../../shared/provider-model-review.js'
import { suggestProviderCalibration } from './provider-calibration.js'
import type { AIProvider, CostSettings } from './settings-store.js'

export const calibrationFields = ['all', 'context', 'pricing', 'reasoning', 'media'] as const
export type CalibrationField = typeof calibrationFields[number] | 'background'

/** Only evidence from this provider or an exact built-in match may change settings. */
export function calibrateProvider (provider: AIProvider, costs: CostSettings, catalog: unknown,
  field: CalibrationField, protectedModel?: string, target?: string) {
  const applied: string[] = []
  const matches = (id: string) => !target || id === target
  if (field === 'all' || field === 'media') {
    const { fixes } = inspectProviderModels(provider)
    for (const { model, suggested } of fixes) {
      // Keep the user's current/default chat route, opaque deployments and dual-purpose models intact.
      if (!matches(model) || model === protectedModel || model === provider.activeModel) continue
      const caps = (provider.modelCapabilities ??= {})[model] ??= {}
      caps.languageModel = false
      for (const key of GENERATION_CAPABILITIES) caps[key] = suggested.includes(key)
      applied.push('media')
    }
    const protocol = inspectProviderModels(provider).protocol
    if (!target && protocol) {
      if (protocol.field === 'videoAdapter') provider.videoAdapter = protocol.suggested
      else provider.audioAdapter = protocol.suggested
      applied.push(protocol.field)
    }
  }
  if (field === 'media') return applied
  for (const row of suggestProviderCalibration(provider, costs, catalog)) {
    const { model } = row
    if (!matches(model)) continue
    const updateAll = field === 'all' || field === 'background'
    if (row.contextWindow && (updateAll || field === 'context')) {
      setContext(provider, model, row.contextWindow, row.contextSource!)
      applied.push('context')
    }
    if (row.maxOutputTokens && updateAll) {
      const facts = (provider.modelCalibrations ??= {})[model] ??= {}
      facts.maxOutputTokens = row.maxOutputTokens
      applied.push('maxOutputTokens')
    }
    if (row.pricing && (updateAll || field === 'pricing')) {
      const facts = (provider.modelCalibrations ??= {})[model] ??= {}
      facts.pricing = row.pricing
      facts.pricingSource = row.pricingSource
      applied.push('pricing')
    }
    if (row.supportedReasoningEfforts && (updateAll || field === 'reasoning')) {
      const caps = (provider.modelCapabilities ??= {})[model] ??= {}
      caps.reasoningEfforts = row.supportedReasoningEfforts
      if (row.defaultReasoningEffort) {
        caps.defaultReasoningEffort = row.defaultReasoningEffort
        caps.reasoningEffort ??= row.defaultReasoningEffort
      }
      applied.push('reasoning')
    }
  }
  return applied
}

function setContext (provider: AIProvider, model: string, tokens: number, source: 'rejection' | 'catalog' | 'builtin') {
  const windows = provider.modelContextWindows ??= {}
  windows[model] = tokens
  const facts = (provider.modelCalibrations ??= {})[model] ??= {}
  facts.contextWindow = tokens
  facts.contextSource = source
}

// Only typed, pre-stream rejections from the Rust provider loop may lower
// the limit. A tool error, transcript or generated message is not evidence.
export function learnContextLimit (provider: AIProvider, model: string, tokens: number) {
  if (!languageModels(provider).includes(model) || Object.hasOwn(Object.prototype, model) || model === 'prototype') return false
  if (provider.modelCalibrations?.[model]?.manualContextWindow !== undefined) return false
  if (!Number.isSafeInteger(tokens) || tokens < 1024 || tokens > 10_000_000 ||
    tokens >= (provider.modelContextWindows?.[model] || 100000)) return false
  setContext(provider, model, tokens, 'rejection')
  return true
}

export function modelReport (provider: AIProvider, model: string, costs: CostSettings, index: number) {
  const facts = provider.modelCalibrations?.[model]
  const manual = costs.modelPricing.find(row => row.model === model)
  const price = manual || facts?.pricing
  const caps = provider.modelCapabilities?.[model]
  return {
    model: canClassify(model) && !model.includes(provider.apiKey) ? model : 'private-model-' + index,
    uses: [...(isLanguageModel(model, caps) ? ['languageModel'] : []),
      ...GENERATION_CAPABILITIES.filter(field => hasGenerationCapability(model, field, caps))],
    contextWindow: provider.modelContextWindows?.[model],
    ...(facts?.maxOutputTokens && { maxOutputTokens: facts.maxOutputTokens }),
    contextSource: facts?.manualContextWindow !== undefined ? 'manual' : facts?.contextSource ?? 'manual_or_default',
    pricingSource: manual ? 'manual' : facts?.pricingSource ?? 'unknown',
    ...(price ? { usdPerMillion: { input: price.inputPerMillion, output: price.outputPerMillion, cacheRead: price.cacheReadPerMillion } } : {}),
    reasoningLevels: caps?.reasoningEfforts?.filter(level => /^(?:none|minimal|low|medium|high|xhigh|max|ultra)$/.test(level))
  }
}
