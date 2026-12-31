import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { setImmediate as drain } from 'node:timers/promises'
import test from 'node:test'
import './register-ts-hooks.mjs'
import { BOT_RUN_CANCELLED, BOT_RUN_INTERRUPTED, botNotification, isBotTask, ScheduledTaskService } from '../src/main/scheduler/scheduled-task-service.ts'
import { setMainLocaleResolved } from '../src/main/i18n/main-i18n.ts'
import { ScheduledTaskStore } from '../src/main/settings/scheduled-task-store.ts'

const now = Date.parse('2026-12-15T09:00:00Z')
const at = ms => new Date(now + ms).toISOString()
const done = { type: 'done', message: { role: 'assistant', content: 'verified' } }
const taskId = 'task_goal_live'
const reviewId = 'task_goal_review_live'

test('Bot notifications distinguish a decision, review, progress, failure and verified completion in both locales', t => {
  t.after(() => setMainLocaleResolved('zh-CN'))
  const goal = { title: 'Tracker', status: 'active', openInterventions: [], reviewScheduleTaskId: reviewId, progressSummary: 'New result' }
  const report = { taskId, taskTitle: '[LongTermGoal] Tracker', status: 'completed', summary: 'Report body' }
  const blocked = { ...goal, openInterventions: [{ status: 'open', summary: 'Please decide' }] }
  for (const locale of ['zh-CN', 'en-US']) {
    setMainLocaleResolved(locale)
    const decision = botNotification(blocked, report)
    assert.equal(decision.body, 'Please decide')
    assert.match(decision.title, locale === 'zh-CN' ? /等待你的答复/ : /needs your input/)
    const progress = botNotification(goal, report)
    assert.equal(progress.body, 'New result')
    const review = botNotification(goal, { ...report, taskId: reviewId })
    assert.equal(review.body, 'Report body')
    const failure = botNotification(goal, { ...report, status: 'failed' })
    const finished = botNotification({ ...goal, status: 'completed' }, report)
    const titles = [decision, progress, review, failure, finished].map(item => item.title)
    assert.equal(new Set(titles).size, 5)
    assert.ok(titles.every(title => title.includes('Tracker') && !title.includes('LongTermGoal')))
  }
})

function job (id = taskId, runAt = at(1000)) {
  return {
    id, title: id, prompt: 'saved snapshot', hidden: id.startsWith('task_goal_'),
    createdBy: 'ai', enabled: true, schedule: { kind: 'once', runAt },
    selectedSkillIds: ['design'], selectedMcpServerIds: ['desk'],
    toolPolicy: 'autoApprove', retryPolicy: { maxRetries: 2, retryDelayMinutes: 3 },
    createdAt: at(-1000), updatedAt: at(-1000)
  }
}

function fixture (t, overrides = {}) {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now })
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bot-scheduler-'))
  const store = new ScheduledTaskStore(dir)
  const calls = []
  const service = new ScheduledTaskService({
    store, shouldNotifyReport: () => false,
    resolveTaskGroup: task => [taskId, reviewId].includes(task.id) ? 'live' : undefined,
    resolveTaskPrompt: task => 'current ' + task.id,
    resolveTaskOptions: () => ({}),
    aiEngine: { async *chatStream (messages, _onProgress, options) {
      calls.push({ messages, options })
      yield done
    } },
    ...overrides
  })
  t.after(() => {
    service.dispose()
    fs.rmSync(dir, { recursive: true, force: true })
  })
  const task = (id = taskId) => service.listTasks({ includeHidden: true }).find(task => task.id === id)
  const tick = async ms => {
    t.mock.timers.tick(ms)
    await drain()
  }
  return { dir, store, service, calls, task, tick }
}

