import assert from 'node:assert/strict'
import test from 'node:test'
import { markRaw, reactive, ref } from 'vue'
import './register-ts-hooks.mjs'
import { buildSidebarNotifications } from '../src/renderer/components/chat/layout/sidebar-notifications.ts'
import { pendingDecisionCount } from '../src/renderer/components/chat/layout/conversation-activity.ts'
import { notificationMessages } from '../src/renderer/components/chat/layout/sidebar-notification-messages.ts'
import { consumeNotificationFocus, markNotificationTarget, requestNotificationFocus, sidebarNotificationFocus } from '../src/renderer/components/chat/layout/sidebar-notification-focus.ts'
import { createChatSidebarState } from '../src/renderer/components/chat/panel/sidebar-state.ts'
import { flush, loadSetupComponent, rendererFixture } from './helpers/renderer-fixture.mjs'

const SidebarNotifications = await loadSetupComponent(new URL('../src/renderer/components/chat/layout/SidebarNotifications.vue', import.meta.url))
const ChatAttentionPanel = await loadSetupComponent(new URL('../src/renderer/components/chat/layout/ChatAttentionPanel.vue', import.meta.url))
const MessageList = await loadSetupComponent(new URL('../src/renderer/components/chat/messages/MessageList.vue', import.meta.url))
const LongTermGoalPanel = await loadSetupComponent(new URL('../src/renderer/components/chat/layout/LongTermGoalPanel.vue', import.meta.url))
const sources = { agentItems: [], groupItems: [], longTermGoalItems: [], conversationItems: [] }
const row = (id, extra) => ({ id, title: 'Item ' + id, isStreaming: false, unreadCount: 0, pendingAuthCount: 0, ...extra })
const build = (extra, now) => buildSidebarNotifications({ ...sources, ...extra }, now)
const kinds = list => list.map(item => item.kind)
const now = Date.parse('2026-11-12T09:30:00Z')

test('red count covers decisions and unseen problems, not passive progress, ordinary unread or read failures', () => {
  const source = [
    row('completed', { outcome: 'completed', unreadCount: 1 }),
    row('review', { pendingAuthCount: 1, pending: { reviewing: 1 } }),
    row('failed', { outcome: 'failed', unreadCount: 1 }),
    row('seen', { outcome: 'failed' }),
    row('partial', { outcome: 'partial', unreadCount: 1 }),
    row('stopped', { outcome: 'stopped' }),
    row('pending', { pendingAuthCount: 4, pending: { ask: 3, reviewing: 1 }, isStreaming: true }),
    row('working', { isStreaming: true })
  ]
  const before = structuredClone(source)
  const result = build({ conversationItems: source })
  assert.equal(pendingDecisionCount(source.find(item => item.id === 'review')), 0)
  assert.equal(pendingDecisionCount(source.find(item => item.id === 'pending')), 3)
  assert.deepEqual(kinds(result.attention), ['ask', 'failed', 'partial'])
  assert.equal(result.attention[0].count, 3)
  assert.deepEqual(kinds(result.running), ['reviewing', 'running'])
  assert.deepEqual(kinds(result.unread), ['unread'])
  assert.deepEqual(result.filterable, { attention: true, running: true, unread: true })
  assert.deepEqual(source, before)
  assert.deepEqual(Object.keys(notificationMessages.en.kinds).sort(), Object.keys(notificationMessages.zh.kinds).sort())
})

