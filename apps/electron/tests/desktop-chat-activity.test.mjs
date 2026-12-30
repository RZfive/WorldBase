import assert from 'node:assert/strict'
import test from 'node:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { WebConversations } from '../electron/main-process/web-conversations.ts'
import { ChatHistoryStorage } from '../src/main/settings/chat-history-storage.ts'
import { flush, loadSetupComponent, rendererFixture } from './helpers/renderer-fixture.mjs'
import { desktopChatOpenRequest, syncDesktopResults } from '../src/renderer/components/chat/panel/desktop-activity.ts'
import { sharedChatPanelState as chat, cleanupSharedChatPanelResources } from '../src/renderer/components/chat/panel/shared-state.ts'
import { desktopCounts, desktopTargetKey } from '../src/shared/desktop-notifications.ts'
import { automationTools } from '../electron/main-process/ai/automation-tool.ts'

const panel = await loadSetupComponent(new URL('../src/renderer/components/chat/panel/ChatPanelContainer.vue', import.meta.url))
const dock = await loadSetupComponent(new URL('../src/renderer/components/app/DockBar.vue', import.meta.url))

const record = (id, overrides = {}) => ({
  id, title: id, updatedAt: '2026-01-01T00:00:00Z', messages: [{ role: 'assistant', content: 'private' }], ...overrides
})

async function mountChat (t, overrides = {}) {
  t.after(() => {
    cleanupSharedChatPanelResources()
    desktopChatOpenRequest.value = null
    syncDesktopResults([])
    chat.botReportRequest.value = null
    chat.streamingConversationIds.clear()
    chat.backgroundStreamMessages.clear()
    chat.pendingAuthRequestsByConversation.clear()
    chat.pendingAskUserRequestsByConversation.clear()
    chat.conversationResults.clear()
  })
  const fixture = rendererFixture(t)
  const publications = []
  const records = [record('chat'), record('agent', { agentId: 'helper' }), record('room', { groupId: 'online:group' })]
  const actions = {}
  const api = fixture.window.electronAPI = {
    desktopNotifications: {
      publish: (rows, visible) => publications.push({ rows, visible }),
      onHistoryChanged: listener => {
        actions.history = listener
        return () => { delete actions.history }
      }
    },
    listConversations: async () => records.slice(),
    getConversation: async id => records.find(row => row.id === id),
    saveConversation: async row => { records.push(row); return { success: true, summary: row } },
    listAgents: async () => [{ id: 'helper', name: 'Helper' }],
    listAgentGroups: async () => [],
    listChannelBindings: async () => [],
    listLongTermGoals: async () => [{ id: 'bot', title: 'Bot', openInterventions: [] }],
    getOnlineGroupState: async () => ({
      identity: { instanceId: 'self' }, discovery: { peers: [] },
      groups: [{ id: 'group', name: 'Group', members: [], messages: [], delegations: [], joinRequests: [] }],
      mentionGroupIds: ['group']
    }),
    setOnlineGroupViewed: async () => {},
    ...overrides
  }
  chat.conversationsLoaded.value = false
  chat.conversations.value = []
  chat.longTermGoals.value = []
  const { app, state, props } = fixture.mount(panel, { visible: true })
  state.newConversation()
  await flush()
  return { ...fixture, state, props, app, api, actions, records, publications, latest: () => publications.at(-1) }
}

