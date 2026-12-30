/** Context overrides and evidence attached to one provider's model. Prices are USD per million tokens. */
export interface ModelCalibration {
  manualContextWindow?: number
  contextWindow?: number
  contextSource?: 'catalog' | 'builtin' | 'rejection'
  /** Per-response capacity declared by this provider's model catalog. */
  maxOutputTokens?: number
  pricing?: { inputPerMillion: number; outputPerMillion: number; cacheReadPerMillion?: number }
  pricingSource?: 'catalog' | 'builtin'
}

export function isCatalogTokenCount (value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0 && value <= 0x7fffffff
}

export function normalizeCalibrations (
  input: Record<string, ModelCalibration> | undefined, windows: Record<string, number>
): Record<string, ModelCalibration> | undefined {
  if (!input) return
  const result: Record<string, ModelCalibration> = {}
  for (const [id, facts] of Object.entries(input)) {
    if (!Object.hasOwn(windows, id) || Object.hasOwn(Object.prototype, id) || id === 'prototype' || !facts) continue
    const clean: ModelCalibration = {}
    const { manualContextWindow, contextSource, pricingSource, pricing } = facts
    if (isCatalogTokenCount(facts.maxOutputTokens)) clean.maxOutputTokens = facts.maxOutputTokens
    if (typeof manualContextWindow === 'number' && manualContextWindow > 0 && manualContextWindow === windows[id]) {
      clean.manualContextWindow = manualContextWindow
    } else if (facts.contextWindow === windows[id] &&
      (contextSource === 'catalog' || contextSource === 'builtin' || contextSource === 'rejection')) {
      clean.contextWindow = windows[id]
      clean.contextSource = contextSource
    }
    const validRate = (rate: unknown) => typeof rate === 'number' && Number.isFinite(rate) && rate >= 0 && rate <= 1_000_000
    if (pricing && (pricingSource === 'catalog' || pricingSource === 'builtin') &&
      validRate(pricing.inputPerMillion) && validRate(pricing.outputPerMillion) &&
      (pricing.cacheReadPerMillion === undefined || validRate(pricing.cacheReadPerMillion))) {
      clean.pricing = { inputPerMillion: pricing.inputPerMillion, outputPerMillion: pricing.outputPerMillion,
        ...(pricing.cacheReadPerMillion !== undefined ? { cacheReadPerMillion: pricing.cacheReadPerMillion } : {}) }
      clean.pricingSource = pricingSource
    }
    if (clean.manualContextWindow || clean.contextSource || clean.maxOutputTokens || clean.pricingSource) result[id] = clean
  }
  return Object.keys(result).length ? result : undefined
}
