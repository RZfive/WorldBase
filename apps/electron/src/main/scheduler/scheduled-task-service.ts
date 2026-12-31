import { taskToolDetails } from '../settings/task-tool-details.js'
import { commandResult, resultStats } from '../ai-harness/tool-run-details.js'
import { integer, record } from '../ai-harness/tool-run-fields.js'
import { toolOutputFacts } from '../ai-harness/tool-run-output.js'
import { commandStatusTools, commandTools } from '../../shared/tool-run-details.js'
import { taskToolFailureCode } from '../../shared/scheduled-task-trace.js'
import { displayText } from '../../shared/tool-display-text.js'
import { isComputerTool } from '../ai-harness/computer-use-presentation.js'
import { pinnedMcpSkillIds } from '../../shared/skill-types.js'
import crypto from 'node:crypto'
import { type BrowserWindow } from 'electron'
import { normalizeAuthMode } from '../../shared/conversation-metadata.js'
import type { AIConfigInput, AIExecutionEngine, AIRequestOptions, ProgressEvent } from '../ai-harness/types.js'
import { waitWithAbort } from '../ai-harness/abort-utils.js'
import { BotRun, toolErrorSummary } from '../long-term-goals/bot-run.js'
import type { BotProjectRoot } from '../long-term-goals/bot-run-files.js'
import { BOT_FIXED_SCHEDULE_GRACE_MS, BOT_RUN_CANCELLED, type LongTermGoalDefinition } from '../../shared/long-term-goal-types.js'
import { t } from '../i18n/main-i18n.js'
import { focusMainWindow, isNotificationSupported, showAppNotification } from '../notifications.js'
import type { SkillStore } from '../settings/skill-store.js'
import {
  ScheduledTaskStore,
  taskWorkspaceRoot,
  type ScheduledTaskDefinition,
  type ScheduledTaskProgressEntry,
  type ScheduledTaskRunReport,
  type ScheduledTaskRunStatus,
  type ScheduledTaskTrigger
} from '../settings/scheduled-task-store.js'

interface ScheduledTaskServiceOptions {
  store: ScheduledTaskStore
  aiEngine: AIExecutionEngine
  resolveAiEngine?: () => Promise<AIExecutionEngine>
  skillStore?: SkillStore
  getMainWindow?: () => BrowserWindow | null
  resolveProviderConfig?: (task?: ScheduledTaskDefinition) => AIConfigInput | undefined
  getNotificationPreference?: () => boolean
  resolveTaskPrompt?: (task: ScheduledTaskDefinition) => string | undefined | Promise<string | undefined>
  resolveTaskOptions?: (task: ScheduledTaskDefinition, signal: AbortSignal) => AIRequestOptions | undefined | Promise<AIRequestOptions | undefined>
  /** Optional async preparation before prompt/options resolution (e.g. Bot semantic memory recall). */
  prepareTask?: (task: ScheduledTaskDefinition, signal: AbortSignal) => void | Promise<void>
  /** The execution and review of a Bot must serialize even though their schedule IDs differ. */
  resolveTaskGroup?: (task: ScheduledTaskDefinition) => string | undefined
  resolveBotForNotification?: (groupId: string) => LongTermGoalDefinition | null | undefined
  resolveBotProjectRoot?: BotProjectRoot
  shouldNotifyReport?: (report: ScheduledTaskRunReport) => boolean | undefined
  onTasksChanged?: (tasks: ScheduledTaskDefinition[]) => void
  onReportsChanged?: (reports: ScheduledTaskRunReport[]) => void
  /** Hidden Bot progress never changes the visible scheduler catalog. */
  onBotProgress?: (reportId: string) => void
  onDesktopResult?: (report: ScheduledTaskRunReport, botId?: string) => void
  onReportNotificationClick?: (report: ScheduledTaskRunReport) => void
}

interface ScheduledTaskExecutionContext {
  trigger: ScheduledTaskTrigger
  consumeSchedule: boolean
  attempt: number
  scheduledFor?: string | null
}

interface ScheduledTaskListOptions {
  includeHidden?: boolean
}

interface RustTaskProgress {
  scheduleId: string
  conversationId?: string
  trigger?: ScheduledTaskTrigger
  stage: string
  toolName?: string
  callId?: string
  target?: string
  failureCode?: string
  metrics?: unknown
}

// Recheck the native projection at the persistence boundary. Never store
// arbitrary command targets or use raw errors as a fallback for unknown codes.
const gitLabels = new Set([
  'git log', 'git status', 'git show', 'git diff', 'git rev-parse', 'git rev-list', 'git ls-files', 'git branch'
])

function nativeToolDetails ({ stage, callId, target, metrics }: RustTaskProgress, name: string) {
  if (stage === 'tool_start') {
    const command = commandTools.includes(name.toLowerCase()) || commandStatusTools.includes(name)
    const summary = typeof target === 'string' && (command
      ? gitLabels.has(target)
      : /^[\p{L}\p{N} ._()-]{1,160}$/u.test(target) && !/sk-|ghp_|github_pat_|bearer |basic /i.test(target))
      ? target : undefined
    return taskToolDetails({ callId, summary })
  }
  const data = record(metrics)
  if (!data) return taskToolDetails({ callId })
  const values = Object.fromEntries(Object.entries(data)
    .filter(([, value]) => typeof value === 'boolean' || Number.isSafeInteger(value)))
  const command = commandResult(name, {
    exitCode: values.exitCode ?? values.exit_code, timedOut: values.timedOut,
    status: data.status, outputCapture: 'exit_code_only'
  }, stage === 'tool_error')?.command
  if (command || stage === 'tool_error') return taskToolDetails({ callId, command })
  const output = toolOutputFacts(name, values)
  const count = integer(values.itemCount)
  if (count != null && !output.some(fact => fact.key === 'matches')) output.push({ key: 'items', value: count })
  return taskToolDetails({ callId, output, stats: resultStats(name, values) })
}

const MAX_REPORT_HISTORY = 200
const REPORT_SUMMARY_MAX_LENGTH = 180
export { BOT_RUN_CANCELLED }
export const BOT_RUN_INTERRUPTED = 'Bot run interrupted'

/** Keep in sync with worldbase_scheduler::is_bot_task, including older migrated titles. */
export function isBotTask (task: Pick<ScheduledTaskDefinition, 'id' | 'title' | 'createdBy'>): boolean {
  return task.id.startsWith('task_goal_') || (task.createdBy === 'ai' && /^\[LongTermGoal(Review)?\]/.test(task.title))
}

function isBotReport (report: ScheduledTaskRunReport): boolean {
  return report.taskId.startsWith('task_goal_') || /^\[LongTermGoal(Review)?\]/.test(report.taskTitle)
}

function clone<T> (value: T): T {
  return JSON.parse(JSON.stringify(value)) as T
}

function normalizeString (value: unknown): string {
  return typeof value === 'string' ? value.trim() : ''
}

function normalizeIsoDate (value?: string | null): string | null {
  if (!value) return null
  const timestamp = Date.parse(value)
  if (!Number.isFinite(timestamp)) return null
  return new Date(timestamp).toISOString()
}

function toPlainText (value: unknown): string {
  if (typeof value === 'string') return value.trim()
  if (!Array.isArray(value)) return ''
  return value
    .map((part) => {
      if (!part || typeof part !== 'object') return ''
      const text = (part as { text?: unknown }).text
      return typeof text === 'string' ? text : ''
    })
    .join(' ')
    .replace(/\s+/g, ' ')
    .trim()
}

