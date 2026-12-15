import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { setImmediate as flush } from 'node:timers/promises'
import { LongTermGoalService } from '../src/main/long-term-goals/long-term-goal-service.ts'
import { ScheduledTaskService } from '../src/main/scheduler/scheduled-task-service.ts'
import { LongTermGoalStore } from '../src/main/settings/long-term-goal-store.ts'
import { ScheduledTaskStore } from '../src/main/settings/scheduled-task-store.ts'

const goalInput = {
  title: '产品追踪', objective: '持续跟踪上游发布', successCriteria: '已核实稳定版本',
  schedule: { kind: 'interval', everyMinutes: 30 }
}
const decision = { kind: 'decision', title: '数据来源', content: '仅核查正式发布渠道 🧭', importance: 1 }
const bytes = value => Buffer.byteLength(value, 'utf8')

// Exercise the same result tool, scheduler journal, reconciliation and stores as
// a real Bot. Only the model stream is synthetic. No network or CLI is involved.
function fixture (t) {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: new Date(2026, 11, 15, 9).getTime() })
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'bot-memory-'))
  let scheduler, bot, result
  const prompts = []
  const aiEngine = {
    getAvailableTools: () => [{ name: 'read_current_page' }],
    async *chatStream (messages, _progress, options) {
      const propose = options.customTools.find(item => item.definition.name === 'long_term_goal_propose_update')
      if (propose) {
        const objective = '核对测试版发布'
        await propose.handler({
          title: goalInput.title, objective, summary: '切换为测试版',
          after: { objective, nextTasks: ['检查测试版本清单'] }
        })
        yield { type: 'done', message: { role: 'assistant', content: '请确认新目标。' } }
        return
      }
      prompts.push(messages[0].content)
      const name = 'read_current_page'
      yield { type: 'tool_start', name }
      yield { type: 'tool_end', name }
      const record = options.customTools.find(item => item.definition.name === 'long_term_goal_record_run_result')
      await record.handler({
        progressSummary: '已核实版本', gapToGoal: '持续跟踪', nextPlan: ['核实下一版'],
        evidence: ['release-' + prompts.length], verificationTool: name, ...result
      })
      yield { type: 'done', message: { role: 'assistant', content: '已检查。' } }
    }
  }
  function open () {
    scheduler?.dispose()
    let queued = false
    scheduler = new ScheduledTaskService({
      store: new ScheduledTaskStore(root), aiEngine,
      resolveTaskPrompt: task => bot.resolveScheduledTaskPrompt(task),
      resolveTaskOptions: (task, signal) => bot.resolveScheduledTaskOptions(task, signal),
      shouldNotifyReport: () => false,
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
      buildBotCapabilities: () => ({})
    })
    bot.start()
    return bot
  }
  t.after(() => {
    scheduler?.dispose()
    fs.rmSync(root, { recursive: true, force: true })
  })
  async function run (id, memoryUpdates, extra = {}) {
    result = { memoryUpdates, ...extra }
    const prior = prompts.length
    const summary = bot.getGoal(id).memorySummary
    t.mock.timers.tick(1000)
    const report = bot.runGoalNow(id)
    await flush()
    const run = bot.getSnapshot(id).runs.find(item => item.scheduledReportId === report.id)
    assert.equal(run?.status, 'completed', run?.error)
    assert.equal(prompts.length, prior + 1, 'automatic pruning must not require another model call')
    if (summary) assert.equal(prompts.at(-1).split(summary).length, 2, 'the selected memory context is injected once')
    return prompts.at(-1)
  }
  return { bot: open(), root, open, run }
}

function promptsFor (bot, id) {
  const goal = bot.getGoal(id)
  return [goal.scheduleTaskId, goal.reviewScheduleTaskId].map(taskId => bot.resolveScheduledTaskPrompt({ id: taskId }))
}

