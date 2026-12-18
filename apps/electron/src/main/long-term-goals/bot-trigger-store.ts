import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import type {
  BotTrigger,
  BotTriggerEvent,
  BotTriggerRuntimeInfo,
  BotTriggerSnapshot
} from '../../shared/bot-trigger-types.js'

function emptySnapshot (): BotTriggerSnapshot {
  return { triggers: [], events: [], runtime: {}, webhookBaseUrl: null, webhookError: null }
}

function isPlainObject (value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function normalizeSnapshot (raw: unknown): BotTriggerSnapshot {
  if (!isPlainObject(raw)) return emptySnapshot()
  if (!Array.isArray(raw.triggers) || !Array.isArray(raw.events) || !isPlainObject(raw.runtime)) {
    return emptySnapshot()
  }
  if (!raw.triggers.every(isPlainObject) || !raw.events.every(isPlainObject)) return emptySnapshot()
  if (!Object.values(raw.runtime).every(isPlainObject)) return emptySnapshot()
  for (const trigger of raw.triggers) {
    if (typeof trigger.id !== 'string' || !trigger.id) return emptySnapshot()
    if (typeof trigger.goalId !== 'string' || !trigger.goalId) return emptySnapshot()
    if (typeof trigger.kind !== 'string') return emptySnapshot()
  }
  for (const event of raw.events) {
    if (typeof event.id !== 'string' || typeof event.goalId !== 'string' || typeof event.triggerId !== 'string') {
      return emptySnapshot()
    }
  }
  return {
    triggers: raw.triggers as unknown as BotTrigger[],
    events: raw.events as unknown as BotTriggerEvent[],
    runtime: raw.runtime as Record<string, BotTriggerRuntimeInfo>,
    webhookBaseUrl: typeof raw.webhookBaseUrl === 'string' ? raw.webhookBaseUrl : null,
    webhookError: typeof raw.webhookError === 'string' ? raw.webhookError : null
  }
}

/** Persists trigger configuration, pending events and runtime check state as JSON. */
export class BotTriggerStore {
  private readonly filePath: string

  constructor (filePath: string) {
    this.filePath = filePath
  }

  getSnapshot (): BotTriggerSnapshot {
    try {
      const text = fs.readFileSync(this.filePath, 'utf8')
      return normalizeSnapshot(JSON.parse(text))
    } catch {
      return emptySnapshot()
    }
  }

  saveSnapshot (snapshot: BotTriggerSnapshot): void {
    const directory = path.dirname(this.filePath)
    const tempPath = path.join(
      directory,
      `.${path.basename(this.filePath)}.${process.pid}.${Date.now()}.${crypto.randomBytes(6).toString('hex')}.tmp`
    )
    try {
      fs.mkdirSync(directory, { recursive: true })
      fs.writeFileSync(tempPath, `${JSON.stringify(snapshot, null, 2)}\n`, 'utf8')
      fs.renameSync(tempPath, this.filePath)
    } catch {
      try {
        if (fs.existsSync(tempPath)) fs.rmSync(tempPath, { force: true })
      } catch {
        // Persistence must never crash the host process.
      }
    }
  }
}
