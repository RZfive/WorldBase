import assert from 'node:assert/strict'
import test from 'node:test'
import { computed, effectScope, h, reactive, ref } from 'vue'
import './register-ts-hooks.mjs'
import { createChatSidebarState } from '../src/renderer/components/chat/panel/sidebar-state.ts'
import { desktopChatRows } from '../src/renderer/components/chat/panel/desktop-activity.ts'
import { quickRows, shortcuts } from '../src/renderer/components/chat/layout/sidebar-views.ts'
import { collectWork, companionState } from '../src/renderer/components/companion/activity.ts'
import { activityFilter, conversationStatus, countActivity } from '../src/renderer/components/chat/layout/conversation-activity.ts'
import { useConversationSidebarFolders } from '../src/renderer/components/chat/layout/useConversationSidebarFolders.ts'
import { flush, loadSetupComponent, rendererFixture } from './helpers/renderer-fixture.mjs'
import { createI18n } from 'vue-i18n'

const date = '2026-09-12T00:00:00.000Z'
function sidebarFixture (count = 5000) {
  let searchReads = 0
  const options = {
    t: key => key, locale: ref('zh-CN'),
    conversations: ref(Array.from({ length: count }, (_, i) => ({
      id: `chat-${i}`, title: `Chat ${i}`, updatedAt: date, createdAt: date, previewText: 'preview '.repeat(12),
      get searchText () { searchReads++; return 'history '.repeat(750) }
    }))),
    providers: ref([]), providersConfig: ref({ providers: [], activeProviderId: 'a', enabledProviderIds: [] }),
    activeProviderId: ref('a'), selectedModel: ref('a1'), availableAgents: ref([]), availableAgentGroups: ref([]),
    longTermGoals: ref([]), selectedLongTermGoalId: ref(null), selectedAgentId: ref(''), selectedGroupId: ref(''),
    selectedChannelBindingId: ref(''), currentConversationId: ref('chat-0'), streamingConversationIds: reactive(new Set()),
    pendingAuthRequestsByConversation: reactive(new Map()), pendingAskUserRequestsByConversation: reactive(new Map()),
    pendingSudoPasswordRequestsByConversation: reactive(new Map()), conversationResults: reactive(new Map()),
    botAskUserRequests: ref([])
  }
  return { ...options, state: createChatSidebarState(options), searchReads: () => searchReads }
}

test('5,000-chat navigation reuses presentation/search data and changes only two card props', t => {
  const fixture = sidebarFixture()
  let started = performance.now()
  const initial = fixture.state.conversationSidebarItems.value
  const initialMs = performance.now() - started
  const reads = fixture.searchReads()
  fixture.currentConversationId.value = 'chat-1'
  started = performance.now()
  const switched = fixture.state.conversationSidebarItems.value
  const switchMs = performance.now() - started
  assert.equal(fixture.searchReads(), reads)
  assert.equal(switched.filter((item, index) => item !== initial[index]).length, 2)
  assert.equal(switched[0].isActive, false)
  assert.equal(switched[1].isActive, true)
  fixture.activeProviderId.value = 'b'
  assert.equal(fixture.state.conversationSidebarItems.value, switched, 'provider selection does not invalidate the history list')
  t.diagnostic(`5,000 synthetic summaries (Vue data derivation, not browser paint): initial ${initialMs.toFixed(1)}ms; switch ${switchMs.toFixed(1)}ms`)
})

test('provider metadata updates rebuild one summary, preserving all other card identities', () => {
  const fixture = sidebarFixture()
  const initial = fixture.state.conversationSidebarItems.value
  const changed = { ...fixture.conversations.value[1], providerId: 'b', updatedAt: '2026-09-12T01:00:00.000Z' }
  const reads = fixture.searchReads()
  fixture.conversations.value = fixture.conversations.value.map((item, index) => index === 1 ? changed : item)
  const updated = fixture.state.conversationSidebarItems.value
  assert.equal(fixture.searchReads(), reads, 'unrelated histories must not be read again')
  assert.equal(updated.filter((item, index) => item !== initial[index]).length, 1)
  assert.notEqual(updated[1].subtitle, initial[1].subtitle)
})