function checkBudget (bot, id) {
  const { goals: [goal], memories, memoryStats } = bot.getSnapshot(id)
  const stats = memoryStats?.[id]
  assert.ok(stats, 'the service must expose live memory stats for this Bot')
  assert.deepEqual(Object.keys(memoryStats), [id])
  assert.ok(memories.every(item => item.goalId === id))
  assert.equal(stats.entryCount, memories.length)
  assert.ok(stats.entryLimit > 0 && stats.entryCount <= stats.entryLimit)
  assert.equal(stats.storedBytes, bytes(JSON.stringify(memories)))
  assert.ok(stats.storedBytes <= stats.storageLimitBytes)
  const summary = goal.memorySummary || ''
  assert.equal(stats.contextBytes, bytes(summary))
  assert.ok(stats.contextBytes <= stats.contextLimitBytes)
  assert.equal(new Set(stats.selectedIds).size, stats.selectedIds.length)
  assert.ok(stats.selectedIds.every(selected => memories.some(item => item.id === selected)))
  assert.ok(!memories.some(item => item.kind === 'execution_brief' || item.title === '自动压缩的长期记忆摘要'))
  for (const text of [summary, ...memories.flatMap(item => [item.title, item.content])]) {
    assert.ok(text.isWellFormed(), 'UTF-8 truncation split a surrogate pair')
    assert.ok(!text.includes('\uFFFD'), 'UTF-8 truncation replaced an incomplete character')
  }
  if (summary) {
    for (const prompt of promptsFor(bot, id)) assert.equal(prompt.split(summary).length, 2)
  }
  return { stats, memories, summary }
}

test('151 reports prune by Bot, retain decisions and inject only the selected UTF-8 context', async t => {
  const { bot, run, root } = fixture(t)
  const a = bot.saveGoal(goalInput).id
  const b = bot.saveGoal({ ...goalInput, title: '另一项工作' }).id
  await run(b, [{ ...decision, content: 'B_PRIVATE_CHANNEL' }])
  const before = checkBudget(bot, b)
  const { stats } = checkBudget(bot, a)
  const rounds = 151
  const batch = Math.ceil((stats.entryLimit + 1) / rounds)
  for (let round = 0; round < rounds; round++) {
    const updates = Array.from({ length: batch }, (_, index) => ({
      kind: round % 3 ? 'artifact' : 'progress_summary', title: '观测 ' + round + '-' + index, importance: 0.4,
      content: '⟦' + round + '-' + index + '⟧ ' + '正式版📦'.repeat(110)
    }))
    const prompt = await run(a, [decision, ...updates])
    assert.doesNotMatch(prompt, /B_PRIVATE_CHANNEL/)
    const { memories, summary, stats } = checkBudget(bot, a)
    const kept = memories.filter(item => item.content === decision.content)
    assert.equal(kept.length, 1)
    assert.ok(stats.selectedIds.includes(kept[0].id))
    assert.ok(summary.includes(decision.content))
    const markers = text => text.match(/⟦\d+-\d+⟧/g) || []
    const selected = memories.filter(item => stats.selectedIds.includes(item.id)).map(item => item.content)
    assert.deepEqual(markers(summary).sort(), markers(selected.join('\n')).sort())
    for (const text of promptsFor(bot, a)) {
      assert.deepEqual(markers(text), markers(summary), 'old activities and briefs must not bypass the injection limit')
    }
  }
  const after = checkBudget(bot, a)
  assert.ok(after.stats.selectedIds.length < after.stats.entryCount)
  const { customTools } = bot.resolveScheduledTaskOptions({ id: bot.getGoal(a).scheduleTaskId })
  const lookup = customTools.find(item => item.definition.name === 'long_term_goal_get_context').handler
  const omitted = after.memories.find(item => !after.stats.selectedIds.includes(item.id))
  const result = await lookup({ memory_query: omitted.title.split(' ').at(-1) })
  assert.ok(result.memoryMatches.some(line => line.includes(omitted.title)))
  assert.deepEqual((await lookup({ memory_query: decision.title })).memoryMatches, [], 'skip already injected facts')
  assert.deepEqual((await lookup({ memory_query: 'B_PRIVATE_CHANNEL' })).memoryMatches, [], 'do not search another Bot')
  assert.deepEqual(checkBudget(bot, b), before)
  const persisted = new LongTermGoalStore(root).getSnapshot()
  assert.deepEqual(persisted.memories.filter(item => item.goalId === a), after.memories)
  assert.deepEqual(Object.keys(bot.getSnapshot().memoryStats).sort(), [a, b].sort())
})

test('a Bot waking after a long sleep expires transient plans before the next prompt', async t => {
  const { bot, run } = fixture(t)
  const goal = bot.saveGoal(goalInput)
  await run(goal.id, [decision, { kind: 'plan', title: '本轮安排', content: 'THIS_WEEK_ONLY' }])
  assert.match(checkBudget(bot, goal.id).summary, /THIS_WEEK_ONLY/)
  t.mock.timers.setTime(Date.now() + 90 * 86400000)
  for (const prompt of promptsFor(bot, goal.id)) {
    assert.doesNotMatch(prompt, /THIS_WEEK_ONLY/)
    assert.ok(prompt.includes(decision.content))
  }
  assert.ok(!checkBudget(bot, goal.id).memories.some(item => item.content === 'THIS_WEEK_ONLY'))
})

