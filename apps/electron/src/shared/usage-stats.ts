export interface UsageRecord {
  date: string          // YYYY-MM-DD (本地时区)
  hourBucket: number    // 小时桶 0-23 (本地时区)
  providerId: string
  providerName: string  // 快照，provider 改名后历史仍可读
  model: string
  inputTokens: number
  outputTokens: number
  cacheReadTokens: number
  cacheCreationTokens: number
  /** 原始供应商 input 是否已包含缓存读取；旧记录无此字段时兼容推断。 */
  inputIncludesCacheRead?: boolean
  /** 已明确协议口径的记录所对应的未缓存输入，用于跨协议精确汇总。 */
  knownUncachedInputTokens?: number
  callCount: number
}

/** 旧记录未保存协议口径时的兼容推断；新记录以 inputIncludesCacheRead 为准。 */
export function totalInputTokens (inputTokens: number, cacheReadTokens: number, cacheCreationTokens = 0): number {
  return cacheReadTokens > inputTokens
    ? inputTokens + cacheReadTokens + cacheCreationTokens
    : inputTokens
}

export function cacheHitRate (uncachedInputTokens: number, cacheReadTokens: number, cacheCreationTokens = 0): number {
  const total = uncachedInputTokens + cacheReadTokens + cacheCreationTokens
  return total > 0 ? cacheReadTokens / total : 0
}

export function uncachedInputTokens (record: Pick<UsageRecord, 'inputTokens' | 'cacheReadTokens' | 'inputIncludesCacheRead' | 'knownUncachedInputTokens'>): number {
  if (record.knownUncachedInputTokens !== undefined) return record.knownUncachedInputTokens
  if (record.inputIncludesCacheRead === true) return Math.max(0, record.inputTokens - record.cacheReadTokens)
  if (record.inputIncludesCacheRead === false) return record.inputTokens
  return totalInputTokens(record.inputTokens, record.cacheReadTokens) - record.cacheReadTokens
}

export function dateKeyFromMs (ms: number): string {
  const d = new Date(ms)
  const y = d.getFullYear()
  const m = String(d.getMonth() + 1).padStart(2, '0')
  const day = String(d.getDate()).padStart(2, '0')
  return `${y}-${m}-${day}`
}

/** Keep the original input counter for IPC compatibility. Only the normalized
 * breakdown can be summed across protocols for display and hit rates. */
export interface UsageTotals {
  inputTokens: number
  outputTokens: number
  cacheReadTokens: number
  cacheCreationTokens: number
  uncachedInputTokens: number
  callCount: number
  cacheHitRate: number
}

export interface UsageSummary extends UsageTotals {
  providerId: string
  providerName: string
  models: Array<UsageTotals & { model: string }>
}

export function fullInput (row: UsageTotals): number {
  return row.uncachedInputTokens + row.cacheReadTokens + row.cacheCreationTokens
}

function emptyTotals (): UsageTotals {
  return { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheCreationTokens: 0,
    uncachedInputTokens: 0, callCount: 0, cacheHitRate: 0 }
}

function addRecord (total: UsageTotals, r: UsageRecord): UsageTotals {
  total.inputTokens += r.inputTokens
  total.uncachedInputTokens += uncachedInputTokens(r)
  total.cacheReadTokens += r.cacheReadTokens
  total.cacheCreationTokens += r.cacheCreationTokens
  total.outputTokens += r.outputTokens
  total.callCount += r.callCount
  total.cacheHitRate = cacheHitRate(total.uncachedInputTokens, total.cacheReadTokens, total.cacheCreationTokens)
  return total
}

export function usageTotals (records: UsageRecord[]): UsageTotals {
  return records.reduce(addRecord, emptyTotals())
}

export function summarizeUsage (records: UsageRecord[]): UsageSummary[] {
  const groups = new Map<string, UsageSummary>()
  for (const row of records) {
    let group = groups.get(row.providerId)
    if (!group) {
      group = { ...emptyTotals(), providerId: row.providerId, providerName: row.providerName, models: [] }
      groups.set(row.providerId, group)
    }
    let model = group.models.find(item => item.model === row.model)
    if (!model) {
      model = { ...emptyTotals(), model: row.model }
      group.models.push(model)
    }
    addRecord(group, row)
    addRecord(model, row)
  }
  return [...groups.values()].sort((a, b) => a.providerName.localeCompare(b.providerName, 'zh-CN'))
}

/** Local calendar days inclusive of today, including days without calls. */
export function usageDates (now: Date, days: number): string[] {
  const date = new Date(now)
  date.setHours(12, 0, 0, 0)
  date.setDate(date.getDate() - days + 1)
  return Array.from({ length: days }, () => {
    const key = dateKeyFromMs(date.getTime())
    date.setDate(date.getDate() + 1)
    return key
  })
}

export function usageTimeline (records: UsageRecord[], dates: string[]) {
  const hourly = dates.length === 1
  const keys = hourly ? Array.from({ length: 24 }, (_, h) => String(h).padStart(2, '0') + ':00') : dates
  const buckets = new Map(keys.map(key => [key, { ...emptyTotals(), key }]))
  for (const row of records) {
    if (hourly && row.date !== dates[0]) continue
    const bucket = buckets.get(hourly ? keys[row.hourBucket] : row.date)
    if (bucket) addRecord(bucket, row)
  }
  return [...buckets.values()]
}