test('cached sidebar labels still react to edits, locale, fork metadata and stream badges', () => {
  const fixture = sidebarFixture(4)
  const initial = fixture.state.conversationSidebarItems.value
  fixture.conversations.value[2].title = 'Renamed'
  fixture.conversations.value[2].previewText = 'New preview'
  fixture.conversations.value[2].forkedFromConversationId = 'parent'
  fixture.streamingConversationIds.add('chat-3')
  const updated = fixture.state.conversationSidebarItems.value
  assert.equal(updated[2].title, 'Renamed')
  assert.ok(updated[2].searchText.includes('New preview'))
  assert.equal(updated[2].isFork, true)
  assert.equal(updated[3].isStreaming, true)
  assert.equal(updated[0], initial[0])
  const reads = fixture.searchReads()
  fixture.locale.value = 'en-US'
  const localized = fixture.state.conversationSidebarItems.value
  assert.equal(fixture.searchReads(), reads, 'catalog rows do not contain large hidden search text')
  assert.notEqual(localized[0], updated[0])
})

test('default-agent histories remain visible, custom agent/group histories remain in their sections', () => {
  const fixture = sidebarFixture(5)
  fixture.availableAgents.value = [{ id: 'agent_default', name: 'Default' }, { id: 'custom', name: 'Custom' }]
  fixture.availableAgentGroups.value = [{ id: 'group', name: 'Group', memberAgentIds: [] }]
  fixture.conversations.value[0].agentId = 'agent_default'
  fixture.conversations.value[1].agentId = 'custom'
  fixture.conversations.value[2].groupId = 'group'
  fixture.conversations.value[3].agentId = 'deleted-agent'
  assert.deepEqual(fixture.state.conversationSidebarItems.value.map(item => item.id), ['chat-0', 'chat-3', 'chat-4'])
  fixture.availableAgents.value = [{ id: 'agent_default', name: 'Default' }]
  assert.ok(fixture.state.conversationSidebarItems.value.some(item => item.id === 'chat-1'))
})

test('companion summaries never enter history, project folders, pinned shortcuts or quick switch search', () => {
  const fixture = sidebarFixture(3)
  const { state, conversations } = fixture
  fixture.availableAgents.value = [{ id: 'agent_default', name: 'Default' }, { id: 'custom', name: 'Custom' }]
  fixture.availableAgentGroups.value = [{ id: 'group', name: 'Group', memberAgentIds: [] }]
  conversations.value[0].agentId = 'custom'
  conversations.value[1].groupId = 'group'
  const hidden = { title: 'Private heading', previewText: 'Confidential draft', updatedAt: date, createdAt: date }
  conversations.value.unshift(
    { ...hidden, id: 'wb-companion-current', projectId: 'project' },
    { ...hidden, id: 'wb-companion-custom', agentId: 'custom' },
    { ...hidden, id: 'wb-companion-group', groupId: 'group' },
    { id: 'wb-companion-pending' },
  )
  fixture.currentConversationId.value = 'wb-companion-current'
  const source = {
    agentItems: state.agentSidebarItems.value, groupItems: state.groupSidebarItems.value,
    conversationItems: state.conversationSidebarItems.value, longTermGoalItems: [],
  }
  assert.equal(source.agentItems[0].conversationId, 'chat-0')
  assert.equal(source.groupItems[0].conversationId, 'chat-1')
  assert.deepEqual(state.regularConversations.value.map(row => row.id), ['chat-2'])
  assert.deepEqual(source.conversationItems.map(row => row.id), ['chat-2'])
  const targets = [...shortcuts(source, []), ...source.conversationItems.map(item => ({ kind: 'chat', key: 'chat:' + item.id, item }))]
  assert.deepEqual(quickRows(targets, [], 'Confidential'), [])
  assert.doesNotMatch(JSON.stringify(quickRows(targets, ['chat:wb-companion-current'], '')), /wb-companion|Private|Confidential/)
  assert.equal(conversations.value.length, 7, 'the companion can still load its own history')
})

