import assert from 'node:assert/strict'
import test from 'node:test'
import { flush, loadSetupComponent, rendererFixture } from './helpers/renderer-fixture.mjs'
import { cleanupSharedChatPanelResources } from '../src/renderer/components/chat/panel/shared-state.ts'

const sidebar = await loadSetupComponent(new URL('../src/renderer/components/chat/layout/ConversationSidebar.vue', import.meta.url))
const emptyList = { conversationListLoaded: true, agentItems: [], groupItems: [], longTermGoalItems: [], conversationItems: [] }

test('agent preview keeps the current chat in four rows and searches the entire catalog', async t => {
  const view = rendererFixture(t)
  const storage = new Map()
  view.window.localStorage = {
    getItem: key => storage.get(key) ?? null,
    setItem: (key, value) => storage.set(key, value)
  }
  const agentItems = Array.from({ length: 6 }, (_, index) => ({
    id: String(index), title: 'Agent ' + index, subtitle: 'Provider',
    searchText: index === 4 ? 'research' : '', isActive: index === 5
  }))
  const { app, state } = view.mount(sidebar, { ...emptyList, agentItems })
  assert.equal(state.agentsExpanded, true)
  assert.deepEqual(state.visibleAgentItems.map(item => item.id), ['0', '1', '2', '5'])
  state.showAllAgents = true
  assert.deepEqual(state.visibleAgentItems, agentItems)
  state.showAllAgents = false
  state.toggleSection('agents')
  await flush()
  assert.equal(state.agentsExpanded, false)
  state.searchQuery = 'Agent'
  assert.equal(state.agentsExpanded, true)
  assert.deepEqual(state.visibleAgentItems, agentItems)
  state.searchQuery = 'research'
  assert.deepEqual(state.visibleAgentItems.map(item => item.id), ['4'])
  state.searchQuery = ''
  assert.equal(state.agentsExpanded, false)
  app.unmount()
  const empty = view.mount(sidebar, emptyList)
  assert.equal(empty.state.agentsExpanded, false)
  empty.state.toggleSection('agents')
  assert.equal(empty.state.agentsExpanded, true)
})

test('opening the agent builder consumes the creation request once', async t => {
  const view = rendererFixture(t)
  const settings = await loadSetupComponent(new URL('../src/renderer/components/settings/AISettings.vue', import.meta.url))
  let consumed = 0
  const { state } = view.mount(settings, {
    initialCategory: 'agent-workspace', createAgent: true,
    onCreateAgentConsumed: () => { consumed++ }
  })
  assert.equal(state.activeCategoryId, 'agent-workspace')
  assert.equal(consumed, 1)
})

test('start chat waits for the newly saved agent to reach the chat catalog', async t => {
  t.after(cleanupSharedChatPanelResources)
  const view = rendererFixture(t)
  const panel = await loadSetupComponent(new URL('../src/renderer/components/chat/panel/ChatPanelContainer.vue', import.meta.url))
  const agents = Promise.withResolvers()
  const writes = []
  let consumed = 0
  view.window.electronAPI = {
    listAgents: () => agents.promise,
    listChannelBindings: async () => [],
    listAgentGroups: async () => [],
    listConversations: async () => [],
    setOnlineGroupViewed: () => {},
    saveConversation: async record => { writes.push(record); return { summary: record } }
  }
  const { state } = view.mount(panel, {
    visible: true, agentOpenRequest: 'researcher',
    onAgentOpenRequestConsumed: () => { consumed++ }
  })
  await flush()
  assert.equal(consumed, 0)
  agents.resolve([{ id: 'researcher', name: 'Researcher' }])
  await flush()
  assert.equal(consumed, 1)
  assert.equal(writes.length, 1)
  assert.equal(writes[0].agentId, 'researcher')
  assert.equal(state.currentConversationId, writes[0].id)
})
