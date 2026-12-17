import { createHash, randomUUID } from 'node:crypto'
import fs from 'node:fs/promises'
import path from 'node:path'

/** A response can veto automatic recovery, never supply a new setting.
 * Accept only a small, structured validation error. Unknown envelope fields
 * (including job IDs, usage, output or pricing) keep the retry manual. */
export function unacceptedParameters (response: Response, body: unknown): boolean {
  if (![400, 422].includes(response.status) || !body || typeof body !== 'object' || Array.isArray(body)) return false
  for (const name of response.headers.keys()) {
    if (/^(?:location|retry-after)$|(?:task|job|operation)[-_]?id|billed|billing|cost|usage|charg|price|payment/i.test(name)) return false
  }
  const record = body as Record<string, unknown>
  const failure = record.error ?? record
  if (Object.keys(record).some(key => !['error', 'code', 'type', 'message', 'msg', 'param'].includes(key))) return false
  if (Object.entries(record).some(([key, value]) => key !== 'error' && typeof value === 'object' && value !== null)) return false
  if (failure && typeof failure === 'object' && Object.entries(failure).some(([key, value]) =>
    !['code', 'type', 'message', 'msg', 'param'].includes(key) || (typeof value === 'object' && value !== null))) return false
  const detail = JSON.stringify(body)
  return detail.length <= 4096 &&
    !/auth|forbidden|permission|payment|billing|quota|credits?|charge|cost|price|usage|token|rate[-_ ]?limit|balance|policy|safety|moderation|accepted|queued|running|task[-_ ]?id|job[-_ ]?id|timeout|busy|重试|额度|扣费|计费|余额|权限|限流|审核|已受理|排队|任务编号|超时/i.test(detail) &&
    /invalid|unsupported|unknown (?:field|parameter)|unexpected (?:field|parameter)|not (?:allowed|supported|valid|found)|does not support|out of range|required|must be|should be|only support|无效|错误|非法|不支持|仅支持|超出|必须|必填|不匹配/i.test(detail)
}

// Only fingerprints of locally defined transitions are stored. A cache entry
// cannot carry a prompt, credential, arbitrary voice, endpoint or new value.
export function repairFingerprint (scope: readonly unknown[], field: string, from: unknown, to: unknown) {
  return createHash('sha256').update(JSON.stringify([...scope, field, from, to])).digest('hex')
}

export class ConfirmedRepairs {
  private readonly file: string
  private readonly entries = new Set<string>()
  private ready?: Promise<void>
  private writes = Promise.resolve()

  constructor (folder: string) {
    this.file = path.join(folder, 'confirmed-repairs-v1.json')
  }

  private async load () {
    try {
      const stat = await fs.lstat(this.file)
      if (!stat.isFile() || stat.size > 32_768) return
      const keys = JSON.parse(await fs.readFile(this.file, 'utf8'))
      if (Array.isArray(keys)) {
        for (const key of keys.slice(-256)) if (typeof key === 'string' && /^[a-f0-9]{64}$/.test(key)) this.entries.add(key)
      }
    } catch { /* A missing or unreadable cache must never prevent generation. */ }
  }

  async has (key: string) {
    await (this.ready ??= this.load())
    return this.entries.has(key)
  }

  async set (key: string, confirmed: boolean) {
    await (this.ready ??= this.load())
    if (this.entries.has(key) === confirmed) return
    if (confirmed) this.entries.add(key)
    else this.entries.delete(key)
    if (this.entries.size > 256) this.entries.delete(this.entries.values().next().value!)
    this.writes = this.writes.then(async () => {
      const temporary = this.file + '.' + randomUUID() + '.tmp'
      try {
        await fs.writeFile(temporary, JSON.stringify([...this.entries]), { mode: 0o600, flag: 'wx' })
        await fs.rename(temporary, this.file)
      } catch {
        // Learning is best-effort. A cache failure cannot turn a completed
        // render into a retryable failure.
        await fs.rm(temporary, { force: true }).catch(() => undefined)
      }
    })
    await this.writes
  }
}