test('a companion can signal work, approvals and unread replies without publishing its history to other chats', () => {
  const fixture = sidebarFixture(1)
  const id = 'wb-companion-early'
  const { state } = fixture
  const rows = () => desktopChatRows({
    conversations: state.conversationSidebarItems.value, companions: state.companionActivity.value,
    agents: [], groups: [], goals: [], mentions: new Set(),
  })
  const signal = () => companionState(collectWork(rows(), [], []))
  fixture.streamingConversationIds.add(id)
  assert.equal(signal(), 'busy', 'a running thread is visible before the catalog loads')
  assert.deepEqual(rows()[0].target, { kind: 'conversation', id })
  fixture.conversations.value.unshift({ id, title: 'Private title', previewText: 'Private text', updatedAt: date })
  fixture.pendingAuthRequestsByConversation.set(id, [{ requestId: 'Private request', command: 'Private command' }])
  assert.equal(signal(), 'waiting')
  assert.equal(rows().length, 1)
  assert.equal(rows()[0].attention, 'auth')
  assert.equal(rows()[0].title, '我的管家')
  assert.doesNotMatch(JSON.stringify(rows()), /Private/)
  assert.deepEqual(state.conversationSidebarItems.value.map(row => row.id), ['chat-0'])
  fixture.pendingAuthRequestsByConversation.clear()
  fixture.streamingConversationIds.clear()
  fixture.locale.value = 'en-US'
  fixture.conversationResults.set(id, { outcome: 'completed', unread: true })
  assert.equal(rows()[0].title, 'My companion')
  assert.equal(rows()[0].unread, true)
  fixture.conversationResults.clear()
  assert.deepEqual(rows(), [])
})

test('a pinned Agent or room only replaces its own row, keeping requests on older branches reachable', () => {
  const fixture = sidebarFixture(4)
  fixture.availableAgents.value = [{ id: 'custom', name: 'Custom' }]
  fixture.availableAgentGroups.value = [{ id: 'group', name: 'Group', memberAgentIds: [] }]
  for (const item of fixture.conversations.value.slice(0, 2)) item.agentId = 'custom'
  for (const item of fixture.conversations.value.slice(2)) item.groupId = 'group'
  fixture.pendingAskUserRequestsByConversation.set('chat-1', [{ questions: [{}] }])
  fixture.pendingAuthRequestsByConversation.set('chat-3', [{}])
  const { conversationSidebarItems, agentSidebarItems, groupSidebarItems } = fixture.state
  assert.equal(agentSidebarItems.value[0].conversationId, 'chat-0')
  assert.equal(groupSidebarItems.value[0].conversationId, 'chat-2')
  assert.deepEqual(conversationSidebarItems.value.map(item => item.id), ['chat-1', 'chat-3'])
  assert.deepEqual(conversationSidebarItems.value.map(conversationStatus), ['ask', 'auth'])
  assert.equal(countActivity(agentSidebarItems.value, groupSidebarItems.value, conversationSidebarItems.value).attention, 2)
})

test('manual actions outrank automatic review, streams and results without double counting conversations', () => {
  const fixture = sidebarFixture(3)
  const rows = () => fixture.state.conversationSidebarItems.value
  const row = () => rows()[1]
  fixture.streamingConversationIds.add('chat-1')
  fixture.pendingAuthRequestsByConversation.set('chat-1', [{ reviewStatus: 'reviewing' }])
  fixture.pendingAskUserRequestsByConversation.set('chat-1', [{ questions: [{}, {}] }])
  fixture.conversationResults.set('chat-2', { outcome: 'completed', unread: true })
  assert.equal(conversationStatus(row()), 'ask')
  assert.equal(row().pendingAuthCount, 3)
  assert.deepEqual(countActivity(rows()), { attention: 1, running: 0, unread: 1 })
  fixture.pendingSudoPasswordRequestsByConversation.set('chat-1', [{}])
  assert.equal(conversationStatus(row()), 'password')
  fixture.pendingAuthRequestsByConversation.get('chat-1').push({})
  assert.equal(conversationStatus(row()), 'auth')
  fixture.pendingSudoPasswordRequestsByConversation.clear()
  fixture.pendingAskUserRequestsByConversation.clear()
  fixture.pendingAuthRequestsByConversation.get('chat-1').pop()
  assert.equal(conversationStatus(row()), 'reviewing')
  assert.equal(activityFilter(row()), 'running')
  fixture.pendingAuthRequestsByConversation.clear()
  assert.equal(conversationStatus(row()), 'streaming')
})