function buildSummary (resultText: string, fallback: string): string {
  const source = resultText || fallback
  if (source.length <= REPORT_SUMMARY_MAX_LENGTH) return source
  return `${source.slice(0, REPORT_SUMMARY_MAX_LENGTH)}...`
}

/** Use the reconciled goal, since even a successful model call can be blocked. */
export function botNotification (goal: LongTermGoalDefinition, report: ScheduledTaskRunReport): { title: string; body: string } {
  const intervention = goal.openInterventions.find(item => item.status === 'open')
  const reviewing = goal.reviewScheduleTaskId === report.taskId
  const title = { title: goal.title }
  if (intervention) {
    return {
      title: t('mainDialog.botWaitingNotificationTitle', title),
      body: buildSummary(intervention.summary, intervention.title)
    }
  }
  if (report.status === 'failed') {
    return {
      title: t('mainDialog.botFailedNotificationTitle', title),
      body: t('mainDialog.scheduledTaskViewFailure')
    }
  }
  const key = goal.status === 'completed' ? 'mainDialog.botCompletedNotificationTitle'
    : reviewing ? 'mainDialog.botReviewNotificationTitle' : 'mainDialog.botProgressNotificationTitle'
  return {
    title: t(key, title),
    body: buildSummary((!reviewing && goal.progressSummary) || report.summary, t('mainDialog.scheduledTaskViewReport'))
  }
}

function sortTasks (tasks: ScheduledTaskDefinition[]): ScheduledTaskDefinition[] {
  return [...tasks].sort((left, right) => {
    const leftNext = normalizeIsoDate(left.retryScheduledAt || left.nextRunAt)
    const rightNext = normalizeIsoDate(right.retryScheduledAt || right.nextRunAt)
    if (leftNext && rightNext && leftNext !== rightNext) {
      return leftNext.localeCompare(rightNext)
    }
    if (leftNext && !rightNext) return -1
    if (!leftNext && rightNext) return 1
    return left.title.localeCompare(right.title, 'zh-CN')
  })
}

function sortReports (reports: ScheduledTaskRunReport[]): ScheduledTaskRunReport[] {
  return [...reports].sort((left, right) => right.startedAt.localeCompare(left.startedAt))
}

function parseTimeOfDay (value: string): { hours: number; minutes: number } | null {
  const match = value.match(/^(\d{2}):(\d{2})$/)
  if (!match) return null

  const hours = Number(match[1])
  const minutes = Number(match[2])
  if (!Number.isInteger(hours) || !Number.isInteger(minutes) || hours < 0 || hours > 23 || minutes < 0 || minutes > 59) {
    return null
  }

  return { hours, minutes }
}

function toIsoWeekday (date: Date): number {
  const weekday = date.getDay()
  return weekday === 0 ? 7 : weekday
}

function buildLocalCandidateAtTime (reference: Date, dayOffset: number, time: { hours: number; minutes: number }): Date {
  const candidate = new Date(reference)
  candidate.setDate(reference.getDate() + dayOffset)
  candidate.setHours(time.hours, time.minutes, 0, 0)
  return candidate
}

function computeNextDailyRun (timeOfDay: string, referenceMs: number): string | null {
  const time = parseTimeOfDay(timeOfDay)
  if (!time || !Number.isFinite(referenceMs)) return null

  const reference = new Date(referenceMs)
  for (let dayOffset = 0; dayOffset <= 1; dayOffset += 1) {
    const candidate = buildLocalCandidateAtTime(reference, dayOffset, time)
    if (candidate.getTime() > referenceMs) return candidate.toISOString()
  }

  return null
}

function computeNextWeeklyRun (weekdays: number[], timeOfDay: string, referenceMs: number): string | null {
  const time = parseTimeOfDay(timeOfDay)
  if (!time || !Number.isFinite(referenceMs)) return null

  const allowedWeekdays = new Set(weekdays)
  const reference = new Date(referenceMs)
  for (let dayOffset = 0; dayOffset <= 7; dayOffset += 1) {
    const candidate = buildLocalCandidateAtTime(reference, dayOffset, time)
    if (allowedWeekdays.has(toIsoWeekday(candidate)) && candidate.getTime() > referenceMs) {
      return candidate.toISOString()
    }
  }

  return null
}

function keepsEnabledAfterRun (kind: ScheduledTaskDefinition['schedule']['kind']): boolean {
  return kind === 'interval' || kind === 'daily' || kind === 'weekly'
}

function isFixedLocalTimeSchedule (kind: ScheduledTaskDefinition['schedule']['kind']): boolean {
  return kind === 'daily' || kind === 'weekly'
}

export class ScheduledTaskService {
  /** 显式字段而非构造器参数属性：node --experimental-strip-types 不支持后者。 */
  private readonly options: ScheduledTaskServiceOptions
  private tasks: ScheduledTaskDefinition[] = []
  /**
   * Tasks created by the AI tool live in the Rust scheduler store (SQLite)
   * and execute on its run_loop. They are overlaid onto the JSON store's
   * UI/goal tasks for listing; never re-armed by the Node timers.
   */
  private rustTasks: ScheduledTaskDefinition[] = []
  /** Live report id → run conversation. Older progress messages lack the latter. */
  private readonly rustRuns = new Map<string, string | undefined>()
  private reports: ScheduledTaskRunReport[] = []
  private readonly timers = new Map<string, NodeJS.Timeout>()
  /** Ordinary automations belong to Rust. Bot jobs always run through this service. */
  private nodeLoopRetired = false
  private readonly runningTasks = new Map<string, { controller: AbortController; group: string; reportId: string }>()
  private readonly waitingForGroup = new Map<string, string>()
  private readonly deferredTaskSaves = new Map<string, ScheduledTaskDefinition>()

  constructor (options: ScheduledTaskServiceOptions) {
    this.options = options
  }

  private async getAiEngine (): Promise<AIExecutionEngine> {
    return await this.options.resolveAiEngine?.() || this.options.aiEngine
  }

  start (): void {
    this.tasks = sortTasks(this.options.store.getTasks()).map(task => this.resolvePersistedTask(task))
    this.reloadReports()
    for (const task of this.tasks) {
      if (!isBotTask(task) || this.runningTasks.has(task.id)) continue
      task.hidden = true
      if (task.lastStatus === 'running' || task.lastStatus === 'retrying') {
        task.lastStatus = 'failed'
        task.retryScheduledAt = null
      }
      this.scheduleTask(task)
    }
    this.persistTasks()
    this.emitTasksChanged()
  }

  /** Reload imported history without disturbing existing timers or live runs. */
  reloadReports (): void {
    const now = new Date().toISOString()
    this.reports = this.recentReports(this.options.store.getReports()).map(report => {
      const bot = isBotReport(report)
      if (this.rustRuns.has(report.id) || this.runningTasks.get(report.taskId)?.reportId === report.id ||
          (report.status !== 'running' && !(bot && report.status === 'retrying'))) return report
      const error = bot ? BOT_RUN_INTERRUPTED : t('mainDialog.scheduledTaskFailedSummary')
      // A freshly restored native catalog may have a newer authoritative
      // completion. Never let the time of this restart override that result.
      const finishedAt = report.finishedAt || (bot ? now : report.updatedAt)
      return {
        ...report, status: 'failed', error, summary: error,
        retryScheduledAt: null, finishedAt, updatedAt: now
      }
    })
    this.persistReports()
    if (this.rustTasks.length) this.emitTasksChanged()
    this.emitReportsChanged()
  }

