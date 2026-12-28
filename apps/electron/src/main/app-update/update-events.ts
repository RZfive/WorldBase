import { app } from 'electron'
import { createHash, randomUUID } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import type { AppUpdateChannel } from '../../shared/app-update-types.js'
import { getOrCreateInstallId } from '../app-start-report/install-id.js'

const TIMEOUT_MS = 8000
const MAX_EVENTS = 64
const PHASES = ['downloaded', 'verified', 'applied', 'boot_ok', 'rolled_back', 'failed'] as const
export type UpdateEventPhase = typeof PHASES[number]

interface UpdateEvent {
  channel: AppUpdateChannel
  kind: 'hot_payload'
  fromVersion: string
  toVersion: string
  phase: UpdateEventPhase
  error?: string
}

type PendingEvent = UpdateEvent & { eventId: string }

function validEvent (event: PendingEvent): boolean {
  return event?.kind === 'hot_payload' && PHASES.includes(event.phase) &&
    (event.channel === 'stable' || event.channel === 'beta') &&
    typeof event.eventId === 'string' && /^[\da-f]{8}-[\da-f]{4}-4[\da-f]{3}-[89ab][\da-f]{3}-[\da-f]{12}$/i.test(event.eventId) &&
    [event.fromVersion, event.toVersion].every(value => typeof value === 'string' && value.length > 0 && value.length <= 64) &&
    (event.error === undefined || (typeof event.error === 'string' && event.error.length <= 500))
}

/**
 * Store unacknowledged reports separately from bootstrap's pending-events.json.
 * Old installers interpret every item in that file as a rollback. A custom
 * update server must never inherit another server's pending requests.
 */
export class UpdateEventQueue {
  private readonly url: string
  private readonly file: string
  private readonly log: (message: string) => void
  private events: PendingEvent[] = []
  private sending = false
  private closed = false
  private retry: NodeJS.Timeout | undefined
  private delay = 30_000

  constructor (url: string, log: (message: string) => void) {
    this.url = url
    this.log = log
    const server = createHash('sha256').update(url).digest('hex').slice(0, 16)
    this.file = path.join(app.getPath('userData'), `pending-update-events-${server}.json`)
    try {
      const saved = JSON.parse(fs.readFileSync(this.file, 'utf8'))
      if (Array.isArray(saved)) this.events = saved.slice(-MAX_EVENTS).filter(validEvent)
    } catch {
      // The normal case is no pending events.
    }
  }

  // Checkpoint before starting a request. A relaunch can terminate the process
  // 300 ms after applying a payload, long before the server acknowledges it.
  enqueue (event: UpdateEvent): boolean {
    const pending = { ...event, eventId: randomUUID() }
    if (!validEvent(pending) || this.closed) return false
    this.events.push(pending)
    if (this.events.length > MAX_EVENTS) this.events.shift()
    const saved = this.save()
    if (!this.retry) void this.flush()
    return saved
  }

  private save (): boolean {
    const temp = `${this.file}.${process.pid}.tmp`
    try {
      if (this.events.length === 0) {
        fs.rmSync(this.file, { force: true })
      } else {
        fs.mkdirSync(path.dirname(this.file), { recursive: true })
        fs.writeFileSync(temp, JSON.stringify(this.events), { mode: 0o600 })
        fs.renameSync(temp, this.file)
      }
      return true
    } catch {
      try { fs.rmSync(temp, { force: true }) } catch {}
      this.log('could not persist update event queue')
      return false
    }
  }

  async flush (): Promise<void> {
    if (this.closed || this.sending || !this.events.length) return
    this.sending = true
    clearTimeout(this.retry)
    this.retry = undefined
    try {
      while (!this.closed && this.events.length) {
        const event = this.events[0]
        const acknowledged = await this.send(event)
        if (this.closed) return
        if (!acknowledged) {
          this.retry = setTimeout(() => { void this.flush() }, this.delay)
          this.retry.unref()
          this.delay = Math.min(this.delay * 2, 15 * 60_000)
          return
        }
        this.delay = 30_000
        // Enqueues while awaiting a response may have evicted the oldest ID.
        if (this.events[0] === event) this.events.shift()
        this.save()
      }
    } finally {
      this.sending = false
    }
  }

  private async send (event: PendingEvent): Promise<boolean> {
    const controller = new AbortController()
    const timeout = setTimeout(() => controller.abort(), TIMEOUT_MS)
    try {
      const deviceId = await getOrCreateInstallId().catch(() => null)
      if (this.closed) return false
      const { eventId, phase, kind, fromVersion, toVersion, channel, error } = event
      const response = await fetch(this.url, {
        method: 'POST',
        signal: controller.signal,
        redirect: 'manual',
        headers: { Accept: 'application/json', 'Content-Type': 'application/json' },
        body: JSON.stringify({
          eventId, phase, kind, fromVersion, toVersion, channel, error,
          platform: process.platform, arch: process.arch, ...(deviceId ? { deviceId } : {})
        })
      })
      const type = response.headers.get('content-type')?.split(';')[0].trim().toLowerCase()
      if (response.ok && !response.redirected && type === 'application/json') {
        const body = await response.json() as { ok?: unknown } | null
        if (body?.ok === true) return true
      } else {
        await response.body?.cancel()
      }
      this.log(`update event ${phase} not acknowledged (status=${response.status}); queued for retry`)
    } catch {
      this.log(`update event ${event.phase} delivery failed; queued for retry`)
    } finally {
      clearTimeout(timeout)
    }
    return false
  }

  dispose (): void {
    this.closed = true
    clearTimeout(this.retry)
  }
}
