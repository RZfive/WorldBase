import fs from 'node:fs'
import path from 'node:path'

export interface BotMemoryVectorEntry {
  hash: string
  vector: number[]
}

interface StoredGoalVectors {
  fingerprint: string
  entries: Record<string, BotMemoryVectorEntry>
}

interface StoredVectorFile {
  version: 1
  goals: Record<string, StoredGoalVectors>
}

const MAX_ENTRIES_PER_GOAL = 512

function validVector (value: unknown): value is number[] {
  return Array.isArray(value) && value.length > 0 &&
    value.every(item => typeof item === 'number' && Number.isFinite(item))
}

function sanitizeEntries (value: unknown, limit = MAX_ENTRIES_PER_GOAL): Record<string, BotMemoryVectorEntry> {
  const result: Record<string, BotMemoryVectorEntry> = {}
  if (!value || typeof value !== 'object' || Array.isArray(value)) return result
  let count = 0
  for (const [key, raw] of Object.entries(value as Record<string, unknown>)) {
    if (count >= limit) break
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) continue
    const item = raw as { hash?: unknown; vector?: unknown }
    if (typeof item.hash !== 'string') continue
    if (!validVector(item.vector)) continue
    result[key] = { hash: item.hash, vector: [...item.vector] }
    count++
  }
  return result
}

function emptyFile (): StoredVectorFile {
  return { version: 1, goals: {} }
}

export class BotMemoryVectorStore {
  private readonly filePath: string

  constructor (filePath: string) {
    this.filePath = filePath
  }

  private read (): StoredVectorFile {
    let raw: string
    try {
      raw = fs.readFileSync(this.filePath, 'utf8')
    } catch {
      return emptyFile()
    }
    try {
      const parsed: unknown = JSON.parse(raw)
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return emptyFile()
      const goalsRaw = (parsed as { goals?: unknown }).goals
      const goals: Record<string, StoredGoalVectors> = {}
      if (goalsRaw && typeof goalsRaw === 'object' && !Array.isArray(goalsRaw)) {
        for (const [goalId, value] of Object.entries(goalsRaw as Record<string, unknown>)) {
          if (!value || typeof value !== 'object' || Array.isArray(value)) continue
          const record = value as { fingerprint?: unknown; entries?: unknown }
          if (typeof record.fingerprint !== 'string') continue
          goals[goalId] = { fingerprint: record.fingerprint, entries: sanitizeEntries(record.entries) }
        }
      }
      return { version: 1, goals }
    } catch {
      return emptyFile()
    }
  }

  private write (data: StoredVectorFile): void {
    fs.mkdirSync(path.dirname(this.filePath), { recursive: true })
    const temp = `${this.filePath}.${process.pid}.${Math.random().toString(36).slice(2)}.tmp`
    try {
      fs.writeFileSync(temp, JSON.stringify(data), 'utf8')
      fs.renameSync(temp, this.filePath)
    } catch (error) {
      try {
        fs.rmSync(temp, { force: true })
      } catch {
        // Ignore cleanup failures; surface the original write error.
      }
      throw error
    }
  }

  getGoal (goalId: string, fingerprint: string): Record<string, BotMemoryVectorEntry> {
    const data = this.read()
    const goal = data.goals[goalId]
    if (!goal || goal.fingerprint !== fingerprint) return {}
    const copy: Record<string, BotMemoryVectorEntry> = {}
    for (const [key, entry] of Object.entries(goal.entries)) {
      copy[key] = { hash: entry.hash, vector: [...entry.vector] }
    }
    return copy
  }

  setGoal (goalId: string, fingerprint: string, entries: Record<string, BotMemoryVectorEntry>): void {
    const data = this.read()
    data.goals[goalId] = { fingerprint, entries: sanitizeEntries(entries) }
    this.write(data)
  }

  prune (goalId: string, validIds: string[], fingerprint?: string): void {
    const data = this.read()
    const goal = data.goals[goalId]
    if (!goal) return
    if (fingerprint !== undefined && goal.fingerprint !== fingerprint) {
      delete data.goals[goalId]
      this.write(data)
      return
    }
    const keep = new Set(validIds)
    const entries: Record<string, BotMemoryVectorEntry> = {}
    for (const [key, entry] of Object.entries(goal.entries)) {
      if (keep.has(key)) entries[key] = entry
    }
    data.goals[goalId] = { fingerprint: goal.fingerprint, entries }
    this.write(data)
  }

  deleteGoal (goalId: string): void {
    const data = this.read()
    if (!(goalId in data.goals)) return
    delete data.goals[goalId]
    this.write(data)
  }
}
