import type { ToolFact, ToolRunDetails } from '../../shared/tool-run-details.js'
import { displayText } from '../../shared/tool-display-text.js'

export type Fields = Record<string, unknown>
export type InputPreview = Pick<ToolRunDetails, 'input' | 'command'> & { summary?: string; filePath?: string }
type Facts = Partial<Record<ToolFact['key'], unknown>>

export function record (value: unknown): Fields | undefined {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Fields : undefined
}

export function count (items: unknown): number | undefined {
  return Array.isArray(items) ? items.length : undefined
}

export function integer (value: unknown): number | undefined {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : undefined
}

// Count Unicode code points without allocating an array for long tool receipts.
export function characters (value: unknown): number | undefined {
  if (typeof value !== 'string') return
  let length = 0
  for (const _char of value) length++
  return length
}

export function host (value: unknown): string {
  return typeof value === 'string' && value.length <= 8192 && /^https?:\/\//i.test(value.trim()) ? URL.parse(value)?.host || '' : ''
}

export function compact (text: string, limit = 72): string {
  const line = text.replace(/\s+/g, ' ').trim()
  if (line.length <= limit) return line
  return line.slice(0, limit - 1).replace(/[\uD800-\uDBFF]$/, '').trimEnd() + '…'
}

// Only pass explicit display fields here. Scrub credentials and URL paths
// before shortening so even a truncated summary cannot retain partial secrets.
export function text (value: unknown): string {
  if (typeof value !== 'string' || value.length > 8192 || /^\s*data:|\bdata:[^\s,]*,|-----BEGIN .*PRIVATE KEY-----/i.test(value)) return ''
  return compact(displayText(value.replace(/\b[a-z][\w+.-]*:\/\/[^\s'"]+/gi, host)), 320)
}

export function preview (title: unknown[], facts: Facts = {}, filePath?: string): InputPreview {
  const target = title.map(text).filter(Boolean).join(' · ')
  const summary = compact(target)
  const input: ToolFact[] = []
  if (target !== summary && !filePath) input.push({ key: 'target', value: compact(target, 320) })
  for (const key of Object.keys(facts) as ToolFact['key'][]) {
    const value = integer(facts[key]) ?? text(facts[key])
    if (value !== '' && value !== target) input.push({ key, value })
  }
  return {
    ...(summary ? { summary } : {}),
    ...(filePath ? { filePath } : {}),
    ...(input.length ? { input } : {})
  }
}
