import { fullInput, type UsageTotals } from '../../../shared/usage-stats'

export function compactTokens (n: number): string {
  if (n < 1000) return String(n)
  const scale = n >= 1e9 ? 1e9 : n >= 1e6 ? 1e6 : 1e3
  const suffix = scale === 1e9 ? 'B' : scale === 1e6 ? 'M' : 'K'
  const rounded = Number((n / scale).toFixed(n < scale * 10 ? 2 : 1))
  return rounded === 1000 && scale < 1e9 ? compactTokens(rounded * scale) : rounded + suffix
}

export function rateLabel (row: UsageTotals): string {
  if (!fullInput(row)) return '—'
  if (row.cacheHitRate > 0 && row.cacheHitRate < 0.001) return '<0.1%'
  if (row.cacheHitRate > 0.999 && row.cacheHitRate < 1) return '>99.9%'
  return (row.cacheHitRate * 100).toFixed(1) + '%'
}

export const inputParts = ['cacheReadTokens', 'uncachedInputTokens', 'cacheCreationTokens'] as const
