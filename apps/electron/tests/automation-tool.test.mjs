import assert from 'node:assert/strict'
import test from 'node:test'
import { automationTools } from '../electron/main-process/ai/automation-tool.ts'
import { botApplicationInstruction } from '../src/shared/bot-application-actions.ts'

function fixture () {
  const controller = new AbortController()
  const calls = []
  const opened = []
  const task = {
    id: 'job-1', title: '日报', prompt: '整理变更', enabled: true, hidden: false,
    schedule: { kind: 'daily', timeOfDay: '09:00' }, toolPolicy: 'standard',
    selectedMcpServerIds: ['mail'], readOnlyWorkspaceRoots: ['/private'], workspaceRoot: '/private-work'
  }
  const report = {
    id: 'log-1', taskId: task.id, summary: '报告已生成', status: 'completed',
    thinkingText: 'private', prompt: 'private', outputText: '可交付结果', progress: ['private']
  }
  const goal = {
    id: 'bot-1', title: '跟踪进度', status: 'active', objective: '跟进测试',
    progressSummary: '已复测', nextTasks: [{ title: '复盘', status: 'todo' }],
    openInterventions: [{ text: 'private' }], memorySummary: 'private'
  }
  const runs = [{
    id: 'run-1', goalId: goal.id, scheduledReportId: 'report-1', startedAt: '2026-06-01T00:00:00Z',
    status: 'completed', progressSummary: '已核对数据', resultText: '核对结果',
    thinkingText: 'private', toolRuns: ['private'], progress: ['private'],
    outputFiles: [{ path: 'private/summary.csv', size: 119, snapshotPath: '/private/snapshot' }]
  }]
  const overlay = []
  const client = {
    listSchedules: async () => [
      task, { ...task, id: 'hidden', hidden: true }, { ...task, id: 'task_goal_legacy' },
      { ...task, id: 'old', title: '[LongTermGoalReview] old' }
    ],
    async call (method, params) {
      calls.push([method, params])
      if (method === 'schedule.update') return { task: Object.assign(task, params) }
      if (method === 'schedule.run') return { streamId: 'stream' }
      assert.fail(method)
    }
  }
  const services = {
    signal: controller.signal,
    openTarget: target => { opened.push(target); return true },
    selectedRustProjectClient: async () => client,
    refreshRustScheduledTasks: async () => { calls.push(['refresh']) },
    scheduledTaskService: {
      listTasks: () => overlay,
      listReports: id => id === task.id ? [report] : [],
      getReport: id => id === report.id ? report : { ...report, taskId: 'hidden', outputText: 'private' }
    },
    longTermGoalService: {
      getSnapshot: () => ({ runs, memories: ['private'], conversations: ['private'] }),
      listGoals: () => [goal],
      getGoal: id => id === goal.id ? goal : null,
      renameGoal: (id, title) => Object.assign(goal, { title }),
      setGoalStatus: (id, status) => Object.assign(goal, { status }),
      runGoalNow: id => ({ id: 'report-1', status: 'running', thinkingText: 'private' }),
      appendGoalMessage: async (id, content, onEvent, images, signal) => {
        calls.push([id, content, signal])
        return { assistantTurn: { content: '请确认方案', thinking: 'private' }, changeSet: { status: 'draft' } }
      }
    }
  }
  const tools = automationTools(services)
  const handlers = Object.fromEntries(tools.map(tool => [tool.definition.name, tool.handler]))
  return { calls, client, controller, goal, task, report, runs, overlay, opened, services, tools,
    jobs: handlers.manage_scheduled_tasks, bots: handlers.manage_long_term_goals }
}

test('the Agent uses authoritative visible scheduler IDs and only receives matching reports', async () => {
  const { jobs, calls, report } = fixture()
  const list = await jobs({ action: 'list' })
  assert.deepEqual(list.items.map(item => item.taskId), ['job-1'])
  assert.equal(list.nextOffset, null)
  const params = { taskId: 'job-1' }
  assert.equal((await jobs({ ...params, action: 'get' })).prompt, '整理变更')
  const reports = await jobs({ ...params, action: 'reports' })
  assert.equal(reports.items[0].reportId, 'log-1')
  const args = { ...params, action: 'report', reportId: 'log-1' }
  const result = await jobs(args)
  assert.equal(result.result, '可交付结果')
  assert.doesNotMatch(JSON.stringify([list, reports, result]), /private|mail/)
  report.outputText = 'x'.repeat(17000)
  assert.equal((await jobs(args)).truncated, true)
  await assert.rejects(jobs({ ...args, reportId: 'another-task' }), /Report not found/)
  for (const taskId of ['hidden', 'old', 'task_goal_legacy', 'deleted']) {
    await assert.rejects(jobs({ action: 'run_now', taskId }), /not found/)
  }
  assert.deepEqual(calls, [])
})

