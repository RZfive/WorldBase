import { taskToolFailureCode, type ScheduledTaskProgressEntry } from '../../shared/scheduled-task-trace.js'
import { taskToolDetails } from './task-tool-details.js'
import fs from 'node:fs'
import { randomUUID } from 'node:crypto'
import path from 'node:path'
import { openSqliteDatabase, type SqliteDatabase, type SqliteStatement } from '../sqlite-database.js'
import { workspaceFoldersOverlap } from '../../shared/workspace-folders.js'
import { safeAgentRoot } from '../system-capabilities/agent-files.js'
import type { BotRunOutputs } from '../../shared/long-term-goal-types.js'
import { normalizeBotOutputs } from '../long-term-goals/bot-run-files.js'

export type ScheduledTaskStatus = 'idle' | 'running' | 'retrying' | 'completed' | 'failed'
export type ScheduledTaskRunStatus = 'running' | 'retrying' | 'completed' | 'failed'
export type ScheduledTaskTrigger = 'manual' | 'schedule'
/**
 * 标准模式允许核验过的只读查询。自动批准仅适用于已授权范围内的普通操作。
 * 两种模式都不能授予只读目录的写权限。
 */
export type ScheduledTaskToolPolicy = 'standard' | 'autoApprove'

export type { ScheduledTaskProgressEntry } from '../../shared/scheduled-task-trace.js'

export interface ScheduledTaskRetryPolicy {
  maxRetries: number
  retryDelayMinutes: number
}

export interface ScheduledTaskOnceSchedule {
  kind: 'once'
  runAt: string
}

export interface ScheduledTaskIntervalSchedule {
  kind: 'interval'
  everyMinutes: number
  startAt?: string
}

export interface ScheduledTaskDailySchedule {
  kind: 'daily'
  timeOfDay: string
}

export interface ScheduledTaskWeeklySchedule {
  kind: 'weekly'
  weekdays: number[]
  timeOfDay: string
}

export interface ScheduledTaskDatesSchedule {
  kind: 'dates'
  dates: string[]
}

export type ScheduledTaskSchedule =
  | ScheduledTaskOnceSchedule
  | ScheduledTaskIntervalSchedule
  | ScheduledTaskDailySchedule
  | ScheduledTaskWeeklySchedule
  | ScheduledTaskDatesSchedule

export interface ScheduledTaskDefinition {
  id: string
  title: string
  enabled: boolean
  hidden?: boolean
  /** Hidden Bot task whose deadline must be checked at dispatch. */
  fixedSchedule?: boolean
  createdBy: 'manual' | 'ai'
  prompt: string
  schedule: ScheduledTaskSchedule
  providerId?: string | null
  modelId?: string | null
  selectedSkillIds: string[]
  selectedMcpServerIds: string[]
  readOnlyWorkspaceRoots?: string[]
  workspaceRoot?: string | null
  toolPolicy?: ScheduledTaskToolPolicy
  retryPolicy: ScheduledTaskRetryPolicy
  createdAt: string
  updatedAt: string
  nextRunAt?: string | null
  retryScheduledAt?: string | null
  lastRunAt?: string | null
  lastStatus?: ScheduledTaskStatus
  lastReportId?: string | null
}

export interface ScheduledTaskRunReport extends BotRunOutputs {
  id: string
  taskId: string
  taskTitle: string
  trigger: ScheduledTaskTrigger
  status: ScheduledTaskRunStatus
  scheduledFor?: string | null
  missedFixedSlot?: boolean
  startedAt: string
  finishedAt?: string | null
  attempt: number
  prompt: string
  summary: string
  resultText?: string
  /** 完整 assistant 输出（含正文交付物）；仅 Rust 调度执行的报告携带。 */
  outputText?: string
  thinkingText?: string
  error?: string
  progress: ScheduledTaskProgressEntry[]
  providerId?: string | null
  modelId?: string | null
  selectedSkillIds: string[]
  selectedMcpServerIds: string[]
  retryScheduledAt?: string | null
  createdAt: string
  updatedAt: string
}

