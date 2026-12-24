import fs from 'node:fs'
import path from 'node:path'
import {
  dateKeyFromMs, summarizeUsage, uncachedInputTokens, type UsageRecord, type UsageSummary
} from '../../shared/usage-stats.js'
export { cacheHitRate, totalInputTokens, type UsageRecord, type UsageSummary } from '../../shared/usage-stats.js'

/**
 * UsageStore — 持久化的 token 用量统计
 *
 * 按 (date, hourBucket, providerId, model) 聚合记录每次 provider 调用消耗的真实 token
 * （取自 provider 返回的 usage 字段），用于设置页「用量统计」表格与时段折线图。hourBucket
 * 为 0-23 的小时桶（本地时区），同键累加避免单次调用膨胀文件；展示层再按范围聚合到
 * 小时/天。自动只保留最近 MAX_RETENTION_DAYS 天的数据。
 *
 * 防崩溃：参照 scheduled-task-store / studio-task-store，逐字段 normalize，损坏
 * 文件不会让启动崩溃（这是历史上 long-term-goal 踩过的坑）。
 */

const MAX_RETENTION_DAYS = 90

export interface UsageRecordInput {
  providerId: string
  providerName: string
  model: string
  timestampMs?: number
  /** 原始 usage 对象（OpenAI / Anthropic 风格均可，统一解析）。 */
  usage: Record<string, unknown> | null | undefined
}

/** OpenAI 风格 usage 字段。 */
interface ParsedUsage {
  inputTokens: number
  outputTokens: number
  cacheReadTokens: number
  cacheCreationTokens: number
  inputIncludesCacheRead?: boolean
}

/**
 * 解析 provider 返回的 usage 对象，兼容 OpenAI（prompt_tokens_details.cached_tokens）
 * 与 Anthropic（cache_read_input_tokens / cache_creation_input_tokens）两种 schema。
 */
function parseUsage (usage: Record<string, unknown> | null | undefined): ParsedUsage {
  const empty: ParsedUsage = { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheCreationTokens: 0 }
  if (!usage || typeof usage !== 'object') return empty

  const num = (value: unknown): number => {
    const n = typeof value === 'number' ? value : Number(value)
    return Number.isFinite(n) && n > 0 ? Math.floor(n) : 0
  }

  // Direct usage callbacks may carry the same billing breakdown as the
  // Rust adapter. Never add it to native counters or mix partial schemas.
  const billing = usage.opencode as { tokens?: Record<string, unknown> } | undefined
  const tokens = billing?.tokens
  if (tokens && ['input', 'output', 'cache_read', 'cache_write_5m', 'cache_write_1h']
    .every(key => Number.isSafeInteger(tokens[key]) && Number(tokens[key]) >= 0)) {
    const billed = {
      inputTokens: num(tokens.input),
      outputTokens: num(tokens.output),
      cacheReadTokens: num(tokens.cache_read),
      cacheCreationTokens: num(tokens.cache_write_5m) + num(tokens.cache_write_1h),
      inputIncludesCacheRead: false
    }
    if (billed.inputTokens || billed.outputTokens || billed.cacheReadTokens || billed.cacheCreationTokens) return billed
  }

  const inputTokens = num(usage.prompt_tokens) || num(usage.input_tokens)
  const outputTokens = num(usage.completion_tokens) || num(usage.output_tokens)

  // OpenAI: prompt_tokens_details.cached_tokens
  const details = usage.input_tokens_details as Record<string, unknown> | undefined
  const promptDetails = usage.prompt_tokens_details as Record<string, unknown> | undefined
  const openaiCacheRead = num(details?.cached_tokens ?? promptDetails?.cached_tokens ?? usage.prompt_cache_hit_tokens)

  // Anthropic: cache_read_input_tokens / cache_creation_input_tokens
  const anthropicCacheRead = num(usage.cache_read_input_tokens)
  const anthropicCacheCreation = num(usage.cache_creation_input_tokens)
  const inputIncludesCacheRead = typeof usage.input_includes_cache_read === 'boolean'
    ? usage.input_includes_cache_read
    : usage.prompt_tokens_details || usage.input_tokens_details || usage.prompt_cache_hit_tokens !== undefined
      ? true
      : usage.cache_read_input_tokens !== undefined || usage.cache_creation_input_tokens !== undefined
        ? false
        : undefined

  return {
    inputTokens,
    outputTokens,
    cacheReadTokens: openaiCacheRead || anthropicCacheRead,
    cacheCreationTokens: anthropicCacheCreation,
    inputIncludesCacheRead
  }
}

function normalizeString (value: unknown): string {
  return typeof value === 'string' ? value.trim() : ''
}

function normalizeRecord (value: unknown): UsageRecord | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null
  const record = value as Record<string, unknown>
  const providerId = normalizeString(record.providerId)
  const model = normalizeString(record.model)
  const date = normalizeString(record.date)
  if (!providerId || !model || !/^\d{4}-\d{2}-\d{2}$/.test(date)) return null

  const num = (v: unknown): number => {
    const n = typeof v === 'number' ? v : Number(v)
    return Number.isFinite(n) && n >= 0 ? Math.floor(n) : 0
  }

  // hourBucket 规范化为 0-23 整数：缺失或非法 → 0，小数向下取整。
  const rawHour = typeof record.hourBucket === 'number' ? record.hourBucket : Number(record.hourBucket)
  const hourBucket = Number.isFinite(rawHour) && rawHour >= 0 && rawHour <= 23
    ? Math.floor(rawHour)
    : 0

  return {
    date,
    hourBucket,
    providerId,
    providerName: normalizeString(record.providerName) || providerId,
    model,
    inputTokens: num(record.inputTokens),
    outputTokens: num(record.outputTokens),
    cacheReadTokens: num(record.cacheReadTokens),
    cacheCreationTokens: num(record.cacheCreationTokens),
    inputIncludesCacheRead: typeof record.inputIncludesCacheRead === 'boolean' ? record.inputIncludesCacheRead : undefined,
    knownUncachedInputTokens: typeof record.knownUncachedInputTokens === 'number' ? num(record.knownUncachedInputTokens) : undefined,
    callCount: num(record.callCount) || 1
  }
}