test('Agent shortcuts, Bot tasks and independent branches route once without reading search data', () => {
  const history = Array.from({ length: 5000 }, (_, i) => ({
    id: String(i), unreadCount: 0, pendingAuthCount: 0, isStreaming: false,
    get title () { throw Error('idle titles must be skipped') },
    get searchText () { throw Error('search content is not notification text') }
  }))
  const input = {
    agentItems: [row('agent', { conversationId: 'a', pendingAuthCount: 1 })],
    conversationItems: [...history, row('a', { pendingAuthCount: 1 }), row('a-fork', { pendingAuthCount: 1 })],
    longTermGoalItems: [row('goal', { needsUserInput: true, pending: { intervention: 1 }, pendingAuthCount: 1, isRunning: true })]
  }
  const { attention, running } = build(input)
  assert.deepEqual(attention.map(n => n.target), [
    { type: 'agent', id: 'agent' }, { type: 'goal', id: 'goal' }, { type: 'conversation', id: 'a-fork' }
  ])
  assert.equal(running.length, 0)
})

test('LAN invitations, join requests, delegations and the last mention carry exact destinations without duplicate pending counts', () => {
  const invitation = { id: 'invite', type: 'invitation', groupId: 'room', groupName: 'Roadmap', direction: 'incoming', status: 'pending', fromName: 'Sam' }
  const join = { ...invitation, id: 'join', type: 'join-request' }
  const task = { id: 'decision', toOwnerPeerId: 'me', status: 'pending_owner_approval', task: 'sensitive command' }
  const room = {
    id: 'room', accessRole: 'admin', ownerPeerId: 'owner',
    members: [{ kind: 'human', peerId: 'me', peerName: 'Me' }, { kind: 'human', peerId: 'sam', peerName: 'Sam' }],
    messages: [
      { id: 'older', senderPeerId: 'sam', senderName: 'Sam', content: '@Me old' },
      { id: 'mention', senderPeerId: 'sam', senderName: 'Sam', content: 'hello\nthere', mentionPeerIds: ['me'] },
      { id: 'self', senderPeerId: 'me', senderName: 'Me', content: '@Me' }
    ],
    delegations: [task, { ...task, id: 'other', toOwnerPeerId: 'other' }, { ...task, id: 'done', status: 'done' }]
  }
  const lan = { identity: { instanceId: 'me' }, groups: [room], inbox: [
    invitation, join, { ...invitation, id: 'ignored', direction: 'outgoing' },
    { ...join, id: 'rejected', status: 'rejected' }, { ...join, id: 'missing', groupId: 'missing' }
  ] }
  const input = { lan, groupItems: [row('online:room', { mentioned: true, pendingAuthCount: 2, pending: { auth: 2 } })] }
  const { attention } = build(input)
  assert.deepEqual(kinds(attention), ['invite', 'join', 'delegation', 'mention'])
  assert.deepEqual(attention[1].target, { type: 'groupAction', action: 'inbox-lan', groupId: 'room', itemId: 'join' })
  assert.deepEqual(attention[2].target, { type: 'group', id: 'online:room', revealMembers: true })
  assert.deepEqual(attention[2].focus, { kind: 'delegation', groupId: 'room', id: 'decision' })
  assert.deepEqual(attention[3].focus, { kind: 'mention', groupId: 'room', id: 'mention' })
  assert.equal(attention[3].preview, 'Sam · hello there')
  assert.doesNotMatch(JSON.stringify(attention), /sensitive command/)
  room.accessRole = 'member'
  input.groupItems[0].pendingAuthCount = 1
  assert.deepEqual(kinds(build(input).attention), ['invite', 'delegation', 'mention'])
  room.messages.splice(1)
  assert.equal(build(input).attention.at(-1).focus.id, 'older')
})

