import assert from 'node:assert/strict'
import test from 'node:test'
import { botSettings } from '../src/renderer/components/chat/panel/bot-settings.ts'
import { DEFAULT_LOCALE, messages } from '../src/locales/index.ts'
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

test('a Bot composer exposes stop for a reply, draft or replan but not for committing settings or launching a run', t => {
  const { state, props } = rendererFixture(t).mount(Panel, { goal, saveSettings, snapshot: null, loading: true })
  assert.equal(state.streaming, false)
  props.streamingAdjust = { message: {}, userContent: 'run' }
  assert.equal(state.streaming, true)
  props.streamingAdjust = null
  props.streamingReplan = { goalId: 'a', message: {} }
  assert.equal(state.streaming, true)
  props.goal = null
  props.streamingReplan = null
  props.streamingCreate = { message: {}, userContent: 'create' }
  assert.equal(state.streaming, true)
  props.streamingCreate = null
  props.confirmingCreation = true
  assert.equal(state.streaming, false)
  assert.equal(state.busy, true)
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
  let creationSettings
  const props = {
    goal: null, snapshot: null, autoOpenCreate: true, saveSettings,
    'onUpdate:creationSettings': value => { creationSettings = value },
    onCreate: (...args) => messages.push(structuredClone(args))
  }
  const { state, app } = fixture.mount(Panel, props)
  const patch = botSettings({ authMode: 'review', completionPolicy: 'until_verified', keepAppOpen: true, browserUseEnabled: false, selectedLocalAgentIds: ['codex'] })
  await state.saveBotSettings(patch)
  state.sendDialogMessage('Track releases')
  assert.deepEqual(messages[0], ['Track releases', { ...patch, providerId: null, modelId: null }])
  app.unmount()
  const resumed = fixture.mount(Panel, { ...props, creationSettings, createConversationHistory: [{ role: 'user', content: 'Track releases' }] })
  resumed.state.sendDialogMessage('Check daily')
  assert.deepEqual(messages[1], ['Check daily', messages[0][1]])
})

test('Bot setup keeps creation guidance through clarification and review and offers a plan only on completed draft replies', t => {
  const labels = messages[DEFAULT_LOCALE].chatUi.botDesk
  const sends = []
  const { props, state } = rendererFixture(t).mount(Panel, {
    goal: null, snapshot: null, saveSettings, creationSettings: { browserUseEnabled: false },
    onCreate: (...args) => sends.push(structuredClone(args))
  })
  assert.equal(state.creationPrompt, labels.createPrompt)
  state.requestCreationPlan()
  const reply = { role: 'assistant', content: 'What time?', blocks: [{ kind: 'content', content: 'What time?' }] }
  props.createConversationHistory = [{ role: 'user', content: 'Daily brief' }, reply]
  assert.equal(state.creationPrompt, labels.clarifyPrompt)
  assert.equal(state.canRequestPlan, true)
  props.streamingCreate = { message: {}, userContent: 'Update' }
  state.requestCreationPlan()
  props.streamingCreate = null
  state.requestCreationPlan()
  assert.equal(sends.length, 1)
  assert.equal(sends[0][0], labels.requestPlan)
  assert.equal(sends[0][1].requestProposal, true)
  assert.equal(sends[0][1].browserUseEnabled, false)
  props.pendingCreationConfirm = { changeSet: { id: 'proposal' } }
  assert.equal(state.creationPrompt, labels.revisePrompt)
  state.requestCreationPlan()
  props.pendingCreationConfirm = null
  props.createConversationHistory = [{ ...reply, blocks: [...reply.blocks, { kind: 'error' }] }]
  state.requestCreationPlan()
  props.createConversationHistory = [reply]
  props.goal = goal
  assert.equal(state.creationPrompt, undefined)
  state.requestCreationPlan()
  assert.equal(sends.length, 1)
})

const Feed = await loadSetupComponent(new URL('../src/renderer/components/chat/layout/BotActivityFeed.vue', import.meta.url))
const ChatInput = await loadSetupComponent(new URL('../src/renderer/components/chat/layout/ChatInput.vue', import.meta.url))
const Composer = await loadSetupComponent(new URL('../src/renderer/components/chat/layout/BotComposer.vue', import.meta.url))