interface ScheduledTaskStoreSnapshot {
  tasks: ScheduledTaskDefinition[]
  reports: ScheduledTaskRunReport[]
  progressEpoch?: string
}

const DEFAULT_RETRY_POLICY: ScheduledTaskRetryPolicy = {
  maxRetries: 0,
  retryDelayMinutes: 5
}

function normalizeString (value: unknown): string {
  return typeof value === 'string' ? value.trim() : ''
}

function normalizeIsoDate (value: unknown): string | null {
  if (typeof value !== 'string') return null
  const timestamp = Date.parse(value)
  if (!Number.isFinite(timestamp)) return null
  return new Date(timestamp).toISOString()
}

function normalizeStringArray (value: unknown): string[] {
  if (!Array.isArray(value)) return []

  const seen = new Set<string>()
  const normalized: string[] = []
  for (const item of value) {
    const next = normalizeString(item)
    if (!next || seen.has(next)) continue
    seen.add(next)
    normalized.push(next)
  }
  return normalized
}

function normalizeTaskFolders (value: unknown): string[] {
  if (!Array.isArray(value)) return []
  const seen = new Set<string>()
  return value.filter((root): root is string => {
    // Do not trim folder names. Trailing spaces may identify a different directory.
    if (typeof root !== 'string' || !path.isAbsolute(root) || root.includes('\0')) return false
    if (root.split(path.sep === '\\' ? /[\\/]/ : '/').includes('..')) return false
    const key = path.resolve(root)
    if (seen.has(key)) return false
    seen.add(key)
    return true
  })
}

// The legacy store may be loaded with the disk disconnected. Rust checks
// directory identity and canonical overlap at migration and execution time.
export function taskWorkspaceRoot (value: unknown, readers: unknown): string | null {
  const root = normalizeTaskFolders([value])[0]
  if (!root || /\p{Cc}|[\\/]\.git(?:[\\/]|$)/iu.test(root)) return null
  try {
    if (safeAgentRoot(root) && !normalizeTaskFolders(readers).some(dir => workspaceFoldersOverlap(root, dir))) return root
  } catch { /* Unavailable home directory. */ }
  return null
}

function normalizeTimeOfDay (value: unknown): string | null {
  const raw = normalizeString(value)
  const match = raw.match(/^(\d{1,2}):(\d{2})$/)
  if (!match) return null

  const hours = Number(match[1])
  const minutes = Number(match[2])
  if (!Number.isInteger(hours) || !Number.isInteger(minutes) || hours < 0 || hours > 23 || minutes < 0 || minutes > 59) {
    return null
  }

  return `${hours.toString().padStart(2, '0')}:${minutes.toString().padStart(2, '0')}`
}

function normalizeWeekdays (value: unknown): number[] {
  if (!Array.isArray(value)) return []

  const seen = new Set<number>()
  const normalized: number[] = []
  for (const item of value) {
    const weekday = Number(item)
    if (!Number.isInteger(weekday) || weekday < 1 || weekday > 7 || seen.has(weekday)) continue
    seen.add(weekday)
    normalized.push(weekday)
  }

  return normalized.sort((left, right) => left - right)
}

function normalizeRetryPolicy (value: unknown): ScheduledTaskRetryPolicy {
  const record = (value && typeof value === 'object' && !Array.isArray(value))
    ? value as Record<string, unknown>
    : {}

  const rawMaxRetries = Number(record.maxRetries)
  const rawRetryDelay = Number(record.retryDelayMinutes)

  return {
    maxRetries: Number.isFinite(rawMaxRetries) && rawMaxRetries >= 0
      ? Math.min(10, Math.floor(rawMaxRetries))
      : DEFAULT_RETRY_POLICY.maxRetries,
    retryDelayMinutes: Number.isFinite(rawRetryDelay) && rawRetryDelay > 0
      ? Math.min(7 * 24 * 60, Math.floor(rawRetryDelay))
      : DEFAULT_RETRY_POLICY.retryDelayMinutes
  }
}

