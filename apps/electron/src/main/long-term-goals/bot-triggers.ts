import { protectedAgentPath } from '../system-capabilities/agent-files.js'
import { fetchPublicEndpoint } from '../system-capabilities/public-endpoint.js'
import crypto from 'node:crypto'
import fs from 'node:fs'
import http from 'node:http'
import path from 'node:path'
import type {
  BotFileTrigger,
  BotTrigger,
  BotTriggerEvent,
  BotTriggerInput,
  BotTriggerKind,
  BotTriggerRuntimeInfo,
  BotTriggerSnapshot,
  BotUrlTrigger,
  BotWebhookTrigger
} from '../../shared/bot-trigger-types.js'
import type { LongTermGoalDefinition } from '../../shared/long-term-goal-types.js'
import { normalizeBotTriggerId, normalizeBotTriggerRule } from './bot-trigger-input.js'
import type { BotTriggerStore } from './bot-trigger-store.js'
import { ensureBotWorkspace } from './bot-workspace-fs.js'

export interface BotTriggerServiceOptions {
  store: BotTriggerStore
  userDataPath: string
  listGoals: () => LongTermGoalDefinition[]
  canWake: (goalId: string) => boolean
  onWake: (goalId: string) => void
  onChanged?: (snapshot: BotTriggerSnapshot) => void
  webhookPort?: number
  now?: () => number
  fetchImpl?: typeof fetch
  watchFileTriggers?: boolean
  backgroundLoops?: boolean
}

interface UrlTimerState {
  goalId: string
  initial: ReturnType<typeof setTimeout> | null
  interval: ReturnType<typeof setInterval> | null
}

interface FileWatcherState {
  watcher: fs.FSWatcher | null
  debounceTimer: ReturnType<typeof setTimeout> | null
  pollTimer: ReturnType<typeof setInterval> | null
  pendingPaths: Set<string>
  previousSnapshot: Map<string, string> | null
}

interface HttpBodyReader {
  read: () => Promise<{ done: boolean; value?: Uint8Array }>
  cancel: () => Promise<void>
  releaseLock: () => void
}

const MAX_SUMMARY_LENGTH = 500
const MAX_ERROR_LENGTH = 500
const MAX_PAYLOAD_BYTES = 16 * 1024
const MAX_URL_RESPONSE_BYTES = 512 * 1024
const URL_FETCH_TIMEOUT_MS = 30_000
const MAX_WEBHOOK_BODY_BYTES = 64 * 1024
const MAX_EVENTS_PER_GOAL = 8
const DEFAULT_WEBHOOK_PORT = 47821
const WEBHOOK_PORT_ATTEMPTS = 20
const FILE_DEBOUNCE_MS = 1200
const FILE_POLL_MS = 5000
const URL_INITIAL_DELAY_MS = 2000
const RETRY_INTERVAL_MS = 15_000
const MAX_SCAN_ENTRIES = 5000
const WEBHOOK_ROUTE_PREFIX = '/hooks/bot/'

function emptySnapshot (): BotTriggerSnapshot {
  return { triggers: [], events: [], runtime: {}, webhookBaseUrl: null, webhookError: null }
}

