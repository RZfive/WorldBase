import assert from 'node:assert/strict'
import test from 'node:test'
import { layoutReportText, reportContent } from '../src/renderer/components/chat/panel/bot-report.ts'
import { BOT_RUN_CANCELLED } from '../src/shared/long-term-goal-types.ts'
import { loadSetupComponent, rendererFixture } from './helpers/renderer-fixture.mjs'

const metadata = '<!-- LONG_TERM_GOAL_RUN_METADATA\n{"progressSummary":"internal"}\n-->'

test('a Bot report removes only run metadata and preserves the original Markdown for export', () => {
  const markdown = '## 检查结果\n\n- **已验证** [来源](https://example.org/log)\n- `build 42`\n\n<!-- notes -->'
  const resultText = `${metadata}\n${markdown}\n${metadata}`
  const run = Object.freeze({ resultText, error: 'retry', progressSummary: 'summary' })
  assert.equal(reportContent(run), markdown)
  assert.equal(run.resultText, resultText)
  assert.equal(reportContent({ resultText: `${markdown}\n<!-- LONG_TERM_GOAL_RUN_METADATA\n{"progress` }), markdown)
})

test('an empty Bot report falls back to the error, then progress, then empty text', () => {
  const run = { resultText: metadata, error: '检查超时', progressSummary: '正在核对来源' }
  assert.equal(reportContent(run), run.error)
  assert.equal(reportContent({ ...run, error: '  ' }), run.progressSummary)
  assert.equal(reportContent({ resultText: '  ', progressSummary: '' }), '')
  assert.equal(reportContent({ progressSummary: '' }), '')
})

const lead = '本轮完成了三个渠道的价格核对，暂未发现符合提醒条件的变化。'
const body = [
  '已逐项核实商品型号、规格和配送区域，剔除了仅面向新用户的优惠券以及需要额外付费才能享受的折扣。',
  '其中两个渠道的到手价与昨天一致，另一家店铺调整了满减规则，按相同购买数量计算后实际支出没有变化。',
  '新上架的组合装暂时没有可比的历史记录，已将本次报价和采集时间单独保存，避免影响原有商品的变化趋势。',
  '目前尚有一家店铺没有公布周末活动的参与范围，已有信息不足以确定最终到手价，暂时保留上一次确认的报价。'
].join('')
const next = '下次执行时会复查活动细则，并核对组合装的最新价格。'
const report = lead + body + next

test('a long single-line Chinese report keeps its first sentence and next run separate without losing text', () => {
  const layout = layoutReportText(report)
  assert.equal(layout.lead, lead)
  assert.equal(layout.next, next)
  assert.match(layout.body, /\n\n/)
  assert.equal(layout.body.replaceAll('\n\n', ''), body)
  const withRange = layoutReportText(lead + '07-16~07-19数据暂缺。' + body + next)
  assert.equal(withRange.lead, lead)
  assert.equal(withRange.next, next)
  assert.ok(withRange.body.includes('07-16~07-19'))
  const withoutNext = layoutReportText(lead + body)
  assert.equal(withoutNext.next, '')
  assert.equal(withoutNext.body.replaceAll('\n\n', ''), body)
})

test('brief and already formatted reports remain intact even when they mention the next run', () => {
  for (const text of ['', '已核对。下次执行时更新。', lead + '\n' + body + next, lead + '\n\n' + body + next]) {
    assert.deepEqual(layoutReportText(text), { lead: '', body: text, next: '' })
  }
})

test('the layout never splits long Markdown lists, inline code, links or fenced blocks into report sections', () => {
  for (const text of [
    '- ' + report,
    '1. ' + report,
    lead + '`status: ok`' + body + next,
    lead + '[报价记录](https://example.org/report)' + body + next,
    lead + 'https://example.org/report ' + body + next,
    '```text\n' + report + '\n```'
  ]) {
    assert.deepEqual(layoutReportText(text), { lead: '', body: text, next: '' })
  }
})