function normalizeSchedule (value: unknown): ScheduledTaskSchedule | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null

  const record = value as Record<string, unknown>
  const kind = normalizeString(record.kind)

  if (kind === 'once') {
    const runAt = normalizeIsoDate(record.runAt)
    return runAt ? { kind: 'once', runAt } : null
  }

  if (kind === 'interval') {
    const everyMinutes = Number(record.everyMinutes)
    const startAt = normalizeIsoDate(record.startAt)
    if (!Number.isFinite(everyMinutes) || everyMinutes < 1) return null
    return {
      kind: 'interval',
      everyMinutes: Math.min(7 * 24 * 60, Math.floor(everyMinutes)),
      startAt: startAt || undefined
    }
  }

  if (kind === 'daily') {
    const timeOfDay = normalizeTimeOfDay(record.timeOfDay)
    return timeOfDay ? { kind: 'daily', timeOfDay } : null
  }

  if (kind === 'weekly') {
    const timeOfDay = normalizeTimeOfDay(record.timeOfDay)
    const weekdays = normalizeWeekdays(record.weekdays)
    if (!timeOfDay || weekdays.length === 0) return null
    return {
      kind: 'weekly',
      weekdays,
      timeOfDay
    }
  }

  if (kind === 'dates') {
    const dates = normalizeStringArray(record.dates)
      .map(date => normalizeIsoDate(date))
      .filter((date): date is string => Boolean(date))
      .sort((left, right) => left.localeCompare(right))

    if (dates.length === 0) return null
    return {
      kind: 'dates',
      dates
    }
  }

  return null
}

function normalizeToolPolicy (value: unknown): ScheduledTaskToolPolicy {
  return value === 'autoApprove' ? 'autoApprove' : 'standard'
}

function normalizeTask (value: unknown): ScheduledTaskDefinition | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null

  const record = value as Record<string, unknown>
  const id = normalizeString(record.id)
  const title = normalizeString(record.title)
  const prompt = normalizeString(record.prompt)
  const schedule = normalizeSchedule(record.schedule)
  if (!id || !title || !prompt || !schedule) return null

  const createdAt = normalizeIsoDate(record.createdAt) || new Date().toISOString()
  const updatedAt = normalizeIsoDate(record.updatedAt) || createdAt
  const nextRunAt = normalizeIsoDate(record.nextRunAt)
  const retryScheduledAt = normalizeIsoDate(record.retryScheduledAt)
  const lastRunAt = normalizeIsoDate(record.lastRunAt)
  const lastStatus = record.lastStatus === 'running' || record.lastStatus === 'retrying' || record.lastStatus === 'completed' || record.lastStatus === 'failed'
    ? record.lastStatus
    : 'idle'

  return {
    id,
    title,
    enabled: record.enabled !== false,
    hidden: record.hidden === true,
    fixedSchedule: record.fixedSchedule === true || undefined,
    createdBy: record.createdBy === 'ai' ? 'ai' : 'manual',
    prompt,
    schedule,
    providerId: normalizeString(record.providerId) || null,
    modelId: normalizeString(record.modelId) || null,
    selectedSkillIds: normalizeStringArray(record.selectedSkillIds),
    selectedMcpServerIds: normalizeStringArray(record.selectedMcpServerIds),
    readOnlyWorkspaceRoots: normalizeTaskFolders(record.readOnlyWorkspaceRoots),
    workspaceRoot: taskWorkspaceRoot(record.workspaceRoot, record.readOnlyWorkspaceRoots),
    toolPolicy: normalizeToolPolicy(record.toolPolicy),
    retryPolicy: normalizeRetryPolicy(record.retryPolicy),
    createdAt,
    updatedAt,
    nextRunAt,
    retryScheduledAt,
    lastRunAt,
    lastStatus,
    lastReportId: normalizeString(record.lastReportId) || null
  }
}

