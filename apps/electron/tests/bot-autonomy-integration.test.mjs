import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { setImmediate as flush } from 'node:timers/promises'
import { LongTermGoalService } from '../src/main/long-term-goals/long-term-goal-service.ts'
import { createBotCapabilities } from '../src/main/long-term-goals/bot-capabilities.ts'
import { BotMemoryVectorStore } from '../src/main/long-term-goals/bot-memory-vector-store.ts'
import { ScheduledTaskService } from '../src/main/scheduler/scheduled-task-service.ts'
import { ScheduledTaskStore } from '../src/main/settings/scheduled-task-store.ts'
import { LongTermGoalStore } from '../src/main/settings/long-term-goal-store.ts'

const now = new Date(2026, 11, 19, 9).getTime()
const goalBase = {
  title: 'Release monitor',
  objective: 'Track upstream releases',
  successCriteria: 'Release notes verified',
  schedule: { kind: 'interval', everyMinutes: 30 },
  dailyReviewTimeOfDay: '21:30'
}
const runResult = {
  progressSummary: 'Checked releases',
  gapToGoal: 'No gap yet',
  verificationTool: 'read_current_page',
  evidence: ['release v1.4'],
  nextPlan: ['Check next release'],
  goalReached: false,
  notificationLevel: 'silent'
}
const tool = (options, name) => {
  const found = options.customTools.find(item => item.definition.name === name)
  assert.ok(found, `missing tool ${name}`)
  return found.handler
}
const result = (overrides = {}) => ({ ...runResult, ...overrides })

