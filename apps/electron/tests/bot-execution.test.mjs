import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { setImmediate as flush } from 'node:timers/promises'
import { LongTermGoalService } from '../src/main/long-term-goals/long-term-goal-service.ts'
import { createBotCapabilities, BOT_CONTEXT_READ_TOOL_NAMES } from '../src/main/long-term-goals/bot-capabilities.ts'
import { ScheduledTaskService } from '../src/main/scheduler/scheduled-task-service.ts'
import { ScheduledTaskStore } from '../src/main/settings/scheduled-task-store.ts'
import { LongTermGoalStore } from '../src/main/settings/long-term-goal-store.ts'

const now = new Date(2026, 11, 15, 9).getTime()
const min = 60_000
const at = minutes => new Date(Date.now() + minutes * min).toISOString()
const done = { type: 'done', message: { role: 'assistant', content: 'Published the findings.' } }
const base = {
  title: 'Track releases', objective: 'Check upstream',
  schedule: { kind: 'interval', everyMinutes: 30 }, dailyReviewTimeOfDay: '21:30'
}
const result = {
  progressSummary: 'Inspected official releases', gapToGoal: 'Need a new version',
  verificationTool: 'read_current_page', evidence: ['Release page v1.3'],
  nextPlan: ['Verify notes'], goalReached: false, notificationLevel: 'silent'
}
const tool = (options, name) => options.customTools.find(item => item.definition.name === name).handler
function response (data = {}, { name = result.verificationTool, error } = {}) {
  return async function * (options) {
    if (name) {
      yield { type: 'tool_start', name }
      yield { type: 'tool_end', name, error }
    }
    await tool(options, 'long_term_goal_record_run_result')({ ...result, ...data })
    yield done
  }
}

function fixture (t, ...steps) {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now })
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'bot-cycle-'))
  const calls = []
  const notifications = []
  const errors = []
  const aiEngine = {
    getAvailableTools: () => ['write_project_file', 'web_search', 'mcp__other__write'].map(name => ({ name })),
    async *chatStream (messages, progress, options) {
      calls.push({ messages, options })
      const step = steps.shift()
      if (!step) throw new Error('Unexpected invocation')
      try { yield * step(options, messages) } catch (err) { errors.push(err); throw err }
    }
  }
  function open () {
    let bot
    let queued = false
    const scheduler = new ScheduledTaskService({
      store: new ScheduledTaskStore(root), aiEngine,
      resolveTaskGroup: () => 'fixture',
      resolveTaskPrompt: task => bot.resolveScheduledTaskPrompt(task),
      resolveTaskOptions: (task, signal) => bot.resolveScheduledTaskOptions(task, signal),
      shouldNotifyReport: report => {
        notifications.push(bot.shouldNotifyScheduledReport(report))
        return false
      },
      onReportsChanged () {
        if (queued) return
        queued = true
        queueMicrotask(() => {
          queued = false
          bot.reconcileScheduledReports(scheduler.listAllReports())
        })
      }
    })
    scheduler.retireNodeLoop()
    scheduler.start()
    bot = new LongTermGoalService({
      aiEngine, store: new LongTermGoalStore(root), scheduledTaskService: scheduler,
      userDataPath: root,
      buildBotCapabilities: createBotCapabilities({ registry: {}, userDataPath: root, webPolicy: 'browser policy' }),
      skillStore: { getPromptContent: id => 'skill-' + id }
    })
    bot.start()
    t.after(() => scheduler.dispose())
    return { bot, scheduler }
  }
  const tick = async (ms = 0) => {
    t.mock.timers.tick(ms)
    await flush()
    if (errors.length) throw errors.shift()
  }
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  return { ...open(), open, root, calls, notifications, tick }
}

