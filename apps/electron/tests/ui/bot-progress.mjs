import assert from 'node:assert/strict'

async function seedBot () {
  const { sharedChatPanelState: panel } = await import('/src/renderer/components/chat/panel/shared-state.ts')
  const now = new Date().toISOString()
  const earlier = new Date(Date.now() - 86400000).toISOString()
  const root = '/Users/demo/Library/Application Support/WorldBase/projects/proj_123'
  const tool = 'app__worldbase_data__project_query'
  const query = 'SELECT COUNT(*) FROM daily_hotspots'
  const goal = {
    id: 'news', title: '每日热点追踪', objective: '每天在热点存档库保存 10 条不重复的热点。',
    status: 'active', lastRunAt: now, lastRunStatus: 'failed', selectedSkillIds: [], selectedMcpServerIds: [],
    nextTasks: ['查看今天已保存的热点，补齐缺少的条目', '明天 09:00 采集 10 条热点（POST 入库，GET + SQL 双验证）']
      .map((title, id) => ({ id, status: 'todo', title })),
    todayFocus: '采集并保存今天的 10 条热点（SQL 防重 → POST → GET+SQL 双验证）',
    targetProjectIds: ['archive'], nextRunAt: new Date(Date.now() + 3600000).toISOString(),
    upcomingSchedule: [], openInterventions: [], lastEvidence: [tool + ': ' + query + ' → 10'],
    schedule: { kind: 'daily', timeOfDay: '09:00' }, createdAt: earlier, updatedAt: now
  }
  const old = { id: 'old', goalId: goal.id, startedAt: earlier, finishedAt: earlier, status: 'completed',
    verificationTool: tool, evidence: goal.lastEvidence, resultText: '昨天保存了 10 条热点。', toolRuns: [], progress: [] }
  const recent = { id: 'new', goalId: goal.id, startedAt: now, finishedAt: now, status: 'failed',
    error: '任务未完成。请查看已交付的内容和仍需核验的部分。', gapToGoal: '重新读取时连接超时，还需确认今天的热点是否保存成功。',
    progress: [], outputFiles: [{ path: root + '/runs/daily.md', size: 5600 }, { path: 'runs/payload.json', size: 2982 }],
    toolRuns: [
      { name: 'web_search', summary: '今日热点', status: 'completed' },
      { name: 'call_project_api', summary: 'POST /api/news', status: 'completed' },
      { name: tool, summary: query, status: 'failed', progress: [{ stage: 'error', detail: '连接超时' }] }
    ].map((step, id) => ({ id: String(id), progress: [], ...step })) }
  const snapshot = { goals: [goal], activities: [], runs: [recent, old], reviews: [], memories: [], conversations: [], changeSets: [] }
  window.openedApps = []
  Object.assign(window.electronAPI, {
    listLongTermGoals: async () => [goal],
    getLongTermGoalSnapshot: async () => snapshot,
    getProject: async id => ({ id, name: '热点存档库', icon: 'svg:database' }),
    getProjectWorkspaceRoot: async () => ({ rootPath: root }),
    getProjectStatus: async () => ({ status: 'running' }),
    openProjectWindow: async id => { window.openedApps.push(id); return { success: true } }
  })
  window.showBotRun = status => {
    const active = { ...goal, lastRunStatus: status }
    const run = { ...recent, id: status === 'failed' ? 'first' : 'retry', status }
    if (status === 'running') {
      run.toolRuns = [{ ...recent.toolRuns.at(-1), status, progress: [] }]
      run.finishedAt = null
      run.outputFiles = []
    } else if (status === 'completed') {
      active.lastEvidence = ['今天保存了 9 条不同的热点。']
      run.verificationTool = tool
      run.evidence = active.lastEvidence
      run.error = ''
      run.progressSummary = '保存了 9 条热点，距离目标还差 1 条。'
      run.gapToGoal = '还需补充 1 条不重复的热点。'
      run.toolRuns = [{ ...recent.toolRuns.at(-1), status, progress: [], output: [{ key: 'rows', value: 9 }] }]
      run.acceptanceChecks = { total: 2, passedCount: 1, passed: false, results: [
        { checkId: 'a', kind: 'file_exists', passed: true, description: '生成每日热点清单', detail: 'exists: daily.md' },
        { checkId: 'b', kind: 'json_equals', passed: false, description: '热点数量达到 10 条', detail: 'JSON mismatch at count' }
      ] }
    }
    panel.longTermGoals.value = [active]
    panel.selectedLongTermGoalId.value = goal.id
    panel.longTermGoalSnapshot.value = { ...snapshot, goals: [active], runs: [run, old] }
  }
}