test('Bot timers survive migration, ordinary tasks remain exclusively on Rust and stale Rust Bot reports are ignored', async t => {
  const { store, service, calls, task, tick } = fixture(t)
  const bot = job()
  const ordinary = job('ordinary')
  store.saveTasks([ordinary, bot])
  service.start()
  service.retireNodeLoop()
  service.upsertRustTasks([ordinary, bot, job('task_goal_obsolete')])
  service.clearMigratedTasks(new Set([ordinary.id]))
  assert.deepEqual(store.getTasks().map(entry => entry.id), [taskId])
  assert.deepEqual(service.listTasks().map(entry => entry.id), ['ordinary'])
  assert.equal(task('task_goal_obsolete'), undefined)
  assert.equal(isBotTask({ ...job('old'), title: '[LongTermGoalReview] report' }), true)
  assert.equal(isBotTask({ ...job('old'), title: '[LongTermGoal] manual', createdBy: 'manual' }), false)
  service.ingestRustProgress({ scheduleId: taskId, stage: 'tool_start', toolName: 'stale' })
  service.ingestRustReport({ scheduleId: taskId, taskName: bot.title, resultText: 'stale' })
  await tick(1000)
  assert.equal(calls.length, 1)
  assert.equal(calls[0].messages[0].content, 'current ' + taskId)
  assert.equal(service.listAllReports().length, 1)
  assert.equal(task().lastStatus, 'completed')
  assert.equal(task().enabled, false)
  assert.equal(task().nextRunAt, null)
  await tick(4000)
  assert.equal(calls.length, 1)
})

test('a manual Bot run forwards its execution context, locks permissions and persists tool failures', async t => {
  let captured
  let abortSignal
  const tool = { definition: { name: 'delegate' }, handler: async () => 'delegated' }
  const { dir, service, task, tick } = fixture(t, {
    skillStore: { getPromptContent: () => 'design skill' },
    resolveTaskOptions: (_task, signal) => {
      abortSignal = signal
      return {
        customTools: [tool], hostConversationId: 'bot:live', computerUseEnabled: true, workspaceRoot: '/workspace',
        targetProjectId: 'project', deniedToolNames: ['admin'], systemPromptSections: ['system'],
        abortSignal: new AbortController().signal, autoApprovePermissions: true, authMode: 'auto', getAuthMode: () => 'auto'
      }
    },
    aiEngine: { async *chatStream (_messages, _notify, options) {
      captured = options
      yield { type: 'tool_start', name: 'delegate' }
      yield { type: 'tool_end', name: 'delegate', error: 'denied' }
      yield { type: 'tool_start', name: 'read' }
      yield { type: 'tool_end', name: 'read' }
      yield done
    } }
  })
  service.retireNodeLoop()
  service.saveTask(job())
  const report = service.runNow(taskId)
  await tick(1)
  assert.equal(captured.abortSignal, abortSignal)
  assert.equal(captured.autoApprovePermissions, false)
  assert.equal(captured.authMode, 'strict')
  assert.equal(captured.getAuthMode, undefined)
  assert.equal(captured.hostConversationId, 'bot:live')
  assert.equal(captured.customTools[0], tool)
  assert.equal(captured.computerUseEnabled, true)
  assert.equal(captured.inheritActiveSkills, false)
  assert.equal(captured.targetProjectId, 'project')
  assert.equal(captured.workspaceRoot, '/workspace')
  assert.deepEqual(captured.activeSkillContents, ['design skill'])
  assert.deepEqual(captured.allowedMcpServerIds, ['desk'])
  assert.deepEqual(captured.deniedToolNames, ['admin'])
  assert.deepEqual(captured.systemPromptSections, ['system'])
  assert.equal(task().lastStatus, 'completed')
  assert.equal(task().nextRunAt, at(1000))
  assert.equal(service.getReport(report.id).resultText, 'verified')
  const progress = new ScheduledTaskStore(dir).getReports()[0].progress
  assert.deepEqual(progress.map(entry => entry.toolFailed), [undefined, true, undefined, undefined])
})

for (const deferred of [true, false]) {
  test('an updated deadline survives ' + (deferred ? 'synchronous' : 'asynchronous') + ' report reconciliation', async t => {
    let saved = false
    const { service, calls, task, tick } = fixture(t, {
      onReportsChanged () {
        if (saved || !service.listAllReports().some(report => report.status === 'completed')) return
        saved = true
        const save = () => service.saveTaskWhenIdle(job(taskId, at(2500)))
        if (deferred) save()
        else queueMicrotask(save)
      }
    })
    service.retireNodeLoop()
    service.saveTask(job())
    await tick(1000)
    assert.equal(task().enabled, true)
    assert.equal(task().lastStatus, 'completed')
    assert.equal(task().nextRunAt, at(2500))
    await tick(1499)
    assert.equal(calls.length, 1)
    await tick(1)
    assert.equal(calls.length, 2)
    assert.equal(task().enabled, false)
  })
}

