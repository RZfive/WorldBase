import assert from 'node:assert/strict'

// Run the tool handlers against an isolated catalog. The real App registers
// its desktop:open listener on this fixture's preload-shaped API.
async function prepareAutomation () {
  const { automationTools } = await import('/electron/main-process/ai/automation-tool.ts')
  const api = window.electronAPI
  const tasks = await api.listScheduledTasks()
  const reports = await api.listScheduledTaskReports()
  const goal = {
    id: 'bot-1', title: '交付核对', status: 'active', objective: '核对每周交付', schedule: tasks[0].schedule,
    scheduleTaskId: 'task_goal_1', nextTasks: [], upcomingSchedule: [], openInterventions: [],
    targetProjectIds: [], selectedSkillIds: [], selectedMcpServerIds: [], lastRunStatus: 'completed',
    createdAt: tasks[0].createdAt, updatedAt: tasks[0].updatedAt, notificationPolicy: 'normal'
  }
  const runs = ['2026-06-02', '2026-06-01'].map((date, index) => ({
    id: 'run-' + index, scheduledReportId: 'bot-report-' + index, goalId: goal.id, status: 'completed',
    startedAt: date + 'T10:00:00Z', finishedAt: date + 'T10:00:30Z', createdAt: date + 'T10:00:00Z', updatedAt: date + 'T10:00:30Z',
    progressSummary: '交付完成', resultText: '交付清单 ' + date, gapToGoal: '', progress: [], toolRuns: [], notificationLevel: 'silent',
    outputFiles: [{ path: 'delivery-' + date + '.csv', size: 1024, mtimeMs: Date.parse(date) }]
  }))
  const snapshot = { goals: [goal], runs, reviews: [], activities: [], memories: [], conversations: [], changeSets: [], capabilityRequests: [] }
  const creation = window.__automationCreation = { drafts: [], confirmed: [], cancelled: [], runs: [] }
  let receive
  Object.assign(api, {
    listLongTermGoals: async () => [goal],
    getLongTermGoalSnapshot: async id => id === goal.id ? snapshot : null,
    getScheduledTaskReport: async id => reports.find(report => report.id === id) ?? null,
    streamLongTermGoalCreate: async (objective, options) => {
      creation.drafts.push({ objective, options })
      const goalId = 'goal_draft_' + creation.drafts.length
      const sourceTurnId = 'turn_' + goalId
      const after = { objective, schedule: { kind: 'weekly', weekdays: [5], timeOfDay: '17:00' } }
      return {
        goal: { id: goalId, status: 'paused' }, assistantTurn: { content: '请核对方案' },
        proposal: { title: '每周复盘', objective, after },
        changeSet: { id: 'change_' + goalId, goalId, sourceTurnId, after, status: 'draft', requiresConfirmation: true },
        capabilityRequests: [{
          id: 'browser', goalId, sourceTurnId, source: 'conversation', status: 'pending', kind: 'browser_use',
          reason: '查阅发布说明', payload: { enabled: true }
        }]
      }
    },
    applyLongTermGoalCreation: async (...args) => { creation.confirmed.push(args); return goal },
    cancelLongTermGoalCreation: async id => { creation.cancelled.push(id) },
    runLongTermGoalNow: async id => { creation.runs.push(id) },
    desktopNotifications: {
      onOpen: listener => { receive = listener; return () => { receive = undefined } },
      onHistoryChanged: () => () => {},
      onChange: () => () => {},
      getState: async () => ({ rows: [], preferences: { badge: true } }),
      publish: () => {}, viewed: () => {}
    }
  })
  const tools = automationTools({
    signal: new AbortController().signal,
    selectedRustProjectClient: async () => ({ listSchedules: api.listScheduledTasks }),
    scheduledTaskService: { listTasks: () => tasks, getReport: id => reports.find(report => report.id === id) },
    longTermGoalService: { getGoal: id => goal.id === id ? goal : null, getSnapshot: () => snapshot },
    openTarget: target => {
      if (!receive) return false
      receive(target)
      return true
    }
  })
  window.__openAutomationResult = (name, args) => tools.find(tool => tool.definition.name === name).handler({ action: 'open', ...args })
}

export async function verifyAutomationReports ({ evaluate, waitFor, clickElement }) {
  await evaluate('window.__mountChatShell(' + prepareAutomation.toString() + ')')
  await waitFor("document.querySelector('.app-root .dock-top > .dock-item')")
  await clickElement("document.querySelector('.app-root .dock-top > .dock-item')")
  await waitFor("document.querySelector('.chat-shell-full .conversation-sidebar-shell')")
  for (const [index, expected] of [[1, '连接超时'], [0, '已完成部署']]) {
    const result = await evaluate(`window.__openAutomationResult('manage_scheduled_tasks', {taskId:'daily-report', reportId:'daily-report-${index}'})`)
    assert.equal(result.status, 'open_requested')
    await waitFor(`document.querySelector('.trp-result')?.innerText.includes('${expected}')`)
  }
  for (const [index, date] of [[1, '2026-06-01'], [0, '2026-06-02']]) {
    const result = await evaluate(`window.__openAutomationResult('manage_long_term_goals', {goalId:'bot-1', reportId:'bot-report-${index}'})`)
    assert.equal(result.status, 'open_requested')
    await waitFor(`document.querySelector('.bot-report')?.innerText.includes('交付清单 ${date}')`)
    assert.deepEqual(await evaluate("[...document.querySelectorAll('.bot-report [data-bot-output]')].map(el => el.dataset.botOutput)"),
      ['delivery-' + date + '.csv'])
  }
  const propose = "window.__openAutomationResult('manage_long_term_goals', {action:'propose_create', objective:'每周五下午五点整理发布复盘'})"
  assert.deepEqual(await evaluate(propose), { status: 'proposal_requested', requiresConfirmation: true })
  await waitFor("document.querySelector('.review-card.creating')?.innerText.includes('每周五下午五点整理发布复盘')")
  const before = await evaluate('window.__automationCreation')
  assert.equal(before.drafts.length, 1)
  assert.equal(before.drafts[0].options.requestProposal, true)
  assert.equal(before.drafts[0].options.browserUseEnabled, false)
  assert.ok(!before.drafts[0].options.draftGoalId && !before.drafts[0].options.teamEnabled)
  assert.deepEqual(before.confirmed, [])
  assert.deepEqual(before.runs, [])
  assert.equal(await evaluate("document.querySelector('.review-card.creating input[value=browser]')?.checked"), false)
  assert.equal(await evaluate("document.querySelector('.review-card.creating [data-bot-run-on-create]')?.checked"), false)
  await clickElement("document.querySelector('.review-card.creating .actions button')")
  await waitFor("!document.querySelector('.review-card.creating')")
  const cancelled = await evaluate('window.__automationCreation')
  assert.deepEqual(cancelled.cancelled, ['change_goal_draft_1'])
  assert.deepEqual(cancelled.confirmed, [])
  assert.deepEqual(cancelled.runs, [])
  console.log('Automation: exact reports and Bot deliverables opened, new Bot proposals require explicit review')
}