test('manual execution progress follows the desktop index while the native catalog still controls visibility and edits', async () => {
  const { task, jobs, overlay, report, opened, services } = fixture()
  overlay.push({ ...task, title: 'stale name', enabled: false, lastStatus: 'running', lastReportId: report.id },
    { ...task, id: 'hidden', lastReportId: 'hidden-report' })
  const listing = await jobs({ action: 'list' })
  assert.equal(listing.items.length, 1)
  assert.equal(listing.items[0].lastStatus, 'running')
  assert.equal(listing.items[0].lastReportId, report.id)
  assert.equal(listing.items[0].title, task.title)
  assert.equal(listing.items[0].enabled, true)
  overlay[0].lastStatus = 'completed'
  assert.equal((await jobs({ action: 'get', taskId: task.id })).lastStatus, 'completed')
  const args = { action: 'open', taskId: task.id, reportId: report.id }
  await assert.rejects(jobs({ ...args, taskId: 'hidden' }), /not found/)
  await assert.rejects(jobs({ ...args, reportId: 'foreign' }), /not found/)
  await assert.rejects(jobs({ ...args, path: '/tmp' }), /Unexpected/)
  await assert.rejects(jobs({ action: 'open', taskId: task.id }), /reportId/)
  assert.deepEqual(opened, [])
  assert.equal((await jobs(args)).status, 'open_requested')
  assert.deepEqual(opened, [{ kind: 'report', id: task.id, reportId: report.id }])
  services.openTarget = () => false
  await assert.rejects(jobs(args), /unavailable/)
})

test('Bot reports use exact scheduled report IDs and disclose bounded results without private paths or trace data', async () => {
  const { bots, runs, goal, opened, calls, tools, report, jobs } = fixture()
  for (const { definition } of tools) {
    const props = definition.parameters.properties
    assert.equal(props.reportId.type, 'string')
    for (const action of ['open', 'report', 'reports']) assert.ok(props.action.enum.includes(action))
  }
  runs.push({ ...runs[0], id: 'run-2', scheduledReportId: 'report-2', startedAt: '2026-06-02T00:00:00Z', status: 'running' },
    { ...runs[0], goalId: 'other', scheduledReportId: 'foreign', progressSummary: 'private' })
  const goalId = goal.id
  const detail = await bots({ action: 'get', goalId })
  assert.equal(detail.lastReportId, 'report-2')
  const history = await bots({ action: 'reports', goalId })
  assert.deepEqual(history.items.map(row => row.reportId), ['report-2', 'report-1'])
  assert.equal(history.items[0].status, 'running')
  assert.equal(history.items[1].outputFileCount, 1)
  const args = { goalId, reportId: history.items[1].reportId }
  const result = await bots({ action: 'report', ...args })
  assert.equal(result.result, '核对结果')
  assert.deepEqual(result.outputFiles, [{ name: 'summary.csv', size: 119 }])
  assert.doesNotMatch(JSON.stringify([detail, history, result]), /private|snapshotPath|thinkingText|toolRuns/)
  report.outputFiles = Array.from({ length: 26 }, () => ({ path: 'C:\\private\\file.csv', size: 42, snapshotPath: 'private' }))
  const delivery = await jobs({ action: 'report', taskId: report.taskId, reportId: report.id })
  assert.equal(delivery.outputFilesTruncated, true)
  assert.equal(delivery.outputFiles.length, 25)
  assert.deepEqual(delivery.outputFiles[0], { name: 'file.csv', size: 42 })
  assert.doesNotMatch(JSON.stringify(delivery), /private|snapshotPath/)
  for (const action of ['report', 'open']) {
    for (const reportId of ['foreign', 'run-1', report.id]) {
      await assert.rejects(bots({ action, goalId, reportId }), /Report not found/)
    }
    await assert.rejects(bots({ action, ...args, path: 'private' }), /Unexpected/)
  }
  assert.deepEqual(opened, [])
  await bots({ action: 'open', goalId })
  assert.equal((await bots({ action: 'open', ...args })).status, 'open_requested')
  assert.deepEqual(opened, [{ kind: 'bot', id: goalId }, { kind: 'bot', id: goalId, reportId: 'report-1' }])
  assert.deepEqual(calls, [], 'viewing results does not dispatch new work')
})

test('schedule edits patch the existing ID without overwriting folder grants, policies or other fields', async () => {
  const { jobs, calls, task } = fixture()
  const params = { taskId: task.id }
  const schedule = { kind: 'weekly', timeOfDay: '17:30', weekdays: [1, 3] }
  await jobs({ ...params, action: 'pause' })
  await jobs({ ...params, action: 'pause' })
  await jobs({ ...params, action: 'resume' })
  await jobs({ ...params, action: 'update', schedule, title: '周报' })
  await jobs({ ...params, action: 'update', prompt: '整理周报' })
  const result = await jobs({ ...params, action: 'run_now' })
  assert.deepEqual(result, { taskId: task.id, status: 'started', streamId: 'stream' })
  assert.deepEqual(calls, [
    ['schedule.update', { id: task.id, enabled: false }], ['refresh'],
    ['schedule.update', { id: task.id, enabled: true, nextRunAt: null }], ['refresh'],
    ['schedule.update', { id: task.id, schedule, title: '周报' }], ['refresh'],
    ['schedule.update', { id: task.id, prompt: '整理周报' }], ['refresh'],
    ['schedule.run', { id: task.id }], ['refresh']
  ])
})

