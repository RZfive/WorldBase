import { randomUUID } from 'node:crypto'
import { mkdirSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import type { ConversationTaskSummary, TaskOutcome } from '../../../src/shared/conversation-task.js'

// Entries describe what we can safely say *after* a crash. They are not jobs
// and cannot be replayed. Titles and results always come from current history.
export type IndexedTask = Pick<ConversationTaskSummary, 'taskId' | 'sourceId' | 'conversationId' | 'createdAt' | 'retryOf'> & {
  status: TaskOutcome | 'unsent' | 'interrupted'
}
const limit = 200
const taskIdPattern = /^handoff-[0-9a-f-]{36}$/
const chatIdPattern = /^[a-z0-9_-]{1,256}$/i
const outcomes = new Set(['completed', 'partial', 'failed', 'stopped', 'unsent', 'interrupted'])

function normalize (value: unknown): IndexedTask | null {
  if (!value || typeof value !== 'object') return null
  const { taskId, sourceId, conversationId, createdAt, retryOf, status } = value as IndexedTask
  if (typeof taskId !== 'string' || !taskIdPattern.test(taskId) ||
      typeof sourceId !== 'string' || !chatIdPattern.test(sourceId) ||
      typeof conversationId !== 'string' || !chatIdPattern.test(conversationId) || sourceId === conversationId ||
      typeof createdAt !== 'string' || createdAt.length !== 24 || !Number.isFinite(Date.parse(createdAt)) ||
      !outcomes.has(status)) return null
  return { taskId, sourceId, conversationId, createdAt, status,
    ...(typeof retryOf === 'string' && retryOf !== taskId && taskIdPattern.test(retryOf) ? { retryOf } : {}) }
}

export class ConversationTaskIndex {
  private readonly file?: string
  private records = new Map<string, IndexedTask>()

  constructor (userDataPath?: string) {
    if (!userDataPath) return
    this.file = join(userDataPath, 'conversation-tasks.json')
    try {
      if (statSync(this.file).size > 256 * 1024) throw new Error('Oversized index')
      const rows: unknown = JSON.parse(readFileSync(this.file, 'utf8'))
      if (!Array.isArray(rows)) throw new Error('Invalid index')
      for (const value of rows.slice(-limit)) {
        const row = normalize(value)
        if (row) this.records.set(row.taskId, row)
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') console.warn('[conversation-tasks] Unable to load task index')
    }
  }

  get (taskId: string) { return this.records.get(taskId) }
  recent () { return [...this.records.values()].reverse() }

  add (record: IndexedTask, active: Set<string>) {
    const normalized = normalize(record)
    if (!normalized) throw new Error('Invalid handoff')
    const next = new Map(this.records)
    next.set(record.taskId, normalized)
    if (next.size > limit) {
      const oldest = [...next.keys()].find(id => !active.has(id) && id !== record.retryOf)
      if (oldest) next.delete(oldest)
    }
    // Do not acknowledge or forward a new task until it has a durable receipt.
    this.commit(next)
  }

  setStatus (taskId: string, status: IndexedTask['status']) {
    const prior = this.records.get(taskId)
    if (!prior || prior.status === status) return
    this.commit(new Map(this.records).set(taskId, { ...prior, status }))
  }

  forget (id: string) {
    const next = new Map(this.records)
    for (const row of next.values()) {
      if (row.sourceId === id || row.conversationId === id) next.delete(row.taskId)
    }
    if (next.size !== this.records.size) this.commit(next)
  }

  private commit (records: Map<string, IndexedTask>) {
    if (this.file) {
      mkdirSync(dirname(this.file), { recursive: true })
      const temporary = this.file + '.' + randomUUID() + '.tmp'
      try {
        writeFileSync(temporary, JSON.stringify([...records.values()]), { flag: 'wx', mode: 0o600 })
        renameSync(temporary, this.file)
      } catch (error) {
        try { unlinkSync(temporary) } catch { /* never created */ }
        throw error
      }
    }
    this.records = records
  }
}