  private recentReports (reports: ScheduledTaskRunReport[]): ScheduledTaskRunReport[] {
    // A long run may outlive more than 200 other completions. Its report
    // must remain addressable until cancellation or final reconciliation.
    return sortReports(reports).filter((report, index) =>
      index < MAX_REPORT_HISTORY || this.rustRuns.has(report.id) || this.runningTasks.get(report.taskId)?.reportId === report.id)
  }

  /** Stop the legacy loop without cancelling Bot timers during migration. */
  retireNodeLoop (): void {
    this.nodeLoopRetired = true
    for (const task of this.tasks) {
      if (!isBotTask(task)) this.clearTaskTimer(task.id)
    }
  }

  dispose (): void {
    for (const timer of this.timers.values()) {
      clearTimeout(timer)
    }
    this.timers.clear()
    for (const { controller } of this.runningTasks.values()) controller.abort()
    this.runningTasks.clear()
    this.rustRuns.clear()
    this.waitingForGroup.clear()
    this.deferredTaskSaves.clear()
    this.options.store.close()
  }

  listTasks (options: ScheduledTaskListOptions = {}): ScheduledTaskDefinition[] {
    const local = options.includeHidden ? this.tasks : this.tasks.filter(task => task.hidden !== true)
    // Rust-scheduled tasks (AI-created) are always listed; honor the hidden
    // flag the same way the JSON store does.
    const rustVisible = this.rustTasks.filter(task => options.includeHidden || task.hidden !== true)
    const localIds = new Set(local.map(task => task.id))
    // Manual runs never advance the Rust scheduler's lastRunAt. Reconcile
    // display state with desktop history after refresh and restart without
    // changing the native deadline, retry policy or last scheduled occurrence.
    const latest = new Map<string, ScheduledTaskRunReport>()
    for (const report of this.reports) {
      const current = latest.get(report.taskId)
      if (current && this.rustRuns.has(current.id)) continue
      if (this.rustRuns.has(report.id) || (report.finishedAt && report.finishedAt > (current?.finishedAt || ''))) {
        latest.set(report.taskId, report)
      }
    }
    const native = rustVisible.filter(task => !localIds.has(task.id)).map(task => {
      const report = latest.get(task.id)
      if (!report) return task
      if (this.rustRuns.has(report.id)) return { ...task, lastStatus: 'running' as const, lastReportId: report.id }
      if (!report.finishedAt || task.lastStatus === 'retrying' ||
          (task.lastRunAt && Date.parse(task.lastRunAt) > Date.parse(report.finishedAt))) return task
      return { ...task, lastStatus: report.status, lastReportId: report.id, lastRunAt: report.finishedAt }
    })
    return clone(sortTasks([...local, ...native]))
  }

  listReports (taskId?: string, options: ScheduledTaskListOptions = {}): ScheduledTaskRunReport[] {
    // Visible ids must cover the Rust overlay too: after the JSON → Rust
    // migration most tasks only exist there, and their reports would
    // otherwise be filtered out of the 执行日志 view.
    const visibleTaskIds = options.includeHidden
      ? null
      : new Set([...this.tasks, ...this.rustTasks].filter(task => task.hidden !== true).map(task => task.id))
    const filtered = taskId
      ? this.reports.filter(report => report.taskId === taskId)
      : this.reports.filter(report => visibleTaskIds?.has(report.taskId) ?? true)
    return clone(sortReports(filtered))
  }

  listAllReports (): ScheduledTaskRunReport[] {
    return this.listReports(undefined, { includeHidden: true })
  }

  getReport (reportId: string): ScheduledTaskRunReport | null {
    const report = this.reports.find(item => item.id === reportId)
    return report ? clone(report) : null
  }

  saveTask (input: ScheduledTaskDefinition): ScheduledTaskDefinition {
    const existing = this.tasks.find(task => task.id === input.id)
    const { id, candidate, scheduleChanged, enabledChanged } = this.buildTaskSaveCandidate(input, existing)
    const nextTasks = existing
      ? this.tasks.map(task => task.id === existing.id ? candidate : task)
      : [...this.tasks, candidate]

    this.options.store.saveTasks(nextTasks)
    const savedTask = this.options.store.getTasks().find(task => task.id === id)
    if (!savedTask) {
      throw new Error(t('mainDialog.scheduledTaskSaveInvalid'))
    }

    const resolvedTask = this.resolveSavedTask(savedTask, existing, scheduleChanged || enabledChanged)
    // Missed-deadline recovery only belongs to start(). Saving one Bot should
    // never discard another Bot's already-due timer while it waits its turn.
    this.tasks = sortTasks(this.options.store.getTasks().map(task => task.id === id ? resolvedTask : task))
    this.persistTasks()
    this.emitTasksChanged()
    this.scheduleTask(resolvedTask)
    return clone(resolvedTask)
  }

  saveTaskWhenIdle (input: ScheduledTaskDefinition): ScheduledTaskDefinition {
    const existing = this.tasks.find(task => task.id === input.id)
    if (existing && this.runningTasks.has(existing.id)) {
      const { candidate, scheduleChanged, enabledChanged } = this.buildTaskSaveCandidate(input, existing)
      const previewTask = this.resolveSavedTask(candidate, existing, scheduleChanged || enabledChanged)
      this.deferredTaskSaves.set(existing.id, clone(input))
      return clone(previewTask)
    }
    return this.saveTask(input)
  }

  private buildTaskSaveCandidate (
    input: ScheduledTaskDefinition,
    existing?: ScheduledTaskDefinition
  ): { id: string; candidate: ScheduledTaskDefinition; scheduleChanged: boolean; enabledChanged: boolean } {
    const now = new Date().toISOString()
    const scheduleChanged = existing ? JSON.stringify(existing.schedule) !== JSON.stringify(input.schedule) : true
    const enabledChanged = existing ? existing.enabled !== input.enabled : false
    const id = normalizeString(input.id) || `task_${crypto.randomUUID()}`
    const candidate: ScheduledTaskDefinition = {
      id,
      title: normalizeString(input.title),
      enabled: input.enabled !== false,
      hidden: input.hidden === true || isBotTask({ ...input, id }),
      fixedSchedule: input.fixedSchedule === true || undefined,
      createdBy: input.createdBy === 'ai' ? 'ai' : 'manual',
      prompt: normalizeString(input.prompt),
      schedule: input.schedule,
      providerId: normalizeString(input.providerId) || null,
      modelId: normalizeString(input.modelId) || null,
      selectedSkillIds: Array.isArray(input.selectedSkillIds) ? input.selectedSkillIds : [],
      selectedMcpServerIds: Array.isArray(input.selectedMcpServerIds) ? input.selectedMcpServerIds : [],
      readOnlyWorkspaceRoots: input.readOnlyWorkspaceRoots ?? existing?.readOnlyWorkspaceRoots ?? [],
      workspaceRoot: input.workspaceRoot === undefined ? existing?.workspaceRoot ?? null : input.workspaceRoot,
      toolPolicy: input.toolPolicy === 'autoApprove' ? 'autoApprove' : 'standard',
      retryPolicy: input.retryPolicy,
      createdAt: existing?.createdAt || now,
      updatedAt: now,
      nextRunAt: existing?.nextRunAt || null,
      retryScheduledAt: (!existing || scheduleChanged || enabledChanged) ? null : (existing.retryScheduledAt || null),
      lastRunAt: existing?.lastRunAt || null,
      lastStatus: existing?.lastStatus || 'idle',
      lastReportId: existing?.lastReportId || null
    }
    if (candidate.workspaceRoot != null && !taskWorkspaceRoot(candidate.workspaceRoot, candidate.readOnlyWorkspaceRoots)) {
      throw new Error(t('mainDialog.scheduledTaskSaveInvalid'))
    }
    return { id, candidate, scheduleChanged, enabledChanged }
  }