test('account inbox separates specific invitations, device and browser actions and discards expired or approved controls', () => {
  const expiresAt = now / 1000 + 2
  const request = { id: 'join', groupId: 'room', purpose: 'group', expiresAt, accountName: 'Sam', safetyCode: 'hidden-code' }
  const directory = {
    requests: [request, { ...request, id: 'device', groupId: null, purpose: 'device' }, { ...request, id: 'web', purpose: 'web', groupId: null }],
    webControls: [{ id: 'control', expiresAt, approved: false, safetyCode: 'hidden-code' }, { id: 'approved', expiresAt, approved: true }]
  }
  const accountGroups = [
    row('room', { official: true, pendingAuthCount: 1, mentioned: true, unreadCount: 2,
      notificationMention: { messageId: 'mention', senderName: 'Sam', text: 'check the demo' } }),
    row('other-room', { official: true, unreadCount: 2 })
  ]
  const invitations = [{ id: 'inv', groupId: 'legacy', type: 'invitation', direction: 'incoming', status: 'pending' }]
  const input = { directory, accountGroups, invitations, groupItems: accountGroups }
  const live = build(input, now)
  assert.deepEqual(kinds(live.attention), ['invite', 'join', 'device', 'browser', 'control', 'mention'])
  assert.deepEqual(live.attention.map(n => n.target.itemId), ['inv', 'join', 'device', 'web', 'control', 'mention'])
  assert.deepEqual(live.attention.at(-1).target, { type: 'groupAction', action: 'open-online', groupId: 'room', itemId: 'mention' })
  assert.deepEqual(live.unread.map(item => item.target.groupId), ['other-room'])
  assert.equal(live.filterable.attention, false)
  assert.equal(live.expires, now + 2000)
  assert.doesNotMatch(JSON.stringify(live), /hidden-code/)
  assert.deepEqual(kinds(build(input, now + 2000).attention), ['invite', 'mention'])
  assert.equal(build({}, now + 2000).expires, Infinity)
})

test('the existing queue exposes only the matching locator, never command text or answers', () => {
  const auth = reactive(new Map([['chat', [{ requestId: 'auth', reviewStatus: 'reviewing', command: 'sensitive command' }]]]))
  const sudo = reactive(new Map([['chat', [{ requestId: 'sudo', command: 'sensitive command' }]]]))
  const ask = reactive(new Map([['chat', [{ requestId: 'ask', questions: [{ question: 'sensitive question' }] }]]]))
  const { conversationSidebarItems } = createChatSidebarState({
    t: x => x, locale: ref('en-US'), availableAgents: ref([]), availableAgentGroups: ref([]),
    conversations: ref([{ id: 'chat', title: 'Main', updatedAt: new Date(now).toISOString() }]),
    currentConversationId: ref(''), streamingConversationIds: new Set(), conversationResults: new Map(),
    pendingAuthRequestsByConversation: auth, pendingSudoPasswordRequestsByConversation: sudo, pendingAskUserRequestsByConversation: ask
  })
  const notice = () => build({ conversationItems: conversationSidebarItems.value }).attention[0]
  assert.deepEqual(notice().focus, { kind: 'request', panel: 'sudo', id: 'sudo', conversationId: 'chat' })
  assert.doesNotMatch(JSON.stringify(notice()), /sensitive/)
  sudo.clear()
  assert.equal(notice().focus.panel, 'ask')
  auth.get('chat').push({ requestId: 'human', reviewStatus: 'manual' })
  assert.deepEqual(notice().focus, { kind: 'request', panel: 'auth', id: 'human', conversationId: 'chat' })
  auth.get('chat').pop()
  assert.equal(notice().focus.panel, 'ask')
  auth.get('chat')[0].reviewStatus = 'manual'
  assert.equal(notice().focus.panel, 'auth')
  auth.clear()
  ask.clear()
  assert.equal(notice(), undefined)
})