test('Bot questions, approvals and open interventions take precedence over live Bot replies', () => {
  const fixture = sidebarFixture(0)
  fixture.longTermGoals.value = [{ id: 'g', title: 'Bot', status: 'active', openInterventions: [] }]
  const row = () => fixture.state.longTermGoalSidebarItems.value[0]
  fixture.streamingConversationIds.add('bot:g')
  assert.equal(conversationStatus(row()), 'streaming')
  fixture.botAskUserRequests.value = [{ goalId: 'g', questions: [{}, {}] }]
  assert.equal(conversationStatus(row()), 'ask')
  assert.equal(row().pendingAuthCount, 2)
  fixture.longTermGoals.value[0].pendingApprovalCount = 1
  assert.equal(conversationStatus(row()), 'auth')
  fixture.botAskUserRequests.value = []
  fixture.longTermGoals.value[0].pendingApprovalCount = 0
  fixture.longTermGoals.value[0].openInterventions = [
    { status: 'closed', severity: 'authorization' }, { status: 'open', questions: [] }
  ]
  assert.equal(conversationStatus(row()), 'intervention')
  fixture.streamingConversationIds.clear()
  fixture.conversationResults.set('bot:g', { outcome: 'completed', unread: true })
  assert.equal(activityFilter(row()), 'attention')
  fixture.longTermGoals.value[0].openInterventions = []
  assert.equal(conversationStatus(row()), 'unread')
})

test('folder layout observes ids only, not active flags or large search strings', async t => {
  const environment = rendererFixture(t)
  const saved = new Map()
  environment.window.localStorage = {
    getItem: key => saved.get(key) ?? null,
    setItem: (key, value) => saved.set(key, value)
  }
  let textReads = 0
  const items = ref(Array.from({ length: 5000 }, (_, index) => ({
    id: `chat-${index}`, title: `Chat ${index}`, subtitle: '', isActive: index === 0,
    get searchText () { textReads++; return 'history '.repeat(750) }
  })))
  const scope = effectScope()
  t.after(() => scope.stop())
  const folders = scope.run(() => useConversationSidebarFolders(computed(() => items.value), ref(''), value => value.trim().toLowerCase(), ref(true), ref('Folder')))
  assert.equal(folders.conversationEntries.value.length, 5000)
  assert.equal(textReads, 0, 'initial folder normalization must not traverse presentation content')
  const stringify = t.mock.method(JSON, 'stringify')
  items.value[0].isActive = false
  items.value[1].isActive = true
  items.value[2].title = 'Renamed'
  await flush()
  assert.equal(stringify.mock.callCount(), 0)
  assert.equal(textReads, 0)
  items.value = items.value.slice()
  await flush()
  assert.equal(stringify.mock.callCount(), 0, 'new array with identical ids does not normalize layout')
  items.value = items.value.slice(1)
  await flush()
  assert.ok(stringify.mock.callCount() > 0, 'membership changes still persist correctly')
  assert.equal(folders.conversationEntries.value.length, 4999)
})

test('new top-level conversations appear below pinned entries and preserve the existing layout', async t => {
  const environment = rendererFixture(t)
  const stored = JSON.stringify({
    folders: [], topLevelOrder: ['conversation:third', 'conversation:second', 'conversation:first'], pinnedIds: ['first']
  })
  environment.window.localStorage = { getItem: () => stored, setItem: () => {} }
  const items = ref([{ id: 'first' }, { id: 'second' }, { id: 'third' }])
  const scope = effectScope()
  t.after(() => scope.stop())
  const folders = scope.run(() => useConversationSidebarFolders(computed(() => items.value), ref(''), value => value.trim(), ref(true), ref('Folder')))
  items.value = [{ id: 'new' }, ...items.value]
  await flush()
  assert.deepEqual(folders.conversationEntries.value.map(entry => entry.item.id), ['first', 'new', 'third', 'second'])
  assert.equal(folders.conversationEntries.value[0].item.isPinned, true)
})