  /** Cancel both a live run and its future schedule. Late stream events are ignored. */
  cancelTask (taskId: string): boolean {
    const task = this.tasks.find(item => item.id === taskId)
    if (!task) return false
    this.clearTaskTimer(taskId)
    this.deferredTaskSaves.delete(taskId)
    const run = this.runningTasks.get(taskId)
    run?.controller.abort()
    this.updateTask(taskId, current => ({
      ...current, enabled: false, nextRunAt: null, retryScheduledAt: null,
      lastStatus: run || current.lastStatus === 'retrying' ? 'idle' : current.lastStatus
    }))
    if (run) {
      this.updateReport(run.reportId, report => {
        if (report.status !== 'running' && report.status !== 'retrying') return
        report.status = 'failed'
        report.finishedAt = new Date().toISOString()
        report.retryScheduledAt = null
        report.error = BOT_RUN_CANCELLED
        report.summary = BOT_RUN_CANCELLED
      })
    }
    return true
  }

  deleteTask (taskId: string): boolean {
    const task = this.tasks.find(item => item.id === taskId)
    if (!task) return false
    this.clearTaskTimer(taskId)
    this.deferredTaskSaves.delete(taskId)
    this.runningTasks.get(taskId)?.controller.abort()
    this.tasks = this.tasks.filter(item => item.id !== taskId)
    this.reports = this.reports.filter(report => report.taskId !== taskId)
    this.persistTasks()
    this.persistReports()
    this.emitTasksChanged()
    this.emitReportsChanged()
    return true
  }

  private taskGroup (task: ScheduledTaskDefinition): string {
    return this.options.resolveTaskGroup?.(task) || task.id
  }

  private isGroupBusy (group: string): boolean {
    return Array.from(this.runningTasks.values()).some(run => run.group === group)
  }

  runNow (taskId: string): ScheduledTaskRunReport {
    const task = this.getTaskOrThrow(taskId)
    if (this.runningTasks.has(taskId) || this.isGroupBusy(this.taskGroup(task))) {
      throw new Error(t('mainDialog.scheduledTaskRunningRetryLater'))
    }

    const context = { trigger: 'manual', consumeSchedule: false, attempt: 1, scheduledFor: null } as const
    const report = this.createReport(task, context)
    void this.executeTask(task.id, context, report.id)

    return clone(report)
  }

  private getTaskOrThrow (taskId: string): ScheduledTaskDefinition {
    const task = this.tasks.find(item => item.id === taskId)
    if (!task) {
      throw new Error(t('mainDialog.scheduledTaskNotFound', { id: taskId }))
    }
    return task
  }

  private resolvePersistedTask (task: ScheduledTaskDefinition): ScheduledTaskDefinition {
    if (this.runningTasks.has(task.id)) return task
    if (!task.enabled && isBotTask(task)) return { ...task, nextRunAt: null, retryScheduledAt: null }
    let nextRunAt = task.fixedSchedule && isBotTask(task)
      ? this.computeInitialNextRun(task) : task.nextRunAt || this.computeInitialNextRun(task)
    if (nextRunAt && isFixedLocalTimeSchedule(task.schedule.kind) && Date.parse(nextRunAt) <= Date.now()) {
      nextRunAt = this.computeInitialNextRun(task)
    }
    // Long-term-goal backing tasks are one-shot (`once`) whose runAt is the AI-specified nextRunAt.
    // If that time was missed because the app was closed/asleep, do NOT fire it late at delay=0 on
    // the next open — the goal service triggers a fresh planning run instead (see LongTermGoalService.start).
    if (
      nextRunAt &&
      task.schedule.kind === 'once' &&
      isBotTask(task) &&
      Date.parse(nextRunAt) <= Date.now()
    ) {
      nextRunAt = null
    }
    return {
      ...task,
      nextRunAt,
      retryScheduledAt: task.retryScheduledAt || null,
      lastStatus: task.lastStatus || 'idle',
      lastReportId: task.lastReportId || null
    }
  }

  private resolveSavedTask (
    task: ScheduledTaskDefinition,
    existing?: ScheduledTaskDefinition,
    shouldRecomputeNextRun = false
  ): ScheduledTaskDefinition {
    const nextRunAt = shouldRecomputeNextRun || (task.fixedSchedule && isBotTask(task))
      ? this.computeInitialNextRun({
          ...task,
          lastRunAt: existing?.lastRunAt || task.lastRunAt || null
        })
      : (task.nextRunAt || existing?.nextRunAt || this.computeInitialNextRun(task))

    return {
      ...task,
      nextRunAt: !task.enabled && isBotTask(task) ? null : nextRunAt,
      retryScheduledAt: shouldRecomputeNextRun || isBotTask(task) ? null : (task.retryScheduledAt || existing?.retryScheduledAt || null),
      lastRunAt: existing?.lastRunAt || task.lastRunAt || null,
      lastStatus: existing?.lastStatus || task.lastStatus || 'idle',
      lastReportId: existing?.lastReportId || task.lastReportId || null
    }
  }

  private computeInitialNextRun (task: ScheduledTaskDefinition): string | null {
    const now = Date.now()
    if (task.schedule.kind === 'once') {
      const runAt = normalizeIsoDate(task.schedule.runAt)
      if (!runAt) return null
      const lastRunAt = normalizeIsoDate(task.lastRunAt)
      if (lastRunAt && Date.parse(lastRunAt) >= Date.parse(runAt)) return null
      return runAt
    }

    if (task.schedule.kind === 'dates') {
      const lastRunAt = normalizeIsoDate(task.lastRunAt)
      const lastRunAtMs = lastRunAt ? Date.parse(lastRunAt) : Number.NEGATIVE_INFINITY
      const nextDate = task.schedule.dates.find(date => Date.parse(date) > lastRunAtMs)
      return nextDate || null
    }

    if (task.schedule.kind === 'daily') {
      return computeNextDailyRun(task.schedule.timeOfDay, now)
    }

    if (task.schedule.kind === 'weekly') {
      return computeNextWeeklyRun(task.schedule.weekdays, task.schedule.timeOfDay, now)
    }

    const startAt = normalizeIsoDate(task.schedule.startAt)
    if (startAt && Date.parse(startAt) > now) {
      return startAt
    }
    return new Date(now).toISOString()
  }