test('real SFC opens the exact request panel without deciding, including stale navigation protection', async t => {
  t.after(() => requestNotificationFocus())
  const fixture = rendererFixture(t)
  const visits = []
  const decision = () => assert.fail('A notification must never answer or approve a request')
  const focus = { kind: 'request', panel: 'ask', id: 'ask-me', conversationId: 'conversation' }
  const { state, props } = fixture.mount(SidebarNotifications, {
    ...sources, collapsed: true, conversationItems: [row('conversation', { pendingAuthCount: 1, pending: { ask: 1 }, notificationRequest: focus })],
    onOpenNotification: target => visits.push(target)
  })
  const panel = fixture.mount(ChatAttentionPanel, {
    authRequest: { requestId: 'auth' }, requests: [{ requestId: 'different' }], items: [], isLoading: false,
    onRespondAuth: decision, onRespondSudoPassword: decision, onSubmit: decision
  })
  const events = []
  panel.state.attention = markRaw({
    isConnected: true, closest: () => null, matches: () => false, hasAttribute: () => true,
    scrollIntoView: () => events.push('scroll'), focus: () => events.push('focus'), click: decision
  })
  const snapshot = state.lists.attention[0]
  state.visit(snapshot)
  await flush()
  assert.deepEqual(visits, [{ type: 'conversation', id: 'conversation' }])
  assert.equal(panel.state.expandedPanel, 'auth')
  assert.deepEqual(events, [])
  panel.props.requests = [{ requestId: 'ask-me', conversationId: 'other' }]
  await flush()
  assert.deepEqual(events, [])
  panel.props.requests = [{ requestId: 'ask-me', conversationId: 'conversation' }]
  await flush()
  assert.equal(panel.state.expandedPanel, 'ask')
  assert.deepEqual(events, ['scroll', 'focus'])
  assert.equal(sidebarNotificationFocus.value, null)
  props.conversationItems = []
  state.visit(snapshot)
  assert.deepEqual(visits, [{ type: 'conversation', id: 'conversation' }])
})

test('focus locators expire, never revive a previous request, and skip hidden or detached elements', t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  t.after(() => requestNotificationFocus())
  const first = { kind: 'request', panel: 'auth', id: 'one', conversationId: 'chat' }
  const second = { kind: 'mention', id: 'two', groupId: 'room' }
  requestNotificationFocus(first)
  t.mock.timers.tick(5000)
  requestNotificationFocus(second)
  assert.equal(consumeNotificationFocus(first), false)
  t.mock.timers.tick(3000)
  assert.equal(sidebarNotificationFocus.value, second)
  t.mock.timers.tick(5000)
  assert.equal(sidebarNotificationFocus.value, null)
  assert.equal(markNotificationTarget({ isConnected: false }), false)
  assert.equal(markNotificationTarget({ isConnected: true, closest: () => ({}) }), false)
})

test('collapsed and short viewports keep a usable popup, restore focus on Escape and clean up listeners', async t => {
  const fixture = rendererFixture(t)
  const { window, document } = fixture
  const { state, app } = fixture.mount(SidebarNotifications, { ...sources, collapsed: true, conversationItems: [row('chat', { unreadCount: 1 })] })
  const before = document.listenerCount() + window.listenerCount()
  window.innerWidth = 250
  window.innerHeight = 226
  const box = { left: 8, width: 30, top: 87, bottom: 117 }
  let focused = false
  state.bell = markRaw({ getBoundingClientRect: () => box, focus: () => { focused = true }, contains: () => false })
  state.open()
  await flush()
  assert.equal(state.tab, 'unread')
  assert.equal(state.badge, 0)
  assert.equal(state.placement, 'full')
  assert.deepEqual([state.style.left, state.style.width, state.style.maxHeight], ['8px', '234px', '210px'])
  Object.assign(box, { top: 650, bottom: 680, left: 472 })
  Object.assign(window, { innerHeight: 700, innerWidth: 520 })
  window.dispatchEvent({ type: 'resize' })
  assert.equal(state.placement, 'above')
  assert.equal(state.style.left, '212px')
  Object.assign(box, { left: 12, right: 42, top: 335, bottom: 365 })
  window.dispatchEvent({ type: 'resize' })
  assert.equal(state.placement, 'right')
  assert.equal(state.style.left, '52px')
  window.dispatchEvent({ type: 'keydown', key: 'Escape', preventDefault () {}, stopPropagation () {} })
  await flush()
  assert.equal(focused, true)
  assert.equal(state.opened, false)
  assert.equal(document.listenerCount() + window.listenerCount(), before)
  state.open()
  await flush()
  document.dispatchEvent({ type: 'pointerdown', target: {} })
  await flush()
  assert.equal(state.opened, false)
  app.unmount()
  assert.equal(document.listenerCount() + window.listenerCount(), 0)
})

