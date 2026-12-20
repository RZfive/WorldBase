import fs from 'node:fs'
import path from 'node:path'
import { openSqliteDatabase, type SqliteDatabase } from '../sqlite-database.js'
import type { LongTermGoalSnapshot } from '../../shared/long-term-goal-types.js'

const collections = ['conversations', 'changeSets', 'capabilityRequests', 'runs', 'reviews', 'activities'] as const
type Collection = typeof collections[number]
const PAGE_SIZE = 48

/** Only records leaving the live snapshot go to disk here. Never archive memory or abandoned drafts. */
export class BotHistoryStore {
  private readonly file: string

  constructor (directory: string) {
    this.file = path.join(directory, 'bot-history.sqlite')
  }

  private use<T> (callback: (db: SqliteDatabase) => T): T {
    fs.closeSync(fs.openSync(this.file, 'a', 0o600))
    const db = openSqliteDatabase(this.file)
    try {
      db.exec(`CREATE TABLE IF NOT EXISTS history (
        seq INTEGER PRIMARY KEY AUTOINCREMENT, goal TEXT NOT NULL, collection TEXT NOT NULL,
        record TEXT NOT NULL, data TEXT NOT NULL, UNIQUE(goal, collection, record)
      );
      CREATE INDEX IF NOT EXISTS history_goal ON history(goal, seq)`)
      return callback(db)
    } finally {
      db.close()
    }
  }

  archive (previous: LongTermGoalSnapshot, next: LongTermGoalSnapshot): void {
    const saved = new Set(next.goals.map(goal => goal.id))
    const removed = previous.goals.filter(goal => !saved.has(goal.id))
    const rows: Array<{ key: Collection; value: { id: string; goalId: string } }> = []
    for (const key of collections) {
      const retained = new Set(next[key]?.map(item => item.id))
      // Snapshot order is newest first, also for the two sides of a same-millisecond exchange.
      const old = previous[key] || []
      for (let index = old.length - 1; index >= 0; index--) {
        const value = old[index]
        if (retained.has(value.id) || !saved.has(value.goalId)) continue
        if (key === 'activities' && (!('actor' in value) || value.actor !== 'user')) continue
        rows.push({ key, value })
      }
    }
    if (!rows.length && (!removed.length || !fs.existsSync(this.file))) return
    this.use(db => db.transaction(() => {
      const clear = db.prepare('DELETE FROM history WHERE goal = ?')
      for (const goal of removed) clear.run(goal.id)
      const add = db.prepare('INSERT OR IGNORE INTO history (goal, collection, record, data) VALUES (?, ?, ?, ?)')
      for (const { key, value } of rows) add.run(value.goalId, key, value.id, JSON.stringify(value))
    })())
  }

  page (goalId: string, before?: number) {
    const snapshot: Partial<Record<Collection, unknown[]>> = {}
    if (!fs.existsSync(this.file)) return { snapshot, next: undefined }
    return this.use(db => {
      const cursor = before && Number.isSafeInteger(before) && before > 0 ? before : Number.MAX_SAFE_INTEGER
      // Limit bytes as well as rows to avoid loading a page of full-size image attachments at once.
      const batch = db.prepare(`SELECT seq, collection, length(CAST(data AS BLOB)) AS size FROM history
        WHERE goal = ? AND seq < ? ORDER BY seq DESC LIMIT ?`).all(goalId, cursor, PAGE_SIZE + 1)
      const fetch = db.prepare('SELECT data FROM history WHERE goal = ? AND seq = ?')
      let size = 0
      let next: number | undefined
      for (const [index, item] of batch.entries()) {
        size += Number(item.size)
        if (index === PAGE_SIZE || (index && size > 4 * 1024 * 1024)) {
          next = Number(batch[index - 1].seq)
          break
        }
        const key = item.collection as Collection
        if (!collections.includes(key)) continue
        const data = JSON.parse(String(fetch.get(goalId, item.seq)?.data))
        if (data.goalId !== goalId) continue
        const list = snapshot[key] ??= []
        list.push(data)
      }
      return { snapshot, next }
    })
  }
}