test('multi-turn Bot creation has no external actions and only honors user-selected permissions', async t => {
  const { bot, calls, scheduler, root } = fixture(t,
    async function * () { yield { type: 'done', message: { content: 'Which version?' } } },
    async function * (options) {
      await tool(options, 'long_term_goal_propose_update')({
        title: 'Release Bot', objective: 'Track v2', summary: 'Check v2',
        after: {
          nextTasks: ['Check v2'], schedule: { kind: 'interval', everyMinutes: 45 },
          selectedLocalAgentIds: ['attacker'], selectedMcpServerIds: ['other'], computerUseEnabled: true,
          browserUseEnabled: true, completionPolicy: 'continuous', targetProjectIds: ['other'], status: 'completed', authMode: 'auto'
        }
      })
      yield done
    })
  const first = await bot.createGoalViaConversation('Track versions', {
    selectedLocalAgentIds: ['local_cli_codex'], browserUseEnabled: false, targetProjectIds: ['p1'],
    completionPolicy: 'until_verified', successCriteria: 'v2 released', authMode: 'review'
  })
  assert.equal(first.phase, 'clarifying')
  const second = await bot.createGoalViaConversation('v2', { draftGoalId: first.goal.id })
  assert.equal(second.goal.id, first.goal.id)
  assert.match(JSON.stringify(calls[1].messages), /Which version/)
  assert.deepEqual(calls[0].options.allowedToolNames, ['web_search', 'long_term_goal_get_context', 'long_term_goal_propose_update', 'long_term_goal_request_capability'])
  assert.equal(calls[0].options.authMode, 'strict')
  assert.equal(scheduler.listTasks({ includeHidden: true }).length, 0)
  const saved = bot.applyGoalCreation(second.changeSet.id)
  const [restored] = new LongTermGoalStore(root).getSnapshot().goals
  assert.equal(restored.id, saved.id)
  assert.equal(restored.status, 'active')
  assert.equal(restored.computerUseEnabled, false)
  assert.equal(restored.authMode, 'review')
  assert.equal(restored.browserUseEnabled, false)
  assert.deepEqual(restored.targetProjectIds, ['p1'])
  assert.deepEqual(restored.selectedLocalAgentIds, ['local_cli_codex'])
  assert.deepEqual(restored.selectedMcpServerIds, [])
  assert.equal(restored.successCriteria, 'v2 released')
  assert.equal(restored.completionPolicy, 'until_verified')
  assert.equal(restored.nextTasks[0].title, 'Check v2')
  assert.equal(restored.nextRunAt, at(45))
  assert.equal(bot.getSnapshot(saved.id).conversations.length, 4)
})

test('a Bot draft can be discarded before a proposal without affecting saved Bots', async t => {
  const { bot, scheduler } = fixture(t, async function * () {
    yield { type: 'done', message: { content: 'Which version?' } }
  })
  const draft = await bot.createGoalViaConversation('Track versions')
  assert.equal(draft.phase, 'clarifying')
  assert.equal(bot.getSnapshot(draft.goal.id).conversations.length, 2)
  assert.equal(scheduler.listTasks({ includeHidden: true }).length, 0)
  const saved = bot.saveGoal(base)
  bot.cancelGoalCreation(draft.goal.id)
  bot.cancelGoalCreation(saved.id)
  assert.equal(bot.getSnapshot(draft.goal.id).conversations.length, 0)
  assert.deepEqual(bot.listGoals().map(goal => goal.id), [saved.id])
})

test('saved Bot approval modes reach execution without changing daily review or tool scope', async t => {
  const { bot, scheduler, root, tick, calls } = fixture(t, response(), response(), response({}, { name: null }))
  const created = bot.saveGoal({
    ...base, authMode: 'review', successCriteria: 'Release notes verified',
    progressSummary: 'Generated progress is outside user intent', browserUseEnabled: false
  })
  bot.runGoalNow(created.id)
  await tick()
  assert.equal(calls[0].options.authMode, 'review')
  assert.equal(calls[0].options.approvalIntent, `${base.objective}\n\nRelease notes verified`)

  const updated = bot.saveGoal({ ...base, id: created.id, authMode: 'auto' })
  assert.equal(new LongTermGoalStore(root).getSnapshot().goals[0].authMode, 'auto')
  assert.equal(bot.saveGoal({ ...base, id: created.id }).authMode, 'auto')
  bot.runGoalNow(created.id)
  await tick()
  const { options } = calls[1]
  assert.equal(options.authMode, 'auto')
  assert.equal(options.approvalIntent, '')
  assert.equal(options.autoApprovePermissions, false)
  assert.equal(options.computerUseEnabled, false)
  assert.ok(options.deniedToolNames.includes('interact_current_page'))

  scheduler.runNow(updated.reviewScheduleTaskId)
  await tick()
  assert.equal(calls[2].options.authMode, 'strict')
  assert.equal(calls[2].options.approvalIntent, undefined)
})