test('inline composer respects IME, newlines and busy state, and preserves drafts until sent', t => {
  const sends = []
  const fixture = rendererFixture(t)
  const { state, props } = fixture.mount(Composer, { onSend: text => sends.push(text) })
  const input = fixture.mount(ChatInput, { embedded: true, attachments: true, modelValue: '  review  ', onSend: state.send })
  state.inputText = '  review  '
  for (const event of [{ isComposing: true }, { keyCode: 229 }, { shiftKey: true }, { altKey: true }]) {
    input.state.handleKeydown({ key: 'Enter', ...event, preventDefault: () => assert.fail('intercepted an editing key') })
  }
  props.busy = true
  state.send()
  assert.equal(state.inputText, '  review  ')
  props.busy = false
  state.focus('the next release')
  input.state.handleKeydown({ key: 'Enter', preventDefault () {} })
  assert.equal(sends.length, 1)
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
  assert.equal(state.view, 'chat')
  state.view = 'activity'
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
  state.view = 'activity'
  props.goal = { ...goal, id: 'b' }
  await flush()
  assert.equal(state.view, 'chat')
  assert.deepEqual(state.selectedAnswers, {})
})

test('activity shows recent tool steps, resets expansion between runs and searches earlier evidence', async t => {
  const toolRuns = Array.from({ length: 6 }, (_, i) => ({ id: i, name: 'read', status: i === 5 ? 'running' : 'completed', progress: [{ stage: 'file ' + i }] }))
  const current = { id: 'now', status: 'running', toolRuns, startedAt: '2026-12-15T02:00:00Z' }
  const prior = { id: 'past', status: 'completed', toolRuns: [{ name: 'mcp__CI__coverage', input: [{ key: 'query', value: 'tools-summary' }] }], evidence: ['Orders 74%'], startedAt: '2026-12-14T01:00:00Z' }
  const { props, state } = rendererFixture(t).mount(Feed, { goal, running: true, reviews: [], runs: [current, prior] })
  assert.equal(state.summary, '读取 · file 5')
  assert.notEqual(state.actionLabel('run_local_agent'), 'run_local_agent')
  assert.deepEqual(state.visibleSteps.map(item => item.id), [2,3,4,5])
  state.moreSteps = true
  assert.equal(state.visibleSteps.length, 6)
  for (const query of ['74%', 'ci', '2026-12-14', 'orders', 'tools-summary']) {
    state.query = query
    assert.deepEqual(state.previous.map(item => item.id), ['past'])
  }
  state.query = 'absent'
  assert.equal(state.previous.length, 0)
  props.runs = [{ ...current, id: 'next' }, current, prior]
  await flush()
  assert.equal(state.moreSteps, false)
})

test('the main chat focuses on recent exchanges and keeps prior turns and their tool details in history', async t => {
  const date = minutes => new Date(Date.UTC(2026, 10, 1, 0, minutes)).toISOString()
  const exchange = (i, offset = i * 2) => [
    { id: 'a' + i, role: 'assistant', goalId: 'a', content: 'Answer ' + i, createdAt: date(offset + 1), toolRuns: [{ id: i, name: 'tool' }] },
    { id: 'u' + i, role: 'user', goalId: 'a', content: 'Same question', createdAt: date(offset) }
  ]
  const conversations = [4, 3, 2, 1].flatMap(i => exchange(i))
  const { state, props } = rendererFixture(t).mount(Panel, { goal, snapshot: { conversations }, saveSettings })
  assert.equal(state.view, 'chat')
  assert.deepEqual(state.focusedTurns.map(turn => turn.id), ['a4', 'u4', 'a3', 'u3', 'a2', 'u2'])
  assert.equal(state.adjustMessages[0].content, 'Same question')
  assert.notEqual(state.adjustMessages[0], state.adjustMessages[2])
  assert.deepEqual(state.adjustMessages.at(-1).blocks.map(block => block.kind), ['content'])
  assert.equal(state.conversations[0].toolRuns.length, 1)
  const decision = { goalId: goal.id, source: 'conversation', sourceTurnId: 'a4', status: 'approved' }
  props.snapshot = {
    conversations,
    capabilityRequests: [decision, { ...decision, status: 'rejected' }, { ...decision, sourceTurnId: 'a3' }]
  }
  assert.equal(state.latestDecision.text, '已允许 1 项 · 已拒绝 1 项')
  props.snapshot = { conversations: [...exchange(5, 70), ...conversations] }
  await flush()
  assert.deepEqual(state.adjustMessages.map(m => m.content), ['Same question', 'Answer 5'])
  assert.equal(state.conversations.length, 10)
  assert.equal(state.latestDecision, null)
  props.goal = { ...goal, lastRunAt: date(90), progressSummary: 'Done' }
  await flush()
  assert.equal(state.adjustMessages.length, 2, 'a live completion does not take over the active conversation')
  props.goal = { ...goal, id: 'b' }
  await flush()
  assert.equal(state.adjustMessages.length, 0)
  props.goal = { ...goal, lastRunAt: date(90), progressSummary: 'Done' }
  await flush()
  assert.equal(state.adjustMessages.length, 0)
  assert.equal(state.recentProgress, 'Done')
  assert.equal(state.conversations.length, 10)
  state.openRun('old-report', { goalId: 'a', id: 'old-report', resultText: 'Archived' })
  assert.equal(state.activeRun.resultText, 'Archived')
  state.closeDialog()
  assert.equal(state.activeRun, null)
})