test('keyboard pagination continues at the first new row and never refocuses a dismissed list', async t => {
  const fixture = rendererFixture(t)
  const { state } = fixture.mount(SidebarNotifications, {
    ...sources, conversationItems: Array.from({ length: 90 }, (_, i) => row('c' + i, { unreadCount: 1 }))
  })
  const focused = []
  state.list = markRaw({
    querySelectorAll: () => state.rows.map((_, i) => ({ focus: () => focused.push(i) }))
  })
  state.open()
  await flush()
  assert.equal(state.rows.length, 40)
  await state.showMore()
  assert.equal(state.rows.length, 80)
  assert.deepEqual(focused, [40])
  const loading = state.showMore()
  state.close()
  await loading
  assert.deepEqual(focused, [40])
})

test('cold requests wait for the dock to become interactive and a new action cancels stale focus', async t => {
  const fixture = rendererFixture(t)
  const original = globalThis.MutationObserver
  t.after(() => { requestNotificationFocus(); globalThis.MutationObserver = original })
  let blocked = true
  let resume
  let focuses = 0
  globalThis.MutationObserver = class {
    constructor (fn) { resume = fn }
    observe () {}
    disconnect () {}
  }
  const focus = { kind: 'request', panel: 'auth', id: 'auth', conversationId: 'chat' }
  const { state } = fixture.mount(ChatAttentionPanel, {
    authRequest: { requestId: 'auth', conversationId: 'chat' },
    requests: [], items: [], isLoading: false,
    onRespondAuth: () => assert.fail('Never approve on focus')
  })
  state.attention = markRaw({
    isConnected: true, closest: () => blocked ? {} : null, matches: () => false,
    hasAttribute: () => true, scrollIntoView () {}, focus () { focuses++ }
  })
  requestNotificationFocus(focus)
  await flush()
  assert.equal(focuses, 0)
  blocked = false
  resume()
  await flush()
  assert.equal(focuses, 1)
  blocked = true
  requestNotificationFocus(focus)
  await flush()
  fixture.document.dispatchEvent({ type: 'pointerdown' })
  blocked = false
  resume()
  assert.equal(focuses, 1)
  assert.equal(sidebarNotificationFocus.value, null)
})

test('several Bot interventions highlight exactly the requested decision and preserve an unfinished answer', async t => {
  t.after(() => requestNotificationFocus())
  const fixture = rendererFixture(t)
  const openInterventions = ['a', 'b'].map(id => ({
    id, title: 'Question ' + id, status: 'open', severity: 'decision', createdAt: new Date(now).toISOString(),
    questions: [{ id: 'first', options: ['Yes', 'No'] }, { id: 'second', options: ['Yes', 'No'] }]
  }))
  const goal = { id: 'bot', title: 'Test', status: 'active', openInterventions, nextTasks: [] }
  const { longTermGoalSidebarItems } = createChatSidebarState({
    t: x => x, locale: ref('en-US'), availableAgents: ref([]), availableAgentGroups: ref([]),
    longTermGoals: ref([goal]), selectedLongTermGoalId: ref('bot'), streamingConversationIds: new Set(), conversationResults: new Map(),
    pendingAuthRequestsByConversation: new Map(), pendingSudoPasswordRequestsByConversation: new Map(),
    pendingAskUserRequestsByConversation: new Map()
  })
  const { attention } = build({ longTermGoalItems: longTermGoalSidebarItems.value })
  assert.deepEqual(kinds(attention), ['ask', 'ask'])
  assert.deepEqual(attention.map(item => item.count), [2, 2])
  const { state } = fixture.mount(LongTermGoalPanel, {
    goal, snapshot: null, saveSettings: async () => {},
    onAnswerIntervention: () => assert.fail('Never submit a Bot decision')
  })
  const highlights = []
  state.root = markRaw({
    querySelectorAll: () => openInterventions.map(({ id }) => ({
      isConnected: true, closest: () => null, matches: () => false, hasAttribute: () => true,
      dataset: { notificationIntervention: id }, scrollIntoView: () => highlights.push(id), focus () {}
    }))
  })
  requestNotificationFocus(attention[1].focus)
  await flush()
  assert.deepEqual(highlights, ['b'])
  assert.equal(state.activeDialog, null)
  state.openInterventionDialog('a')
  state.chooseAnswer('first', 'Yes')
  requestNotificationFocus(attention[1].focus)
  await flush()
  assert.equal(state.activeInterventionId, 'a')
  assert.equal(state.selectedAnswers.first, 'Yes')
  assert.deepEqual(highlights, ['b'])
})