const Panel = await loadSetupComponent(new URL('../src/renderer/components/chat/layout/LongTermGoalPanel.vue', import.meta.url))
const Report = await loadSetupComponent(new URL('../src/renderer/components/chat/layout/BotRunReport.vue', import.meta.url))

test('a paused run shows a stopped result while genuine tool errors still display as failures', t => {
  const run = { id: 'latest', goalId: 'a', status: 'failed', error: BOT_RUN_CANCELLED, progressSummary: '执行已取消' }
  const { state, props } = rendererFixture(t).mount(Report, { run, botTitle: 'Demo' })
  assert.equal(state.live, false)
  assert.equal(state.stopped, true)
  assert.equal(state.failed, false)
  assert.equal(state.content, run.progressSummary)
  props.run = { ...run, error: 'command failed' }
  assert.equal(state.stopped, false)
  assert.equal(state.failed, true)
  assert.equal(state.content, 'command failed')
})

test('a historical report shows only the matching Bot review and deduplicates notes against the result and each other', t => {
  const fixture = rendererFixture(t)
  const goal = { id: 'prices', title: '价格追踪', status: 'active', openInterventions: [] }
  const run = {
    id: 'past', goalId: goal.id, status: 'completed', resultText: report,
    evidence: [lead, ' 价格表 ', '价格表'], gapToGoal: '尚未复盘'
  }
  const review = {
    runId: run.id, goalId: goal.id, gapAnalysis: '缺少库存数据',
    blockers: ['价格表', '缺少库存数据', '等待补货'], nextPlan: [next, '复查库存']
  }
  const { state: panel } = fixture.mount(Panel, {
    goal, saveSettings: async () => {},
    snapshot: {
      runs: [{ ...run, id: 'latest' }, run],
      reviews: [
        { ...review, runId: 'latest', gapAnalysis: '最新复盘' },
        { ...review, goalId: 'another', gapAnalysis: '其他 Bot 的复盘' },
        review
      ]
    }
  })
  panel.openRun(run.id)
  const { state } = fixture.mount(Report, { run: panel.activeRun, review: panel.activeReview, botTitle: goal.title })
  assert.equal(state.expanded, false)
  assert.deepEqual(state.notes.map(({ key, values }) => [key, values]), [
    ['evidence', ['价格表']], ['gap', ['缺少库存数据']], ['blockers', ['等待补货']], ['next', ['复查库存']]
  ])
})

test('a live report expands its trace and exports the completed original text only once per save', async t => {
  const fixture = rendererFixture(t)
  const run = {
    id: 'live', goalId: 'prices', startedAt: '2026-12-15T01:02:03Z', status: 'running',
    progress: ['thinking', 'tool_start', 'progress', 'tool_end'].map(kind => ({ kind, stage: kind })),
    toolRuns: [{ id: 'lookup', name: 'web_search', status: 'running', progress: [] }]
  }
  const { state, props } = fixture.mount(Report, { run, botTitle: '价格追踪' })
  assert.equal(state.live, true)
  assert.equal(state.expanded, true)
  assert.deepEqual(state.progress.map(item => item.kind), ['progress'])
  props.run = { ...run, status: 'completed', resultText: report + '\n' + metadata }
  assert.equal(state.live, false)
  assert.equal(state.prose.lead, lead)
  const saves = []
  const pending = Promise.withResolvers()
  fixture.window.electronAPI = { saveMarkdownToFile: (...args) => { saves.push(args); return pending.promise } }
  state.capture = {}
  const saving = state.exportResult('md')
  const duplicate = state.exportResult('md')
  assert.equal(state.feedback.state, 'busy')
  pending.resolve({ canceled: true })
  await Promise.all([saving, duplicate])
  assert.deepEqual(saves, [[report, 'bot-report-20261215010203.md']])
  assert.equal(state.feedback, undefined)
})