test('choosing a folder prepares a removable path, never saves settings or sends on its own', async t => {
  const fixture = rendererFixture(t)
  const attempts = [null, '/reports', '/reports', new Error('Unavailable')]
  fixture.window.electronAPI = {
    pickBotExtraFolder: async () => {
      const path = attempts.shift()
      if (path instanceof Error) throw path
      return path
    }
  }
  const sends = []
  const { state } = fixture.mount(Composer, { onSend: text => sends.push(text) })
  await state.pickFolder()
  state.send()
  assert.deepEqual(sends, [])
  await state.pickFolder()
  await state.pickFolder()
  assert.deepEqual(sends, [])
  assert.deepEqual(state.folders, ['/reports'])
  state.inputText = 'Summarize daily'
  state.send()
  assert.match(sends[0], /Summarize daily.*只读.*待确认.*\/reports/s)
  assert.equal(state.folders.length, 0)
  await state.pickFolder()
  assert.match(state.uploadFeedback, /Unavailable/)
})

const Confirmation = await loadSetupComponent(new URL('../src/renderer/components/chat/layout/GoalCreationConfirmCard.vue', import.meta.url))
test('creation card validates edited timing, separates run-now from approvals and resets choices on revision', async t => {
  const schedule = { kind: 'daily', timeOfDay: '08:15' }
  const change = { id: 'p', goalId: 'draft', sourceTurnId: 'answer', after: {
    schedule, upcomingSchedule: [{ title: 'Old slot', at: '2027-12-01T08:15:00Z' }]
  } }
  const events = []
  const { state, props } = rendererFixture(t).mount(Confirmation, {
    change, proposal: { title: 'News' },
    requests: [{ id: 'rule', goalId: 'draft', source: 'conversation', sourceTurnId: 'answer', status: 'pending' }],
    onConfirm: (...args) => events.push(JSON.parse(JSON.stringify(args)))
  })
  state.confirm()
  assert.deepEqual(events, [[[]]])
  assert.equal(state.details.length, 1)
  state.setSchedule({ schedule: { kind: 'weekly', weekdays: [5], timeOfDay: '17:35' }, automationMode: 'scheduled' })
  assert.equal(state.details.length, 0)
  state.runNow = true
  assert.equal(state.confirmLabel, messages[DEFAULT_LOCALE].chatUi.botDesk.createAndRun)
  state.scheduleValid = false
  state.confirm()
  assert.equal(events.length, 1)
  state.scheduleValid = true
  state.confirm()
  assert.deepEqual(events.at(-1), [[], { schedule: { kind: 'weekly', weekdays: [5], timeOfDay: '17:35' }, automationMode: 'scheduled', runNow: true }])
  state.setSchedule({ schedule, automationMode: 'scheduled' })
  assert.equal(state.details.length, 1)
  state.toggleAll()
  state.confirm()
  assert.deepEqual(events.at(-1), [['rule'], { runNow: true }])
  state.setSchedule({ schedule, automationMode: 'on_demand' })
  state.confirm()
  assert.equal(events.at(-1)[1].automationMode, 'on_demand')
  props.change = { ...change, id: 'next' }
  await flush()
  state.confirm()
  assert.deepEqual(events.at(-1), [[]])
})

