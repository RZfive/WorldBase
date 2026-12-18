import fs from 'node:fs'
import path from 'node:path'
import type {
  BotHandoffRecord,
  BotHandoffSnapshot,
  BotHandoffStatus,
  BotHandoffTarget
} from '../../shared/bot-handoff-types.js'

const HANDOFF_STATUSES = new Set<string>(['queued', 'delivered', 'completed', 'failed', 'cancelled'])

function normalizeTarget (value: unknown): BotHandoffTarget | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null
  const record = value as Record<string, unknown>
  if (record.kind === 'local-bot') {
    const goalId = typeof record.goalId === 'string' ? record.goalId.trim() : ''
    return goalId ? { kind: 'local-bot', goalId } : null
  }
  if (record.kind === 'external') {
    const transport = typeof record.transport === 'string' ? record.transport.trim() : ''
    const address = typeof record.address === 'string' ? record.address.trim() : ''
    return transport && address ? { kind: 'external', transport, address } : null
  }
  return null
}

function normalizeRecord (value: unknown): BotHandoffRecord | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null
  const record = value as Record<string, unknown>
  const id = typeof record.id === 'string' ? record.id.trim() : ''
  const kind = record.kind
  const fromGoalId = typeof record.fromGoalId === 'string' ? record.fromGoalId.trim() : ''
  const status = record.status
  const target = normalizeTarget(record.target)
  const task = typeof record.task === 'string' ? record.task : ''
  const hop = Number(record.hop)
  const createdAt = typeof record.createdAt === 'string' ? record.createdAt : ''
  const updatedAt = typeof record.updatedAt === 'string' && record.updatedAt ? record.updatedAt : createdAt
  if (!id || (kind !== 'request' && kind !== 'response')) return null
  if (!fromGoalId || !target || !task.trim()) return null
  if (typeof status !== 'string' || !HANDOFF_STATUSES.has(status)) return null
  if (!Number.isInteger(hop) || hop < 1) return null
  if (!createdAt) return null

  const toGoalId = typeof record.toGoalId === 'string' && record.toGoalId.trim() ? record.toGoalId.trim() : null
  const normalized: BotHandoffRecord = {
    id,
    kind,
    fromGoalId,
    toGoalId,
    target,
    task,
    status: status as BotHandoffStatus,
    hop,
    createdAt,
    updatedAt
  }

  if (typeof record.context === 'string' && record.context.length > 0) normalized.context = record.context
  if (typeof record.parentHandoffId === 'string') normalized.parentHandoffId = record.parentHandoffId
  else if (record.parentHandoffId === null) normalized.parentHandoffId = null
  if (typeof record.claimedByRunKey === 'string') normalized.claimedByRunKey = record.claimedByRunKey
  else if (record.claimedByRunKey === null) normalized.claimedByRunKey = null
  if (typeof record.resultSummary === 'string') normalized.resultSummary = record.resultSummary
  if (typeof record.error === 'string') normalized.error = record.error
  if (typeof record.deliveredAt === 'string') normalized.deliveredAt = record.deliveredAt
  else if (record.deliveredAt === null) normalized.deliveredAt = null
  if (typeof record.completedAt === 'string') normalized.completedAt = record.completedAt
  else if (record.completedAt === null) normalized.completedAt = null

  return normalized
}

function normalizeSnapshot (value: unknown): BotHandoffSnapshot {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return { handoffs: [] }
  const raw = (value as Record<string, unknown>).handoffs
  if (!Array.isArray(raw)) return { handoffs: [] }
  const handoffs: BotHandoffRecord[] = []
  for (const item of raw) {
    const normalized = normalizeRecord(item)
    if (normalized) handoffs.push(normalized)
  }
  return { handoffs }
}

export class BotHandoffStore {
  private readonly filePath: string

  constructor (filePath: string) {
    this.filePath = filePath
  }

  getSnapshot (): BotHandoffSnapshot {
    try {
      if (!fs.existsSync(this.filePath)) return { handoffs: [] }
      const raw = fs.readFileSync(this.filePath, 'utf-8')
      return normalizeSnapshot(JSON.parse(raw))
    } catch (error) {
      console.error('[bot-handoff-store] Failed to read snapshot:', (error as Error).message)
      return { handoffs: [] }
    }
  }

  saveSnapshot (snapshot: BotHandoffSnapshot): void {
    try {
      const normalized = normalizeSnapshot(snapshot)
      fs.mkdirSync(path.dirname(this.filePath), { recursive: true })
      const temporary = `${this.filePath}.tmp`
      fs.writeFileSync(temporary, JSON.stringify(normalized), { encoding: 'utf-8', mode: 0o600 })
      fs.renameSync(temporary, this.filePath)
    } catch (error) {
      console.error('[bot-handoff-store] Failed to write snapshot:', (error as Error).message)
    }
  }
}