export async function verifyBotProgress ({ call, clickElement, evaluate, waitFor, capturePolish }) {
  const select = selector => 'document.querySelector(' + JSON.stringify(selector) + ')'
  const click = selector => clickElement(select(selector))
  const desk = select('.bot-desk')
  const resize = width => call('Emulation.setDeviceMetricsOverride', { width, height: 900, deviceScaleFactor: 1, mobile: false })
  await resize(1460)
  await evaluate('window.__mountChatShell(' + seedBot.toString() + ')')
  await evaluate("window.showBotRun('failed')")
  await waitFor(select('.mission-rail [data-bot-project] .application-mark'))
  await waitFor(select('.recap .recent-steps'))
  const text = await evaluate(desk + '.innerText')
  assert.match(text, /热点存档库/)
  assert.match(text, /每天在热点存档库保存 10 条不重复的热点/)
  assert.match(text, /历史核对记录/)
  assert.match(text, /查询应用数据/)
  assert.match(text, /连接超时/)
  assert.match(text, /daily.md/)
  assert.doesNotMatch(text, /SELECT|app__|\/Users|POST|SQL|本次已核对|请查看已交付/)
  await capturePolish('bot-progress')
  await click('.mission-rail [data-bot-project] .application-mark')
  await waitFor("window.openedApps.join() === 'archive'")
  await click('.evidence button')
  await waitFor(select('.evidence') + ".innerText.includes('SELECT')")
  await click('.evidence .source')
  await waitFor(select('.bot-report') + "?.innerText.includes('昨天保存了')")
  await click('.bot-report .report-close')
  await click('.recent-steps .failed .execution-summary')
  await waitFor(select('.recent-steps') + ".innerText.includes('SELECT')")
  await evaluate("window.showBotRun('running')")
  await waitFor(select('.recap') + ".innerText.includes('执行中')")
  await waitFor(select('.result-check') + ".innerText.includes('等待核对结果')")
  assert.doesNotMatch(await evaluate(desk + '.innerText'), /SELECT|app__|连接超时/)
  await evaluate("window.showBotRun('completed')")
  await waitFor(select('.result-check') + ".innerText.includes('热点数量达到 10 条')")
  assert.match(await evaluate(desk + '.innerText'), /1\/2/)
  await capturePolish('bot-checks')
  await click('[data-bot-activity]')
  await waitFor(select('.feed .primary') + "?.innerText.includes('检查未通过')")
  await click('[data-bot-chat]')
  await click('.result-check .check-link')
  await waitFor(select('.check-results'))
  assert.equal(await evaluate(select('.bot-report .status') + '.innerText'), '检查未通过')
  await capturePolish('bot-check-report')
  assert.doesNotMatch(await evaluate(select('.bot-report') + '.innerText'), /JSON mismatch/)
  await click('.check-results .failed summary')
  await waitFor(select('.check-results') + ".innerText.includes('JSON mismatch')")
  await click('.bot-report .report-close')
  await resize(940)
  await waitFor('!' + select('.mission-rail'))
  await click('[data-bot-details]')
  await waitFor(select('.drawer .mission-rail'))
  assert.ok(await evaluate("document.querySelector('.drawer').scrollWidth <= document.querySelector('.drawer').clientWidth"))
}
