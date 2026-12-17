import assert from 'node:assert/strict'
import test from 'node:test'
import { botSettings } from '../src/renderer/components/chat/panel/bot-settings.ts'
import { flush, loadSetupComponent, rendererFixture } from './helpers/renderer-fixture.mjs'

const Panel = await loadSetupComponent(new URL('../src/renderer/components/chat/layout/LongTermGoalPanel.vue', import.meta.url))
const Settings = await loadSetupComponent(new URL('../src/renderer/components/chat/layout/BotSettingsDialog.vue', import.meta.url))
const goal = { id: 'a', title: 'Demo', status: 'active', openInterventions: [], nextTasks: [] }
const saveSettings = async () => {}

test('Bot settings list real CLI profiles, keep unavailable entries removable, and save a cloneable scope', async t => {
  const fixture = rendererFixture(t)
  const saves = []
  fixture.window.electronAPI = {
    discoverLocalAgents: async () => [{ agentId: 'codex', name: 'Codex', available: true }],
    getMcpServers: async () => [{ id: 'mcp-a', name: 'A', enabled: false }],
    getComputerUsePermissions: async () => ({ granted: false })
  }
  const { state } = fixture.mount(Settings, {
    value: { ...goal, selectedSkillIds: ['removed-skill'] },
    save: async patch => saves.push(structuredClone(patch))
  })
  await flush()
  const entry = key => state.lists.find(group => group.key === key).items[0]
  assert.equal(state.draft.browserUseEnabled, true)
  assert.equal(state.draft.computerUseEnabled, false)
  assert.equal(state.draft.keepAppOpen, false)
  state.draft.keepAppOpen = true
  assert.equal(state.draft.completionPolicy, 'continuous')
  state.toggle('selectedLocalAgentIds', entry('selectedLocalAgentIds'))
  state.toggle('selectedMcpServerIds', entry('selectedMcpServerIds'))
  state.toggle('selectedSkillIds', entry('selectedSkillIds'))
  state.draft.successCriteria = '  tested  '
  await state.commit()
  assert.deepEqual(saves, [{ ...botSettings(), keepAppOpen: true, selectedLocalAgentIds: ['codex'], successCriteria: 'tested' }])
})

test('a live run never replaces an opened prior result', async t => {
  const fixture = rendererFixture(t)
  const run = { id: 'current', goalId: 'a', status: 'running', resultText: 'current', toolRuns: [], progress: [] }
  const { state } = fixture.mount(Panel, {
    goal, saveSettings, streamingRun: { goalId: 'a', run },
    snapshot: { runs: [{ ...run, id: 'prior', status: 'completed', resultText: 'previous' }] }
  })
  assert.equal(state.runnable, false)
  state.openRun('prior')
  assert.equal(state.activeRun.resultText, 'previous')
  state.openRun('current')
  assert.equal(state.activeRun.resultText, 'current')
})

test('a blocked Bot requires an explicit decision before submitting', async t => {
  const fixture = rendererFixture(t)
  const answers = []
  const { state } = fixture.mount(Panel, {
    goal: { ...goal, openInterventions: [{ id: 'blocker', status: 'open', questions: [{ id: 'q', options: ['Yes', 'No'] }] }] },
    saveSettings, snapshot: null, onAnswerIntervention: (...args) => answers.push(args)
  })
  state.openInterventionDialog('blocker')
  assert.equal(state.runnable, false)
  state.submitIntervention()
  assert.equal(answers.length, 0)
  state.chooseAnswer('q', 'No')
  state.submitIntervention()
  assert.deepEqual(answers, [['a', 'blocker', [{ questionId: 'q', selectedOption: 'No', customAnswer: null }]]])
})

test('Bot creation forwards selected capabilities, including an explicitly disabled browser', async t => {
  const fixture = rendererFixture(t)
  const messages = []
  const { state } = fixture.mount(Panel, { goal: null, snapshot: null, autoOpenCreate: true, saveSettings, onCreate: (...args) => messages.push(structuredClone(args)) })
  const patch = botSettings({ authMode: 'review', completionPolicy: 'until_verified', keepAppOpen: true, browserUseEnabled: false, selectedLocalAgentIds: ['codex'] })
  await state.saveBotSettings(patch)
  state.sendDialogMessage('Track releases')
  assert.deepEqual(messages[0], ['Track releases', { ...patch, providerId: null, modelId: null }])
})