test('a delayed group mention locates the correct message across virtual history and reordered rows', async t => {
  const fixture = rendererFixture(t)
  const original = globalThis.getComputedStyle
  globalThis.getComputedStyle = () => ({ scrollPaddingTop: '16px' })
  t.after(() => { requestNotificationFocus(); globalThis.getComputedStyle = original })
  const messages = Array.from({ length: 500 }, (_, index) => ({
    role: 'assistant', id: 'msg-' + index, content: 'test ' + index,
    online: { groupId: 'room', messageId: String(index), senderPeerId: 'peer' }
  }))
  const { state, props } = fixture.mount(MessageList, { messages, groupMode: true, isLoading: false, filePreview: { active: false } })
  const offsets = []
  state.messagesContainer = markRaw({
    clientHeight: 400, clientWidth: 600, scrollHeight: 50000, scrollTop: 48000,
    querySelectorAll: () => [], getClientRects: () => [],
    querySelector: selector => {
      const index = Number(selector.match(/"(\d+)"/)?.[1])
      offsets.push(index)
      return { offsetTop: 100 * index }
    }
  })
  state.historyOrigin = { offsetTop: 0 }
  state.syncViewportState()
  const tick = async () => {
    await flush()
    for (const [id, fn] of Array.from(fixture.frames.entries())) {
      fixture.frames.delete(id)
      fn()
    }
    await flush()
  }
  requestNotificationFocus({ kind: 'mention', groupId: 'another-room', id: '6' })
  await tick()
  assert.deepEqual(offsets, [])
  const notice = { kind: 'mention', groupId: 'room', id: '6' }
  requestNotificationFocus(notice)
  await flush()
  props.messages = [messages[6], ...messages.filter(row => row !== messages[6])]
  await tick()
  assert.equal(sidebarNotificationFocus.value, null)
  assert.equal(offsets.at(-1), 0)
  assert.equal(state.autoStickEnabled, false)
  assert.equal(state.highlightedMessageKey, state.getMessageKey(messages[6], 0))
  requestNotificationFocus({ kind: 'mention', groupId: 'room', id: '470' })
  await flush()
  fixture.document.dispatchEvent({ type: 'keydown' })
  await tick()
  assert.equal(offsets.at(-1), 0)
})

