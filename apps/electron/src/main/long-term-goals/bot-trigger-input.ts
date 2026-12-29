import path from 'node:path'
import type { BotTrigger, BotTriggerInput } from '../../shared/bot-trigger-types.js'

const DEFAULT_COOLDOWN_MINUTES = 5
const DEFAULT_URL_INTERVAL_MINUTES = 15
const MAX_TITLE_LENGTH = 120

function normalizeRelativePath (raw: unknown): string {
  if (typeof raw !== 'string') throw new Error('Trigger path is required')
  const value = raw.trim()
  if (!value) throw new Error('Trigger path is required')
  if (value.startsWith('/') || value.startsWith('~') || value.startsWith('\\') || path.isAbsolute(value)) {
    throw new Error('Trigger path must stay inside the Bot workspace')
  }
  if (/^[A-Za-z]:/.test(value)) throw new Error('Trigger path must stay inside the Bot workspace')
  const segments = value.split(/[\\/]+/)
  for (const segment of segments) {
    if (segment === '..') throw new Error('Trigger path must stay inside the Bot workspace')
  }
  const normalized = segments.filter(segment => segment !== '' && segment !== '.').join('/')
  if (!normalized) throw new Error('Trigger path is required')
  return normalized
}

function normalizePattern (raw: unknown): string | undefined {
  if (raw === undefined || raw === null) return undefined
  if (typeof raw !== 'string') throw new Error('Pattern must be a string')
  if (!raw.trim()) return undefined
  try {
    new RegExp(raw)
  } catch (error) {
    throw new Error(`Invalid pattern: ${error instanceof Error ? error.message : String(error)}`)
  }
  return raw
}

function normalizeUrl (raw: unknown): string {
  if (typeof raw !== 'string' || !raw.trim()) throw new Error('Trigger URL is required')
  const value = raw.trim()
  let parsed: URL
  try {
    parsed = new URL(value)
  } catch {
    throw new Error('Trigger URL is invalid')
  }
  if (parsed.username || parsed.password) throw new Error('Credentials in trigger URLs are not allowed')
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error('Trigger URL must use http or https')
  }
  return value
}

function normalizeSelector (raw: unknown): string | undefined {
  if (raw === undefined || raw === null) return undefined
  if (typeof raw !== 'string') throw new Error('Selector must be a string')
  const value = raw.trim()
  return value || undefined
}

function minutes (value: unknown, name: string, min: number): number {
  if (typeof value !== 'number' || !Number.isInteger(value) || value < min || value > 1440) {
    throw new Error(`${name} must be an integer between ${min} and 1440`)
  }
  return value
}

export function normalizeBotTriggerId (raw: unknown): string | undefined {
  if (raw === undefined) return undefined
  if (typeof raw !== 'string' || !raw.trim()) throw new Error('Trigger id is invalid')
  return raw.trim()
}

/** User edits may be partial. Never copy identity, credentials or runtime state into the rule. */
export function normalizeBotTriggerRule (input: BotTriggerInput | Record<string, unknown>, existing?: BotTrigger) {
  const { kind } = input
  if (kind !== 'file_changed' && kind !== 'url_changed' && kind !== 'webhook') throw new Error('Invalid trigger kind')
  if (existing && existing.kind !== kind) throw new Error('Trigger kind cannot be changed')
  const enabled = input.enabled === undefined ? existing?.enabled ?? true : input.enabled
  if (typeof enabled !== 'boolean') throw new Error('enabled must be a boolean')
  const cooldownMinutes = input.cooldownMinutes === undefined
    ? existing?.cooldownMinutes ?? DEFAULT_COOLDOWN_MINUTES
    : minutes(input.cooldownMinutes, 'cooldownMinutes', 0)
  if (input.title !== undefined && typeof input.title !== 'string') throw new Error('Title must be a string')
  const title = input.title === undefined ? existing?.title : input.title.trim()
  const base = { enabled, cooldownMinutes }

  if (kind === 'file_changed') {
    const file = existing?.kind === kind ? existing : undefined
    const path = normalizeRelativePath(input.path === undefined ? file?.path : input.path)
    const pattern = input.pattern === undefined ? file?.pattern : normalizePattern(input.pattern)
    return {
      ...base,
      kind,
      title: (title || `文件变更：${path}`).slice(0, MAX_TITLE_LENGTH),
      path,
      ...(pattern !== undefined ? { pattern } : {})
    } as const
  }
  if (kind === 'url_changed') {
    const page = existing?.kind === kind ? existing : undefined
    const url = normalizeUrl(input.url === undefined ? page?.url : input.url)
    const intervalMinutes = input.intervalMinutes === undefined
      ? page?.intervalMinutes ?? DEFAULT_URL_INTERVAL_MINUTES
      : minutes(input.intervalMinutes, 'intervalMinutes', 1)
    const condition = input.condition === undefined ? page?.condition ?? 'changed' : input.condition
    if (condition !== 'changed' && condition !== 'match' && condition !== 'not_match') {
      throw new Error('Invalid URL trigger condition')
    }
    const pattern = input.pattern === undefined ? page?.pattern : normalizePattern(input.pattern)
    if (condition !== 'changed' && !pattern) throw new Error(`Pattern is required for ${condition} condition`)
    const selector = input.selector === undefined ? page?.selector : normalizeSelector(input.selector)
    return {
      ...base,
      kind,
      title: (title || `URL：${new URL(url).host}`).slice(0, MAX_TITLE_LENGTH),
      url,
      intervalMinutes,
      condition,
      ...(pattern !== undefined ? { pattern } : {}),
      ...(selector !== undefined ? { selector } : {})
    } as const
  }
  return { ...base, kind, title: (title || 'Webhook 触发').slice(0, MAX_TITLE_LENGTH) } as const
}

/** A conversation proposal is a complete preview. Explicitly clear omitted filters on edit. */
export function normalizeBotTriggerProposal (input: Record<string, unknown>): BotTriggerInput {
  const id = normalizeBotTriggerId(input.id)
  const rule = normalizeBotTriggerRule(input)
  if (!id) return rule
  if (rule.kind === 'file_changed') return { id, ...rule, pattern: rule.pattern ?? '' }
  if (rule.kind === 'url_changed') return { id, ...rule, pattern: rule.pattern ?? '', selector: rule.selector ?? '' }
  return { id, ...rule }
}