function isPlainObject (value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function clone<T> (value: T): T {
  return JSON.parse(JSON.stringify(value)) as T
}

function truncateText (value: string, max: number): string {
  if (value.length <= max) return value
  return value.slice(0, max)
}

function truncateBytes (value: string, maxBytes: number): string {
  const buffer = Buffer.from(value, 'utf8')
  if (buffer.length <= maxBytes) return value
  return buffer.subarray(0, maxBytes).toString('utf8')
}

function errorMessage (error: unknown): string {
  if (error instanceof Error) return error.message || error.name
  return String(error)
}

function toPosixRelative (value: string): string {
  return value
    .replace(/\\/g, '/')
    .replace(/^\.\//, '')
    .replace(/\/+/g, '/')
    .replace(/\/+$/, '')
}

/** Parses selectors like `data.releases[0].version`, `a['b'].c` or `a[0]["b"]`. */
function parseSelectorPath (selector: string): Array<string | number> | null {
  const segments: Array<string | number> = []
  const length = selector.length
  let index = 0
  while (index < length) {
    const char = selector[index]
    if (char === '.') {
      index += 1
      if (index >= length) return null
      continue
    }
    if (char === '[') {
      index += 1
      const quote = selector[index]
      if (quote === '\'' || quote === '"') {
        index += 1
        let key = ''
        let closed = false
        while (index < length) {
          const current = selector[index]
          if (current === '\\' && index + 1 < length) {
            key += selector[index + 1]
            index += 2
            continue
          }
          if (current === quote) {
            closed = true
            index += 1
            break
          }
          key += current
          index += 1
        }
        if (!closed) return null
        if (selector[index] !== ']') return null
        index += 1
        if (!key) return null
        segments.push(key)
        continue
      }
      let rawValue = ''
      let closed = false
      while (index < length) {
        const current = selector[index]
        if (current === ']') {
          closed = true
          index += 1
          break
        }
        rawValue += current
        index += 1
      }
      if (!closed) return null
      const trimmed = rawValue.trim()
      if (!trimmed) return null
      if (/^\d+$/.test(trimmed)) {
        segments.push(Number(trimmed))
      } else {
        segments.push(trimmed)
      }
      continue
    }
    let key = ''
    while (index < length) {
      const current = selector[index]
      if (current === '.' || current === '[') break
      if (current === ']') return null
      key += current
      index += 1
    }
    const trimmedKey = key.trim()
    if (!trimmedKey) return null
    segments.push(trimmedKey)
  }
  return segments.length ? segments : null
}

function resolveSelectorValue (root: unknown, segments: Array<string | number>): { found: boolean; value?: unknown } {
  let current: unknown = root
  for (const segment of segments) {
    if (typeof segment === 'number') {
      if (!Array.isArray(current) || segment < 0 || segment >= current.length) return { found: false }
      current = current[segment]
      continue
    }
    if (current === null || typeof current !== 'object') return { found: false }
    if (!Object.prototype.hasOwnProperty.call(current, segment)) return { found: false }
    current = (current as Record<string, unknown>)[segment]
  }
  return { found: true, value: current }
}

function tokensEqual (expected: string, candidate: string): boolean {
  const expectedBuffer = Buffer.from(expected, 'utf8')
  const candidateBuffer = Buffer.from(candidate, 'utf8')
  if (expectedBuffer.length !== candidateBuffer.length) return false
  return crypto.timingSafeEqual(expectedBuffer, candidateBuffer)
}

function headerValue (value: string | string[] | undefined): string | undefined {
  if (Array.isArray(value)) return value[0]
  return typeof value === 'string' ? value : undefined
}

async function readResponseTextLimited (response: Response, limitBytes: number): Promise<string> {
  const body = response.body as unknown as { getReader?: () => HttpBodyReader } | null | undefined
  if (!body) return ''
  if (typeof body.getReader !== 'function') {
    const text = await response.text()
    if (Buffer.byteLength(text, 'utf8') > limitBytes) throw new Error('response too large')
    return text
  }
  const reader = body.getReader()
  const chunks: Uint8Array[] = []
  let total = 0
  try {
    while (true) {
      const { done, value } = await reader.read()
      if (done) break
      if (!value || value.byteLength === 0) continue
      total += value.byteLength
      if (total > limitBytes) {
        try {
          await reader.cancel()
        } catch {
          // Ignore cancel failures on an already broken stream.
        }
        throw new Error('response too large')
      }
      chunks.push(value)
    }
  } finally {
    try {
      reader.releaseLock()
    } catch {
      // Lock may already be released after cancel.
    }
  }
  if (chunks.length === 0) return ''
  if (chunks.length === 1) return new TextDecoder().decode(chunks[0])
  const combined = new Uint8Array(total)
  let offset = 0
  for (const chunk of chunks) {
    combined.set(chunk, offset)
    offset += chunk.byteLength
  }
  return new TextDecoder().decode(combined)
}

function closeServerQuietly (server: http.Server): void {
  try {
    if (server.listening) server.close()
  } catch {
    // Server may already be closed.
  }
  try {
    const closable = server as http.Server & { closeAllConnections?: () => void }
    closable.closeAllConnections?.()
  } catch {
    // Older runtimes may not expose closeAllConnections.
  }
}

function listenOnLoopback (server: http.Server, port: number): Promise<void> {
  return new Promise((resolve, reject) => {
    const onError = (error: Error) => {
      server.removeListener('listening', onListening)
      reject(error)
    }
    const onListening = () => {
      server.removeListener('error', onError)
      resolve()
    }
    server.once('error', onError)
    server.once('listening', onListening)
    try {
      server.listen(port, '127.0.0.1')
    } catch (error) {
      server.removeListener('error', onError)
      server.removeListener('listening', onListening)
      reject(error)
    }
  })
}

function scanPathSnapshot (target: string): Map<string, string> {
  const result = new Map<string, string>()
  let stats: fs.Stats
  try {
    if (protectedAgentPath(target) || fs.realpathSync(target) !== target) return result
    stats = fs.lstatSync(target)
  } catch {
    return result
  }
  if (!stats.isDirectory()) {
    result.set('', `${stats.mtimeMs}:${stats.size}`)
    return result
  }
  const stack: string[] = ['']
  let count = 0
  while (stack.length > 0) {
    const currentRel = stack.pop() as string
    const currentDir = currentRel ? path.join(target, ...currentRel.split('/')) : target
    let entries: fs.Dirent[]
    try {
      if (fs.realpathSync(currentDir) !== currentDir) continue
      entries = fs.readdirSync(currentDir, { withFileTypes: true })
    } catch {
      continue
    }
    for (const entry of entries) {
      count += 1
      if (count > MAX_SCAN_ENTRIES) return result
      const rel = currentRel ? `${currentRel}/${entry.name}` : entry.name
      const absolute = path.join(currentDir, entry.name)
      if (entry.isSymbolicLink() || protectedAgentPath(absolute)) continue
      if (entry.isDirectory()) {
        stack.push(rel)
        continue
      }
      try {
        const fileStat = fs.lstatSync(absolute)
        if (!fileStat.isFile() || fileStat.nlink !== 1) continue
        result.set(rel, `${fileStat.mtimeMs}:${fileStat.size}`)
      } catch {
        // Entry disappeared while scanning.
      }
    }
  }
  return result
}

export class BotTriggerService {
  private readonly options: BotTriggerServiceOptions
  private readonly store: BotTriggerStore
  private snapshot: BotTriggerSnapshot
  private started = false
  private disposed = false
  private localChanges = false
  private readonly urlTimers = new Map<string, UrlTimerState>()
  private readonly urlChecks = new Map<string, { goalId: string; controller: AbortController; task: Promise<void> }>()
  private readonly issuedEvents = new WeakSet<BotTriggerEvent>()
  private readonly fileWatchers = new Map<string, FileWatcherState>()
  private retryTimer: ReturnType<typeof setInterval> | null = null
  private webhookServer: http.Server | null = null
  private webhookStarting: Promise<void> | null = null

  constructor (options: BotTriggerServiceOptions) {
    this.options = options
    this.store = options.store
    this.snapshot = this.loadSnapshotFromStore()
  }

  start (): void {
    if (this.disposed || this.started) return
    this.started = true
    if (!this.localChanges) this.snapshot = this.loadSnapshotFromStore()
    const watcherErrors = this.rebuildFileWatchers()
    this.rebuildUrlTimers()
    this.startRetryTimer()
    const clearedWebhook = this.syncWebhookServerState()
    if (watcherErrors || clearedWebhook) this.persistAndNotify()
  }

  dispose (): void {
    if (this.disposed) return
    this.disposed = true
    this.started = false
    this.clearUrlTimers()
    for (const id of this.urlChecks.keys()) this.cancelUrlCheck(id)
    this.clearFileWatchers()
    if (this.retryTimer) {
      clearInterval(this.retryTimer)
      this.retryTimer = null
    }
    const server = this.webhookServer
    this.webhookServer = null
    if (server) closeServerQuietly(server)
    this.webhookStarting = null
  }

  list (goalId?: string): BotTrigger[] {
    const triggers = goalId === undefined
      ? this.snapshot.triggers
      : this.snapshot.triggers.filter(trigger => trigger.goalId === goalId)
    return clone(triggers)
  }

  getSnapshot (goalId?: string): BotTriggerSnapshot {
    const snapshot: BotTriggerSnapshot = {
      triggers: clone(this.snapshot.triggers),
      events: clone(this.snapshot.events),
      runtime: clone(this.snapshot.runtime),
      webhookBaseUrl: this.snapshot.webhookBaseUrl ?? null,
      webhookError: this.snapshot.webhookError ?? null
    }
    if (goalId === undefined) return snapshot
    const triggerIds = new Set(
      snapshot.triggers.filter(trigger => trigger.goalId === goalId).map(trigger => trigger.id)
    )
    snapshot.triggers = snapshot.triggers.filter(trigger => trigger.goalId === goalId)
    snapshot.events = snapshot.events.filter(event => event.goalId === goalId)
    const runtime: Record<string, BotTriggerRuntimeInfo> = {}
    for (const [key, info] of Object.entries(snapshot.runtime)) {
      if (triggerIds.has(key) || (info.triggerId && triggerIds.has(info.triggerId))) runtime[key] = info
    }
    snapshot.runtime = runtime
    return snapshot
  }

  save (input: BotTriggerInput): BotTrigger {
    return this.saveBatch([input])[0]
  }

  /** Validate all confirmed rules before installing watchers or mutating any trigger. */
  saveBatch (inputs: BotTriggerInput[]): BotTrigger[] {
    if (!inputs.length) return []
    const goalIds = new Set(this.listGoalDefinitions().map(goal => goal.id))
    const prepared = inputs.map(input => this.prepareTrigger(input, goalIds))
    if (new Set(prepared.map(trigger => trigger.id)).size !== prepared.length) {
      throw new Error('Cannot update the same trigger twice')
    }
    for (const trigger of prepared) this.applyTrigger(trigger)
    this.rebuildFileWatchers()
    this.rebuildUrlTimers()
    this.syncWebhookServerState()
    this.persistAndNotify()
    return clone(prepared)
  }

  private prepareTrigger (input: BotTriggerInput, goalIds: Set<string>): BotTrigger {
    if (!isPlainObject(input)) throw new Error('Trigger input is required')
    const rawId = normalizeBotTriggerId(input.id)
    const existing = rawId ? this.snapshot.triggers.find(trigger => trigger.id === rawId) : undefined
    if (rawId && !existing) throw new Error('Trigger not found')
    const rawGoalId = typeof input.goalId === 'string' ? input.goalId.trim() : ''
    if (existing && rawGoalId && rawGoalId !== existing.goalId) throw new Error('Trigger does not belong to this Bot')
    const goalId = existing?.goalId || rawGoalId
    if (!goalId) throw new Error('Bot id is required')
    if (!goalIds.has(goalId)) throw new Error('Bot not found')

    const rule = normalizeBotTriggerRule(input, existing)
    const nowIso = this.nowIso()
    const base = { id: existing?.id ?? crypto.randomUUID(), goalId, createdAt: existing?.createdAt ?? nowIso, updatedAt: nowIso }
    if (rule.kind === 'webhook') {
      if (!existing && input.token != null && typeof input.token !== 'string') throw new Error('Invalid webhook token')
      const token = existing?.kind === 'webhook' ? existing.token : input.token?.trim() || crypto.randomBytes(24).toString('hex')
      return { ...base, ...rule, token }
    }
    return { ...base, ...rule }
  }

  private applyTrigger (nextTrigger: BotTrigger): void {
    const index = this.snapshot.triggers.findIndex(trigger => trigger.id === nextTrigger.id)
    const existing = this.snapshot.triggers[index]
    if (existing) {
      this.cancelUrlCheck(existing.id)
      this.snapshot.triggers[index] = nextTrigger
    } else {
      this.snapshot.triggers.push(nextTrigger)
    }

    if (nextTrigger.kind === 'url_changed' && existing?.kind === 'url_changed') {
      const urlCheckFieldsChanged = existing.url !== nextTrigger.url ||
        (existing.selector ?? '') !== (nextTrigger.selector ?? '') ||
        existing.condition !== nextTrigger.condition ||
        (existing.pattern ?? '') !== (nextTrigger.pattern ?? '')
      if (urlCheckFieldsChanged) {
        const current = this.snapshot.runtime[nextTrigger.id] ?? { triggerId: nextTrigger.id }
        this.snapshot.runtime[nextTrigger.id] = { ...current, triggerId: nextTrigger.id, fingerprint: null }
      }
    }
    if (nextTrigger.kind === 'file_changed') {
      try {
        this.ensureWorkspaceRoot(nextTrigger.goalId)
      } catch (error) {
        this.setRuntimeError(nextTrigger.id, errorMessage(error))
      }
    }
  }

  remove (triggerId: string, goalId?: string): boolean {
    const index = this.snapshot.triggers.findIndex(trigger => trigger.id === triggerId)
    if (index === -1) return false
    const trigger = this.snapshot.triggers[index]
    if (goalId !== undefined && trigger.goalId !== goalId) return false
    this.cancelUrlCheck(trigger.id)
    this.snapshot.triggers.splice(index, 1)
    delete this.snapshot.runtime[trigger.id]
    this.rebuildFileWatchers()
    this.rebuildUrlTimers()
    this.syncWebhookServerState()
    this.persistAndNotify()
    return true
  }

  deleteForGoal (goalId: string): void {
    const removedIds = new Set(
      this.snapshot.triggers.filter(trigger => trigger.goalId === goalId).map(trigger => trigger.id)
    )
    for (const id of removedIds) this.cancelUrlCheck(id)
    const hadEvents = this.snapshot.events.some(event => event.goalId === goalId)
    const runtimeKeys = Object.keys(this.snapshot.runtime).filter(key => {
      if (removedIds.has(key)) return true
      const info = this.snapshot.runtime[key]
      return Boolean(info && info.triggerId && removedIds.has(info.triggerId))
    })
    this.snapshot.triggers = this.snapshot.triggers.filter(trigger => trigger.goalId !== goalId)
    this.snapshot.events = this.snapshot.events.filter(event => event.goalId !== goalId)
    for (const key of runtimeKeys) delete this.snapshot.runtime[key]
    const changed = removedIds.size > 0 || hadEvents || runtimeKeys.length > 0
    this.rebuildFileWatchers()
    this.rebuildUrlTimers()
    const clearedWebhook = this.syncWebhookServerState()
    if (changed || clearedWebhook) this.persistAndNotify()
  }

  ingestFileChange (triggerId: string, changedPaths: string[]): void {
    const trigger = this.snapshot.triggers.find(item => item.id === triggerId)
    if (!trigger || trigger.kind !== 'file_changed') return
    if (!Array.isArray(changedPaths)) return
    let matcher: RegExp | null = null
    if (typeof trigger.pattern === 'string' && trigger.pattern.trim()) {
      try {
        matcher = new RegExp(trigger.pattern)
      } catch {
        matcher = null
      }
    }
    const matched: string[] = []
    const seen = new Set<string>()
    for (const raw of changedPaths) {
      if (typeof raw !== 'string') continue
      const normalized = toPosixRelative(raw.trim())
      if (!normalized || seen.has(normalized)) continue
      if (matcher && !matcher.test(normalized)) continue
      seen.add(normalized)
      matched.push(normalized)
    }
    if (matched.length === 0) return
    const preview = matched.slice(0, 5).join('，')
    const suffix = matched.length > 5 ? ` 等 ${matched.length} 个文件` : ''
    const summary = truncateText(`文件变更：${preview}${suffix}`, MAX_SUMMARY_LENGTH)
    const payload = truncateBytes(JSON.stringify(matched), MAX_PAYLOAD_BYTES)
    this.enqueue(trigger, {
      kind: 'file_changed',
      title: trigger.title,
      summary,
      payload
    })
  }

  checkUrlTrigger (triggerId: string): Promise<void> {
    const trigger = this.snapshot.triggers.find(item => item.id === triggerId)
    if (!trigger || trigger.kind !== 'url_changed' || !this.canCheckUrl(trigger)) {
      this.cancelUrlCheck(triggerId)
      return Promise.resolve()
    }
    const inFlight = this.urlChecks.get(triggerId)
    if (inFlight) return inFlight.task
    const controller = new AbortController()
    const task = this.runUrlCheck(trigger, controller.signal).finally(() => {
      if (this.urlChecks.get(triggerId)?.controller === controller) this.urlChecks.delete(triggerId)
    })
    this.urlChecks.set(triggerId, { goalId: trigger.goalId, controller, task })
    return task
  }

  private cancelUrlCheck (triggerId: string): void {
    const check = this.urlChecks.get(triggerId)
    this.urlChecks.delete(triggerId)
    check?.controller.abort()
  }

  pendingEvents (goalId: string, options?: { forExecution: boolean }): BotTriggerEvent[] {
    const events = this.snapshot.events.filter(event => event.goalId === goalId)
    if (options?.forExecution) {
      for (const event of events) this.issuedEvents.add(event)
    }
    return clone(events)
  }

  ackEvents (goalId: string, ids: string[]): void {
    const idSet = new Set(Array.isArray(ids) ? ids : [])
    if (idSet.size === 0) return
    const before = this.snapshot.events.length
    this.snapshot.events = this.snapshot.events.filter(
      event => !(event.goalId === goalId && idSet.has(event.id))
    )
    if (this.snapshot.events.length === before) return
    this.persistAndNotify()
  }

  private loadSnapshotFromStore (): BotTriggerSnapshot {
    let loaded: BotTriggerSnapshot | null = null
    try {
      loaded = this.store.getSnapshot()
    } catch {
      loaded = null
    }
    if (!loaded || !Array.isArray(loaded.triggers) || !Array.isArray(loaded.events) || !isPlainObject(loaded.runtime)) {
      return emptySnapshot()
    }
    return {
      triggers: loaded.triggers,
      events: loaded.events,
      runtime: loaded.runtime,
      webhookBaseUrl: typeof loaded.webhookBaseUrl === 'string' ? loaded.webhookBaseUrl : null,
      webhookError: typeof loaded.webhookError === 'string' ? loaded.webhookError : null
    }
  }

  private listGoalDefinitions (): LongTermGoalDefinition[] {
    try {
      const goals = this.options.listGoals()
      return Array.isArray(goals) ? goals : []
    } catch {
      return []
    }
  }

  private nowMs (): number {
    const readNow = this.options.now ?? Date.now
    const value = readNow()
    return Number.isFinite(value) ? value : Date.now()
  }

  private nowIso (): string {
    return new Date(this.nowMs()).toISOString()
  }

  private persistAndNotify (): void {
    if (this.disposed) return
    this.localChanges = true
    try {
      this.store.saveSnapshot(this.getSnapshot())
    } catch {
      // Persistence errors are surfaced through the store fallback, never crash.
    }
    const onChanged = this.options.onChanged
    if (!onChanged) return
    try {
      onChanged(this.getSnapshot())
    } catch {
      // Listener errors must not break trigger handling.
    }
  }

  private setRuntimeError (triggerId: string, message: string): boolean {
    const previous = this.snapshot.runtime[triggerId] ?? { triggerId }
    const nextError = truncateText(message || 'Trigger error', MAX_ERROR_LENGTH)
    if (previous.lastError === nextError) return false
    this.snapshot.runtime[triggerId] = { ...previous, triggerId, lastError: nextError }
    return true
  }

  private enqueue (
    trigger: BotTrigger,
    data: { kind: BotTriggerKind; title: string; summary: string; payload?: string }
  ): boolean {
    if (this.disposed) return false
    const goal = this.listGoalDefinitions().find(item => item.id === trigger.goalId)
    if (!goal || goal.status !== 'active') return false
    const nowMs = this.nowMs()
    const nowIso = new Date(nowMs).toISOString()
    const previousRuntime = this.snapshot.runtime[trigger.id] ?? { triggerId: trigger.id }
    if (trigger.cooldownMinutes > 0 && previousRuntime.lastFiredAt) {
      const lastFiredMs = Date.parse(previousRuntime.lastFiredAt)
      if (Number.isFinite(lastFiredMs) && nowMs - lastFiredMs < trigger.cooldownMinutes * 60_000) {
        return false
      }
    }
    const existingIndex = this.snapshot.events.findIndex(
      event => event.goalId === trigger.goalId && event.triggerId === trigger.id
    )
    const previous = this.snapshot.events[existingIndex]
    // Coalesce until the event is included in a prompt. From then on its
    // ID belongs to that run's acknowledgement, even within the same ms.
    const event: BotTriggerEvent = {
      id: previous && !this.issuedEvents.has(previous) ? previous.id : crypto.randomUUID(),
      goalId: trigger.goalId,
      triggerId: trigger.id,
      ...data,
      occurredAt: nowIso
    }
    if (previous) this.snapshot.events[existingIndex] = event
    else this.snapshot.events.push(event)
    const goalEvents = this.snapshot.events.filter(item => item.goalId === trigger.goalId)
    if (goalEvents.length > MAX_EVENTS_PER_GOAL) {
      const dropped = new Set(
        goalEvents.slice(0, goalEvents.length - MAX_EVENTS_PER_GOAL).map(item => item.id)
      )
      this.snapshot.events = this.snapshot.events.filter(
        item => !(item.goalId === trigger.goalId && dropped.has(item.id))
      )
    }
    this.snapshot.runtime[trigger.id] = { ...previousRuntime, triggerId: trigger.id, lastFiredAt: nowIso }
    this.persistAndNotify()
    let shouldWake = false
    try {
      shouldWake = Boolean(this.options.canWake(trigger.goalId))
    } catch {
      shouldWake = false
    }
    if (shouldWake) {
      try {
        this.options.onWake(trigger.goalId)
      } catch {
        // Wake failures never drop the persisted event; retry loop re-wakes.
      }
    }
    return true
  }

  private async runUrlCheck (trigger: BotUrlTrigger, signal: AbortSignal): Promise<void> {
    try {
      const response = await fetchPublicEndpoint(trigger.url, 'GET',
        AbortSignal.any([signal, AbortSignal.timeout(URL_FETCH_TIMEOUT_MS)]), this.options.fetchImpl)
      if (!response.ok || signal.aborted || !this.canCheckUrl(trigger)) {
        try {
          await (response.body as unknown as { cancel?: () => Promise<void> } | null)?.cancel?.()
        } catch {
          // Ignore cancellation errors on error responses.
        }
        if (!response.ok) throw new Error(`HTTP ${response.status}`)
        return
      }
      const text = await readResponseTextLimited(response, MAX_URL_RESPONSE_BYTES)
      if (signal.aborted || !this.canCheckUrl(trigger)) return
      const content = this.extractUrlContent(trigger, text)
      this.applyUrlCheckSuccess(trigger, content)
    } catch (error) {
      if (signal.aborted || !this.canCheckUrl(trigger)) return
      this.applyUrlCheckFailure(trigger.id, errorMessage(error))
    }
  }

  private canCheckUrl (trigger: BotUrlTrigger): boolean {
    return !this.disposed && trigger.enabled && this.snapshot.triggers.includes(trigger) &&
      this.listGoalDefinitions().some(goal => goal.id === trigger.goalId && goal.status === 'active')
  }

  private extractUrlContent (trigger: BotUrlTrigger, text: string): string {
    const selector = trigger.selector?.trim()
    if (!selector) return text
    let parsed: unknown
    try {
      parsed = JSON.parse(text)
    } catch (error) {
      throw new Error(`invalid JSON response: ${errorMessage(error)}`)
    }
    const segments = parseSelectorPath(selector)
    if (!segments) throw new Error('invalid selector')
    const resolved = resolveSelectorValue(parsed, segments)
    if (!resolved.found) throw new Error('selector not found')
    const serialized = JSON.stringify(resolved.value)
    if (serialized === undefined) throw new Error('selector value is not serializable')
    return serialized
  }

  private applyUrlCheckSuccess (trigger: BotUrlTrigger, content: string): void {
    const previous = this.snapshot.runtime[trigger.id] ?? { triggerId: trigger.id }
    const nowIso = this.nowIso()
    let eventSummary = ''
    let fingerprint: string
    if (trigger.condition === 'changed') {
      fingerprint = crypto.createHash('sha256').update(content, 'utf8').digest('hex')
      const hadPrevious = previous.fingerprint !== null &&
        previous.fingerprint !== undefined &&
        previous.fingerprint !== ''
      if (hadPrevious && previous.fingerprint !== fingerprint) eventSummary = `URL 内容变化：${trigger.title}`
    } else {
      let matched: boolean
      try {
        if (!trigger.pattern) throw new Error('pattern is missing')
        matched = new RegExp(trigger.pattern).test(content)
      } catch (error) {
        this.applyUrlCheckFailure(trigger.id, errorMessage(error))
        return
      }
      const truthy = trigger.condition === 'match' ? matched : !matched
      const previousValue = previous.fingerprint === 'true'
        ? true
        : previous.fingerprint === 'false'
          ? false
          : null
      if (previousValue === null ? truthy : (!previousValue && truthy)) {
        eventSummary = trigger.condition === 'match'
          ? `URL 匹配条件成立：${trigger.title}`
          : `URL 不再匹配条件：${trigger.title}`
      }
      fingerprint = truthy ? 'true' : 'false'
    }
    this.snapshot.runtime[trigger.id] = {
      ...previous,
      triggerId: trigger.id,
      lastCheckedAt: nowIso,
      fingerprint,
      lastError: null
    }
    if (!eventSummary) {
      this.persistAndNotify()
      return
    }
    const fired = this.enqueue(trigger, {
      kind: 'url_changed',
      title: trigger.title,
      summary: truncateText(eventSummary, MAX_SUMMARY_LENGTH),
      payload: truncateBytes(content, MAX_PAYLOAD_BYTES)
    })
    if (!fired) this.persistAndNotify()
  }

  private applyUrlCheckFailure (triggerId: string, message: string): void {
    if (this.disposed) return
    const previous = this.snapshot.runtime[triggerId] ?? { triggerId }
    this.snapshot.runtime[triggerId] = {
      ...previous,
      triggerId,
      lastCheckedAt: this.nowIso(),
      lastError: truncateText(message || 'URL check failed', MAX_ERROR_LENGTH)
    }
    this.persistAndNotify()
  }

  private ensureWorkspaceRoot (goalId: string): string {
    return ensureBotWorkspace(this.options.userDataPath, goalId)
  }

  private clearUrlTimers (active?: Set<string>): void {
    for (const [id, state] of this.urlTimers) {
      if (active?.has(state.goalId)) continue
      if (state.initial) clearTimeout(state.initial)
      if (state.interval) clearInterval(state.interval)
      this.urlTimers.delete(id)
    }
  }

  private rebuildUrlTimers (): void {
    this.clearUrlTimers()
    this.syncGoalStates(this.listGoalDefinitions())
  }

  /** Preserve the last successful baseline across pauses. Only newly active
   * goals need an initial check, regardless of how often state is published. */
  syncGoalStates (goals: LongTermGoalDefinition[]): void {
    const active = new Set(goals.filter(goal => goal.status === 'active').map(goal => goal.id))
    this.clearUrlTimers(active)
    for (const [id, check] of this.urlChecks) {
      if (!active.has(check.goalId)) this.cancelUrlCheck(id)
    }
    if (this.disposed || !this.started) return
    if (this.options.backgroundLoops === false) return
    for (const trigger of this.snapshot.triggers) {
      if (trigger.kind !== 'url_changed' || !trigger.enabled || !active.has(trigger.goalId) || this.urlTimers.has(trigger.id)) continue
      const state: UrlTimerState = { goalId: trigger.goalId, initial: null, interval: null }
      const initialTimer = setTimeout(() => {
        state.initial = null
        if (this.disposed) return
        void this.checkUrlTrigger(trigger.id).catch(() => {})
      }, URL_INITIAL_DELAY_MS)
      initialTimer.unref?.()
      state.initial = initialTimer
      const intervalTimer = setInterval(() => {
        if (this.disposed) return
        void this.checkUrlTrigger(trigger.id).catch(() => {})
      }, trigger.intervalMinutes * 60_000)
      intervalTimer.unref?.()
      state.interval = intervalTimer
      this.urlTimers.set(trigger.id, state)
    }
  }

  private startRetryTimer (): void {
    if (this.retryTimer || this.disposed) return
    if (this.options.backgroundLoops === false) return
    const timer = setInterval(() => {
      if (this.disposed) return
      this.retryPendingWakes()
    }, RETRY_INTERVAL_MS)
    timer.unref?.()
    this.retryTimer = timer
  }

  private retryPendingWakes (): void {
    const goalIds = new Set(this.snapshot.events.map(event => event.goalId))
    for (const goalId of goalIds) {
      let shouldWake = false
      try {
        shouldWake = Boolean(this.options.canWake(goalId))
      } catch {
        shouldWake = false
      }
      if (!shouldWake) continue
      try {
        this.options.onWake(goalId)
      } catch {
        // Keep pending events; the next retry tick tries again.
      }
    }
  }

  private clearFileWatchers (): void {
    for (const state of this.fileWatchers.values()) {
      if (state.debounceTimer) clearTimeout(state.debounceTimer)
      if (state.pollTimer) clearInterval(state.pollTimer)
      if (state.watcher) {
        try {
          state.watcher.close()
        } catch {
          // Already closed.
        }
      }
    }
    this.fileWatchers.clear()
  }

  private rebuildFileWatchers (): boolean {
    this.clearFileWatchers()
    if (this.disposed || !this.started) return false
    if (this.options.backgroundLoops === false) return false
    if (this.options.watchFileTriggers === false) return false
    let errorsRecorded = false
    for (const trigger of this.snapshot.triggers) {
      if (trigger.kind !== 'file_changed' || !trigger.enabled) continue
      if (this.startFileWatcher(trigger)) errorsRecorded = true
    }
    return errorsRecorded
  }

  private startFileWatcher (trigger: BotFileTrigger): boolean {
    const state: FileWatcherState = {
      watcher: null,
      debounceTimer: null,
      pollTimer: null,
      pendingPaths: new Set(),
      previousSnapshot: null
    }
    this.fileWatchers.set(trigger.id, state)
    let root: string
    try {
      root = this.ensureWorkspaceRoot(trigger.goalId)
    } catch (error) {
      return this.setRuntimeError(trigger.id, errorMessage(error))
    }
    const watchRelative = toPosixRelative(trigger.path)
    const reportPaths = (paths: string[]): void => {
      if (this.disposed) return
      for (const item of paths) {
        const normalized = toPosixRelative(item)
        if (!normalized || protectedAgentPath(path.resolve(root, normalized))) continue
        if (normalized === watchRelative || normalized.startsWith(`${watchRelative}/`)) {
          state.pendingPaths.add(normalized)
        }
      }
      if (state.pendingPaths.size === 0) return
      if (state.debounceTimer) clearTimeout(state.debounceTimer)
      state.debounceTimer = setTimeout(() => {
        state.debounceTimer = null
        if (this.disposed) return
        const changed = [...state.pendingPaths]
        state.pendingPaths.clear()
        if (changed.length > 0) this.ingestFileChange(trigger.id, changed)
      }, FILE_DEBOUNCE_MS)
      state.debounceTimer.unref?.()
    }
    try {
      const watcher = fs.watch(root, { recursive: true }, (_eventType, filename) => {
        if (filename) reportPaths([String(filename)])
      })
      watcher.on('error', (error: Error) => {
        try {
          watcher.close()
        } catch {
          // Ignore close failures.
        }
        if (state.watcher === watcher) state.watcher = null
        if (this.setRuntimeError(trigger.id, errorMessage(error))) this.persistAndNotify()
      })
      state.watcher = watcher
      return false
    } catch {
      return this.startFilePolling(trigger, state, root, watchRelative)
    }
  }

  private startFilePolling (
    trigger: BotFileTrigger,
    state: FileWatcherState,
    root: string,
    watchRelative: string
  ): boolean {
    try {
      const target = path.join(root, ...watchRelative.split('/').filter(Boolean))
      const scan = (): Map<string, string> => scanPathSnapshot(target)
      state.previousSnapshot = scan()
      const reportPaths = (paths: string[]): void => {
        if (this.disposed || paths.length === 0) return
        state.pendingPaths = new Set(paths)
        if (state.debounceTimer) clearTimeout(state.debounceTimer)
        state.debounceTimer = setTimeout(() => {
          state.debounceTimer = null
          if (this.disposed) return
          const changed = [...state.pendingPaths]
          state.pendingPaths.clear()
          if (changed.length > 0) this.ingestFileChange(trigger.id, changed)
        }, FILE_DEBOUNCE_MS)
        state.debounceTimer.unref?.()
      }
      const timer = setInterval(() => {
        if (this.disposed) return
        const next = scan()
        const previous = state.previousSnapshot ?? new Map<string, string>()
        const changed: string[] = []
        for (const [key, value] of next) {
          if (previous.get(key) !== value) {
            changed.push(key === '' ? watchRelative : `${watchRelative}/${key}`)
          }
        }
        for (const key of previous.keys()) {
          if (!next.has(key)) {
            changed.push(key === '' ? watchRelative : `${watchRelative}/${key}`)
          }
        }
        state.previousSnapshot = next
        reportPaths(changed)
      }, FILE_POLL_MS)
      timer.unref?.()
      state.pollTimer = timer
      return false
    } catch (error) {
      return this.setRuntimeError(trigger.id, errorMessage(error))
    }
  }

  private hasEnabledWebhookTrigger (): boolean {
    return this.snapshot.triggers.some(trigger => trigger.kind === 'webhook' && trigger.enabled)
  }

  private syncWebhookServerState (): boolean {
    if (this.disposed) return false
    if (this.hasEnabledWebhookTrigger()) {
      this.ensureWebhookListening()
      return false
    }
    this.stopWebhookServer()
    if (this.snapshot.webhookBaseUrl !== null || this.snapshot.webhookError !== null) {
      this.snapshot.webhookBaseUrl = null
      this.snapshot.webhookError = null
      return true
    }
    return false
  }

  private stopWebhookServer (): void {
    const server = this.webhookServer
    this.webhookServer = null
    if (server) closeServerQuietly(server)
  }

  private ensureWebhookListening (): void {
    if (this.disposed) return
    if (this.webhookServer || this.webhookStarting) return
    let task: Promise<void>
    task = this.startWebhookServer()
      .catch(error => {
        this.applyWebhookError(error)
        this.persistAndNotify()
      })
      .finally(() => {
        if (this.webhookStarting === task) this.webhookStarting = null
      })
    this.webhookStarting = task
  }

  private applyWebhookError (error: unknown): void {
    const message = truncateText(errorMessage(error) || 'Webhook server error', MAX_ERROR_LENGTH)
    this.snapshot.webhookBaseUrl = null
    if (this.snapshot.webhookError !== message) this.snapshot.webhookError = message
  }

  private async startWebhookServer (): Promise<void> {
    const configured = this.options.webhookPort === undefined ? DEFAULT_WEBHOOK_PORT : this.options.webhookPort
    const basePort = typeof configured === 'number' && Number.isInteger(configured) && configured >= 0
      ? configured
      : DEFAULT_WEBHOOK_PORT
    const attempts = basePort === 0 ? 1 : WEBHOOK_PORT_ATTEMPTS
    let lastError: unknown = null
    for (let attempt = 0; attempt < attempts; attempt += 1) {
      if (this.disposed || !this.hasEnabledWebhookTrigger()) return
      const port = basePort === 0 ? 0 : basePort + attempt
      const server = http.createServer((req, res) => {
        this.handleWebhookRequest(req, res)
      })
      try {
        await listenOnLoopback(server, port)
      } catch (error) {
        lastError = error
        closeServerQuietly(server)
        const code = (error as NodeJS.ErrnoException | undefined)?.code
        if (code === 'EADDRINUSE' && attempt < attempts - 1) continue
        break
      }
      if (this.disposed || !this.hasEnabledWebhookTrigger()) {
        closeServerQuietly(server)
        return
      }
      server.unref?.()
      server.on('error', (error: Error) => {
        this.snapshot.webhookError = truncateText(errorMessage(error), MAX_ERROR_LENGTH)
        this.snapshot.webhookBaseUrl = null
        this.persistAndNotify()
      })
      this.webhookServer = server
      const address = server.address()
      const actualPort = typeof address === 'object' && address !== null ? address.port : port
      this.snapshot.webhookBaseUrl = `http://127.0.0.1:${actualPort}`
      this.snapshot.webhookError = null
      this.persistAndNotify()
      return
    }
    this.applyWebhookError(lastError ?? new Error('Unable to start webhook server'))
    this.persistAndNotify()
  }

  private handleWebhookRequest (req: http.IncomingMessage, res: http.ServerResponse): void {
    try {
      this.processWebhookRequest(req, res)
    } catch (error) {
      try {
        if (!res.headersSent) this.sendWebhookJson(res, 500, { ok: false, error: 'internal error' })
        else if (!res.writableEnded) res.end()
      } catch {
        // Connection already gone.
      }
      void error
    }
  }

  private processWebhookRequest (req: http.IncomingMessage, res: http.ServerResponse): void {
    if (req.method !== 'POST') {
      this.sendWebhookJson(res, 405, { ok: false, error: 'method not allowed' })
      req.resume()
      return
    }
    let pathname: string
    try {
      pathname = new URL(req.url || '/', 'http://127.0.0.1').pathname
    } catch {
      this.sendWebhookJson(res, 400, { ok: false, error: 'bad request' })
      req.resume()
      return
    }
    let goalId: string
    let triggerId: string
    if (pathname === '/hooks/bot' || pathname.startsWith(WEBHOOK_ROUTE_PREFIX)) {
      const rest = pathname.startsWith(WEBHOOK_ROUTE_PREFIX)
        ? pathname.slice(WEBHOOK_ROUTE_PREFIX.length)
        : ''
      const parts = rest.split('/')
      if (parts.length !== 2 || !parts[0] || !parts[1]) {
        this.sendWebhookJson(res, 400, { ok: false, error: 'bad request' })
        req.resume()
        return
      }
      try {
        goalId = decodeURIComponent(parts[0])
        triggerId = decodeURIComponent(parts[1])
      } catch {
        this.sendWebhookJson(res, 400, { ok: false, error: 'bad request' })
        req.resume()
        return
      }
      if (!goalId || !triggerId) {
        this.sendWebhookJson(res, 400, { ok: false, error: 'bad request' })
        req.resume()
        return
      }
    } else {
      this.sendWebhookJson(res, 404, { ok: false, error: 'not found' })
      req.resume()
      return
    }
    const trigger = this.snapshot.triggers.find(item => item.id === triggerId)
    if (!trigger || trigger.kind !== 'webhook' || !trigger.enabled || trigger.goalId !== goalId) {
      this.sendWebhookJson(res, 404, { ok: false, error: 'not found' })
      req.resume()
      return
    }
    if (!this.webhookRequestAuthorized(req, trigger.token)) {
      this.sendWebhookJson(res, 401, { ok: false, error: 'unauthorized' })
      req.resume()
      return
    }
    const contentLength = Number(req.headers['content-length'])
    const chunks: Buffer[] = []
    let total = 0
    let finished = false
    if (Number.isFinite(contentLength) && contentLength > MAX_WEBHOOK_BODY_BYTES) {
      finished = true
      this.sendWebhookJson(res, 413, { ok: false, error: 'payload too large' })
      req.resume()
      return
    }
    req.on('data', (chunk: Buffer | string) => {
      if (finished) return
      const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
      total += buffer.length
      if (total > MAX_WEBHOOK_BODY_BYTES) {
        chunks.length = 0
        finished = true
        this.sendWebhookJson(res, 413, { ok: false, error: 'payload too large' })
        return
      }
      chunks.push(buffer)
    })
    req.on('end', () => {
      if (finished) return
      finished = true
      const body = Buffer.concat(chunks).toString('utf8')
      this.enqueue(trigger as BotWebhookTrigger, {
        kind: 'webhook',
        title: trigger.title,
        summary: truncateText(`Webhook：${trigger.title}`, MAX_SUMMARY_LENGTH),
        payload: truncateBytes(body, MAX_PAYLOAD_BYTES)
      })
      this.sendWebhookJson(res, 200, { ok: true })
    })
    req.on('error', () => {
      finished = true
    })
  }

  private webhookRequestAuthorized (req: http.IncomingMessage, expected: string): boolean {
    const authorization = headerValue(req.headers.authorization)
    if (authorization) {
      const match = /^Bearer\s+(.+)$/i.exec(authorization.trim())
      if (match && tokensEqual(expected, match[1].trim())) return true
    }
    const explicit = headerValue(req.headers['x-bot-trigger-token'])
    if (explicit && tokensEqual(expected, explicit.trim())) return true
    return false
  }

  private sendWebhookJson (res: http.ServerResponse, status: number, body: Record<string, unknown>): void {
    if (res.writableEnded) return
    const payload = JSON.stringify(body)
    res.writeHead(status, {
      'Content-Type': 'application/json; charset=utf-8',
      'Content-Length': Buffer.byteLength(payload, 'utf8'),
      'Cache-Control': 'no-store'
    })
    res.end(payload)
  }
}