function normalizeProgressEntry (value: unknown): ScheduledTaskProgressEntry | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null

  const record = value as Record<string, unknown>
  const stage = normalizeString(record.stage)
  if (!stage) return null

  const kind = record.kind === 'thinking' ||
    record.kind === 'tool_start' ||
    record.kind === 'tool_end' ||
    record.kind === 'todo' ||
    record.kind === 'file' ||
    record.kind === 'web'
    ? record.kind
    : 'progress'

  return {
    at: normalizeIsoDate(record.at) || new Date().toISOString(),
    stage,
    detail: normalizeString(record.detail) || undefined,
    kind,
    toolName: normalizeString(record.toolName) || undefined,
    failureCode: kind === 'tool_end' && record.toolFailed === true ? taskToolFailureCode(record.failureCode) : undefined,
    tool: kind === 'tool_start' || kind === 'tool_end' ? taskToolDetails(record.tool) : undefined,
    toolFailed: kind === 'tool_end' && record.toolFailed === true ? true : undefined
  }
}

function normalizeReport (value: unknown): ScheduledTaskRunReport | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null

  const record = value as Record<string, unknown>
  const id = normalizeString(record.id)
  const taskId = normalizeString(record.taskId)
  const taskTitle = normalizeString(record.taskTitle)
  const prompt = normalizeString(record.prompt)
  const summary = normalizeString(record.summary)
  const startedAt = normalizeIsoDate(record.startedAt)
  if (!id || !taskId || !taskTitle || !prompt || !summary || !startedAt) return null

  const status = record.status === 'running' || record.status === 'retrying' || record.status === 'completed' || record.status === 'failed'
    ? record.status
    : null
  if (!status) return null

  return {
    id,
    taskId,
    taskTitle,
    trigger: record.trigger === 'manual' ? 'manual' : 'schedule',
    status,
    scheduledFor: normalizeIsoDate(record.scheduledFor),
    missedFixedSlot: record.missedFixedSlot === true || undefined,
    startedAt,
    finishedAt: normalizeIsoDate(record.finishedAt),
    attempt: Number.isFinite(Number(record.attempt)) && Number(record.attempt) > 0
      ? Math.floor(Number(record.attempt))
      : 1,
    prompt,
    summary,
    resultText: normalizeString(record.resultText) || undefined,
    outputText: normalizeString(record.outputText) || undefined,
    ...normalizeBotOutputs(record),
    thinkingText: normalizeString(record.thinkingText) || undefined,
    error: normalizeString(record.error) || undefined,
    progress: Array.isArray(record.progress)
      ? record.progress
        .map(normalizeProgressEntry)
        .filter((entry): entry is ScheduledTaskProgressEntry => Boolean(entry))
      : [],
    providerId: normalizeString(record.providerId) || null,
    modelId: normalizeString(record.modelId) || null,
    selectedSkillIds: normalizeStringArray(record.selectedSkillIds),
    selectedMcpServerIds: normalizeStringArray(record.selectedMcpServerIds),
    retryScheduledAt: normalizeIsoDate(record.retryScheduledAt),
    createdAt: normalizeIsoDate(record.createdAt) || startedAt,
    updatedAt: normalizeIsoDate(record.updatedAt) || normalizeIsoDate(record.createdAt) || startedAt
  }
}

function normalizeSnapshot (value: unknown): ScheduledTaskStoreSnapshot {
  const record = (value && typeof value === 'object' && !Array.isArray(value))
    ? value as Record<string, unknown>
    : {}

  const tasks = Array.isArray(record.tasks)
    ? record.tasks
      .map(normalizeTask)
      .filter((task): task is ScheduledTaskDefinition => Boolean(task))
    : []

  const reports = Array.isArray(record.reports)
    ? record.reports
      .map(normalizeReport)
      .filter((report): report is ScheduledTaskRunReport => Boolean(report))
    : []

  return { tasks, reports, progressEpoch: normalizeString(record.progressEpoch) || undefined }
}