/** 把 ms 映射到 0-23 的小时桶（本地时区，与 dateKeyFromMs 同源）。 */
function hourBucketFromMs (ms: number): number {
  return new Date(ms).getHours()
}

function isOlderThan (dateKey: string, maxDays: number): boolean {
  const target = Date.parse(dateKey)
  if (!Number.isFinite(target)) return true
  const cutoff = Date.now() - maxDays * 24 * 60 * 60 * 1000
  return target < cutoff
}

export class UsageStore {
  private readonly filePath: string
  private cache: UsageRecord[] | null = null

  constructor (userDataPath: string) {
    this.filePath = path.join(userDataPath, 'usage-records.json')
  }

  private load (): UsageRecord[] {
    if (this.cache) return this.cache
    try {
      if (!fs.existsSync(this.filePath)) {
        this.cache = []
        return this.cache
      }
      const raw = fs.readFileSync(this.filePath, 'utf-8')
      const parsed = JSON.parse(raw) as unknown
      const list = Array.isArray(parsed) ? parsed : (Array.isArray((parsed as Record<string, unknown>)?.records) ? (parsed as Record<string, unknown[]>).records : [])
      this.cache = list
        .map(normalizeRecord)
        .filter((r): r is UsageRecord => r !== null)
        .filter(r => !isOlderThan(r.date, MAX_RETENTION_DAYS))
      // If the load itself pruned anything, persist the trimmed set once.
      if (this.cache.length !== list.length) this.persist()
      return this.cache
    } catch (error) {
      console.error('[usage-store] Failed to load records:', (error as Error).message)
      this.cache = []
      return this.cache
    }
  }

  private persist (): void {
    if (!this.cache) return
    try {
      fs.writeFileSync(this.filePath, JSON.stringify(this.cache, null, 2), 'utf-8')
    } catch (error) {
      console.error('[usage-store] Failed to persist records:', (error as Error).message)
    }
  }

  /** 记录一次 provider 调用的 token 消耗（同 date+hourBucket+provider+model 累加）。 */
  record (input: UsageRecordInput): void {
    const parsed = parseUsage(input.usage)
    // 跳过空 usage（某些流式调用可能不返回 token）。
    if (parsed.inputTokens === 0 && parsed.outputTokens === 0 && parsed.cacheReadTokens === 0 && parsed.cacheCreationTokens === 0) {
      return
    }
    const records = this.load()
    const timestampMs = typeof input.timestampMs === 'number' && Number.isFinite(input.timestampMs)
      ? input.timestampMs
      : Date.now()
    const date = dateKeyFromMs(timestampMs)
    const hourBucket = hourBucketFromMs(timestampMs)
    const existing = records.find(r =>
      r.date === date && r.hourBucket === hourBucket && r.providerId === input.providerId && r.model === input.model
    )
    const incomingUncachedInputTokens = uncachedInputTokens(parsed)
    if (existing) {
      const previousUncachedInputTokens = uncachedInputTokens(existing)
      existing.inputTokens += parsed.inputTokens
      existing.outputTokens += parsed.outputTokens
      existing.cacheReadTokens += parsed.cacheReadTokens
      existing.cacheCreationTokens += parsed.cacheCreationTokens
      if (existing.inputIncludesCacheRead === undefined) {
        existing.inputIncludesCacheRead = parsed.inputIncludesCacheRead
      }
      existing.knownUncachedInputTokens = previousUncachedInputTokens + incomingUncachedInputTokens
      existing.callCount += 1
    } else {
      records.push({
        date,
        hourBucket,
        providerId: input.providerId,
        providerName: input.providerName || input.providerId,
        model: input.model,
        inputTokens: parsed.inputTokens,
        outputTokens: parsed.outputTokens,
        cacheReadTokens: parsed.cacheReadTokens,
        cacheCreationTokens: parsed.cacheCreationTokens,
        inputIncludesCacheRead: parsed.inputIncludesCacheRead,
        knownUncachedInputTokens: incomingUncachedInputTokens,
        callCount: 1
      })
    }
    this.persist()
  }

  /** 获取日期范围内的明细记录（按日期升序，同日按时段升序）。 */
  getDaily (from?: string, to?: string): UsageRecord[] {
    const records = this.load()
    return records
      .filter(r => (!from || r.date >= from) && (!to || r.date <= to))
      .sort((a, b) => a.date.localeCompare(b.date) || a.hourBucket - b.hourBucket || a.providerId.localeCompare(b.providerId) || a.model.localeCompare(b.model))
  }

  /** 按供应商聚合（含模型明细），用于表格分组展示。 */
  getSummary (from?: string, to?: string): UsageSummary[] {
    return summarizeUsage(this.getDaily(from, to))
  }

  /** 清理早于 beforeDate 的记录；不传则清空全部。 */
  clear (beforeDate?: string): number {
    const records = this.load()
    const before = beforeDate ? records.filter(r => r.date >= beforeDate) : []
    const removed = records.length - before.length
    this.cache = before
    this.persist()
    return removed
  }
}