async function mountChatBell (t, save) {
  const { sharedChatPanelState: chat, cleanupSharedChatPanelResources } = await import('../src/renderer/components/chat/panel/shared-state.ts')
  const Panel = await loadSetupComponent(new URL('../src/renderer/components/chat/panel/ChatPanelContainer.vue', import.meta.url))
  t.after(() => {
    requestNotificationFocus()
    cleanupSharedChatPanelResources()
    chat.pendingAuthRequestsByConversation.clear()
    chat.conversationResults.clear()
    chat.isUploadingFiles.value = false
  })
  const fixture = rendererFixture(t)
  const records = ['first', 'second'].map(id => ({ id, title: id, messages: [], updatedAt: new Date(now).toISOString() }))
  const writes = []
  const decisions = []
  const reads = []
  fixture.window.electronAPI = {
    listConversations: async () => records.slice(),
    getConversation: async id => { reads.push(id); return records.find(item => item.id === id) },
    saveConversation: async row => {
      writes.push(row)
      await save()
      records.push(row)
      return { summary: row }
    },
    respondAuth: (...args) => decisions.push(args),
    listAgents: async () => [], listChannelBindings: async () => [],
    listAgentGroups: async () => [], listLongTermGoals: async () => [],
    getOnlineGroupState: async () => ({ identity: { instanceId: 'me' }, discovery: { peers: [] }, groups: [], inbox: [] }),
    setOnlineGroupViewed: async () => {}
  }
  chat.conversationsLoaded.value = false
  chat.conversations.value = []
  const { state } = fixture.mount(Panel, { visible: true })
  const views = []
  state.conversationSidebarRef = { showView: view => views.push(view) }
  state.newConversation()
  await flush()
  for (const { id } of records) chat.pendingAuthRequestsByConversation.set(id, [{ requestId: 'request-' + id, conversationId: id }])
  await flush()
  const bell = fixture.mount(SidebarNotifications, {
    ...sources, collapsed: true, conversationItems: state.conversationSidebarItems,
    onOpenNotification: state.openSidebarNotification
  }).state
  function visit (id) {
    const card = bell.lists.attention.find(item => item.target.id === id)
    assert.ok(card, 'real sidebar activity reached the bell')
    bell.visit(card)
  }
  return { state, chat, views, visits: reads, writes, decisions, visit }
}

test('two bell visits during a single slow draft save preserve text and attachments and only open the latest request', async t => {
  const saving = Promise.withResolvers()
  const { state, visit, views, visits, writes, decisions } = await mountChatBell(t, () => saving.promise)
  state.inputText = 'unsent draft'
  state.pendingImages = [{ base64: 'unsent photograph' }]
  state.pendingFiles = [{ id: 'unsent file' }]
  visit('first')
  visit('second')
  visit('second')
  await flush()
  assert.equal(writes.length, 1)
  assert.doesNotMatch(JSON.stringify(writes), /unsent/)
  assert.deepEqual(visits, [])
  assert.deepEqual(views, [])
  saving.resolve()
  await flush()
  assert.deepEqual(visits, ['second'])
  assert.deepEqual(views, ['all'])
  assert.equal(state.currentPendingAuthRequest.requestId, 'request-second')
  assert.equal(sidebarNotificationFocus.value.id, 'request-second')
  assert.equal(state.inputText, '')
  assert.equal(state.pendingFiles.length, 0)
  requestNotificationFocus()
  await state.loadConversation(writes[0].id)
  assert.equal(state.inputText, 'unsent draft')
  assert.equal(state.pendingImages[0].base64, 'unsent photograph')
  assert.equal(state.pendingFiles[0].id, 'unsent file')
  assert.deepEqual(decisions, [])
})

test('upload and failed draft parking keep input local, do not navigate or retain a stale focus', async t => {
  const { state, chat, visit, views, visits, writes, decisions } = await mountChatBell(t, async () => { throw Error('disk full') })
  state.inputText = 'keep this draft'
  chat.isUploadingFiles.value = true
  visit('first')
  await flush()
  assert.equal(writes.length, 0)
  assert.equal(sidebarNotificationFocus.value, null)
  assert.ok(state.uploadFeedback)
  chat.isUploadingFiles.value = false
  visit('second')
  await flush()
  assert.equal(writes.length, 1)
  assert.equal(state.currentConversationId, null)
  assert.equal(state.inputText, 'keep this draft')
  assert.equal(sidebarNotificationFocus.value, null)
  assert.match(state.uploadFeedback, /disk full/)
  assert.deepEqual(visits, [])
  assert.deepEqual(views, [])
  assert.deepEqual(decisions, [])
})