// One writer (the main-process scheduler). A checkpoint changes the epoch
// before pruning old rows, so a crash between rename and DELETE is harmless.
// Nonnegative positions are append-only entries. -1 holds the latest thinking
// draft, including an explicit reset when a model response was discarded.
const THINKING = -1
const live = (report: ScheduledTaskRunReport) =>
  report.status === 'running' || (report.status === 'retrying' && !report.finishedAt)

export class ScheduledTaskStore {
  private readonly filePath: string
  private readonly journalPath: string
  private cache: ScheduledTaskStoreSnapshot | null = null
  private journal?: { db: SqliteDatabase, put: SqliteStatement }
  private needsCleanup = false
  private journalUnavailable = false

  constructor (userDataPath: string) {
    this.filePath = path.join(userDataPath, 'scheduled-tasks.json')
    this.journalPath = path.join(userDataPath, 'scheduled-task-progress.sqlite')
  }

  private openJournal () {
    if (this.journal) return this.journal
    fs.closeSync(fs.openSync(this.journalPath, 'a', 0o600))
    const db = openSqliteDatabase(this.journalPath)
    try {
      db.exec(`PRAGMA journal_mode=WAL;
        PRAGMA synchronous=NORMAL;
        PRAGMA secure_delete=ON;
        CREATE TABLE IF NOT EXISTS progress (
          epoch TEXT NOT NULL, report TEXT NOT NULL, position INTEGER NOT NULL,
          updated TEXT NOT NULL, data TEXT NOT NULL, PRIMARY KEY(report, position)
        ) WITHOUT ROWID`)
      const put = db.prepare('INSERT OR REPLACE INTO progress (epoch, report, position, updated, data) VALUES (?, ?, ?, ?, ?)')
      this.journal = { db, put }
      return this.journal
    } catch (error) {
      db.close()
      throw error
    }
  }

  close (): void {
    this.journal?.db.close()
    this.journal = undefined
  }

  private restoreProgress (snapshot: ScheduledTaskStoreSnapshot): void {
    this.needsCleanup = fs.existsSync(this.journalPath)
    if (!snapshot.progressEpoch || !this.needsCleanup) return
    try {
      const byId = new Map(snapshot.reports.filter(live).map(report => [report.id, report]))
      const rows = this.openJournal().db.prepare(
        'SELECT * FROM progress WHERE epoch = ? ORDER BY report, position'
      ).all(snapshot.progressEpoch)
      for (const row of rows) {
        const report = byId.get(String(row.report))
        if (!report) continue
        if (row.position === THINKING) {
          report.thinkingText = normalizeString(row.data) || undefined
        } else {
          if (row.position !== report.progress.length) continue
          let data: unknown
          try { data = JSON.parse(String(row.data)) } catch { continue }
          const entry = normalizeProgressEntry(data)
          if (!entry) continue
          report.progress.push(entry)
        }
        const updated = normalizeIsoDate(row.updated)
        if (updated && updated > report.updatedAt) report.updatedAt = updated
      }
    } catch (error) {
      // A damaged sidecar must never hide schedules or completed reports.
      this.journalUnavailable = true
      console.warn('[scheduled-task-store] Failed to read progress:', (error as Error).message)
    } finally {
      this.close()
    }
  }