test('execution and review cannot overlap, and a due review wakes after execution', async t => {
  const release = Promise.withResolvers()
  const started = []
  const { service, tick } = fixture(t, {
    aiEngine: { async *chatStream (messages) {
      started.push(messages[0].content)
      if (started.length === 1) await release.promise
      yield done
    } }
  })
  service.retireNodeLoop()
  service.saveTask(job(taskId, at(100)))
  service.saveTask(job(reviewId, at(200)))
  await tick(100)
  assert.throws(() => service.runNow(reviewId))
  await tick(100)
  assert.equal(started.length, 1)
  assert.equal(service.listAllReports().length, 1)
  release.resolve()
  await drain()
  await tick(1)
  assert.deepEqual(started, ['current ' + taskId, 'current ' + reviewId])
  assert.ok(service.listAllReports().every(report => report.status === 'completed'))
})

test('live progress survives cancellation and reload without sharing mutable history with observers', async t => {
  const release = Promise.withResolvers()
  const snapshots = []
  const { service, dir, tick } = fixture(t, {
    onReportsChanged () {
      const report = service.listAllReports()[0]
      if (report?.progress.length) snapshots.push(report)
    },
    aiEngine: { async *chatStream () {
      yield { type: 'tool_start', name: 'read_workspace_file', callId: 'a', input: [{ key: 'path', value: 'report.txt' }] }
      yield { type: 'tool_end', name: 'read_workspace_file', callId: 'a' }
      await release.promise
      yield done
    } }
  })
  service.retireNodeLoop()
  service.saveTask(job())
  const report = service.runNow(taskId)
  await tick(1)
  assert.deepEqual(snapshots.map(item => item.progress.length), [1, 2])
  snapshots[0].progress[0].tool.input[0].value = 'modified'
  assert.equal(snapshots[1].progress[0].tool.input[0].value, 'report.txt')
  assert.equal(new ScheduledTaskStore(dir).getReports()[0].progress.length, 2)
  service.cancelTask(taskId)
  release.resolve()
  await drain()
  const saved = new ScheduledTaskStore(dir).getReports()[0]
  assert.equal(saved.error, BOT_RUN_CANCELLED)
  assert.equal(saved.progress[0].tool.input[0].value, 'report.txt')
  assert.equal(service.getReport(report.id).error, BOT_RUN_CANCELLED)
  assert.equal(snapshots[1].status, 'running')
})

function journalRows (dir) {
  const db = new DatabaseSync(path.join(dir, 'scheduled-task-progress.sqlite'), { readOnly: true })
  try {
    return db.prepare('SELECT * FROM progress ORDER BY report, position').all()
  } finally {
    db.close()
  }
}

test('100 live updates leave the 200-report JSON checkpoint untouched and survive an interrupted Bot', async t => {
  const release = Promise.withResolvers()
  const { dir, service, tick } = fixture(t, {
    aiEngine: { async *chatStream (_messages, progress) {
      for (let i = 0; i < 100; i++) progress('step', String(i))
      yield { type: 'thinking', content: 'draft' }
      await release.promise
      yield done
    } }
  })
  const file = path.join(dir, 'scheduled-tasks.json')
  // An old snapshot with no journal or epoch, including an existing deadline.
  const reports = Array.from({ length: 199 }, (_, i) => ({
    id: 'old-' + i, taskId, taskTitle: taskId, prompt: 'p', summary: 's', status: 'completed',
    startedAt: at(-1000 - i), resultText: 'x'.repeat(4000),
    progress: Array.from({ length: 20 }, () => ({ stage: 'old', at: at(-500), detail: 'y'.repeat(100) }))
  }))
  fs.writeFileSync(file, JSON.stringify({ tasks: [job()], reports }))
  service.start()
  const live = service.runNow(taskId)
  const checkpoint = fs.readFileSync(file)
  await tick(1)
  assert.deepEqual(fs.readFileSync(file), checkpoint)
  const rows = journalRows(dir)
  assert.equal(rows.length, 102)
  assert.ok(rows.every(row => row.report === live.id))
  const fresh = new ScheduledTaskStore(dir)
  assert.equal(fresh.getReports().length, 200)
  const [report] = fresh.getReports()
  assert.deepEqual(report.progress.slice(0, -1).map(entry => entry.detail), Array.from({ length: 100 }, (_, i) => String(i)))
  assert.equal(report.thinkingText, 'draft')
  assert.equal(fresh.getTasks()[0].nextRunAt, at(1000))
  service.dispose()
  release.resolve()
  await drain()
  const restarted = new ScheduledTaskService({ store: new ScheduledTaskStore(dir), aiEngine: {} })
  t.after(() => restarted.dispose())
  restarted.start()
  assert.equal(restarted.getReport(live.id).error, BOT_RUN_INTERRUPTED)
  assert.equal(restarted.getReport(live.id).thinkingText, 'draft')
  assert.equal(restarted.getReport(live.id).progress.length, 101)
  assert.deepEqual(journalRows(dir), [])
  assert.equal(new ScheduledTaskStore(dir).getReports()[0].progress.length, 101)
})