  private computeNextRunAfterExecution (task: ScheduledTaskDefinition, referenceAt: string): string | null {
    if (task.schedule.kind === 'once') {
      return null
    }

    if (task.schedule.kind === 'dates') {
      const referenceMs = Date.parse(referenceAt)
      return task.schedule.dates.find(date => Date.parse(date) > referenceMs) || null
    }

    if (task.schedule.kind === 'daily') {
      const referenceMs = Date.parse(referenceAt)
      return computeNextDailyRun(task.schedule.timeOfDay, Number.isFinite(referenceMs) ? Math.max(referenceMs, Date.now()) : Date.now())
    }

    if (task.schedule.kind === 'weekly') {
      const referenceMs = Date.parse(referenceAt)
      return computeNextWeeklyRun(task.schedule.weekdays, task.schedule.timeOfDay, Number.isFinite(referenceMs) ? Math.max(referenceMs, Date.now()) : Date.now())
    }

    return new Date(Date.parse(referenceAt) + task.schedule.everyMinutes * 60 * 1000).toISOString()
  }

  private clearTaskTimer (taskId: string): void {
    this.waitingForGroup.delete(taskId)
    const timer = this.timers.get(taskId)
    if (timer) {
      clearTimeout(timer)
      this.timers.delete(taskId)
    }
  }

  private scheduleTask (task: ScheduledTaskDefinition): void {
    this.clearTaskTimer(task.id)
    if (this.nodeLoopRetired && !isBotTask(task)) return
    if (!task.enabled || this.runningTasks.has(task.id) || task.retryScheduledAt) {
      return
    }

    const scheduledFor = normalizeIsoDate(task.nextRunAt)
    if (!scheduledFor) {
      return
    }

    const delay = Math.max(0, Date.parse(scheduledFor) - Date.now())
    const timer = setTimeout(() => {
      this.timers.delete(task.id)
      const latestTask = this.tasks.find(item => item.id === task.id)
      if (!latestTask?.enabled || this.runningTasks.has(task.id)) return
      if (latestTask.nextRunAt !== scheduledFor || Date.parse(scheduledFor) > Date.now()) {
        this.scheduleTask(latestTask)
        return
      }
      const group = this.taskGroup(latestTask)
      if (this.isGroupBusy(group)) {
        this.waitingForGroup.set(task.id, group)
        return
      }
      const context = { trigger: 'schedule', consumeSchedule: true, attempt: 1, scheduledFor } as const
      const report = this.createReport(latestTask, context)
      void this.executeTask(task.id, context, report.id)
    }, Math.min(delay, 60_000)) // Recheck wall time after sleep, and avoid Node's 32-bit timer overflow.

    this.timers.set(task.id, timer)
  }

  private scheduleRetry (task: ScheduledTaskDefinition, retryAt: string, context: ScheduledTaskExecutionContext): void {
    if (this.nodeLoopRetired) return
    this.clearTaskTimer(task.id)
    const timer = setTimeout(() => {
      this.timers.delete(task.id)
      const latestTask = this.tasks.find(item => item.id === task.id)
      if (!latestTask) return
      const report = this.createReport(latestTask, context)
      void this.executeTask(task.id, context, report.id)
    }, Math.max(0, Date.parse(retryAt) - Date.now()))

    this.timers.set(task.id, timer)
  }

  private createReport (task: ScheduledTaskDefinition, context: ScheduledTaskExecutionContext): ScheduledTaskRunReport {
    const now = new Date().toISOString()
    const report: ScheduledTaskRunReport = {
      id: `task_report_${crypto.randomUUID()}`,
      taskId: task.id,
      taskTitle: task.title,
      trigger: context.trigger,
      status: context.attempt > 1 ? 'retrying' : 'running',
      scheduledFor: context.scheduledFor || null,
      startedAt: now,
      finishedAt: null,
      attempt: context.attempt,
      prompt: task.prompt,
      summary: context.attempt > 1 ? t('mainDialog.scheduledTaskRetryingSummary') : t('mainDialog.scheduledTaskRunningSummary'),
      resultText: '',
      progress: [],
      providerId: task.providerId || null,
      modelId: task.modelId || null,
      selectedSkillIds: [...task.selectedSkillIds],
      selectedMcpServerIds: [...task.selectedMcpServerIds],
      retryScheduledAt: null,
      createdAt: now,
      updatedAt: now
    }

    this.reports = this.recentReports([report, ...this.reports])
    this.persistReports()
    // executeTask publishes the report after acquiring the Bot's group lock.
    return report
  }

  /**
   * Replace the Rust-scheduled overlay from the authoritative Rust catalog
   * (`schedule.list`). Called on startup, after native create/list, and when
   * reports arrive.
   */
  upsertRustTasks (tasks: ScheduledTaskDefinition[]): void {
    const visible = new Set(this.rustTasks.filter(task => !task.hidden).map(task => task.id))
    this.rustTasks = tasks.filter(task => !isBotTask(task)).map(task => ({ ...task, hidden: task.hidden === true }))
    this.emitTasksChanged()
    // Reports can be restored before the Rust task catalog. Publish the
    // updated visibility once the corresponding tasks become available.
    const current = this.rustTasks.filter(task => !task.hidden)
    if (current.length !== visible.size || current.some(task => !visible.has(task.id))) this.emitReportsChanged()
  }

  /** Drop only successfully migrated automations, preserving concurrent Bot edits. */
  clearMigratedTasks (migratedIds: Set<string>): void {
    const keep = this.tasks.filter(task => isBotTask(task) || !migratedIds.has(task.id))
    if (keep.length === this.tasks.length) return
    for (const id of migratedIds) this.clearTaskTimer(id)
    this.tasks = keep
    this.persistTasks()
    this.emitTasksChanged()
  }

  /** Find a task across the local JSON store and the Rust scheduler overlay. */
  private findTask (taskId: string): ScheduledTaskDefinition | undefined {
    return this.tasks.find(item => item.id === taskId) ||
      this.rustTasks.find(item => item.id === taskId)
  }

  private rustRun (payload: { scheduleId: string; conversationId?: string }): ScheduledTaskRunReport | undefined {
    return this.reports.find(report => report.taskId === payload.scheduleId && this.rustRuns.has(report.id) &&
      (!this.rustRuns.get(report.id) || this.rustRuns.get(report.id) === payload.conversationId))
  }

  ingestRustReport (payload: {
    scheduleId: string
    taskName: string
    conversationId?: string
    resultText?: string
    outputText?: string
    error?: string
    trigger?: ScheduledTaskTrigger
  }): void {
    if (payload.scheduleId.startsWith('task_goal_')) return
    const task = this.findTask(payload.scheduleId)
    const now = new Date().toISOString()
    const resultText = String(payload.resultText || '')
    const outputText = String(payload.outputText || '')
    const errorText = String(payload.error || '')
    const status: ScheduledTaskRunStatus = errorText ? 'failed' : 'completed'
    const summary = buildSummary(errorText || resultText, t('mainDialog.scheduledTaskCompletedSummary'))

    // Finalize the live report the progress bridge created instead of leaving
    // a ghost 'running' entry next to the finished one.
    const runningReport = this.rustRun(payload)
    const trigger = payload.trigger ?? runningReport?.trigger ?? 'schedule'
    let report: ScheduledTaskRunReport
    if (runningReport) {
      this.rustRuns.delete(runningReport.id)
      report = this.updateReport(runningReport.id, (current) => {
        current.trigger = trigger
        if (trigger === 'manual') current.scheduledFor = null
        current.status = status
        current.finishedAt = now
        current.summary = summary
        current.resultText = resultText
        current.outputText = outputText || undefined
        current.error = errorText || undefined
        if (current.prompt === current.taskId) current.prompt = task?.prompt || payload.taskName
      })
    } else {
      report = {
        id: `task_report_${crypto.randomUUID()}`,
        taskId: payload.scheduleId,
        taskTitle: task?.title || payload.taskName,
        trigger,
        status,
        scheduledFor: trigger === 'manual' ? null : task?.nextRunAt || null,
        startedAt: now,
        finishedAt: now,
        attempt: 1,
        prompt: task?.prompt || payload.taskName,
        summary,
        resultText,
        outputText: outputText || undefined,
        error: errorText || undefined,
        progress: [],
        providerId: task?.providerId || null,
        modelId: task?.modelId || null,
        selectedSkillIds: task ? [...task.selectedSkillIds] : [],
        selectedMcpServerIds: task ? [...task.selectedMcpServerIds] : [],
        retryScheduledAt: null,
        createdAt: now,
        updatedAt: now
      }
      this.reports = this.recentReports([report, ...this.reports])
      this.persistReports()
    }
    this.emitTasksChanged()
    this.emitReportsChanged()
    this.notifyCompletion(report)
  }