test('one destination per conversation, Bot or real online group with all reasons preserved', async t => {
  const { latest, app, actions } = await mountChat(t)
  chat.conversationResults.set('chat', { outcome: 'failed', unread: true })
  chat.conversationResults.set('agent', { outcome: 'stopped', unread: true })
  chat.conversationResults.set('room', { outcome: 'completed', unread: true })
  chat.conversationResults.set('deleted', { outcome: 'completed', unread: true })
  chat.pendingAskUserRequestsByConversation.set('chat', [{ questions: [{ question: 'private' }] }])
  chat.pendingAuthRequestsByConversation.set('agent', [{ reviewStatus: 'reviewing' }])
  chat.streamingConversationIds.add('chat')
  chat.longTermGoals.value[0].openInterventions = [{ status: 'open', severity: 'authorization' }]
  await flush()
  const rows = latest().rows
  const byId = Object.fromEntries(rows.map(item => [desktopTargetKey(item.target), item]))
  assert.equal(rows.length, 4)
  assert.deepEqual(desktopCounts(rows), { attentionCount: 2, unreadCount: 1, runningCount: 1, badgeCount: 3 })
  assert.equal(byId['conversation:chat'].attention, 'ask')
  assert.equal(byId['conversation:chat'].failed, true)
  assert.equal(byId['conversation:chat'].running, true)
  assert.equal(byId['conversation:agent'].running, true)
  assert.equal(byId['conversation:agent'].unread, false)
  assert.equal(byId['group:group'].mentioned, true)
  assert.equal(byId['group:group'].unread, true)
  assert.equal(byId['bot:bot'].attention, 'auth')
  assert.doesNotMatch(JSON.stringify(rows), /private/)
  chat.pendingAskUserRequestsByConversation.clear()
  await flush()
  assert.equal(desktopCounts(latest().rows).unreadCount, 2)
  assert.equal(desktopCounts(latest().rows).badgeCount, 3)
  app.unmount()
  assert.equal(actions.history, undefined)
  assert.equal(latest().visible, null)
  assert.equal(latest().rows.length, 4)
})

test('reads require focus and the latest visible reply, and leave unrelated and pending rows intact', async t => {
  const { state, props, latest, window, document } = await mountChat(t)
  await state.loadConversation('chat')
  props.visible = false
  state.messageListRef = { readingLatest: true }
  chat.conversationResults.set('chat', { outcome: 'completed', unread: true })
  chat.conversationResults.set('agent', { outcome: 'completed', unread: true })
  chat.pendingAuthRequestsByConversation.set('chat', [{}])
  await flush()
  assert.equal(latest().visible, null)
  document.hasFocus = () => false
  window.dispatchEvent({ type: 'blur' })
  props.visible = true
  await flush()
  assert.equal(latest().visible, null)
  state.messageListRef.readingLatest = false
  document.hasFocus = () => true
  window.dispatchEvent({ type: 'focus' })
  await flush()
  assert.equal(chat.conversationResults.get('chat').unread, true)
  state.messageListRef.readingLatest = true
  await flush()
  assert.equal(latest().visible, 'conversation:chat')
  assert.equal(chat.conversationResults.has('chat'), false)
  assert.equal(chat.conversationResults.get('agent').unread, true)
  assert.equal(latest().rows.find(row => row.target.id === 'chat').attention, 'auth')
})

test('quick history refresh and handoff preserve unsent draft text and attachments', async t => {
  const { state, records, actions, latest } = await mountChat(t)
  state.inputText = 'draft for my main window'
  state.pendingFiles.push({ id: 'file' })
  state.pendingImages.push({ base64: 'photo' })
  const quick = record('quick-new')
  records.push(quick)
  actions.history(quick.id)
  await flush()
  assert.equal(state.currentConversationId, null)
  assert.equal(state.inputText, 'draft for my main window')
  assert.ok(state.conversationSidebarItems.some(item => item.id === quick.id))
  let scrolled = 0
  state.messageListRef = { readingLatest: true, scrollToBottom () { scrolled++ } }
  desktopChatOpenRequest.value = { kind: 'conversation', id: quick.id, refresh: true }
  await flush()
  const blank = records.at(-1)
  assert.notEqual(blank.id, quick.id)
  assert.deepEqual(blank.messages, [])
  assert.doesNotMatch(JSON.stringify(blank), /draft for my main window|photo/)
  assert.equal(state.currentConversationId, quick.id)
  assert.equal(latest().visible, 'conversation:quick-new')
  assert.equal(scrolled, 1)
  assert.equal(state.inputText, '')
  assert.equal(state.pendingFiles.length, 0)
  state.inputText = 'follow-up'
  quick.messages = [{ role: 'assistant', content: 'new version' }]
  actions.history(quick.id)
  await flush()
  assert.equal(state.inputText, 'follow-up')
  assert.equal(state.messages.at(-1).content, 'new version')
  await state.loadConversation(blank.id)
  assert.equal(state.inputText, 'draft for my main window')
  assert.equal(state.pendingFiles[0].id, 'file')
  assert.equal(state.pendingImages[0].base64, 'photo')
})