test('invalid and authority-changing inputs fail before scheduler mutation', async () => {
  const { jobs, calls } = fixture()
  for (const patch of [
    {}, { title: '[LongTermGoal] title' }, { title: '   ' }, { toolPolicy: 'autoApprove' },
    { prompt: 'go', workspaceRoot: '/work' }, { prompt: 'go', workspace_root: '/work' },
    { prompt: 'go', readOnlyWorkspaceRoots: ['/'] }, { action: 'run_now', task: 'different task' },
    { action: 'list', prompt: 'go' }, { schedule: { kind: 'weekly', timeOfDay: '18:30', weekdays: [0] } },
    { schedule: { kind: 'interval', everyMinutes: 0 } }, { schedule: { kind: 'daily', timeOfDay: '24:00' } },
    { schedule: { kind: 'daily', timeOfDay: '09:00', toolPolicy: 'autoApprove' } }
  ]) await assert.rejects(jobs({ action: 'update', taskId: 'job-1', ...patch }))
  assert.deepEqual(calls, [])
})

test('a new Bot request can only send a plain objective to the desktop review flow', async () => {
  const { bots, tools, services, controller, opened, calls } = fixture()
  const properties = tools.find(tool => tool.definition.name === 'manage_long_term_goals').definition.parameters.properties
  assert.ok(properties.action.enum.includes('propose_create'))
  assert.equal(properties.objective.maxLength, 16000)
  const input = { action: 'propose_create', objective: ' 每周核对交付清单 ' }
  for (const extra of [
    { objective: '' }, { objective: null }, { objective: 'x'.repeat(16001) },
    { objective: botApplicationInstruction('org.release', 'deploy') },
    { goalId: 'bot-1' }, { authMode: 'auto' }, { selectedSkillIds: ['tools'] },
    { runNow: true }, { approvedRequestIds: ['permission'] }, { launch: { runNow: true } }
  ]) await assert.rejects(bots({ ...input, ...extra }))
  assert.deepEqual(opened, [])
  assert.deepEqual(await bots(input), { status: 'proposal_requested', requiresConfirmation: true })
  assert.deepEqual(opened, [{ kind: 'bot-create', objective: '每周核对交付清单' }])
  assert.deepEqual(calls, [])
  services.openTarget = () => false
  await assert.rejects(bots(input), /unavailable/)
  controller.abort()
  await assert.rejects(bots(input), { name: 'AbortError' })
})

test('Bot conversations return replies and pending decisions without applying them or leaking internal state', async () => {
  const { bots, calls, controller, goal } = fixture()
  const params = { goalId: goal.id }
  const list = await bots({ action: 'list' })
  const details = await bots({ ...params, action: 'get' })
  assert.equal(list.items[0].goalId, goal.id)
  assert.equal(details.progress, '已复测')
  assert.equal(details.pendingQuestions, 1)
  assert.equal((await bots({ ...params, action: 'pause' })).status, 'paused')
  assert.equal((await bots({ ...params, action: 'resume' })).status, 'active')
  assert.equal((await bots({ ...params, action: 'rename', title: '检查进度' })).title, '检查进度')
  const run = await bots({ ...params, action: 'run_now' })
  assert.equal(run.status, 'running')
  const reply = await bots({ ...params, action: 'message', message: '下周复盘' })
  assert.equal(reply.requiresConfirmation, true)
  assert.equal(reply.reply, '请确认方案')
  assert.doesNotMatch(JSON.stringify([list, details, run, reply]), /private/)
  assert.match(calls[0][1], /Forwarded.*\n下周复盘/)
  assert.equal(calls[0][2], controller.signal)
  await assert.rejects(bots({ ...params, action: 'resume', authMode: 'auto' }))
  await assert.rejects(bots({ ...params, action: 'apply' }))
  await assert.rejects(bots({ goalId: 'unknown', action: 'message', message: 'x' }))
  goal.status = 'archived'
  await assert.rejects(bots({ ...params, action: 'resume' }))
  assert.equal(goal.status, 'archived')
})

test('cancellation while resolving the scheduler prevents dispatch and further Bot calls', async () => {
  const { jobs, bots, client, controller, calls } = fixture()
  const list = client.listSchedules
  client.listSchedules = async () => { controller.abort(); return list() }
  await assert.rejects(jobs({ action: 'run_now', taskId: 'job-1' }), { name: 'AbortError' })
  await assert.rejects(bots({ action: 'message', goalId: 'bot-1', message: 'x' }), { name: 'AbortError' })
  assert.deepEqual(calls, [])
})