  /**
   * Ingest mid-run tool progress from the Rust scheduler loop (host bridge
   * `scheduler.progress`). Upserts a running report so the UI (goal panel,
   * reports list) sees live tool activity exactly like Node-executed tasks.
   */
  ingestRustProgress (payload: RustTaskProgress): void {
    if (payload.scheduleId.startsWith('task_goal_')) return
    if (payload.stage !== 'tool_start' && payload.stage !== 'tool_end' && payload.stage !== 'tool_error') return
    const task = this.findTask(payload.scheduleId)
    const toolName = payload.toolName || 'tool'
    let runningReport = this.rustRun(payload)

    if (!runningReport) {
      const now = new Date().toISOString()
      const report: ScheduledTaskRunReport = {
        id: `task_report_${crypto.randomUUID()}`,
        taskId: payload.scheduleId,
        taskTitle: task?.title || payload.scheduleId,
        trigger: payload.trigger ?? 'schedule',
        status: 'running',
        scheduledFor: payload.trigger === 'manual' ? null : task?.nextRunAt || null,
        startedAt: now,
        finishedAt: null,
        attempt: 1,
        // Progress can arrive before the Rust catalog. Use a valid placeholder
        // so this report can still be recovered if the host exits mid-run.
        prompt: task?.prompt || payload.scheduleId,
        summary: t('mainDialog.scheduledTaskRunningSummary'),
        resultText: '',
        progress: [],
        providerId: task?.providerId || null,
        modelId: task?.modelId || null,
        selectedSkillIds: task ? [...task.selectedSkillIds] : [],
        selectedMcpServerIds: task ? [...task.selectedMcpServerIds] : [],
        retryScheduledAt: null,
        createdAt: now,
        updatedAt: now
      }
      this.rustRuns.set(report.id, payload.conversationId)
      this.reports = this.recentReports([report, ...this.reports])
      this.persistReports()
      runningReport = report
      this.emitTasksChanged()
    }

    const stageText = payload.stage === 'tool_start'
      ? t('mainDialog.scheduledTaskToolStartStage')
      : payload.stage === 'tool_error'
        ? t('chatUi.toolStageError')
        : t('mainDialog.scheduledTaskToolEndStage')
    const failureCode = payload.stage === 'tool_error' ? taskToolFailureCode(payload.failureCode) : undefined
    this.updateLiveReport(runningReport.id, {
      at: new Date().toISOString(),
      stage: stageText,
      detail: failureCode ? t('mainDialog.scheduledTaskToolFailure.' + failureCode) : toolName,
      failureCode,
      kind: payload.stage === 'tool_start' ? 'tool_start' : 'tool_end',
      toolName,
      tool: nativeToolDetails(payload, toolName),
      toolFailed: payload.stage === 'tool_error' || undefined
    })
  }

  private updateLiveReport (id: string, change: ScheduledTaskProgressEntry | string): void {
    const report = this.reports.find(row => row.id === id)
    if (!report) return
    const updatedAt = new Date().toISOString()
    this.options.store.saveLiveUpdate(id, updatedAt, change)
    if (typeof change === 'string') report.thinkingText = change || undefined
    else report.progress.push(change)
    report.updatedAt = updatedAt
    if (this.options.onBotProgress && isBotReport(report) && this.findTask(report.taskId)?.hidden) {
      this.options.onBotProgress(id)
    } else {
      this.emitReportsChanged()
    }
  }

  private updateReport (reportId: string, updater: (report: ScheduledTaskRunReport) => void): ScheduledTaskRunReport {
    const nextReports = this.reports.map(report => {
      if (report.id !== reportId) return report
      // Updates replace top-level fields. Keep existing progress entries
      // immutable and clone at the public snapshot boundary only.
      const nextReport = { ...report }
      updater(nextReport)
      nextReport.updatedAt = new Date().toISOString()
      return nextReport
    })
    this.reports = this.recentReports(nextReports)
    this.persistReports()
    this.emitReportsChanged()
    return this.reports.find(report => report.id === reportId)!
  }

  private updateTask (taskId: string, updater: (task: ScheduledTaskDefinition) => ScheduledTaskDefinition): ScheduledTaskDefinition {
    const nextTasks = this.tasks.map(task => task.id === taskId ? updater(clone(task)) : task)
    this.tasks = sortTasks(nextTasks)
    this.persistTasks()
    this.emitTasksChanged()
    return this.tasks.find(task => task.id === taskId)!
  }