test('the desktop picks up browser chats and replies without changing the active view or leaking unsent drafts', async t => {
  const root = mkdtempSync(join(tmpdir(), 'wb-chat-handoff-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const db = new ChatHistoryStorage(root)
  const { state, actions } = await mountChat(t, {
    listConversations: async () => db.list(),
    getConversation: async id => db.get(id)
  })
  const answer = Promise.withResolvers()
  const finished = Promise.withResolvers()
  const calls = []
  const web = new WebConversations({
    history: () => db,
    provider: () => ({ providerId: 'local', model: 'demo' }),
    desktopRun: () => undefined,
    streamId: () => 'test-stream',
    changed: id => {
      actions.history(id)
      if (!web.busy(id)) finished.resolve()
    },
    async *stream (messages) {
      calls.push(messages)
      yield { type: 'token', content: '部分结果' }
      yield { type: 'done', message: { content: await answer.promise } }
    }
  })
  state.inputText = '未命名的本机草稿'
  const { id } = await web.request({ op: 'send', text: '网页发起' })
  await flush()
  assert.equal(state.currentConversationId, null)
  assert.equal(state.inputText, '未命名的本机草稿')
  assert.equal(state.conversationSidebarItems.find(row => row.id === id)?.title, '网页发起')
  state.inputText = ''
  await state.loadConversation(id)
  assert.deepEqual(state.messages.map(m => m.content), ['网页发起'])
  state.inputText = '电脑上还没有发送的补充'
  state.pendingFiles.push({ id: 'draft-attachment' })
  answer.resolve('最后结果')
  await finished.promise
  await flush()
  assert.equal(state.currentConversationId, id)
  assert.equal(state.inputText, '电脑上还没有发送的补充')
  assert.equal(state.pendingFiles[0]?.id, 'draft-attachment')
  assert.deepEqual(state.messages.map(m => m.content), ['网页发起', '最后结果'])
  const transcript = await web.request({ op: 'read', id })
  assert.deepEqual(transcript.messages.map(m => m.text), ['网页发起', '最后结果'])
  assert.deepEqual(calls[0].map(m => m.content), ['网页发起'])
  assert.doesNotMatch(JSON.stringify([db.get(id), transcript]), /电脑上还没有发送的补充|draft-attachment|未命名的本机草稿/)
})

test('a failed draft save or deleted notification target preserves the current composer', async t => {
  const { state } = await mountChat(t, { saveConversation: async () => { throw new Error('disk full') } })
  state.inputText = 'keep me'
  desktopChatOpenRequest.value = { kind: 'conversation', id: 'deleted' }
  await flush()
  assert.equal(state.currentConversationId, null)
  desktopChatOpenRequest.value = { kind: 'conversation', id: 'chat' }
  await flush()
  assert.equal(state.currentConversationId, null)
  assert.equal(state.inputText, 'keep me')
  assert.match(state.uploadFeedback, /disk full/)
  assert.equal(desktopChatOpenRequest.value, null)
})

test('clicks resolve raw group and Bot ids and wait for startup history', async t => {
  const catalog = Promise.withResolvers()
  const { state } = await mountChat(t, { listConversations: () => catalog.promise })
  const views = []
  state.conversationSidebarRef = { showView: view => views.push(view) }
  desktopChatOpenRequest.value = { kind: 'group', id: 'group' }
  await flush()
  assert.equal(state.currentConversationId, null)
  assert.deepEqual(views, [])
  catalog.resolve([record('room', { groupId: 'online:group' })])
  await flush()
  assert.equal(state.currentConversationId, 'room')
  assert.equal(state.selectedGroupId, 'online:group')
  desktopChatOpenRequest.value = { kind: 'bot', id: 'bot' }
  await flush()
  assert.equal(state.currentLongTermGoal.id, 'bot')
  assert.deepEqual(views, ['groups', 'longTermGoals'])
})

test('desktop chat clicks select the matching sidebar shortcut or ordinary history', async t => {
  const { state } = await mountChat(t)
  const views = []
  state.conversationSidebarRef = { showView: view => views.push(view) }
  for (const id of ['agent', 'room', 'chat', 'deleted']) {
    desktopChatOpenRequest.value = { kind: 'conversation', id }
    await flush()
  }
  assert.deepEqual(views, ['agents', 'groups', 'all'])
})

test('in-app Dock separates chat, studio and automation, caps only the rendered number', t => {
  const fixture = rendererFixture(t)
  const { state, props } = fixture.mount(dock, {
    currentView: 'chat', showLaunchpad: false, runningApps: new Map(), pinnedApps: [], embeddedProjectId: null,
    activity: [
      ...Array.from({ length: 103 }, (_, i) => ({ target: { kind: 'conversation', id: String(i) }, unread: true })),
      { target: { kind: 'conversation', id: '1' }, attention: 'ask' },
      { target: { kind: 'group', id: '2' }, mentioned: true },
      { target: { kind: 'report', id: '3' }, unread: true },
      { target: { kind: 'studio', id: '4' }, running: true }
    ]
  })
  assert.equal(state.dockLabels.chat.badge, '99+')
  assert.match(state.dockLabels.chat.tip, /103/)
  assert.equal(state.dockLabels.automation.badge, 1)
  assert.equal(state.dockLabels.studio.badge, '')
  props.activity = [{ target: { kind: 'studio', id: '4' }, unread: true }]
  assert.equal(state.dockLabels.chat.badge, '')
  assert.equal(state.dockLabels.studio.badge, 1)
})

test('host quick chat unread decorates the sidebar without publishing a duplicate result', async t => {
  const { state, records, actions, latest, publications } = await mountChat(t)
  records.push(record('quick-1'))
  actions.history('quick-1')
  await flush()
  const count = publications.length
  syncDesktopResults([{ target: { kind: 'conversation', id: 'quick-1', refresh: true }, unread: true, failed: true }])
  await flush()
  const row = () => state.conversationSidebarItems.find(item => item.id === 'quick-1')
  assert.equal(row().unreadCount, 1)
  assert.equal(row().outcome, 'failed')
  assert.equal(publications.length, count)
  assert.equal(latest().rows.some(item => item.target.id === 'quick-1'), false)
  syncDesktopResults([])
  assert.equal(row().unreadCount, 0)
})

test('Bot report clicks prioritize a live decision, then locate the matching report after approval', async t => {
  const goal = { id: 'bot', title: 'Bot', scheduleTaskId: 'schedule', openInterventions: [] }
  const { state } = await mountChat(t, {
    listLongTermGoals: async () => [goal],
    getLongTermGoalSnapshot: async () => ({
      goals: [goal], runs: [{ goalId: 'bot', id: 'run', scheduledReportId: 'report' }], conversations: []
    })
  })
  syncDesktopResults([{ target: { kind: 'bot', id: 'bot', reportId: 'report' }, unread: true }])
  chat.pendingAuthRequestsByConversation.set('bot:bot', [{}])
  chat.botReportRequest.value = { taskId: 'schedule', reportId: 'report' }
  await flush()
  assert.equal(state.currentLongTermGoal.id, 'bot')
  assert.equal(state.goalAutoOpenRunId, null)
  assert.equal(state.longTermGoalSidebarItems[0].unreadCount, 1)
  chat.pendingAuthRequestsByConversation.clear()
  state.openSidebarRow('goals', 'bot')
  await flush()
  assert.equal(state.goalAutoOpenRunId, 'run')
})

test('a desktop Bot target from automation opens its requested historical report with the matching deliverables', async t => {
  const goal = { id: 'bot', title: 'Bot', status: 'active', openInterventions: [] }
  const run = {
    goalId: goal.id, id: 'run-old', scheduledReportId: 'receipt-old', status: 'completed',
    startedAt: '2026-06-01T00:00:00Z', outputFiles: [{ path: 'past.csv', size: 10 }]
  }
  const snapshot = {
    goals: [goal], conversations: [], reviews: [],
    runs: [{ ...run, startedAt: '2026-06-02T00:00:00Z', id: 'run-new', scheduledReportId: 'receipt-new', outputFiles: [] }, run]
  }
  const { state, mount } = await mountChat(t, {
    listLongTermGoals: async () => [goal],
    getLongTermGoalSnapshot: async () => snapshot
  })
  const bots = automationTools({
    signal: new AbortController().signal,
    longTermGoalService: { getGoal: () => goal, getSnapshot: () => snapshot },
    openTarget: target => {
      desktopChatOpenRequest.value = target
      return true
    }
  }).find(tool => tool.definition.name === 'manage_long_term_goals')
  await bots.handler({ action: 'open', goalId: goal.id, reportId: run.scheduledReportId })
  await flush()
  assert.equal(state.currentLongTermGoal.id, goal.id)
  assert.equal(state.goalAutoOpenRunId, run.id)
  assert.equal(desktopChatOpenRequest.value, null)
  const botPanel = await loadSetupComponent(new URL('../src/renderer/components/chat/layout/LongTermGoalPanel.vue', import.meta.url))
  const { state: view } = mount(botPanel, {
    goal: state.currentLongTermGoal, snapshot: state.longTermGoalSnapshot,
    goalAutoOpenRunId: state.goalAutoOpenRunId, saveSettings: async () => {}
  })
  assert.equal(view.activeDialog, 'run')
  assert.equal(view.activeRun.id, run.id)
  assert.deepEqual(view.activeRun.outputFiles, run.outputFiles)
})

test('Bot report receipts only acknowledge the current visible and finished run', async t => {
  const component = await loadSetupComponent(new URL('../src/renderer/components/chat/layout/BotRunReport.vue', import.meta.url))
  const { window, document, mount } = rendererFixture(t)
  const reads = []
  t.after(() => syncDesktopResults([]))
  document.hasFocus = () => false
  window.electronAPI = { desktopNotifications: { viewed: target => reads.push(target) } }
  const target = { kind: 'bot', id: 'bot', reportId: 'latest' }
  const run = { id: 'run', status: 'completed', goalId: target.id, scheduledReportId: target.reportId }
  syncDesktopResults([{ target, unread: true }])
  const { props } = mount(component, { run, botTitle: 'Bot' })
  await flush()
  assert.deepEqual(reads, [])
  props.run = { ...run, scheduledReportId: 'older' }
  document.hasFocus = () => true
  window.dispatchEvent({ type: 'focus' })
  await flush()
  assert.deepEqual(reads, [])
  props.run = { ...run, status: 'running' }
  await flush()
  assert.deepEqual(reads, [])
  props.run = run
  await flush()
  assert.deepEqual(reads, [target])
})

test('a persisted Bot unread arriving after the conversation list is part of the first snapshot', async t => {
  const goals = Promise.withResolvers()
  chat.conversationResults.set('bot:bot', { outcome: 'completed', unread: true })
  const { publications } = await mountChat(t, { listLongTermGoals: () => goals.promise })
  assert.equal(publications.length, 0)
  goals.resolve([{ id: 'bot', title: 'Bot', openInterventions: [] }])
  await flush()
  assert.equal(publications[0].rows.find(row => row.target.kind === 'bot').unread, true)
})

test('leaving a Bot keeps its unsent text scoped to that desk in this window', async t => {
  const composer = await loadSetupComponent(new URL('../src/renderer/components/chat/layout/BotComposer.vue', import.meta.url))
  const fixture = rendererFixture(t)
  const drafts = new Map()
  const open = draftKey => fixture.mount(composer, { draftKey }, [app => app.provide('botComposerDrafts', drafts)])
  const bot = open('first')
  bot.state.inputText = 'unsent'
  bot.app.unmount()
  assert.equal(open('second').state.inputText, '')
  assert.equal(open('first').state.inputText, 'unsent')
})