test('overlapping Rust runs and a Bot reset keep independent progress through import, deletion and completion', async t => {
  const release = Promise.withResolvers()
  const { dir, store, service, tick } = fixture(t, {
    aiEngine: { async *chatStream () {
      yield { type: 'thinking', content: 'discarded draft' }
      yield { type: 'reset' }
      await release.promise
      yield done
    } }
  })
  const run = conversationId => ({ conversationId, scheduleId: 'native' })
  const step = (key, stage) => service.ingestRustProgress({ ...run(key), stage, toolName: 'tool_' + key })
  step('a', 'tool_start')
  step('b', 'tool_start')
  service.saveTask(job())
  const bot = service.runNow(taskId)
  await tick(1)
  step('a', 'tool_end')
  step('b', 'tool_error')
  const reports = new ScheduledTaskStore(dir).getReports()
  assert.equal(reports.length, 3)
  assert.equal(reports.find(report => report.id === bot.id).thinkingText, undefined)
  assert.equal(journalRows(dir).filter(row => row.position === -1).length, 1)
  assert.equal(store.mergeReports([{ ...reports[0], id: 'archive', taskId: 'archive', status: 'completed' }]), 1)
  service.reloadReports()
  assert.equal(service.listAllReports().filter(report => report.status === 'running').length, 3)
  assert.deepEqual(journalRows(dir), [])
  step('b', 'tool_start')
  service.deleteTask(taskId)
  release.resolve()
  await drain()
  assert.equal(new ScheduledTaskStore(dir).getReports().some(report => report.id === bot.id), false)
  service.ingestRustReport({ ...run('a'), taskName: 'task', resultText: 'first' })
  step('b', 'tool_end')
  service.ingestRustReport({ ...run('b'), taskName: 'task', resultText: 'second' })
  const saved = new ScheduledTaskStore(dir).getReports()
  assert.deepEqual(saved.find(row => row.resultText === 'first').progress.map(step => step.toolName), ['tool_a', 'tool_a'])
  assert.deepEqual(saved.find(row => row.resultText === 'second').progress.map(step => step.toolName), Array(4).fill('tool_b'))
  assert.deepEqual(journalRows(dir), [])
})

test('a stale journal cannot change a newer checkpoint, even for the same run and timestamp', t => {
  const { service, store, dir } = fixture(t)
  service.ingestRustProgress({ scheduleId: 'native', stage: 'tool_start', toolName: 'read_file' })
  const [report] = store.getReports()
  store.saveLiveUpdate(report.id, report.updatedAt, 'obsolete')
  const rows = journalRows(dir)
  store.saveReports([{ ...report, thinkingText: 'current' }])
  // Simulate an exit after the atomic JSON rename but before log pruning.
  const db = new DatabaseSync(path.join(dir, 'scheduled-task-progress.sqlite'))
  try {
    const put = db.prepare('INSERT INTO progress (epoch,report,position,updated,data) VALUES (?,?,?,?,?)')
    for (const row of rows) put.run(row.epoch, row.report, row.position, row.updated, row.data)
  } finally {
    db.close()
  }
  const [saved] = new ScheduledTaskStore(dir).getReports()
  assert.equal(saved.thinkingText, 'current')
  assert.equal(saved.progress.length, 1)
})

