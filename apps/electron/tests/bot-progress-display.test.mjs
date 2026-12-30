import assert from 'node:assert/strict'
import test from 'node:test'
import { createI18n } from 'vue-i18n'
import { messages } from '../src/locales/index.ts'
import { BOT_RUN_CANCELLED } from '../src/shared/long-term-goal-types.ts'
import { botPlanPreview, botStepPreview, botRunOverview, botRecentSteps, botCheckLabel, botCheckState } from '../src/renderer/components/chat/panel/bot-progress-display.ts'
import { flush, loadSetupComponent, rendererFixture } from './helpers/renderer-fixture.mjs'

const t = createI18n({ legacy: false, locale: 'zh-CN', messages }).global.t
const en = createI18n({ legacy: false, locale: 'en-US', messages }).global.t
const Panel = await loadSetupComponent(new URL('../src/renderer/components/chat/layout/LongTermGoalPanel.vue', import.meta.url))
const Rail = await loadSetupComponent(new URL('../src/renderer/components/chat/layout/BotMissionRail.vue', import.meta.url))
const Report = await loadSetupComponent(new URL('../src/renderer/components/chat/layout/BotRunReport.vue', import.meta.url))
const goal = { id: 'news', status: 'active', objective: '每日保存 10 条不重复的热点', nextTasks: [], openInterventions: [] }
const lookup = { name: 'app__worldbase_data__project_query', status: 'completed', summary: 'SELECT * FROM news', progress: [] }
const verified = { id: 'last', goalId: goal.id, status: 'completed', verificationTool: lookup.name,
  evidence: ['今天有 8 条热点。', lookup.name + ': ' + lookup.summary], startedAt: '2026-12-20T00:00:00Z' }

test('show the goal itself and never present a past observation as the result of a failed or unverified run', async context => {
  const run = { id: 'new', goalId: goal.id, status: 'failed', evidence: ['不可信的新记录'] }
  const { state, props } = rendererFixture(context).mount(Rail, {
    goal: { ...goal, lastEvidence: verified.evidence }, runs: [run, verified]
  })
  assert.equal(state.criteria, goal.objective)
  assert.equal(state.currentEvidence, false)
  assert.equal(state.verifiedRun.id, verified.id)
  assert.equal(state.checkSummary, t('chatUi.botRun.unconfirmed'))
  assert.equal(state.showAllEvidence, false)
  state.showAllEvidence = true
  props.runs = [{ ...run, status: 'running', id: 'next' }, verified]
  await flush()
  assert.equal(state.showAllEvidence, false)
  assert.equal(state.checkSummary, t('chatUi.botRun.awaiting'))
  props.runs = [{ ...run, status: 'completed' }, verified]
  assert.equal(state.checkSummary, t('chatUi.botRun.notVerified'))
  props.runs = [verified]
  assert.equal(state.currentEvidence, true)
  assert.equal(state.finding, verified.evidence[0])
  props.goal = { ...goal, successCriteria: '每天保留原始链接', lastEvidence: [] }
  assert.equal(state.criteria, '每天保留原始链接')
  assert.equal(state.currentEvidence, false)
  assert.equal(state.finding, false)
})

test('daily reviews and outdated runs remain in history without becoming the current recap', context => {
  const review = { ...verified, id: 'review', startedAt: '2026-12-22T00:00:00Z' }
  const { state, props } = rendererFixture(context).mount(Panel, {
    goal: { ...goal, targetChangedAt: '2026-12-21T00:00:00Z' }, saveSettings: async () => {},
    snapshot: { runs: [review, verified], reviews: [{ runId: review.id, goalId: goal.id }] }
  })
  assert.equal(state.runs.length, 2)
  assert.equal(state.recentRun, undefined)
  props.goal = goal
  assert.equal(state.recentRun.id, verified.id)
})

test('live actions omit queries, command lines, paths and permission payloads while preserving real counts and filenames', () => {
  const live = step => botRunOverview({ status: 'running', toolRuns: [{ ...step, status: 'running' }] }, t).summary
  assert.equal(live(lookup), '查询应用数据')
  assert.equal(live({ name: 'call_project_api', summary: 'GET · /api/news' }), '读取应用数据')
  assert.equal(live({ name: 'shell', command: { text: 'curl -H "foo" https://example.org' } }), '执行命令')
  assert.equal(live({ name: 'read', filePath: '/Users/demo/Library/Application Support/WorldBase/out.md' }), '读取 · out.md')
  const step = { ...lookup, output: [{ key: 'rows', value: 0 }], progress: [{ stage: 'permission', detail: 'private' }] }
  assert.equal(botStepPreview(step, t).target, '0 行')
  assert.equal(botStepPreview(step, en).action, 'Look up app data')
  const write = { name: 'write_workspace_file', status: 'completed', filePath: 'runs/daily.md',
    output: [{ key: 'state', value: 'unverified' }] }
  assert.equal(botStepPreview(write, t).hint, '写入结果待复核')
  assert.equal(step.summary, lookup.summary)
  assert.equal(botPlanPreview('收集 10 条热点（SQL 防重 → POST → GET）'), '收集 10 条热点')
  assert.equal(botPlanPreview('发出前确认（只发给本人）'), '发出前确认（只发给本人）')
})

test('keep the failed action in the short list and distinguish a cancellation from an incomplete run', () => {
  const fail = { ...lookup, status: 'failed', progress: [{ stage: 'error', detail: '读取超时' }] }
  const toolRuns = [fail, ...[1, 2, 3].map(id => ({ ...lookup, id })), { name: 'finish_task', status: 'completed' }]
  const run = { status: 'failed', toolRuns, error: t('chatUi.incompletePartial'), gapToGoal: '还需核对保存结果。' }
  assert.deepEqual(botRecentSteps(run).map(step => step.id), [undefined, 2, 3])
  assert.equal(botStepPreview(fail, t).target, '读取超时')
  assert.match(botRunOverview(run, t).summary, /查询应用数据/)
  assert.equal(botRunOverview(run, t).gap, run.gapToGoal)
  assert.deepEqual(botRunOverview({ ...run, error: BOT_RUN_CANCELLED }, t), { summary: '已停止', gap: '' })
  assert.match(botRunOverview({ ...run, toolRuns: [], outputFiles: [{ path: 'out.txt' }] }, t).summary, /1 个文件/)
  assert.equal(toolRuns.length, 5)
})

test('automatic checks use their recorded descriptions and do not duplicate the host diagnostics in the report', context => {
  const item = { kind: 'file_exists', checkId: 'check_123', passed: false, detail: 'not found: reports/daily.md' }
  assert.equal(botCheckLabel(item, t), '文件是否存在 · daily.md')
  assert.equal(botCheckLabel({ ...item, description: '日报已生成' }, t), '日报已生成')
  assert.equal(botCheckState({ ...item, detail: '执行未运行验收检查' }), 'skipped')
  const run = { ...verified, acceptanceChecks: { passed: false, total: 1, passedCount: 0, results: [item] },
    progressSummary: '已收集数据。', gapToGoal: '日报未生成。 验收检查未通过（0/1）：check_123: not found: reports/daily.md' }
  const { state } = rendererFixture(context).mount(Report, { run, botTitle: '日报' })
  assert.equal(state.state, '检查未通过')
  assert.deepEqual(state.notes.find(note => note.key === 'gap').values, ['日报未生成。'])
  assert.equal(botRunOverview(run, t).gap, '日报未生成。')
  assert.match(run.gapToGoal, /check_123/)
})
