import assert from 'node:assert/strict'
import test from 'node:test'
import { automationTools } from '../electron/main-process/ai/automation-tool.ts'

function fixture () {
  const controller = new AbortController()
  const calls = []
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
  const tools = automationTools({
    signal: controller.signal,
    selectedRustProjectClient: async () => client,
    refreshRustScheduledTasks: async () => { calls.push(['refresh']) },
    scheduledTaskService: {
      listReports: id => id === task.id ? [report] : [],
      getReport: id => id === report.id ? report : { ...report, taskId: 'hidden', outputText: 'private' }
    },
    longTermGoalService: {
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
  })
  const handlers = Object.fromEntries(tools.map(tool => [tool.definition.name, tool.handler]))
  return { calls, client, controller, goal, task, report, jobs: handlers.manage_scheduled_tasks, bots: handlers.manage_long_term_goals }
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
