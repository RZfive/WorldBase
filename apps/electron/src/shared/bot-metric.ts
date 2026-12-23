import type { BotMetricTarget } from './long-term-goal-types.js'

export function normalizeBotMetricTarget (value: unknown): BotMetricTarget | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null
  const { name, target, unit, direction } = value as Record<string, unknown>
  if (typeof name !== 'string' || !name.trim() || typeof target !== 'number' || !Number.isFinite(target)) return null
  if (direction !== 'at_least' && direction !== 'at_most') return null
  if (unit != null && typeof unit !== 'string') return null
  const suffix = typeof unit === 'string' ? unit.trim() : ''
  if (name.trim().length > 60 || suffix.length > 16) return null
  return { name: name.trim(), target, direction, ...(suffix ? { unit: suffix } : {}) }
}

export function sameBotMetricTarget (a?: BotMetricTarget | null, b?: BotMetricTarget | null): boolean {
  return a?.name === b?.name && a?.direction === b?.direction && a?.target === b?.target && (a?.unit || '') === (b?.unit || '')
}

export function botMetricGap (target: BotMetricTarget, value: number): number {
  const difference = target.direction === 'at_least' ? target.target - value : value - target.target
  return difference > 0 ? Number(difference.toPrecision(14)) : 0
}