  private async executeTask (taskId: string, context: ScheduledTaskExecutionContext, reportId: string): Promise<void> {
    const task = this.getTaskOrThrow(taskId)
    const group = this.taskGroup(task)
    const controller = new AbortController()
    const { signal } = controller
    const isBot = isBotTask(task)
    const run = isBot ? new BotRun(signal) : undefined
    const executionSignal = run?.signal ?? signal
    this.clearTaskTimer(taskId)
    this.runningTasks.set(taskId, { controller, group, reportId })
    this.updateTask(taskId, (currentTask) => ({
      ...currentTask,
      lastStatus: context.attempt > 1 ? 'retrying' : 'running',
      retryScheduledAt: null,
      lastReportId: reportId
    }))
    this.emitReportsChanged()

    const activeToolNames: string[] = []
    const appendProgress = (
      stage: string,
      detail?: string,
      kind: ScheduledTaskProgressEntry['kind'] = 'progress',
      toolName?: string,
      toolFailed?: boolean,
      tool?: ScheduledTaskProgressEntry['tool']
    ) => {
      if (executionSignal.aborted || this.runningTasks.get(taskId)?.reportId !== reportId) return
      const entry: ScheduledTaskProgressEntry = {
        at: new Date().toISOString(),
        stage,
        detail: detail || undefined,
        kind,
        toolName: toolName || undefined,
        toolFailed: toolFailed || undefined,
        tool
      }
      this.updateLiveReport(reportId, entry)
    }

    const onProgress = (stageOrEvent: string | ProgressEvent, detail?: string) => {
      if (typeof stageOrEvent === 'string') {
        appendProgress(stageOrEvent, detail)
        return
      }

      if (stageOrEvent.type === 'progress') {
        appendProgress(stageOrEvent.stage, stageOrEvent.detail)
        return
      }

      if (stageOrEvent.type === 'todo_update') {
        const completed = stageOrEvent.items.filter(item => item.status === 'completed').length
        const inProgress = stageOrEvent.items.find(item => item.status === 'in-progress')
        appendProgress(
          t('mainDialog.scheduledTaskTodoStage'),
          inProgress
            ? t('mainDialog.scheduledTaskTodoDetailWithCurrent', { total: stageOrEvent.items.length, completed, title: inProgress.title })
            : t('mainDialog.scheduledTaskTodoDetail', { total: stageOrEvent.items.length, completed }),
          'todo',
          activeToolNames.length === 1 ? activeToolNames[0] : undefined
        )
        return
      }

      if (stageOrEvent.type === 'file_preview_start') {
        appendProgress(t('mainDialog.scheduledTaskFilePreviewStage'), stageOrEvent.filePath, 'file', activeToolNames.length === 1 ? activeToolNames[0] : undefined)
        return
      }

      if (stageOrEvent.type === 'web_search_result') {
        appendProgress(t('mainDialog.scheduledTaskWebSearchStage'), t('mainDialog.scheduledTaskWebSearchDetail', { query: stageOrEvent.query, count: stageOrEvent.results.length }), 'web', activeToolNames.length === 1 ? activeToolNames[0] : undefined)
        return
      }

      if (stageOrEvent.type === 'web_fetch_result') {
        appendProgress(t('mainDialog.scheduledTaskWebFetchStage'), stageOrEvent.result.url, 'web', activeToolNames.length === 1 ? activeToolNames[0] : undefined)
      }
    }

    let resultText = ''
    let thinkingText = ''
    let confirmedThinkingLength = 0
    let lastThinkingUpdate: number | undefined
    const finish = (status: 'completed' | 'failed', error?: string, missedFixedSlot = false) => {
      const finishedAt = new Date().toISOString()
      // Consume the occurrence before publishing the terminal report. Any
      // plan supplied by reconciliation then supersedes this default.
      this.updateTask(taskId, current => {
        const nextRunAt = isBot && !current.enabled ? null : context.consumeSchedule
          ? this.computeNextRunAfterExecution(current, context.scheduledFor || finishedAt)
          : current.nextRunAt || this.computeInitialNextRun(current)
        return {
          ...current,
          enabled: current.enabled && (!context.consumeSchedule || keepsEnabledAfterRun(current.schedule.kind) || Boolean(nextRunAt)),
          nextRunAt,
          retryScheduledAt: null,
          lastRunAt: missedFixedSlot ? current.lastRunAt : finishedAt,
          lastStatus: status,
          lastReportId: reportId
        }
      })
      if (signal.aborted) return
      const report = this.updateReport(reportId, current => {
        current.status = status
        if (missedFixedSlot) current.missedFixedSlot = true
        current.finishedAt = finishedAt
        current.error = error
        current.retryScheduledAt = null
        current.summary = buildSummary(error || resultText, t('mainDialog.scheduledTaskCompletedSummary'))
        current.resultText = resultText
        current.thinkingText = thinkingText || undefined
        if (run) Object.assign(current, run.outputs)
      })
      if (signal.aborted || !report) return
      try {
        this.notifyCompletion(clone(report), isBot ? group : undefined)
      } catch (error) {
        // Notification errors cannot undo completed work or trigger a retry.
        console.warn('[scheduled-task-service] Completion notification failed:', error)
      }
    }

    // A sleep/wake or slow engine startup can span one or more deadlines.
    // Leave an auditable report, but never send a stale slot to the model.
    const fixedAt = isBot && task.fixedSchedule && context.trigger === 'schedule'
      ? Date.parse(context.scheduledFor || '') : null
    let startupTimer: ReturnType<typeof setTimeout> | undefined
    const skipMissedSlot = (): boolean => {
      if (fixedAt === null) return false
      const delay = Date.now() - fixedAt
      if (delay >= 0 && delay <= BOT_FIXED_SCHEDULE_GRACE_MS) return false
      finish('failed', '错过固定执行时间，已跳过本轮。', true)
      return true
    }
    try {
      signal.throwIfAborted()
      if (skipMissedSlot()) return
      // A stuck engine startup must release the group before the next slot.
      // This limit applies only before dispatch, never to a live model run.
      if (fixedAt !== null) {
        const expires = fixedAt + BOT_FIXED_SCHEDULE_GRACE_MS
        startupTimer = setTimeout(() => {
          if (Date.now() > expires) run?.cancel()
        }, Math.max(0, expires - Date.now() + 1))
      }
      const activeSkillContents = task.selectedSkillIds
        .map(skillId => this.options.skillStore?.getPromptContent(skillId) || '')
        .filter(Boolean)

      if (this.options.prepareTask) await waitWithAbort(executionSignal, () => this.options.prepareTask?.(task, executionSignal))
      if (skipMissedSlot()) return
      const resolvedPrompt = await waitWithAbort(executionSignal, () => this.options.resolveTaskPrompt?.(task))
      const taskOptions = await waitWithAbort(executionSignal, () => this.options.resolveTaskOptions?.(task, executionSignal))
      // Never replay a saved Bot prompt if its owner disappeared. It may
      // describe an outdated objective and would lack the Bot's tool policy.
      if (isBot && ((this.options.resolveTaskPrompt && !resolvedPrompt) ||
          (this.options.resolveTaskOptions && !taskOptions))) {
        throw new Error('Bot context unavailable')
      }
      const aiEngine = await waitWithAbort(executionSignal, () => this.getAiEngine())
      signal.throwIfAborted()
      // Only the live goal's execution options can opt a Bot into managed
      // approval. A saved scheduler tool policy cannot grant Bot permissions.
      const authMode = isBot
        ? normalizeAuthMode(taskOptions?.approvalIntent === undefined ? undefined : taskOptions.authMode)
        : taskOptions?.authMode || 'auto'
      if (run && taskOptions?.workspaceRoot) await run.trackFiles(taskOptions, this.options.resolveBotProjectRoot)
      if (skipMissedSlot()) return
      clearTimeout(startupTimer)
      startupTimer = undefined
      const events = aiEngine.chatStream([
        { role: 'user', content: resolvedPrompt || task.prompt }
      ], onProgress, {
        providerConfig: this.options.resolveProviderConfig?.(task),
        targetProjectId: null,
        workspaceRoot: null,
        activeSkillContents,
        activeMcpSkillIds: pinnedMcpSkillIds(task.selectedSkillIds),
        inheritActiveSkills: false,
        allowedMcpServerIds: task.selectedMcpServerIds,
        ...taskOptions,
        authMode,
        getAuthMode: isBot ? undefined : taskOptions?.getAuthMode,
        abortSignal: executionSignal,
        autoApprovePermissions: !isBot && task.toolPolicy === 'autoApprove'
      })
      for await (const event of run ? run.stream(events, authMode) : events) {
        signal.throwIfAborted()
        if (event.type === 'error') throw new Error(event.error || t('mainDialog.scheduledTaskFailedSummary'))
        if (isBot && event.type === 'reset') {
          // A discarded model response never reached a tool boundary. Keep
          // earlier progress without carrying that draft into the report.
          thinkingText = thinkingText.slice(0, confirmedThinkingLength)
          this.updateLiveReport(reportId, thinkingText)
          continue
        }
        if (event.type === 'thinking' && event.content) {
          thinkingText += event.content
          // Bound draft writes and notifications while preserving final text.
          if (lastThinkingUpdate === undefined) {
            appendProgress(t('mainDialog.scheduledTaskThinkingStage'), undefined, 'thinking')
          }
          if (lastThinkingUpdate !== undefined && Date.now() - lastThinkingUpdate < 1000) continue
          lastThinkingUpdate = Date.now()
          this.updateLiveReport(reportId, thinkingText)
        }
        if (event.type === 'tool_start' && event.name) {
          activeToolNames.push(event.name)
          appendProgress(t('mainDialog.scheduledTaskToolStartStage'), event.name, 'tool_start', event.name, false, taskToolDetails(event))
        }
        if (event.type === 'tool_end' && event.name) {
          confirmedThinkingLength = thinkingText.length
          const activeIndex = activeToolNames.lastIndexOf(event.name)
          if (activeIndex >= 0) {
            activeToolNames.splice(activeIndex, 1)
          }
          appendProgress(
            t(event.error !== undefined ? 'mainDialog.scheduledTaskFailedSummary' : 'mainDialog.scheduledTaskToolEndStage'),
            event.error ? displayText(toolErrorSummary(event.error))
              : isComputerTool(event.name) && event.detail ? event.detail : event.name,
            'tool_end', event.name, event.error !== undefined, taskToolDetails(event)
          )
        }
        if (event.type === 'done') {
          resultText = toPlainText(event.message?.content)
          if (event.thinking && !thinkingText) {
            thinkingText = event.thinking
          }
        }
      }
      signal.throwIfAborted()
      if (!resultText) throw new Error(t('mainDialog.scheduledTaskFailedSummary'))

      finish('completed')
    } catch (error) {
      if (signal.aborted) return
      if (startupTimer && skipMissedSlot()) return
      const errorMessage = (error instanceof Error ? error.message : String(error)) || t('mainDialog.scheduledTaskFailedSummary')
      const taskForRetry = this.tasks.find(item => item.id === taskId)
      if (!taskForRetry) return
      // The Bot reconciler owns backoff and intervention limits, including
      // legacy jobs that still carry a nonzero ordinary-task retry policy.
      const shouldRetry = !isBot && context.attempt <= taskForRetry.retryPolicy.maxRetries
      if (shouldRetry) {
        const finishedAt = new Date().toISOString()
        const retryAt = new Date(Date.now() + taskForRetry.retryPolicy.retryDelayMinutes * 60 * 1000).toISOString()
        this.updateReport(reportId, (report) => {
          report.status = 'retrying'
          report.finishedAt = finishedAt
          report.error = errorMessage
          report.retryScheduledAt = retryAt
          report.summary = t('mainDialog.scheduledTaskRetrySummary', { minutes: taskForRetry.retryPolicy.retryDelayMinutes })
          report.thinkingText = thinkingText || undefined
        })

        const retryTask = this.updateTask(taskId, (currentTask) => ({
          ...currentTask,
          retryScheduledAt: retryAt,
          lastStatus: 'retrying',
          lastReportId: reportId
        }))

        this.scheduleRetry(retryTask, retryAt, {
          ...context,
          attempt: context.attempt + 1
        })
      } else {
        finish('failed', errorMessage)
      }
    } finally {
      clearTimeout(startupTimer)
      if (this.runningTasks.get(taskId)?.reportId === reportId) {
        // Cancellation publishes a terminal report immediately. The final
        // inventory arrives when the aborted stream relinquishes its lock.
        if (signal.aborted && run?.outputs.outputFiles?.length &&
            this.reports.some(item => item.id === reportId && item.error === BOT_RUN_CANCELLED)) {
          try {
            this.updateReport(reportId, current => Object.assign(current, run.outputs))
          } catch (error) {
            console.warn('[scheduled-task-service] Failed to save interrupted Bot outputs:', error)
          }
        }
        this.runningTasks.delete(taskId)
        const latestTask = this.tasks.find(item => item.id === taskId)
        if (!latestTask || latestTask.retryScheduledAt) {
          this.deferredTaskSaves.delete(taskId)
        } else if (!this.flushDeferredTaskSave(taskId) && !signal.aborted) {
          this.scheduleTask(latestTask)
        }
        for (const [id, waitingGroup] of this.waitingForGroup) {
          if (group !== waitingGroup) continue
          this.waitingForGroup.delete(id)
          const waitingTask = this.tasks.find(item => item.id === id)
          if (waitingTask) this.scheduleTask(waitingTask)
        }
      }
    }
  }