test('a single huge tool result fits the byte budgets while the scheduled task and report store only markers', async t => {
  const { bot, run, root } = fixture(t)
  const goal = bot.saveGoal(goalInput)
  const { stats } = checkBudget(bot, goal.id)
  const content = 'LARGE_RESULT ' + '跨语言📈'.repeat(Math.ceil(2 * stats.storageLimitBytes / bytes('跨语言📈'))) + ' /result/v3.pdf'
  await run(goal.id, [{ kind: 'artifact', title: '结果清单', content, importance: 0.95 }])
  const after = checkBudget(bot, goal.id)
  assert.ok(after.summary.includes('LARGE_RESULT'))
  const artifact = after.memories.find(item => item.content.startsWith('LARGE_RESULT'))
  assert.ok(artifact && bytes(artifact.content) < bytes(content))
  assert.ok(artifact.content.endsWith('/result/v3.pdf'))
  const prompt = await run(goal.id, [])
  assert.match(prompt, /LARGE_RESULT/)
  const journal = new ScheduledTaskStore(root)
  const expected = new Map([
    [goal.scheduleTaskId, '[LongTermGoal] ' + goal.id],
    [goal.reviewScheduleTaskId, '[LongTermGoalReview] ' + goal.id]
  ])
  assert.equal(journal.getTasks().length, expected.size)
  assert.equal(journal.getReports().length, 2)
  for (const task of journal.getTasks()) assert.equal(task.prompt, expected.get(task.id))
  for (const report of journal.getReports()) assert.equal(report.prompt, expected.get(report.taskId))
})

test('startup migrates oversized, duplicate and recursively summarized legacy memory once', t => {
  const { bot, open, root } = fixture(t)
  const id = bot.saveGoal(goalInput).id
  const { stats } = checkBudget(bot, id)
  const file = path.join(root, 'long-term-goals.json')
  const legacy = JSON.parse(fs.readFileSync(file, 'utf8'))
  const huge = '海🌏'.repeat(Math.ceil(stats.storageLimitBytes / bytes('海🌏')) + 1)
  legacy.goals[0].memorySummary = 'STALE_BRIEF ' + huge
  const add = (key, item) => legacy.memories.push({ id: key, goalId: id, createdAt: new Date().toISOString(), ...item })
  add('first', decision)
  add('duplicate', { ...decision, sourceRunId: 'model-copy' })
  add('oversized', { kind: 'artifact', title: '交付物', content: huge, importance: 0.9 })
  add('brief', { kind: 'execution_brief', title: '执行上下文包', content: 'STALE_BRIEF' })
  add('recursive', { kind: 'progress_summary', title: '自动压缩的长期记忆摘要', content: 'STALE_BRIEF 自动压缩的长期记忆摘要' })
  add('expired', { kind: 'plan', title: '很久以前的计划', content: 'STALE_PLAN', updatedAt: '2001-01-01T00:00:00Z' })
  for (let i = 0; i <= stats.entryLimit; i++) {
    add('note-' + i, { kind: 'achievement', title: '发布', content: '已核实版本 ' + i, importance: 0.25 })
  }
  fs.writeFileSync(file, JSON.stringify(legacy))
  const restored = open()
  const after = checkBudget(restored, id)
  const decisions = after.memories.filter(item => item.content === decision.content)
  assert.equal(decisions.length, 1)
  assert.equal(decisions[0].sourceRunId, null, 'a model copy cannot replace a confirmed decision')
  assert.ok(after.summary.includes(decision.content))
  assert.ok(!after.memories.some(item => item.content === 'STALE_PLAN'))
  for (const prompt of promptsFor(restored, id)) assert.doesNotMatch(prompt, /STALE_BRIEF/)
  assert.deepEqual(new LongTermGoalStore(root).getSnapshot().memories, after.memories)
  assert.deepEqual(checkBudget(open(), id), after, 'restarts must not create new derived memories')
})