  /** Synchronously commit only one live change. Full snapshots are reserved
   * for task changes, run boundaries, imports and the legacy fallback. */
  saveLiveUpdate (id: string, updatedAt: string, change: ScheduledTaskProgressEntry | string): void {
    const snapshot = this.readSnapshot()
    const report = snapshot.reports.find(row => row.id === id)
    if (!report || !live(report)) throw new Error('Missing active scheduled report')
    let position: number
    let data: string
    if (typeof change === 'string') {
      position = THINKING
      data = change.trim()
      report.thinkingText = data || undefined
    } else {
      const entry = normalizeProgressEntry(change)
      if (!entry) return
      position = report.progress.length
      data = JSON.stringify(entry)
      report.progress.push(entry)
    }
    report.updatedAt = updatedAt
    if (snapshot.progressEpoch && !this.journalUnavailable) {
      try {
        this.openJournal().put.run(snapshot.progressEpoch, id, position, updatedAt, data)
        this.needsCleanup = true
        return
      } catch (error) {
        // Avoid retrying a failed SQLite open on every subsequent token.
        this.journalUnavailable = true
        console.warn('[scheduled-task-store] Falling back to snapshot:', (error as Error).message)
      }
    }
    this.writeSnapshot(snapshot)
  }

  private readSnapshot (): ScheduledTaskStoreSnapshot {
    if (this.cache) return this.cache

    try {
      if (fs.existsSync(this.filePath)) {
        const raw = fs.readFileSync(this.filePath, 'utf-8')
        this.cache = normalizeSnapshot(JSON.parse(raw))
        this.restoreProgress(this.cache)
        return this.cache
      }
    } catch (error) {
      console.error('[scheduled-task-store] Failed to read snapshot:', (error as Error).message)
    }

    this.cache = { tasks: [], reports: [] }
    return this.cache
  }

  private writeSnapshot (snapshot: ScheduledTaskStoreSnapshot): void {
    try {
      const progressEpoch = !this.journalUnavailable && snapshot.reports.some(live) ? randomUUID() : undefined
      const checkpoint = { ...snapshot, progressEpoch }
      const temporary = this.filePath + '.tmp'
      fs.writeFileSync(temporary, JSON.stringify(checkpoint), { encoding: 'utf-8', mode: 0o600 })
      fs.renameSync(temporary, this.filePath)
      this.cache = checkpoint
    } catch (error) {
      console.error('[scheduled-task-store] Failed to write snapshot:', (error as Error).message)
      throw error
    }
    // Clean up only after the replacement is durable to a process restart.
    // A cleanup failure must not convert a completed run into a failed run.
    try {
      if (this.needsCleanup && !this.journalUnavailable) this.openJournal().db.exec('DELETE FROM progress')
      this.needsCleanup = false
    } catch (error) {
      console.warn('[scheduled-task-store] Failed to clear progress:', (error as Error).message)
    } finally {
      this.close()
    }
  }

  getTasks (): ScheduledTaskDefinition[] {
    return this.readSnapshot().tasks
  }

  saveTasks (tasks: ScheduledTaskDefinition[]): void {
    const snapshot = this.readSnapshot()
    this.writeSnapshot({
      ...snapshot,
      tasks: normalizeSnapshot({ tasks }).tasks
    })
  }

  getReports (): ScheduledTaskRunReport[] {
    return this.readSnapshot().reports
  }

  saveReports (reports: ScheduledTaskRunReport[]): void {
    const snapshot = this.readSnapshot()
    this.writeSnapshot({
      ...snapshot,
      reports: normalizeSnapshot({ reports }).reports
    })
  }

  /**
   * Merge recovered run reports (e.g. from a pre-migration JSON backup),
   * deduplicating by report id. Returns the number of newly added reports.
   */
  mergeReports (incoming: unknown[]): number {
    const snapshot = this.readSnapshot()
    const known = new Set(snapshot.reports.map(report => report.id))
    const merged = [...snapshot.reports]
    for (const report of incoming) {
      const normalized = normalizeReport(report)
      if (!normalized || known.has(normalized.id)) continue
      known.add(normalized.id)
      merged.push(normalized)
    }
    if (merged.length === snapshot.reports.length) return 0
    merged.sort((left, right) => right.startedAt.localeCompare(left.startedAt))
    this.writeSnapshot({ ...snapshot, reports: merged })
    return merged.length - snapshot.reports.length
  }
}