test('creation card previews only goal and time suggestions, validates edits and keeps immediate runs opt-in', async t => {
  const schedule = { kind: 'weekly', weekdays: [2], timeOfDay: '09:15' }
  const change = { id: 'p', goalId: 'draft', after: { schedule } }
  const metricTarget = { name: 'Followers', target: 10000, direction: 'at_least' }
  const suggestion = { metricTarget, completionPolicy: 'until_verified', fixedSchedule: true }
  const events = []
  const { state, props } = rendererFixture(t).mount(Confirmation, {
    change, proposal: { creationSuggestion: { ...suggestion, authMode: 'auto', runNow: true } },
    onConfirm: (...args) => events.push(JSON.parse(JSON.stringify(args)))
  })
  assert.equal(state.completionPolicy, 'until_verified')
  assert.equal(state.fixedSchedule, true)
  assert.equal(state.runNow, false)
  assert.deepEqual(state.metricTarget, metricTarget)
  state.confirm()
  assert.deepEqual(events, [[[], suggestion]])
  state.goalValid = false
  state.confirm()
  assert.equal(events.length, 1)
  state.goalValid = true
  state.setGoal({ completionPolicy: 'continuous', metricTarget: null })
  state.setSchedule({ schedule, automationMode: 'scheduled', fixedSchedule: false })
  state.confirm()
  assert.deepEqual(events.at(-1), [[]])
  state.runNow = true
  state.setSchedule({ schedule, automationMode: 'scheduled', fixedSchedule: true })
  assert.equal(state.runNow, false)
  state.confirm()
  assert.deepEqual(events.at(-1), [[], { fixedSchedule: true }])
  state.setSchedule({ schedule, automationMode: 'on_demand', fixedSchedule: true })
  state.confirm()
  assert.deepEqual(events.at(-1), [[], { automationMode: 'on_demand' }])
  props.change = { ...change, id: 'next' }
  await flush()
  state.confirm()
  assert.deepEqual(events.at(-1), [[], suggestion])
})

test('a checked policy request drives the displayed mode and is unchecked when the user changes it', t => {
  const change = { id: 'p', goalId: 'draft', sourceTurnId: 'answer', after: {} }
  const request = { id: 'policy', goalId: 'draft', source: 'conversation', sourceTurnId: 'answer', status: 'pending',
    kind: 'completion_policy', payload: { completionPolicy: 'until_verified', successCriteria: 'Verified' } }
  const metricTarget = { name: 'Followers', target: 10000, direction: 'at_least' }
  const events = []
  const { state } = rendererFixture(t).mount(Confirmation, {
    change, requests: [request], settings: { metricTarget }, proposal: { creationSuggestion: { completionPolicy: 'until_verified' } },
    onConfirm: (...args) => events.push(JSON.parse(JSON.stringify(args)))
  })
  assert.equal(state.completionPolicy, 'continuous')
  state.confirm()
  assert.deepEqual(events.at(-1), [[]])
  state.toggleAll()
  assert.equal(state.completionPolicy, 'until_verified')
  assert.equal(state.criteria, 'Verified')
  state.setGoal({ completionPolicy: 'until_verified', metricTarget: null })
  state.confirm()
  assert.deepEqual(events.at(-1), [['policy'], { metricTarget: null }])
  state.toggleAll()
  assert.equal(state.completionPolicy, 'continuous')
  assert.equal(state.criteria, undefined)
  state.toggleAll()
  state.setGoal({ completionPolicy: 'continuous', metricTarget })
  assert.deepEqual(state.approved, [])
  state.confirm()
  assert.deepEqual(events.at(-1), [[]])
})

test('the plan only approves explicitly selected settings belonging to the displayed turn', async t => {
  const change = { id: 'p', goalId: 'a', sourceTurnId: 'answer', after: { schedule: { kind: 'daily', timeOfDay: '08:15' } } }
  const request = { goalId: 'a', source: 'conversation', sourceTurnId: 'answer', status: 'pending', kind: 'trigger',
    payload: { kind: 'webhook', token: 'hidden' } }
  const requests = [{ ...request, id: 'valid' }, { ...request, id: 'foreign', goalId: 'b' },
    { ...request, id: 'old', sourceTurnId: 'old' }, { ...request, id: 'run', source: 'run' },
    { ...request, id: 'handled', status: 'rejected' }]
  const { state, props } = rendererFixture(t).mount(Confirmation, { change, requests })
  assert.equal(state.schedule, '每天 08:15')
  assert.deepEqual(state.approved, [])
  assert.deepEqual(state.requests.map(item => item.id), ['valid'])
  assert.doesNotMatch(state.describeBotRequest(request, state.t), /hidden/)
  state.toggleAll()
  assert.deepEqual(state.selected, ['valid'])
  state.toggleAll()
  assert.deepEqual(state.selected, [])
  state.selected = requests.map(item => item.id)
  assert.deepEqual(state.approved, ['valid'])
  props.change = { ...change, id: 'new' }
  await flush()
  assert.deepEqual(state.selected, [])
})