const Feed = await loadSetupComponent(new URL('../src/renderer/components/chat/layout/BotActivityFeed.vue', import.meta.url))
const Composer = await loadSetupComponent(new URL('../src/renderer/components/chat/layout/BotComposer.vue', import.meta.url))

test('inline composer respects IME, newlines and busy state, and preserves drafts until sent', t => {
  const sends = []
  const { state, props } = rendererFixture(t).mount(Composer, { onSend: text => sends.push(text) })
  state.inputText = '  review  '
  for (const event of [{ isComposing: true }, { keyCode: 229 }, { shiftKey: true }, { altKey: true }]) {
    state.onEnter({ ...event, preventDefault: () => assert.fail('intercepted an editing key') })
  }
  props.busy = true
  state.send()
  assert.equal(state.inputText, '  review  ')
  props.busy = false
  state.focus('the next release')
  state.onEnter({ preventDefault () {} })
  state.send()
  assert.deepEqual(sends, ['review\nthe next release'])
  assert.equal(state.inputText, '')
})

test('sending from activity opens chat, isolates Bot drafts and clears an obsolete question', async t => {
  const sends = []
  const decisions = []
  const { state, props } = rendererFixture(t).mount(Panel, {
    goal: { ...goal, openInterventions: [{ id: '1', status: 'open', questions: [{ id: 'q' }] }] }, saveSettings,
    snapshot: { changeSets: ['a', 'b'].map(goalId => ({ goalId, status: 'draft' })), runs: [{ id: 'foreign', goalId: 'b' }] },
    onSendMessage: (...args) => sends.push(args), onAnswerIntervention: (...args) => decisions.push(args)
  })
  assert.equal(state.view, 'activity')
  assert.equal(state.runs.length, 0)
  assert.equal(state.draftChangeSets.length, 1)
  state.sendDialogMessage('  revise timing  ')
  assert.equal(state.view, 'chat')
  assert.deepEqual(sends, [['a', 'revise timing']])
  state.openInterventionDialog('1')
  state.chooseAnswer('q', 'Yes')
  props.goal = { ...goal, openInterventions: [{ id: '2', status: 'open', questions: [{ id: 'q' }] }] }
  await flush()
  state.submitIntervention()
  assert.equal(state.activeDialog, null)
  assert.deepEqual(decisions, [])
  props.goal = { ...goal, id: 'b' }
  await flush()
  assert.equal(state.view, 'activity')
  assert.deepEqual(state.selectedAnswers, {})
})

test('activity shows recent tool steps, resets expansion between runs and searches earlier evidence', async t => {
  const toolRuns = Array.from({ length: 6 }, (_, i) => ({ id: i, name: 'read', status: i === 5 ? 'running' : 'completed', progress: [{ stage: 'file ' + i }] }))
  const current = { id: 'now', status: 'running', toolRuns, startedAt: '2026-12-15T02:00:00Z' }
  const prior = { id: 'past', status: 'completed', toolRuns: [{ name: 'mcp__CI__coverage' }], evidence: ['Orders 74%'], startedAt: '2026-12-14T01:00:00Z' }
  const { props, state } = rendererFixture(t).mount(Feed, { goal, running: true, reviews: [], runs: [current, prior] })
  assert.equal(state.summary, 'read · file 5')
  assert.notEqual(state.actionLabel('run_local_agent'), 'run_local_agent')
  assert.deepEqual(state.visibleSteps.map(item => item.id), [2,3,4,5])
  state.moreSteps = true
  assert.equal(state.visibleSteps.length, 6)
  for (const query of ['74%', 'ci', '2026-12-14', 'orders']) {
    state.query = query
    assert.deepEqual(state.previous.map(item => item.id), ['past'])
  }
  state.query = 'absent'
  assert.equal(state.previous.length, 0)
  props.runs = [{ ...current, id: 'next' }, current, prior]
  await flush()
  assert.equal(state.moreSteps, false)
})
