import assert from 'node:assert/strict'
import test from 'node:test'
import { flush, loadSetupComponent, rendererFixture } from './helpers/renderer-fixture.mjs'
import { cleanupSharedChatPanelResources, sharedChatPanelState as panel } from '../src/renderer/components/chat/panel/shared-state.ts'

const chat = await loadSetupComponent(new URL('../src/renderer/components/chat/panel/ChatPanelContainer.vue', import.meta.url))

test('storage deletion uses the mounted chat panel, preserving other drafts and rejecting active or managed chats', async t => {
  t.after(() => {
    cleanupSharedChatPanelResources()
    panel.streamingConversationIds.clear()
  })
  const view = rendererFixture(t)
  let records = [
    { id: 'current' }, { id: 'old' }, { id: 'busy' }, { id: 'active' },
    { id: 'group', groupId: 'team' }, { id: 'channel', channelBindingId: 'work' }, { id: 'bot:goal' }
  ].map(item => ({ ...item, title: item.id, updatedAt: '2026-12-14T12:00:00Z', messages: [] }))
  const removed = [], saved = []
  view.window.electronAPI = {
    listConversations: async () => records,
    getConversation: async id => records.find(item => item.id === id),
    deleteConversation: async (id, source) => {
      removed.push([id, source])
      records = records.filter(item => item.id !== id)
      return true
    },
    saveConversation: async item => { saved.push(item.id) },
    getOnlineGroupState: async () => ({ identity: { instanceId: 'self' }, discovery: { peers: [] }, groups: [] }),
    setOnlineGroupViewed: () => {},
    listAgents: async () => [],
    listChannelBindings: async () => [],
    listAgentGroups: async () => [],
    listLongTermGoals: async () => []
  }
  const { state } = view.mount(chat, { visible: false })
  await flush()
  await state.loadConversation('current')
  state.inputText = 'draft in progress'
  panel.streamingConversationIds.add('busy')
  panel.activeStreamSessionIds.set('active', 'session')
  const remove = panel.deleteConversationFromStorage.value
  for (const id of ['busy', 'active', 'group', 'channel', 'bot:goal', 'missing']) {
    assert.equal(await remove(id), false)
  }
  assert.equal(await remove('old'), true)
  assert.equal(state.inputText, 'draft in progress')
  assert.equal(await remove('current'), true)
  await flush()
  assert.equal(state.inputText, '')
  assert.deepEqual(removed, [['old', 'storage'], ['current', 'storage']])
  assert.deepEqual(saved, [])
  assert.ok(!panel.conversations.value.some(item => item.id === 'current' || item.id === 'old'))
})