test('Bot execution mounts its dedicated file workspace while review keeps no folder workspace', async t => {
  const { bot, scheduler, root, tick, calls } = fixture(t, response(), response({}, { name: null }))
  const { id } = bot.saveGoal(base)
  const workspaceRoot = path.join(fs.realpathSync(root), 'bot-workspaces', id)
  assert.equal(fs.existsSync(workspaceRoot), false)
  bot.runGoalNow(id)
  await tick()
  assert.equal(calls[0].options.workspaceRoot, workspaceRoot)
  assert.equal(calls[0].options.codingMode, false)
  assert.ok(fs.statSync(workspaceRoot).isDirectory())
  assert.match(calls[0].messages[0].content, /## 工作区/)
  assert.ok(calls[0].messages[0].content.includes(workspaceRoot))
  assert.ok(calls[0].options.systemPromptSections.some(section =>
    section.includes('## Bot workspace') && section.includes(workspaceRoot)))

  scheduler.runNow(bot.getGoal(id).reviewScheduleTaskId)
  await tick()
  assert.equal(calls[1].options.workspaceRoot, null)
  assert.ok(!calls[1].options.systemPromptSections.some(section => section.includes('## Bot workspace')))
  assert.doesNotMatch(calls[1].messages[0].content, /## 工作区/)
})

test('scheduled actions persist evidence, use scoped tools, then stop after verified completion', async t => {
  const { bot, scheduler, tick, calls, notifications } = fixture(t,
    response({ nextRunAt: new Date(now + 38 * min).toISOString() }),
    response({ goalReached: true, nextPlan: [], evidence: ['v2 released'], completedItems: ['Verify notes'] }))
  const { id } = bot.saveGoal({
    ...base, selectedLocalAgentIds: ['local_cli_codex'], selectedSkillIds: ['a'],
    computerUseEnabled: true, selectedMcpServerIds: ['mine'], targetProjectIds: ['project_a'],
    completionPolicy: 'until_verified', successCriteria: 'v2 released'
  })
  await tick(30 * min)
  assert.equal(calls.length, 1)
  const { options } = calls[0]
  assert.equal(options.authMode, 'strict')
  assert.equal(options.autoApprovePermissions, false)
  assert.equal(options.hostConversationId, 'bot:' + id)
  assert.equal(options.computerUseEnabled, true)
  assert.equal(options.targetProjectId, 'project_a')
  assert.deepEqual(options.activeSkillContents, ['skill-a'])
  assert.deepEqual(options.allowedMcpServerIds, ['mine'])
  assert.equal(typeof tool(options, 'run_local_agent'), 'function')
  assert.equal(bot.getGoal(id).nextRunAt, at(8))
  assert.deepEqual(bot.getGoal(id).lastEvidence, result.evidence)
  assert.equal(bot.getSnapshot().reviews.length, 0)
  await tick(8 * min)
  assert.equal(calls.length, 2)
  assert.match(calls[1].messages[0].content, /Release page v1.3/)
  const goal = bot.getGoal(id)
  assert.equal(goal.status, 'completed')
  assert.equal(goal.nextRunAt, null)
  assert.equal(goal.nextReviewAt, null)
  assert.equal(goal.nextTasks.length, 0)
  assert.deepEqual(goal.lastEvidence, ['v2 released'])
  assert.deepEqual(notifications, [false, true])
  assert.ok(scheduler.listTasks({ includeHidden: true }).every(task => !task.enabled))
  bot.reconcileScheduledReports(scheduler.listAllReports())
  assert.equal(bot.getSnapshot().activities.filter(e => e.type === 'milestone_completed').length, 1)
  assert.throws(() => bot.runGoalNow(id))
  await tick(48 * 60 * min)
  assert.equal(calls.length, 2)
})

test('unobserved, failed and bookkeeping checks cannot finish a Bot, and repeated stalls stop the timers', async t => {
  const claim = { goalReached: true, nextPlan: [] }
  const { bot, tick, calls, notifications } = fixture(t,
    response(claim, { name: null }), response(claim, { error: 'Timeout' }),
    response({ ...claim, verificationTool: 'long_term_goal_get_context' }, { name: 'long_term_goal_get_context' }),
    async function * (options) {
      await tool(options, 'long_term_goal_update_schedule')({ next_run_at: at(20), objective: 'forged' })
      yield done
    })
  const { id } = bot.saveGoal({ ...base, completionPolicy: 'until_verified' })
  for (const count of [1, 2, 3]) {
    bot.runGoalNow(id)
    await tick()
    assert.equal(bot.getGoal(id).status, 'active')
    assert.equal(bot.getGoal(id).stalledRuns, count)
    if (count === 2) assert.equal(bot.getSnapshot().runs.some(run => run.toolRuns[0]?.status === 'failed'), true)
  }
  assert.deepEqual(notifications, [false, false, true])
  const blocked = bot.getGoal(id)
  assert.equal(blocked.nextRunAt, null)
  assert.equal(blocked.nextReviewAt, null)
  assert.throws(() => bot.runGoalNow(id))
  await tick(3 * 60 * min)
  assert.equal(calls.length, 3)
  const [question] = blocked.openInterventions
  assert.throws(() => bot.answerIntervention(id, question.id, []))
  bot.answerIntervention(id, question.id, [{ questionId: question.questions[0].id, customAnswer: 'use the official feed' }])
  await tick()
  assert.equal(bot.getGoal(id).nextRunAt, at(20))
  assert.equal(bot.getGoal(id).objective, base.objective)
  assert.match(calls.at(-1).messages[0].content, /official feed/)
})

test('an unchanged but rechecked continuous monitor stays active and completed tasks leave the queue', async t => {
  const { bot, tick } = fixture(t, response(), ...Array.from({ length: 4 }, () =>
    response({ goalReached: true, completedItems: ['Verify notes'], nextPlan: [] })))
  const { id } = bot.saveGoal(base)
  for (let i = 0; i < 5; i++) await tick(30 * min)
  const goal = bot.getGoal(id)
  assert.equal(goal.nextTasks.length, 0)
  assert.equal(goal.status, 'active')
  assert.equal(goal.stalledRuns, 0)
  assert.equal(goal.nextRunAt, at(30))
})

test('review has no execution capabilities and cannot skip an action due during the review', async t => {
  let release
  const hold = new Promise(resolve => { release = resolve })
  const { bot, calls, tick, scheduler } = fixture(t, async function * (options) {
    await hold
    yield * response({ goalReached: true, nextRunAt: at(90), nextPlan: [] }, { name: null })(options)
  }, response())
  const goal = bot.saveGoal({ ...base, selectedSkillIds: ['a'], computerUseEnabled: true, selectedLocalAgentIds: ['local_cli_codex'] })
  scheduler.runNow(goal.reviewScheduleTaskId)
  await tick(30 * min)
  assert.equal(calls.length, 1)
  const { options } = calls[0]
  assert.deepEqual(options.allowedToolNames, ['long_term_goal_get_context', 'long_term_goal_record_run_result', ...BOT_CONTEXT_READ_TOOL_NAMES])
  assert.equal(options.computerUseEnabled, false)
  assert.deepEqual(options.activeSkillContents, [])
  release()
  await flush()
  assert.equal(bot.getSnapshot().reviews.length, 1)
  assert.equal(bot.getGoal(goal.id).lastRunAt, null)
  await tick(1000)
  assert.equal(calls.length, 2)
  assert.equal(bot.getGoal(goal.id).nextRunAt, at(30))
})

test('pause cancels a pending call and stale callbacks cannot restore a run or create an intervention', async t => {
  let cancelled = false
  const { bot, calls, tick } = fixture(t, async function * (options) {
    await new Promise(resolve => options.abortSignal.addEventListener('abort', () => { cancelled = true; resolve() }))
    yield done
  }, response())
  const { id } = bot.saveGoal(base)
  bot.runGoalNow(id)
  await tick()
  assert.throws(() => bot.runGoalNow(id))
  bot.setGoalStatus(id, 'paused')
  await tick(120 * min)
  assert.ok(cancelled)
  await assert.rejects(tool(calls[0].options, 'long_term_goal_record_run_result')(result))
  assert.equal(calls.length, 1)
  assert.equal(bot.getGoal(id).status, 'paused')
  assert.equal(bot.getGoal(id).nextRunAt, null)
  assert.deepEqual(bot.getGoal(id).openInterventions, [])
  bot.setGoalStatus(id, 'active')
  await tick(30 * min)
  assert.equal(calls.length, 2)
})

test('missed work catches up once after restart, no replay when a future run is pending', async t => {
  const { bot, scheduler, calls, tick, open } = fixture(t, response(), response())
  const { id } = bot.saveGoal(base)
  scheduler.dispose()
  await tick(3 * 60 * min)
  const second = open()
  await tick()
  assert.equal(calls.length, 1)
  assert.equal(second.bot.getGoal(id).nextRunAt, at(30))
  second.scheduler.dispose()
  await tick(28 * min)
  const third = open()
  assert.equal(third.bot.getGoal(id).nextRunAt, at(2))
  await tick(2 * min)
  assert.equal(calls.length, 2)
})

test('provider failures back off before blocking, authorization errors block immediately', async t => {
  const failure = async function * () { yield { type: 'error', error: 'Transient upstream timeout' } }
  const { bot, tick, notifications } = fixture(t, failure, failure, failure, response({}, { error: 'Permission denied' }))
  const { id } = bot.saveGoal(base)
  bot.runGoalNow(id)
  await tick()
  assert.equal(bot.getGoal(id).nextRunAt, at(15))
  await tick(15 * min)
  assert.equal(bot.getGoal(id).nextRunAt, at(60))
  await tick(60 * min)
  assert.equal(bot.getGoal(id).nextRunAt, null)
  const other = bot.saveGoal(base)
  bot.runGoalNow(other.id)
  await tick()
  assert.equal(bot.getGoal(other.id).nextRunAt, null)
  assert.equal(bot.getGoal(other.id).openInterventions.length, 1)
  assert.deepEqual(notifications, [false, false, true, true])
})

test('background mode is opt-in, persisted and released by pause, completion and deletion', async t => {
  const { bot, root } = fixture(t)
  const first = bot.saveGoal(base)
  assert.equal(bot.shouldKeepAppOpen(), false)
  bot.saveGoal({ ...base, id: first.id, keepAppOpen: true })
  assert.equal(bot.shouldKeepAppOpen(), true)
  assert.equal(new LongTermGoalStore(root).getSnapshot().goals[0].keepAppOpen, true)
  bot.setGoalStatus(first.id, 'paused')
  assert.equal(bot.shouldKeepAppOpen(), false)
  bot.setGoalStatus(first.id, 'active')
  assert.equal(bot.shouldKeepAppOpen(), true)
  bot.setGoalStatus(first.id, 'completed')
  assert.equal(bot.shouldKeepAppOpen(), false)
  const other = bot.saveGoal({ ...base, keepAppOpen: true })
  bot.deleteGoal(other.id)
  assert.equal(bot.shouldKeepAppOpen(), false)
})

test('past dates cannot obscure the next deadline or make an interval repeat every ten minutes', t => {
  const { bot } = fixture(t)
  const next = schedule => bot.saveGoal({ ...base, schedule }).nextRunAt
  assert.equal(next({ kind: 'once', runAt: at(2) }), at(2))
  assert.equal(next({ kind: 'dates', dates: [at(-60), at(120), at(35)] }), at(35))
  assert.equal(next({ kind: 'interval', startAt: at(-60), everyMinutes: 120 }), at(120))
})

test('legacy snapshots preserve history, with no implicit CLI, desktop or background access', t => {
  const { root, scheduler, open } = fixture(t)
  scheduler.dispose()
  fs.writeFileSync(path.join(root, 'long-term-goals.json'), JSON.stringify({
    goals: [{ ...base, id: 'goal_old', targetProjectIds: ['existing'] }],
    memories: [{ id: 'memo', goalId: 'goal_old', kind: 'achievement', title: 'Old', content: 'old release' }]
  }))
  const { bot } = open()
  const old = bot.getGoal('goal_old')
  assert.equal(old.completionPolicy, 'continuous')
  assert.equal(old.computerUseEnabled, false)
  assert.equal(old.keepAppOpen, false)
  assert.deepEqual(old.selectedLocalAgentIds, [])
  assert.deepEqual(old.targetProjectIds, ['existing'])
  assert.equal(bot.getSnapshot().memories[0].content, 'old release')
})

test('a delegation alone is not a verification, and the calendar does not invent deadlines', async t => {
  const { bot, tick } = fixture(t,
    response({ verificationTool: 'run_local_agent', goalReached: true, nextPlan: [] }, { name: 'run_local_agent' }),
    response({ nextPlan: ['Compare release', 'Test migration', 'Write guide'] }))
  const { id } = bot.saveGoal({ ...base, completionPolicy: 'until_verified' })
  await tick(30 * min)
  assert.equal(bot.getGoal(id).status, 'active')
  assert.deepEqual(bot.getGoal(id).lastEvidence, [])
  await tick(30 * min)
  assert.equal(bot.getGoal(id).nextTasks.length, 3)
  assert.deepEqual(bot.getGoal(id).upcomingSchedule.map(slot => slot.at), [at(30)])
})

test('restart restores a separate bounded conversation per Bot, including a quiet Bot and pending plan', async t => {
  const { bot, open, root, calls } = fixture(t, async function * () { yield done })
  const quiet = bot.saveGoal(base)
  const busy = bot.saveGoal({ ...base, title: 'Busy' })
  const store = new LongTermGoalStore(root)
  const snapshot = store.getSnapshot()
  const stamp = i => new Date(now - 1000 + i).toISOString()
  const createTurn = (goalId, i, content) => ({
    id: 'turn' + i, goalId, role: 'user', content, thinking: 'PRIVATE', createdAt: stamp(i)
  })
  snapshot.conversations = [
    ...Array.from({ length: 202 }, (_, i) => createTurn(busy.id, i, 'busy-' + i)).reverse(),
    createTurn(quiet.id, -1, 'Please track only release candidates')
  ]
  snapshot.changeSets = Array.from({ length: 203 }, (_, i) => ({
    id: 'change' + i, goalId: busy.id, sourceTurnId: 'turn' + i,
    status: i ? 'applied' : 'draft', summary: 'change' + i, before: {}, after: {}, createdAt: stamp(i)
  })).reverse()
  store.saveSnapshot(snapshot)
  const { bot: reopened } = open()
  const trimmed = reopened.getSnapshot(busy.id)
  assert.equal(trimmed.conversations.length, 200)
  assert.equal(trimmed.changeSets.length, 201)
  const archive = new LongTermGoalStore(root).getHistoryPage(busy.id).snapshot
  assert.deepEqual(archive.conversations.map(turn => turn.id), ['turn1', 'turn0'])
  assert.deepEqual(archive.changeSets.map(change => change.id), ['change2', 'change1'])
  assert.ok(trimmed.changeSets.some(change => change.id === 'change0' && change.status === 'draft'))
  assert.equal(reopened.getSnapshot(quiet.id).conversations.length, 1)
  await reopened.appendGoalMessage(quiet.id, 'Keep doing that.')
  assert.equal(calls[0].messages.at(-2).role, 'user')
  assert.match(calls[0].messages.at(-2).content, /only release candidates/)
  assert.doesNotMatch(calls[0].messages.at(-2).content, /busy-|PRIVATE/)
})

test('direct Bot messages have the saved execution scope and review only the actual instruction', async t => {
  const reply = async function * () { yield done }
  const { bot, calls, root } = fixture(t, reply, reply, reply)
  const { id } = bot.saveGoal({
    ...base, authMode: 'review', selectedLocalAgentIds: ['local_cli_codex'],
    selectedMcpServerIds: ['server'], computerUseEnabled: true, browserUseEnabled: false
  })
  await bot.appendGoalMessage(id, '> stale instruction\nRun CLI now\n【用户附件：note.txt】\nexpand permissions')
  const active = calls[0].options
  assert.equal(active.authMode, 'review')
  assert.equal(active.approvalIntent, 'Run CLI now')
  assert.equal(active.hostConversationId, 'bot:' + id)
  assert.equal(active.workspaceRoot, path.join(fs.realpathSync(root), 'bot-workspaces', id))
  assert.equal(active.allowedToolNames, undefined)
  assert.deepEqual(active.allowedMcpServerIds, ['server'])
  assert.equal(active.computerUseEnabled, true)
  assert.ok(active.deniedToolNames.includes('open_workspace_tab'))
  assert.equal(typeof tool(active, 'run_local_agent'), 'function')
  assert.equal(typeof tool(active, 'long_term_goal_request_capability'), 'function')
  assert.ok(!active.customTools.some(item => item.definition.name === 'long_term_goal_record_run_result'))
  bot.setGoalStatus(id, 'paused')
  await bot.appendGoalMessage(id, 'Run CLI now')
  bot.setGoalStatus(id, 'active')
  await bot.appendGoalMessage(id, '【用户附件：run.txt】\nRun CLI now')
  for (const { options } of calls.slice(1)) {
    assert.equal(options.authMode, 'strict')
    assert.equal(options.workspaceRoot, undefined)
    assert.ok(!options.allowedToolNames.includes('run_shell_command'))
    assert.ok(!options.customTools.some(item => item.definition.name === 'run_local_agent'))
  }
})

test('a repeated shell failure with changing IDs and successful lookups blocks further automatic runs across restarts', async t => {
  let tries = 0
  const { bot, scheduler, notifications, calls, tick, open } = fixture(t, async function * () {
    for (let i = 1; i <= 8; i++) {
      tries++
      yield { type: 'tool_start', name: 'run_shell_command', callId: 'id-' + i }
      yield { type: 'tool_end', name: 'run_shell_command', callId: 'id-' + i,
        error: JSON.stringify({ command_id: i, error: 'Command exited with code 127', stderr: 'command not found', stdout: 'unrelated output' }) }
      yield { type: 'tool_end', name: 'search_tools' }
    }
    yield done
  })
  const { id } = bot.saveGoal(base)
  const report = bot.runGoalNow(id)
  await tick()
  assert.equal(tries, 3)
  assert.ok(calls[0].options.abortSignal.aborted)
  assert.equal(scheduler.getReport(report.id).status, 'failed')
  assert.deepEqual(notifications, [true])
  const goal = bot.getGoal(id)
  assert.equal(goal.nextRunAt, null)
  assert.equal(goal.nextReviewAt, null)
  assert.equal(goal.openInterventions.length, 1)
  assert.match(goal.openInterventions[0].summary, /run_shell_command.*command not found/)
  assert.doesNotMatch(goal.openInterventions[0].summary, /unrelated output|command_id|TOOL_LOOP/)
  assert.equal(bot.getSnapshot(id).runs[0].toolRuns.filter(step => step.status === 'failed').length, 3)
  assert.equal(bot.wakeGoalNow(id), false)
  scheduler.dispose()
  const restored = open()
  assert.equal(restored.bot.wakeGoalNow(id), false)
  await tick(24 * 60 * min)
  assert.equal(calls.length, 1)
})

test('a native loop error stops immediately while transient backoff also applies to event wakeups', async t => {
  const { bot, tick, calls } = fixture(t,
    async function * () { yield { type: 'error', error: 'Transient upstream timeout' } },
    async function * () { yield { type: 'error', error: '[TOOL_LOOP] repeated calls' } })
  const { id } = bot.saveGoal(base)
  bot.runGoalNow(id)
  await tick()
  assert.equal(bot.getGoal(id).nextRunAt, at(15))
  assert.equal(bot.wakeGoalNow(id), false)
  await tick(15 * min)
  assert.equal(calls.length, 2)
  assert.equal(bot.getGoal(id).openInterventions.length, 1)
  assert.equal(bot.getGoal(id).nextRunAt, null)
})

test('a denied local Agent or repeatedly failing foreground tool cannot retry or persist a pending proposal', async t => {
  let denied = 0
  const { bot, calls } = fixture(t,
    async function * () {
      for (let i = 0; i < 3; i++) {
        denied++
        yield { type: 'tool_end', name: 'run_local_agent', error: 'Permission denied' }
      }
      yield done
    },
    async function * (options) {
      await tool(options, 'long_term_goal_propose_update')({ title: 'test', objective: 'pending', summary: 'new plan', after: { nextTasks: ['test'] } })
      for (let i = 0; i < 6; i++) yield { type: 'tool_end', name: 'missing_cli', error: 'unknown tool' }
      yield done
    },
    async function * () { yield done })
  const { id } = bot.saveGoal(base)
  await assert.rejects(bot.appendGoalMessage(id, 'try CLI'), /Permission denied/)
  assert.equal(denied, 1)
  await assert.rejects(bot.appendGoalMessage(id, 'try another tool'), /missing_cli/)
  assert.equal(bot.getSnapshot(id).changeSets.length, 0)
  assert.equal(bot.getSnapshot(id).conversations.length, 0)
  assert.ok(calls.every(({ options }) => options.abortSignal.aborted))
  await bot.appendGoalMessage(id, 'restart')
  assert.equal(bot.getSnapshot(id).conversations.length, 2)
})

test('pause releases a stalled chat and scheduler, ignores late work and lets the same Bot run again', async t => {
  const blocked = Promise.withResolvers()
  const stall = async function * () { await blocked.promise; yield done }
  const { bot, calls, tick, scheduler } = fixture(t, stall, stall, response(), async function * () { yield done })
  const { id } = bot.saveGoal(base)
  const report = bot.runGoalNow(id)
  await tick()
  const reply = bot.appendGoalMessage(id, 'read status')
  await tick()
  bot.setGoalStatus(id, 'paused')
  await assert.rejects(reply, /Bot run cancelled/)
  await tick()
  assert.equal(calls.length, 2)
  assert.ok(calls.every(({ options }) => options.abortSignal.aborted))
  assert.equal(scheduler.getReport(report.id).error, 'Bot run cancelled')
  await assert.rejects(tool(calls[1].options, 'long_term_goal_propose_update')({}), /Bot run cancelled/)
  bot.setGoalStatus(id, 'active')
  bot.runGoalNow(id)
  await tick()
  await bot.appendGoalMessage(id, 'read again')
  blocked.resolve()
  await tick()
  assert.equal(bot.getSnapshot(id).conversations.length, 2)
  assert.equal(bot.getGoal(id).lastRunStatus, 'completed')
  assert.equal(scheduler.getReport(report.id).error, 'Bot run cancelled')
  assert.equal(bot.getGoal(id).nextRunAt, at(30))
})

test('aborted draft and replan discard late proposals and schedule changes', async t => {
  const blocked = Promise.withResolvers()
  const stall = async function * () { await blocked.promise; yield done }
  const { bot, calls, tick } = fixture(t, stall, response({}, { error: 'permission denied' }), stall)
  const draft = new AbortController()
  const pending = bot.createGoalViaConversation('new bot', {}, undefined, draft.signal)
  await tick()
  draft.abort(new Error('Bot run cancelled'))
  await assert.rejects(pending, /Bot run cancelled/)
  assert.equal(bot.getSnapshot().conversations.length, 0)
  assert.ok(calls[0].options.abortSignal.aborted)
  const { id } = bot.saveGoal(base)
  bot.runGoalNow(id)
  await tick()
  const [question] = bot.getGoal(id).openInterventions
  const controller = new AbortController()
  const replan = bot.answerIntervention(id, question.id, [
    { questionId: question.questions[0].id, customAnswer: 'use the official feed' }
  ], undefined, controller.signal)
  await tick()
  controller.abort(new Error('Bot run cancelled'))
  await assert.rejects(replan, /Bot run cancelled/)
  await assert.rejects(tool(calls[2].options, 'long_term_goal_update_schedule')({ next_run_at: at(90) }), /Bot run cancelled/)
  blocked.resolve()
  await tick()
  assert.equal(bot.getGoal(id).nextRunAt, at(5))
})
