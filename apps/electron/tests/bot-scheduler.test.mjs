import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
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