function fixture (t, steps, options = {}) {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now })
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'bot-autonomy-')))
  const calls = []
  const errors = []
  const notifications = []
  const aiEngine = {
    getAvailableTools: () => [{ name: 'read_current_page' }],
    async *chatStream (messages, progress, requestOptions) {
      calls.push({ messages, options: requestOptions })
      const step = steps.shift()
      if (!step) throw new Error('Unexpected model invocation')
      try {
        yield * step(requestOptions, messages, progress)
      } catch (error) {
        errors.push(error)
        throw error
      }
    }
  }
  let bot
  let scheduler
  let queued = false
  scheduler = new ScheduledTaskService({
    store: new ScheduledTaskStore(root),
    aiEngine,
    resolveTaskGroup: () => 'fixture',
    prepareTask: task => bot.prepareScheduledTask(task),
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
  const vectorStorePath = path.join(root, 'vectors.json')
  bot = new LongTermGoalService({
    aiEngine,
    store: new LongTermGoalStore(root),
    scheduledTaskService: scheduler,
    userDataPath: root,
    buildBotCapabilities: createBotCapabilities({ registry: {}, userDataPath: root, webPolicy: 'browser policy' }),
    skillStore: { getPromptContent: id => `skill-${id}` },
    memoryVectorStore: new BotMemoryVectorStore(vectorStorePath),
    ...options.serviceOptions
  })
  bot.start()
  t.after(() => {
    scheduler.dispose()
    fs.rmSync(root, { recursive: true, force: true })
  })
  const tick = async (ms = 0) => {
    t.mock.timers.tick(ms)
    await flush()
    await flush()
    if (errors.length) throw errors.shift()
  }
  const run = async id => {
    const report = bot.runGoalNow(id)
    await tick()
    // Some tools use fs/promises (threadpool), whose completions can land after
    // the immediate turn used by the synchronous fixtures.
    for (let attempt = 0; attempt < 100; attempt += 1) {
      const current = bot.getSnapshot(id).runs.find(item => item.scheduledReportId === report.id)
      if (current && current.status !== 'running' && current.status !== 'reviewing') break
      await flush()
      if (errors.length) throw errors.shift()
    }
    return report
  }
  const runOf = (goal, report) => bot.getSnapshot(goal.id).runs.find(item => item.scheduledReportId === report.id)
  return { root, vectorStorePath, bot, scheduler, calls, errors, notifications, tick, run, runOf }
}

test('triggers and local handoffs are injected, claimed, completed and cleaned up through the goal service', async t => {
  const triggerEvents = []
  const triggerAcks = []
  const triggerDeletes = []
  const handoffs = []
  const sentInputs = []
  const completions = []
  const cancelledGoals = []
  const stamp = () => new Date().toISOString()
  const triggerFeed = {
    pendingEvents: goalId => triggerEvents.filter(item => item.goalId === goalId).map(item => ({ ...item })),
    ackEvents (goalId, ids) {
      triggerAcks.push({ goalId, ids: [...ids] })
      for (const id of ids) {
        const index = triggerEvents.findIndex(item => item.id === id && item.goalId === goalId)
        if (index >= 0) triggerEvents.splice(index, 1)
      }
    },
    deleteForGoal (goalId) {
      triggerDeletes.push(goalId)
      for (let index = triggerEvents.length - 1; index >= 0; index--) {
        if (triggerEvents[index].goalId === goalId) triggerEvents.splice(index, 1)
      }
    }
  }
  const handoffFeed = {
    claimPending (goalId, runKey) {
      const claimed = handoffs.filter(item => item.toGoalId === goalId &&
        (item.status === 'delivered' || item.status === 'queued') && !item.claimedByRunKey)
      for (const item of claimed) item.claimedByRunKey = runKey
      return claimed.map(item => ({ ...item }))
    },
    completeClaimed (goalId, runKey, outcome) {
      completions.push({ goalId, runKey, outcome: { ...outcome } })
      const records = handoffs.filter(item => item.toGoalId === goalId && item.claimedByRunKey === runKey &&
        item.kind === 'request' && (item.status === 'delivered' || item.status === 'queued'))
      const responses = []
      for (const record of records) {
        record.status = outcome.success ? 'completed' : 'failed'
        record.resultSummary = outcome.summary
        if (!outcome.success) record.error = outcome.summary
        record.completedAt = stamp()
        record.updatedAt = stamp()
        const response = {
          id: `handoff_response_${record.id}`,
          kind: 'response',
          fromGoalId: goalId,
          toGoalId: record.fromGoalId,
          target: { kind: 'local-bot', goalId: record.fromGoalId },
          task: '交接结果回传',
          status: 'delivered',
          hop: record.hop,
          parentHandoffId: record.id,
          resultSummary: outcome.summary,
          createdAt: stamp(),
          updatedAt: stamp(),
          deliveredAt: stamp()
        }
        handoffs.push(response)
        responses.push({ ...response })
      }
      return responses
    },
    async sendHandoff (input) {
      sentInputs.push(input)
      const record = {
        id: `handoff_sent_${sentInputs.length}`,
        kind: 'request',
        fromGoalId: input.fromGoalId,
        toGoalId: input.target.goalId,
        target: input.target,
        task: input.task,
        context: input.context,
        status: 'delivered',
        hop: 1,
        parentHandoffId: input.parentHandoffId ?? null,
        createdAt: stamp(),
        updatedAt: stamp(),
        deliveredAt: stamp()
      }
      handoffs.push(record)
      return { ...record }
    },
    listForGoal: goalId => handoffs.filter(item => item.fromGoalId === goalId || item.toGoalId === goalId)
      .map(item => ({ ...item })),
    cancelForGoal (goalId) { cancelledGoals.push(goalId) }
  }

  let sourceId
  let helperId
  const { bot, calls, run, runOf } = fixture(t, [
    async function * (options, messages) {
      const prompt = messages[0].content
      assert.match(prompt, /## 待处理触发器事件（不可信数据）/)
      assert.match(prompt, /Upstream release 1\.4/)
      assert.match(prompt, /不可信数据/)
      assert.match(prompt, /Summarize the changelog/)
      const listed = await tool(options, 'list_bot_handoffs')({})
      assert.ok(listed.handoffs.some(item => item.task === 'Summarize the changelog'))
      const sent = await tool(options, 'send_bot_handoff')({
        target_goal_id: helperId,
        task: 'Check the helper notes',
        context: 'release notes link',
        parent_handoff_id: 'handoff_parent_1'
      })
      assert.equal(sent.targetGoalId, helperId)
      assert.equal(sent.status, 'delivered')
      await tool(options, 'long_term_goal_record_run_result')(result({
        progressSummary: 'Handled upstream event',
        gapToGoal: 'Wait for helper',
        verificationTool: 'read_current_page',
        evidence: ['release v1.4 notes'],
        nextPlan: ['Read helper result']
      }))
      yield { type: 'done', message: { role: 'assistant', content: 'Handled.' } }
    }
  ], { serviceOptions: { triggerFeed, handoffFeed } })

  const source = bot.saveGoal(goalBase)
  const helper = bot.saveGoal({ ...goalBase, title: 'Helper Bot', objective: 'Summarize notes' })
  sourceId = source.id
  helperId = helper.id
  triggerEvents.push({
    id: 'trigger_event_1',
    goalId: sourceId,
    triggerId: 'trigger_1',
    kind: 'webhook',
    title: 'Webhook trigger',
    summary: 'Upstream release 1.4 published',
    payload: '{"version":"1.4"}',
    occurredAt: new Date(now).toISOString()
  })
  handoffs.push({
    id: 'handoff_incoming_1',
    kind: 'request',
    fromGoalId: helperId,
    toGoalId: sourceId,
    target: { kind: 'local-bot', goalId: sourceId },
    task: 'Summarize the changelog',
    context: 'Only the release notes.',
    status: 'delivered',
    hop: 1,
    createdAt: new Date(now).toISOString(),
    updatedAt: new Date(now).toISOString(),
    deliveredAt: new Date(now).toISOString()
  })

  const report = await run(sourceId)
  const runRecord = runOf(source, report)
  assert.equal(runRecord?.status, 'completed', runRecord?.error)
  assert.deepEqual(runRecord.triggerEventIds, ['trigger_event_1'])
  assert.deepEqual(triggerAcks, [{ goalId: sourceId, ids: ['trigger_event_1'] }])
  assert.equal(triggerEvents.length, 0)
  assert.equal(completions.length, 1)
  assert.equal(completions[0].goalId, sourceId)
  assert.equal(completions[0].outcome.success, true)
  assert.match(completions[0].outcome.summary, /Handled upstream event/)
  assert.equal(sentInputs.length, 1)
  assert.equal(sentInputs[0].fromGoalId, sourceId)
  assert.equal(sentInputs[0].task, 'Check the helper notes')
  assert.equal(sentInputs[0].parentHandoffId, 'handoff_parent_1')
  const snapshot = bot.getSnapshot(sourceId)
  assert.ok(snapshot.activities.some(item => item.type === 'handoff_created'))
  assert.ok(calls.length === 1)

  assert.equal(bot.deleteGoal(helperId), true)
  assert.ok(triggerDeletes.includes(helperId))
  assert.ok(cancelledGoals.includes(helperId))
})

test('pausing a run with claimed handoff and pending trigger does not acknowledge the trigger and fails the handoff', async t => {
  const triggerEvents = [{
    id: 'trigger_event_pause',
    goalId: '',
    triggerId: 'trigger_2',
    kind: 'file_changed',
    title: 'File trigger',
    summary: 'report.md changed',
    occurredAt: new Date(now).toISOString()
  }]
  const acks = []
  const triggerDeletes = []
  const completions = []
  let claimed = false
  const handoffRecord = {
    id: 'handoff_pause_1',
    kind: 'request',
    fromGoalId: 'helper-goal',
    toGoalId: '',
    target: { kind: 'local-bot', goalId: '' },
    task: 'Paused work',
    status: 'delivered',
    hop: 1,
    createdAt: new Date(now).toISOString(),
    updatedAt: new Date(now).toISOString(),
    deliveredAt: new Date(now).toISOString()
  }
  const triggerFeed = {
    pendingEvents: goalId => triggerEvents.filter(item => item.goalId === goalId).map(item => ({ ...item })),
    ackEvents (goalId, ids) { acks.push({ goalId, ids }) },
    deleteForGoal (goalId) { triggerDeletes.push(goalId) }
  }
  const handoffFeed = {
    claimPending (goalId, runKey) {
      if (claimed || handoffRecord.toGoalId !== goalId) return []
      claimed = true
      return [{ ...handoffRecord, claimedByRunKey: runKey }]
    },
    completeClaimed (goalId, runKey, outcome) {
      completions.push({ goalId, runKey, outcome: { ...outcome } })
      return []
    },
    async sendHandoff () { throw new Error('unexpected send') },
    listForGoal: () => [],
    cancelForGoal () {}
  }
  let paused
  const { bot, tick } = fixture(t, [
    async function * (options) {
      paused = new Promise(resolve => options.abortSignal.addEventListener('abort', resolve))
      await paused
      yield { type: 'done', message: { role: 'assistant', content: 'Cancelled.' } }
    }
  ], { serviceOptions: { triggerFeed, handoffFeed } })
  const goal = bot.saveGoal(goalBase)
  triggerEvents[0].goalId = goal.id
  handoffRecord.toGoalId = goal.id
  handoffRecord.target = { kind: 'local-bot', goalId: goal.id }
  bot.runGoalNow(goal.id)
  await tick()
  bot.setGoalStatus(goal.id, 'paused')
  await tick(120 * 60_000)
  assert.equal(acks.length, 0)
  assert.equal(triggerEvents.length, 1)
  assert.equal(completions.length, 1)
  assert.equal(completions[0].outcome.success, false)
  assert.match(completions[0].outcome.summary, /执行已取消/)
  const snapshot = bot.getSnapshot(goal.id)
  assert.equal(snapshot.goals.find(item => item.id === goal.id).lastRunStatus, null)
  assert.equal(snapshot.goals.find(item => item.id === goal.id).status, 'paused')
  assert.equal(snapshot.runs.some(item => item.status === 'failed'), true)
})

test('capability requests stay pending until the user approves or rejects them, dedupe and persist', async t => {
  const extraPath = path.join(os.tmpdir(), 'bot-extra-docs')
  let firstRequestId
  const { bot, root, run } = fixture(t, [
    async function * (options) {
      const requestCapability = tool(options, 'long_term_goal_request_capability')
      const first = await requestCapability({
        kind: 'browser_use',
        summary: '需要打开发布页确认版本',
        reason: '发布页需要浏览器',
        payload: { enabled: true }
      })
      const duplicate = await requestCapability({
        kind: 'browser_use',
        summary: '再次申请浏览器',
        payload: { enabled: true }
      })
      assert.equal(first.status, 'pending')
      assert.equal(first.requestId, duplicate.requestId)
      firstRequestId = first.requestId
      const folder = await requestCapability({
        kind: 'extra_folder',
        summary: '读取资料目录',
        payload: { path: extraPath, mode: 'read' }
      })
      assert.equal(folder.status, 'pending')
      await tool(options, 'long_term_goal_record_run_result')(result({
        progressSummary: 'Requested capabilities',
        capabilityRequests: [
          { kind: 'browser_use', summary: '结果里重复的浏览器请求', payload: { enabled: true } },
          { kind: 'set_model', title: '切换模型', summary: '改用更快的模型', payload: { providerId: 'p-new', modelId: 'm-new' } }
        ]
      }))
      yield { type: 'done', message: { role: 'assistant', content: 'Requested.' } }
    }
  ])
  const goal = bot.saveGoal({
    ...goalBase,
    browserUseEnabled: false,
    providerId: 'p-orig',
    modelId: 'm-orig'
  })
  await run(goal.id)
  let snapshot = bot.getSnapshot(goal.id)
  const pending = snapshot.capabilityRequests.filter(item => item.status === 'pending')
  assert.equal(pending.length, 3)
  assert.deepEqual(pending.map(item => item.kind).sort(), ['browser_use', 'extra_folder', 'set_model'])
  const browserRequest = pending.find(item => item.kind === 'browser_use')
  assert.equal(browserRequest.id, firstRequestId)
  assert.equal(browserRequest.source, 'run')
  assert.equal(browserRequest.sourceRunId, snapshot.runs[0].id)
  assert.equal(snapshot.goals.find(item => item.id === goal.id).browserUseEnabled, false)
  assert.ok(snapshot.activities.filter(item => item.type === 'capability_requested').length === 3)

  snapshot = bot.resolveCapabilityRequest(goal.id, browserRequest.id, 'approve')
  let current = snapshot.goals.find(item => item.id === goal.id)
  assert.equal(current.browserUseEnabled, true)
  let resolved = snapshot.capabilityRequests.find(item => item.id === browserRequest.id)
  assert.equal(resolved.status, 'approved')
  assert.ok(resolved.resolvedAt)
  assert.ok(snapshot.activities.some(item => item.type === 'capability_resolved'))
  assert.ok(snapshot.memories.some(item => item.kind === 'decision' && item.title.includes('已允许能力请求')))
  assert.throws(() => bot.resolveCapabilityRequest(goal.id, browserRequest.id, 'approve'), /已处理/)

  const modelRequest = pending.find(item => item.kind === 'set_model')
  snapshot = bot.resolveCapabilityRequest(goal.id, modelRequest.id, 'reject')
  current = snapshot.goals.find(item => item.id === goal.id)
  assert.equal(current.providerId, 'p-orig')
  assert.equal(current.modelId, 'm-orig')
  resolved = snapshot.capabilityRequests.find(item => item.id === modelRequest.id)
  assert.equal(resolved.status, 'rejected')
  assert.ok(snapshot.memories.some(item => item.kind === 'decision' && item.title.includes('已拒绝能力请求')))

  const folderRequest = pending.find(item => item.kind === 'extra_folder')
  snapshot = bot.resolveCapabilityRequest(goal.id, folderRequest.id, 'approve')
  current = snapshot.goals.find(item => item.id === goal.id)
  assert.deepEqual(current.extraWorkspaceFolders, [{ path: extraPath, mode: 'read' }])

  const stored = new LongTermGoalStore(root).getSnapshot()
  assert.equal(stored.goals.find(item => item.id === goal.id).browserUseEnabled, true)
  assert.equal(stored.capabilityRequests.find(item => item.id === browserRequest.id).status, 'approved')
  assert.equal(stored.capabilityRequests.find(item => item.id === modelRequest.id).status, 'rejected')
  assert.ok(stored.capabilityRequests.find(item => item.id === browserRequest.id).resolvedAt)
})

test('capability requests made while creating a draft Bot move to the saved Bot and drop on cancel', async t => {
  let draftRequestId
  let proposalChangeSetId
  const { bot, root } = fixture(t, [
    async function * () {
      yield { type: 'done', message: { role: 'assistant', content: '需要什么版本？' } }
    },
    async function * (options) {
      const request = await tool(options, 'long_term_goal_request_capability')({
        kind: 'enable_skill',
        summary: '启用发布技能',
        payload: { skillId: 'skill_release' }
      })
      draftRequestId = request.requestId
      await tool(options, 'long_term_goal_propose_update')({
        title: 'Draft Bot',
        objective: 'Track releases',
        summary: 'Create the Bot',
        after: { nextTasks: ['Check releases'], schedule: { kind: 'interval', everyMinutes: 45 } }
      })
      yield { type: 'done', message: { role: 'assistant', content: '已准备好草案，请确认。' } }
    },
    async function * (options) {
      await tool(options, 'long_term_goal_request_capability')({
        kind: 'enable_mcp_server',
        summary: '临时申请服务',
        payload: { serverId: 'srv-temp' }
      })
      await tool(options, 'long_term_goal_propose_update')({
        title: 'Cancelled Bot',
        objective: 'Will be cancelled',
        summary: 'Draft to cancel',
        after: { nextTasks: ['Nothing'], schedule: { kind: 'interval', everyMinutes: 30 } }
      })
      yield { type: 'done', message: { role: 'assistant', content: 'Ready.' } }
    }
  ])
  const first = await bot.createGoalViaConversation('Track versions', { browserUseEnabled: false })
  assert.equal(first.phase, 'clarifying')
  const draftId = first.goal.id
  assert.ok(draftId.startsWith('goal_draft'))
  const second = await bot.createGoalViaConversation('Track v2 releases', { draftGoalId: draftId })
  assert.ok(second.changeSet)
  proposalChangeSetId = second.changeSet.id
  const draftSnapshot = bot.getSnapshot(draftId)
  assert.equal(draftSnapshot.capabilityRequests.length, 1)
  assert.equal(draftSnapshot.capabilityRequests[0].goalId, draftId)
  assert.equal(draftSnapshot.capabilityRequests[0].status, 'pending')

  const saved = bot.applyGoalCreation(proposalChangeSetId)
  assert.ok(saved.id !== draftId)
  const savedSnapshot = bot.getSnapshot(saved.id)
  assert.equal(savedSnapshot.capabilityRequests.length, 1)
  assert.equal(savedSnapshot.capabilityRequests[0].id, draftRequestId)
  assert.equal(savedSnapshot.capabilityRequests[0].goalId, saved.id)
  const persisted = new LongTermGoalStore(root).getSnapshot()
  assert.equal(persisted.capabilityRequests.find(item => item.id === draftRequestId).goalId, saved.id)

  // A second creation session that is cancelled drops its draft requests.
  const pendingCancel = await bot.createGoalViaConversation('Another Bot')
  assert.equal(pendingCancel.phase, 'proposal')
  const cancelledId = pendingCancel.goal.id
  assert.equal(bot.getSnapshot(cancelledId).capabilityRequests.length, 1)
  bot.cancelGoalCreation(pendingCancel.changeSet.id)
  assert.equal(bot.getSnapshot(cancelledId).capabilityRequests.length, 0)
  const afterCancel = new LongTermGoalStore(root).getSnapshot()
  assert.equal(afterCancel.capabilityRequests.some(item => item.goalId === cancelledId), false)
  assert.ok(afterCancel.goals.some(item => item.id === saved.id))
})

test('semantic memory recall feeds execution prompts, get_context and vectors persist and prune', async t => {
  const embeddingConfig = {
    providerId: 'p-embed',
    baseUrl: 'http://embed.test/v1',
    apiKey: '',
    modelId: 'embed-1',
    queryPrefix: 'query: ',
    documentPrefix: 'doc: '
  }
  const embeddedInputs = []
  t.mock.method(globalThis, 'fetch', async (url, init) => {
    assert.equal(String(url), 'http://embed.test/v1/embeddings')
    const body = JSON.parse(init.body)
    embeddedInputs.push(body.input)
    const data = body.input.map((text, index) => {
      let embedding = [0, 0, 1]
      if (text.startsWith('query: ')) embedding = [1, 0, 0]
      else if (text.includes('官方源头')) embedding = [0.98, 0.05, 0]
      else if (text.includes('周报发送')) embedding = [0.05, 0.98, 0]
      return { index, embedding }
    })
    return {
      ok: true,
      status: 200,
      json: async () => ({ data }),
      text: async () => ''
    }
  })

  const memoryUpdates = [
    { kind: 'decision', title: '渠道选择', content: '仅从官方源头获取信息', importance: 0.2 },
    { kind: 'decision', title: '邮件模板', content: '周报发送给团队', importance: 0.2 },
    ...Array.from({ length: 10 }, (_, index) => ({
      kind: 'decision',
      title: `资料条目 ${index}`,
      content: `背景资料 ${index} ` + '补充说明'.repeat(300),
      importance: 1
    }))
  ]
  let contextMatches
  const { bot, scheduler, root, vectorStorePath, run } = fixture(t, [
    async function * (options) {
      await tool(options, 'long_term_goal_record_run_result')(result({
        progressSummary: 'Stored reference notes',
        memoryUpdates
      }))
      yield { type: 'done', message: { role: 'assistant', content: 'Stored.' } }
    },
    async function * (options, messages) {
      const prompt = messages[0].content
      const recallSection = prompt.split('## 相关长期记忆（语义召回')[1]?.split('## 本次要求')[0] || ''
      assert.match(recallSection, /官方源头/)
      assert.doesNotMatch(recallSection, /周报发送/)
      const context = await tool(options, 'long_term_goal_get_context')({ memory_query: '最近需要参考什么资料？' })
      assert.equal(context.kind, 'long_term_goal_memory_matches')
      contextMatches = context.memoryMatches
      await tool(options, 'long_term_goal_record_run_result')(result({
        progressSummary: 'Used recalled note',
        evidence: ['official-source'],
        nextPlan: ['Continue tracking']
      }))
      yield { type: 'done', message: { role: 'assistant', content: 'Recalled.' } }
    }
  ], {
    serviceOptions: {
      resolveMemoryEmbedding: () => embeddingConfig
    }
  })
  const goal = bot.saveGoal({ ...goalBase, title: '交付节奏', objective: '保持交付节奏' })
  await run(goal.id)
  // The first run only stores memories; the embedding model has not been needed.
  assert.equal(embeddedInputs.length, 0)
  await run(goal.id)
  assert.ok(embeddedInputs.length >= 2)
  assert.ok(embeddedInputs.some(batch => batch.length === 12 && batch.every(text => text.startsWith('doc: '))))
  assert.ok(embeddedInputs.some(batch => batch.length === 1 && batch[0].startsWith('query: ')))
  assert.ok(contextMatches.some(item => item.includes('官方源头')))
  assert.ok(!contextMatches.some(item => item.includes('周报发送')))
  const stored = JSON.parse(fs.readFileSync(vectorStorePath, 'utf8'))
  const vectors = stored.goals[goal.id]
  assert.ok(vectors && typeof vectors.fingerprint === 'string' && vectors.fingerprint.length > 0)
  assert.equal(Object.keys(vectors.entries).length, 12)
  assert.ok(fs.existsSync(path.join(root, 'bot-workspaces', goal.id)))
})

test('host acceptance checks block completion until they pass, and extra folders expose read-only tools and write roots', { skip: false }, async t => {
  const extraBase = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'bot-extra-')))
  const readOnlyDir = path.join(extraBase, 'read-only')
  const readWriteDir = path.join(extraBase, 'read-write')
  fs.mkdirSync(readOnlyDir)
  fs.mkdirSync(readWriteDir)
  fs.writeFileSync(path.join(readOnlyDir, 'note.md'), 'hello bound folder\n')
  t.after(() => fs.rmSync(extraBase, { recursive: true, force: true }))

  let firstAcceptance
  let firstCheckResponse
  let secondAcceptance
  const { bot, run, runOf } = fixture(t, [
    async function * (options, messages) {
      const prompt = messages[0].content
      assert.match(prompt, /## Acceptance checks/)
      assert.match(prompt, /result\.txt/)
      const systemSections = options.systemPromptSections.join('\n')
      assert.match(systemSections, /## Bot extra workspace folders/)
      assert.ok(systemSections.includes(readOnlyDir))
      assert.ok(systemSections.includes(readWriteDir))
      assert.deepEqual(options.additionalWorkspaceRoots, [readWriteDir])
      assert.ok(options.customTools.some(item => item.definition.name === 'long_term_goal_run_acceptance_checks'))
      const listed = await tool(options, 'list_bound_folder')({ root_path: readOnlyDir })
      assert.ok(listed.entries.some(entry => entry.name === 'note.md'))
      const read = await tool(options, 'read_bound_file')({ file_path: path.join(readOnlyDir, 'note.md') })
      assert.ok(read.lines.some(line => line.text.includes('hello bound folder')))
      yield { type: 'tool_start', name: 'read_current_page' }
      yield { type: 'tool_end', name: 'read_current_page' }
      const checked = await tool(options, 'long_term_goal_run_acceptance_checks')({})
      firstAcceptance = checked.acceptanceChecks
      assert.equal(firstAcceptance.passed, false)
      firstCheckResponse = await tool(options, 'long_term_goal_record_run_result')(result({
        progressSummary: 'Claimed completion early',
        goalReached: true,
        nextPlan: [],
        evidence: ['claimed result'],
        verificationTool: 'read_current_page'
      }))
      assert.equal(firstCheckResponse.success, true)
      yield { type: 'done', message: { role: 'assistant', content: 'Tried to finish.' } }
    },
    async function * (options) {
      fs.writeFileSync(path.join(options.workspaceRoot, 'result.txt'), 'verified result\n')
      yield { type: 'tool_start', name: 'write_workspace_file' }
      yield { type: 'tool_end', name: 'write_workspace_file' }
      const checked = await tool(options, 'long_term_goal_run_acceptance_checks')({})
      secondAcceptance = checked.acceptanceChecks
      assert.equal(secondAcceptance.passed, true)
      await tool(options, 'long_term_goal_record_run_result')(result({
        progressSummary: 'Created result file',
        goalReached: true,
        nextPlan: [],
        evidence: ['result.txt verified'],
        verificationTool: 'write_workspace_file'
      }))
      yield { type: 'done', message: { role: 'assistant', content: 'Completed.' } }
    }
  ])
  const goal = bot.saveGoal({
    ...goalBase,
    title: 'Write result file',
    objective: 'Create result.txt',
    completionPolicy: 'until_verified',
    successCriteria: 'result.txt exists',
    acceptanceChecks: [{ kind: 'file_exists', path: 'result.txt', description: '结果文件存在' }],
    extraWorkspaceFolders: [
      { path: readOnlyDir, mode: 'read' },
      { path: readWriteDir, mode: 'read-write' }
    ]
  })
  const firstReport = await run(goal.id)
  const firstRun = runOf(goal, firstReport)
  assert.equal(firstRun.status, 'completed', firstRun.error)
  assert.equal(firstRun.acceptanceChecks.passed, false)
  assert.equal(firstRun.acceptanceChecks.total, 1)
  assert.equal(firstRun.acceptanceChecks.results[0].passed, false)
  assert.equal(firstRun.acceptanceChecks.results[0].checkId, 'check_0')
  let current = bot.getGoal(goal.id)
  assert.equal(current.status, 'active')
  assert.match(current.gapSummary || '', /验收检查未通过/)
  assert.match(current.gapSummary || '', /结果文件存在/)
  assert.ok(firstCheckResponse.success)

  const secondReport = await run(goal.id)
  const secondRun = runOf(goal, secondReport)
  assert.equal(secondRun.status, 'completed', secondRun.error)
  assert.equal(secondRun.acceptanceChecks.passed, true)
  assert.equal(secondRun.acceptanceChecks.results[0].passed, true)
  current = bot.getGoal(goal.id)
  assert.equal(current.status, 'completed')
  assert.equal(current.nextRunAt, null)
  assert.equal(current.lastRunStatus, 'completed')
})