test('activity filters reveal collapsed chats, combine with search and clear after the last action', async t => {
  const environment = rendererFixture(t)
  const layout = JSON.stringify({
    folders: [{ id: 'f', name: 'Reports', conversationIds: ['chat-1'], collapsed: true }],
    topLevelOrder: ['folder:f'], pinnedIds: []
  })
  environment.window.localStorage = {
    getItem: key => key === 'conversation-sidebar-layout' ? layout : null, setItem () {}
  }
  const component = await loadSetupComponent(new URL('../src/renderer/components/chat/layout/ConversationSidebar.vue', import.meta.url))
  const fixture = sidebarFixture(3)
  fixture.pendingAskUserRequestsByConversation.set('chat-1', [{ questions: [{}] }])
  const sidebar = ref(null)
  environment.mount({ render: () => h(component, {
    ref: sidebar, conversationListLoaded: true, agentItems: [], groupItems: [], longTermGoalItems: [],
    groupingMode: 'folders', conversationItems: fixture.state.conversationSidebarItems.value
  }) })
  const state = sidebar.value.$.setupState
  state.selectedActivity = 'attention'
  await flush()
  assert.deepEqual(state.groupedEntries.map(entry => entry.item.id), ['chat-1'])
  state.searchQuery = 'Chat 0'
  assert.equal(state.groupedEntries.length, 0)
  state.searchQuery = ''
  fixture.pendingAskUserRequestsByConversation.clear()
  await flush()
  assert.equal(state.selectedActivity, null)
  assert.equal(state.groupedEntries.find(entry => entry.kind === 'folder').folder.collapsed, true)
})

test('sidebar search navigates visible results, ignores IME enter and clears with Escape', async t => {
  const environment = rendererFixture(t)
  environment.window.localStorage = { getItem: () => null, setItem: () => {} }
  const component = await loadSetupComponent(new URL('../src/renderer/components/chat/layout/ConversationSidebar.vue', import.meta.url))
  const { state } = environment.mount(component, {
    conversationListLoaded: true,
    agentItems: [], groupItems: [], longTermGoalItems: [],
    conversationItems: sidebarFixture(2).state.conversationSidebarItems.value
  })
  let selected = null
  const results = [0, 1].map(index => ({
    setAttribute () {}, removeAttribute () {}, scrollIntoView () {},
    querySelector: () => ({ textContent: 'Chat ' + index }),
    click: () => { selected = index }
  }))
  state.listEl = { querySelectorAll: () => results }
  state.searchQuery = 'Chat'
  await flush()
  const keydown = (key, isComposing = false) => state.handleSearchKeydown({ key, isComposing, preventDefault () {}, stopPropagation () {} })
  keydown('ArrowUp')
  assert.ok(state.searchAnnouncement.includes('Chat 1'))
  keydown('Enter', true)
  assert.equal(selected, null)
  keydown('Enter')
  assert.equal(selected, 1)
  keydown('ArrowDown')
  keydown('Enter')
  assert.equal(selected, 0)
  keydown('Escape')
  await flush()
  assert.equal(state.searchQuery, '')
  assert.equal(state.searchAnnouncement, '')
})

test('sidebar scrolls just enough to reveal a new selected row and stays put on refresh', async t => {
  const environment = rendererFixture(t)
  environment.window.localStorage = { getItem: () => null, setItem: () => {} }
  const component = await loadSetupComponent(new URL('../src/renderer/components/chat/layout/ConversationSidebar.vue', import.meta.url))
  const { state: source } = sidebarFixture(2)
  const items = ref(source.conversationSidebarItems.value)
  const sidebar = ref(null)
  environment.mount({ render: () => h(component, {
    ref: sidebar, conversationListLoaded: true, agentItems: [], groupItems: [], longTermGoalItems: [], conversationItems: items.value
  }) })
  const list = {
    scrollTop: 100,
    getBoundingClientRect: () => ({ top: 0, bottom: 200 }),
    querySelector: () => ({ getBoundingClientRect: () => ({ top: 190, bottom: 220 }) })
  }
  sidebar.value.$.setupState.listEl = list
  items.value = [...items.value.map(item => ({ ...item, isActive: false })), { ...items.value[0], id: 'new', isActive: true }]
  await flush()
  assert.equal(list.scrollTop, 120)
  items.value = items.value.map(item => ({ ...item, updatedAt: new Date().toISOString() }))
  await flush()
  assert.equal(list.scrollTop, 120)
})