test('deleting an injected memory refreshes both prompts and a recreated Bot cannot recover its old state', async t => {
  const { bot, run, open } = fixture(t)
  const id = bot.saveGoal(goalInput).id
  const other = bot.saveGoal({ ...goalInput, title: '保留' }).id
  await run(id, [{ ...decision, content: 'DELETE_THIS_SOURCE' }])
  const { memories, stats } = checkBudget(bot, id)
  const deleted = memories.find(item => item.content === 'DELETE_THIS_SOURCE')
  assert.ok(stats.selectedIds.includes(deleted.id))
  bot.deleteGoalMemory(other, deleted.id)
  assert.ok(bot.getSnapshot(id).memories.some(item => item.id === deleted.id))
  const snapshot = bot.deleteGoalMemory(id, deleted.id)
  assert.ok(!snapshot.memoryStats[id].selectedIds.includes(deleted.id))
  assert.ok(!checkBudget(bot, id).memories.some(item => item.id === deleted.id))
  for (const prompt of promptsFor(bot, id)) assert.doesNotMatch(prompt, /DELETE_THIS_SOURCE/)
  const next = await run(id, [{ ...decision, content: 'REBUILT_SOURCE' }])
  assert.doesNotMatch(next, /DELETE_THIS_SOURCE/)
  assert.match(checkBudget(bot, id).summary, /REBUILT_SOURCE/)
  assert.equal(bot.deleteGoal(id), true)
  assert.ok(!bot.getSnapshot().memoryStats[id])
  const restored = open()
  const replacement = restored.saveGoal(goalInput).id
  assert.notEqual(replacement, id)
  assert.ok(!restored.getSnapshot().memories.some(item => item.goalId === id))
  assert.deepEqual(Object.keys(restored.getSnapshot().memoryStats).sort(), [other, replacement].sort())
  for (const prompt of promptsFor(restored, replacement)) assert.doesNotMatch(prompt, /DELETE_THIS_SOURCE|REBUILT_SOURCE/)
})

test('changing the acceptance criteria or objective drops superseded plans and progress but preserves reusable knowledge', async t => {
  const { bot, run } = fixture(t)
  for (const field of ['successCriteria', 'objective']) {
    const id = bot.saveGoal(goalInput).id
    const reusable = [decision, { kind: 'skill', title: '方法', content: '读取项目发布清单', importance: 0.8 }]
    await run(id, [
      ...reusable,
      { kind: 'progress_summary', title: '上次进度', content: 'OLD_PROGRESS' },
      { kind: 'plan', title: '上次计划', content: 'OLD_PLAN' }
    ], { nextPlan: ['OLD_TASK'] })
    assert.ok(bot.getGoal(id).lastEvidence.length)
    const changed = bot.saveGoal({ ...goalInput, id, [field]: '改为核实预览版本' })
    assert.deepEqual(changed.lastEvidence, [])
    assert.ok(!changed.nextTasks.some(task => task.title === 'OLD_TASK'))
    const { memories, summary } = checkBudget(bot, id)
    for (const item of reusable) assert.ok(memories.some(entry => entry.content === item.content))
    assert.doesNotMatch(JSON.stringify(memories), /OLD_PROGRESS|OLD_PLAN/)
    assert.doesNotMatch(summary, /OLD_PROGRESS|OLD_PLAN|OLD_TASK/)
    const prompt = await run(id, [])
    assert.match(prompt, /改为核实预览版本/)
    assert.doesNotMatch(prompt, /OLD_PROGRESS|OLD_PLAN/)
  }
})

test('a conversational edit replaces obsolete memory only after confirmation and keeps the agreed next step', async t => {
  const { bot, run } = fixture(t)
  const id = bot.saveGoal(goalInput).id
  await run(id, [decision, { kind: 'plan', title: '待处理', content: 'OBSOLETE_PLAN' }])
  const proposal = await bot.appendGoalMessage(id, '改为跟踪测试版')
  assert.ok(bot.getSnapshot(id).memories.some(item => item.content === 'OBSOLETE_PLAN'))
  bot.applyChangeSet(proposal.changeSet.id)
  const changed = bot.getGoal(id)
  assert.equal(changed.objective, '核对测试版发布')
  assert.deepEqual(changed.nextTasks.map(task => task.title), ['检查测试版本清单'])
  const { memories, summary } = checkBudget(bot, id)
  assert.ok(memories.some(item => item.content === decision.content))
  assert.ok(!memories.some(item => item.content === 'OBSOLETE_PLAN'))
  assert.doesNotMatch(summary, /OBSOLETE_PLAN/)
})