  private flushDeferredTaskSave (taskId: string): ScheduledTaskDefinition | null {
    const deferredTask = this.deferredTaskSaves.get(taskId)
    if (!deferredTask) return null
    this.deferredTaskSaves.delete(taskId)
    try {
      return this.saveTask(deferredTask)
    } catch (error) {
      console.warn('[scheduled-task-service] Failed to apply deferred task save:', (error as Error).message)
      return null
    }
  }

  private notifyCompletion (report: ScheduledTaskRunReport, botId?: string): void {
    const shouldNotify = this.options.shouldNotifyReport?.(report)
    if (shouldNotify === false) {
      return
    }
    if (this.options.onDesktopResult) {
      // Deliver results even if banners are muted. The desktop owns unread receipts.
      if (botId) {
        queueMicrotask(() => {
          const goal = this.options.resolveBotForNotification?.(botId)
          if (goal && goal.status !== 'paused' && goal.status !== 'archived') this.options.onDesktopResult?.(report, botId)
        })
      } else this.options.onDesktopResult(report)
      return
    }
    if (!this.options.getNotificationPreference?.() || !isNotificationSupported()) {
      return
    }

    if (botId && this.options.resolveBotForNotification) {
      // onReportsChanged queued reconciliation first. Read its decision before
      // choosing the title, and avoid reviving a paused or deleted Bot.
      queueMicrotask(() => {
        try {
          const goal = this.options.resolveBotForNotification?.(botId)
          if (!goal || goal.status === 'paused' || goal.status === 'archived') return
          const { title, body } = botNotification(goal, report)
          this.showNotification(report, title, body)
        } catch (error) {
          console.warn('[scheduled-task-service] Bot notification failed:', error)
        }
      })
      return
    }
    const title = report.status === 'completed'
      ? t('mainDialog.scheduledTaskCompletedNotificationTitle', { title: report.taskTitle })
      : t('mainDialog.scheduledTaskFailedNotificationTitle', { title: report.taskTitle })
    const body = report.status === 'completed'
      ? buildSummary(report.summary, t('mainDialog.scheduledTaskViewReport'))
      : buildSummary(report.error || report.summary, t('mainDialog.scheduledTaskViewFailure'))

    this.showNotification(report, title, body)
  }

  private showNotification (report: ScheduledTaskRunReport, title: string, body: string): void {
    showAppNotification(title, body, () => {
      if (isBotReport(report) && !this.findTask(report.taskId)) return
      focusMainWindow(this.options.getMainWindow?.())
      this.options.onReportNotificationClick?.(clone(report))
    })
  }

  private persistTasks (): void {
    this.options.store.saveTasks(this.tasks)
  }

  private persistReports (): void {
    this.options.store.saveReports(this.reports)
  }

  private emitTasksChanged (): void {
    this.options.onTasksChanged?.(this.listTasks())
  }

  private emitReportsChanged (): void {
    this.options.onReportsChanged?.(this.listReports())
  }
}