test('reloading an interrupted Rust run preserves tool progress without replacing a newer catalog result', async t => {
  const { dir, service, tick } = fixture(t)
  service.ingestRustProgress({ scheduleId: 'native', stage: 'tool_start', toolName: 'run_shell_command', target: 'echo private' })
  service.dispose()
  await tick(5000)
  const restarted = new ScheduledTaskService({ store: new ScheduledTaskStore(dir), aiEngine: {} })
  t.after(() => restarted.dispose())
  restarted.start()
  const [report] = restarted.listAllReports()
  assert.equal(report.status, 'failed')
  assert.equal(report.progress[0].toolName, 'run_shell_command')
  assert.doesNotMatch(JSON.stringify(report), /private/)
  restarted.upsertRustTasks([{ ...job('native'), hidden: false, lastRunAt: at(1000), lastStatus: 'completed' }])
  assert.equal(restarted.listTasks()[0].lastStatus, 'completed')
})

test('an unavailable SQLite journal falls back to atomic snapshots without retrying on every change', t => {
  const { dir, service } = fixture(t)
  const warnings = t.mock.method(console, 'warn', () => {})
  fs.mkdirSync(path.join(dir, 'scheduled-task-progress.sqlite'))
  for (const stage of ['tool_start', 'tool_end']) service.ingestRustProgress({ scheduleId: 'native', stage, toolName: 'read_file' })
  const [report] = new ScheduledTaskStore(dir).getReports()
  assert.deepEqual(report.progress.map(entry => entry.kind), ['tool_start', 'tool_end'])
  assert.equal(warnings.mock.calls.filter(call => call.arguments[0].includes('Falling back')).length, 1)
  service.ingestRustReport({ scheduleId: 'native', taskName: 'Native', resultText: 'verified' })
  assert.equal(new ScheduledTaskStore(dir).getReports()[0].resultText, 'verified')
})

test('pause aborts the stream, discards deferred updates and ignores late events, including after restart', async t => {
  const release = Promise.withResolvers()
  let signal
  let count = 0
  const { service, task, tick } = fixture(t, {
    aiEngine: { async *chatStream (_messages, notify, options) {
      count++
      signal = options.abortSignal
      await release.promise
      notify('late progress')
      yield done
    } }
  })
  service.retireNodeLoop()
  service.saveTask(job())
  const report = service.runNow(taskId)
  await tick(1)
  service.saveTaskWhenIdle(job(taskId, at(5000)))
  assert.equal(service.cancelTask(taskId), true)
  assert.equal(signal.aborted, true)
  release.resolve()
  await drain()
  service.start()
  await tick(2_000_000)
  assert.equal(count, 1)
  assert.equal(task().enabled, false)
  assert.equal(task().nextRunAt, null)
  assert.equal(task().retryScheduledAt, null)
  assert.equal(service.getReport(report.id).error, BOT_RUN_CANCELLED)
  assert.deepEqual(service.getReport(report.id).progress, [])
})

test('crash recovery settles stale running reports and leaves missed-deadline planning to the Bot service', async t => {
  const { store, service, task, tick, calls } = fixture(t)
  store.saveTasks([{ ...job(taskId, at(-1000)), lastStatus: 'running', lastReportId: 'stale' }])
  store.saveReports([{
    id: 'stale', taskId, taskTitle: taskId, trigger: 'schedule', status: 'running',
    prompt: 'prompt', startedAt: at(-2000), summary: 'working', attempt: 1, progress: []
  }])
  service.start()
  service.retireNodeLoop()
  await tick(1000)
  assert.equal(calls.length, 0)
  assert.equal(task().lastStatus, 'failed')
  assert.equal(task().nextRunAt, null)
  assert.equal(service.getReport('stale').status, 'failed')
  assert.equal(service.getReport('stale').error, BOT_RUN_INTERRUPTED)
  assert.ok(service.getReport('stale').finishedAt)
})

for (const [scenario, events] of [
  ['error event', [{ type: 'error', error: 'unavailable' }, done]],
  ['empty finish', [{ type: 'done', message: { content: '  ' } }]],
  ['missing finish', [{ type: 'token', content: 'incomplete' }]]
]) {
  test(scenario + ' fails once and leaves retry decisions to the Bot', async t => {
    const { service, task, tick } = fixture(t, {
      aiEngine: { async *chatStream () { yield *events } }
    })
    service.retireNodeLoop()
    service.saveTask(job())
    await tick(1000)
    await tick(600_000)
    assert.equal(task().lastStatus, 'failed')
    assert.equal(task().retryScheduledAt, null)
    assert.equal(service.listAllReports().length, 1)
    assert.equal(service.listAllReports()[0].status, 'failed')
    assert.ok(service.listAllReports()[0].error)
  })
}

test('a deadline more than 24 days away is never truncated to an immediate run', async t => {
  const { service, calls, tick } = fixture(t)
  const far = 90 * 24 * 60 * 60 * 1000
  service.retireNodeLoop()
  service.saveTask(job(taskId, at(far)))
  await tick(10)
  assert.equal(calls.length, 0)
  t.mock.timers.setTime(now + far)
  await tick(60_000)
  assert.equal(calls.length, 1)
})

test('delete during model startup cancels preparation without creating a request or resurrecting the job', async t => {
  const engine = Promise.withResolvers()
  const { service, calls, task, tick } = fixture(t, { resolveAiEngine: () => engine.promise })
  service.retireNodeLoop()
  service.saveTask(job())
  service.runNow(taskId)
  assert.equal(service.deleteTask(taskId), true)
  engine.resolve()
  await tick(2000)
  assert.equal(task(), undefined)
  assert.equal(calls.length, 0)
  assert.deepEqual(service.listAllReports(), [])
})

test('a missing Bot context fails closed without replaying a stale saved prompt', async t => {
  const { service, calls, task, tick } = fixture(t, { resolveTaskPrompt: () => undefined })
  service.retireNodeLoop()
  service.saveTask(job())
  await tick(1000)
  assert.equal(calls.length, 0)
  assert.equal(task().lastStatus, 'failed')
  assert.equal(service.listAllReports()[0].error, 'Bot context unavailable')
})

test('importing history cannot interrupt a running Bot or erase its future deadline', async t => {
  const release = Promise.withResolvers()
  const { service, store, task, tick } = fixture(t, {
    aiEngine: { async *chatStream () {
      await release.promise
      yield done
    } }
  })
  service.retireNodeLoop()
  service.saveTask(job())
  const report = service.runNow(taskId)
  await tick(1)
  store.mergeReports([{ ...report, id: 'old', taskId: 'old', status: 'completed', finishedAt: at(-20), startedAt: at(-30) }])
  service.reloadReports()
  assert.equal(service.getReport(report.id).status, 'running')
  assert.equal(service.getReport('old').status, 'completed')
  release.resolve()
  await drain()
  assert.equal(service.getReport(report.id).status, 'completed')
  assert.equal(task().nextRunAt, at(1000))
})

test('pause during a stuck preparation releases the group and suppresses late startup', async t => {
  const wait = Promise.withResolvers()
  let signal
  const { service, calls, tick } = fixture(t, {
    prepareTask: (_task, runSignal) => {
      if (signal) return
      signal = runSignal
      return wait.promise
    }
  })
  service.retireNodeLoop()
  service.saveTask(job())
  service.saveTask(job(reviewId))
  const report = service.runNow(taskId)
  await tick(1)
  service.cancelTask(taskId)
  await tick(1)
  assert.ok(signal.aborted)
  service.runNow(reviewId)
  await tick(1)
  wait.resolve()
  await tick(1)
  assert.equal(calls.length, 1)
  assert.match(calls[0].messages[0].content, /review/)
  assert.equal(service.getReport(report.id).error, BOT_RUN_CANCELLED)
})

test('a fixed Bot checks the deadline again after slow model preparation without affecting manual runs', async t => {
  let release
  const hold = new Promise(resolve => { release = resolve })
  const { service, dir, calls, tick } = fixture(t, { resolveAiEngine: async () => { await hold } })
  service.saveTask({ ...job(), fixedSchedule: true })
  await tick(1000)
  assert.equal(service.listAllReports()[0].status, 'running')
  await tick(60_001)
  assert.equal(service.listAllReports()[0].missedFixedSlot, true)
  release()
  await tick(0)
  assert.equal(calls.length, 0)
  const [skipped] = new ScheduledTaskStore(dir).getReports()
  assert.equal(skipped.missedFixedSlot, true)
  assert.equal(skipped.retryScheduledAt, null)
  const manual = service.runNow(taskId)
  await tick(0)
  assert.equal(calls.length, 1)
  assert.equal(service.getReport(manual.id).status, 'completed')
})
