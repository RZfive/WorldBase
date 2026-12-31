import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { h, inject } from 'vue'
import { ChatHistoryStorage } from '../src/main/settings/chat-history-storage.ts'
import { disposeSideChat, sideChatHostKey, useSideChat } from '../src/renderer/components/chat/panel/side-chat-sessions.ts'
import { addSelectionQuote, getSelectionQuoteText, SELECTION_QUOTE_TAG_PATTERN } from '../src/renderer/components/chat/panel/selection-quote-state.ts'
import { flush, loadSetupComponent, rendererFixture } from './helpers/renderer-fixture.mjs'
import { cleanupSharedChatPanelResources, sharedChatPanelState } from '../src/renderer/components/chat/panel/shared-state.ts'
import { registerWorkspaceTab } from '../src/renderer/components/workspace/tab-registry.ts'
import { buildActiveCodeViewContext, buildCurrentFolderWorkspaceState, buildCurrentWorkspaceState, workspaceStore } from '../src/renderer/components/workspace/workspace-store.ts'
import { buildRenderSegments } from '../src/renderer/components/chat/message-segments.ts'
import { buildConversationProjectGroups } from '../src/renderer/components/chat/layout/useConversationSidebarGrouping.ts'
import { conversationStatus } from '../src/renderer/components/chat/layout/conversation-activity.ts'
import { loadConversationResults } from '../src/renderer/components/chat/panel/conversation-results.ts'

const panel = await loadSetupComponent(new URL('../src/renderer/components/chat/panel/ChatPanelContainer.vue', import.meta.url))
for (const kind of ['folder', 'document', 'project', 'lightapp', 'browser']) {
  registerWorkspaceTab({ kind, singleton: kind === 'folder' })
}

const records = [
  { id: 'chat', folderWorkspace: { rootPath: '/personal' } },
  { id: 'room', groupId: 'team', targetProjectId: 'team-project', agentId: 'planner', channelBindingId: 'channel' },
  { id: 'online', groupId: 'online:network' }
].map(item => ({ ...item, title: item.id, messages: [], updatedAt: '2026-01-01T00:00:00Z' }))

async function mountChat (t, overrides = {}, component = panel) {
  t.after(() => {
    cleanupSharedChatPanelResources()
    sharedChatPanelState.streamingConversationIds.clear()
    sharedChatPanelState.backgroundStreamMessages.clear()
    sharedChatPanelState.pendingAskUserRequestsByConversation.clear()
    sharedChatPanelState.pendingAuthRequestsByConversation.clear()
    sharedChatPanelState.pendingSudoPasswordRequestsByConversation.clear()
    sharedChatPanelState.conversationResults.clear()
  })
  const view = rendererFixture(t)
  const viewed = []
  const api = view.window.electronAPI = {
    listConversations: async () => records,
    getConversation: async id => records.find(row => row.id === id),
    listAgents: async () => [],
    listChannelBindings: async () => [],
    listAgentGroups: async () => [{ id: 'team', name: 'Team', memberAgentIds: [] }],
    listLongTermGoals: async () => [{ id: 'goal', title: 'Goal', openInterventions: [] }],
    getOnlineGroupState: async () => ({
      identity: { instanceId: 'self' }, discovery: { peers: [] },
      groups: [{ id: 'network', name: 'Online', members: [], messages: [], delegations: [], joinRequests: [] }]
    }),
    setOnlineGroupViewed: id => viewed.push(id),
    ...overrides
  }
  const { state, props } = view.mount(component, { visible: true })
  state.newConversation()
  await flush()
  return { state, props, api, viewed }
}

function checkPanels (state, expected) {
  assert.equal(state.workspaceVisible, expected === 'workspace')
  assert.equal(state.groupMembersPanelVisible, expected === 'members')
  assert.equal(state.goalMode, expected === 'goal')
}

test('companion opens one local thread, sends in isolation and preserves the previous workspace', async t => {
  const chats = new Map(records.map(row => [row.id, row]))
  const submitted = []
  let listener
  const { state, props } = await mountChat(t, {
    listConversations: async () => [...chats.values()],
    getConversation: async id => chats.get(id),
    saveConversation: async record => {
      chats.set(record.id, record)
      return { success: true, summary: record }
    },
    onStreamEvent (id, callback) { listener = callback; return () => {} },
    chatStream: async (messages, sessionId, conversationId) => {
      submitted.push({ conversationId, history: messages.map(row => row.content) })
      listener({ type: 'done', message: { role: 'assistant', content: 'Your update' } })
    }
  })
  await state.loadConversation('chat')
  state.inputText = 'Keep my original draft'
  props.visible = false
  assert.ok(await state.openCompanionThread({ text: '' }))
  props.visible = true
  assert.equal(state.activityOpen, false)
  state.activityOpen = true
  state.addFollowupDraft('Report on work')
  state.activityOpen = false
  assert.equal(state.inputText, 'Report on work')
  assert.equal(submitted.length, 0)
  state.handleChatSend()
  await flush()
  const id = state.currentConversationId
  assert.match(id, /^wb-companion-/)
  assert.equal(buildCurrentFolderWorkspaceState()?.rootPath, undefined)
  assert.deepEqual(submitted, [{ conversationId: id, history: ['Report on work'] }])
  assert.ok(await state.openCompanionThread({ text: 'Draft a new handoff', sourceId: 'chat' }))
  assert.equal(state.inputText, 'Keep my original draft\nDraft a new handoff')
  assert.equal(buildCurrentFolderWorkspaceState()?.rootPath, '/personal')
  assert.ok(await state.openCompanionThread({ text: '' }))
  assert.equal(state.currentConversationId, id)
  assert.equal([...chats.keys()].filter(key => key.startsWith('wb-companion-')).length, 1)
  assert.equal(submitted.length, 1)
})

test('an unavailable startup catalog never causes a second companion thread', async t => {
  const companion = { ...records[0], id: 'wb-companion-older' }
  const saved = []
  let offline = true
  const { state } = await mountChat(t, {
    listConversations: async () => {
      if (offline) throw Error('catalog unavailable')
      return [...records, companion]
    },
    getConversation: async id => id === companion.id ? companion : records.find(row => row.id === id),
    saveConversation: async record => { saved.push(record); return { success: true, summary: record } }
  })
  sharedChatPanelState.conversations.value = []
  assert.equal(await state.openCompanionThread({ text: '' }), false)
  offline = false
  assert.ok(await state.openCompanionThread({ text: '' }))
  assert.equal(state.currentConversationId, companion.id)
  assert.deepEqual(saved, [])
})

test('companion history cannot become a fork, a handoff destination or a regular chat draft', async t => {
  const companion = {
    ...records[0], id: 'wb-companion-alone', title: 'Private',
    messages: [{ id: 'u', role: 'user', content: 'Private question' }]
  }
  const saved = []
  const receipts = []
  let dispatch
  const { state } = await mountChat(t, {
    listConversations: async () => [companion, ...records],
    getConversation: async id => id === companion.id ? companion : records.find(row => row.id === id),
    saveConversation: async record => { saved.push(record); return { success: true, summary: record } },
    onConversationTask: fn => { dispatch = fn; return () => {} },
    resolveConversationTask: receipt => { receipts.push(receipt) }
  })
  await state.loadConversation('chat')
  state.inputText = 'Keep my draft'
  assert.ok(await state.openCompanionThread({ text: '' }))
  assert.equal(state.inCompanion, true)
  assert.equal(state.conversationSidebarItems.some(row => row.id === companion.id), false)
  assert.equal(await state.forkConversation(), null)
  assert.equal(await state.forkFromMessage('u'), null)
  await state.openWorkspaceTab('side-chat')
  assert.ok(!workspaceStore.tabs.value.some(tab => tab.kind === 'side-chat'))
  await dispatch({ taskId: 'denied', sourceId: 'chat', conversationId: companion.id, message: 'Not for this chat' })
  assert.deepEqual(receipts, [{ taskId: 'denied', outcome: 'failed' }])
  assert.deepEqual(saved, [])
  state.inputText = 'Private draft'
  assert.ok(await state.restoreOrdinaryChat())
  assert.equal(state.currentConversationId, 'chat')
  assert.equal(state.inputText, 'Keep my draft')
  assert.ok(await state.openCompanionThread({ text: '' }))
  assert.equal(state.inputText, 'Private draft')
})

test('opening the companion cannot send into a restored context or after navigation', async t => {
  const companion = { ...records[0], id: 'wb-companion-existing' }
  const calls = []
  const { state } = await mountChat(t, {
    listConversations: async () => [companion, ...records],
    getConversation: async id => id === companion.id ? companion : records.find(row => row.id === id),
    chatStream: async (...args) => { calls.push(args) }
  })
  assert.equal(await state.openCompanionThread({ text: 'cancelled', stillOpen: () => false }), false)
  assert.equal(await state.openCompanionThread({ text: 'missing', sourceId: 'deleted' }), false)
  assert.equal(await state.openCompanionThread({ text: 'check before sending' }), true)
  await flush()
  assert.equal(state.currentConversationId, companion.id)
  assert.equal(state.inputText, 'check before sending')
  assert.equal(calls.length, 0)
})

test('light app authoring opens an editable draft without sending or replacing prior chat input', async t => {
  const { state, props } = await mountChat(t)
  await state.loadConversation('chat')
  state.inputText = 'Earlier note'
  const prompt = 'Use create_lightweight_app to build a reading list'
  props.lightAppAuthoringRequest = { prompt }
  await flush()
  assert.equal(state.currentConversationId, null)
  assert.equal(state.inputText, prompt)
  assert.deepEqual(state.messages, [])
  await state.loadConversation('chat')
  assert.equal(state.inputText, 'Earlier note')
})

test('light app file tabs keep selections private and reject stale or incompatible picks', async t => {
  const { state } = await mountChat(t, {
    resolveLocalFile: async () => ({ kind: 'file', filePath: '/personal/private/ideas.md' }),
    localFileMenu: async () => 'lightapp'
  })
  await state.loadConversation('chat')
  const app = { id: 'read', name: 'Analyze', surfaces: ['files'] }
  const context = { surface: 'files', fileName: 'ideas.md', type: 'md' }
  await state.openChatDocument('ideas.md', { menu: true })
  assert.deepEqual(state.workspaceAppPicker, { surface: 'files', context })
  await state.selectLightApp({ ...app, surfaces: ['workspace'] })
  assert.equal(state.workspaceAppPicker.surface, 'files')
  await state.selectLightApp(app)
  assert.equal(state.workspaceVisible, true)
  const tab = workspaceStore.tabs.value.at(-1)
  assert.equal(tab.kind, 'lightapp')
  assert.equal(tab.title, app.name)
  assert.deepEqual(tab.state, { appId: app.id, context })
  tab.state.context.text = 'private selection'
  assert.doesNotMatch(JSON.stringify(buildCurrentWorkspaceState()), /private selection|lightapp|ideas.md/)
  state.handleWorkspaceAddTab('lightapp')
  assert.equal(state.workspaceAppPicker.surface, 'workspace')
  await state.loadConversation('room')
  assert.equal(state.workspaceAppPicker, null)
  await state.selectLightApp({ ...app, surfaces: ['workspace'] })
  assert.ok(!workspaceStore.tabs.value.some(item => item.kind === 'lightapp'))
})

test('editing a workspace changes old and new chats, keeps the preview separate and drops removed roots', async t => {
  const { state } = await mountChat(t, {
    pickFolderWorkspace: async options => {
      assert.equal(options.multiple, true)
      return { canceled: false, rootPath: '/personal', rootName: 'Web', rootPaths: ['/personal', '/api', '/shared'] }
    },
    addCustomProject: async (rootPath, name) => ({ id: 'custom', rootPath, name }),
    saveConversation: async record => ({ summary: record })
  })
  await state.handleAddProjectFolder()
  assert.deepEqual(workspaceStore.folderAdditionalRoots.value, ['/api', '/shared'])
  assert.equal(workspaceStore.folderRootPath.value, '/personal')
  assert.deepEqual(workspaceStore.tabs.value.map(tab => tab.kind), ['folder'])
  assert.equal(workspaceStore.visible.value, false)
  assert.deepEqual(state.workspaceFolders['proj:custom'], ['/api', '/shared'])
  const created = state.currentConversationId
  assert.ok(created)
  await state.loadConversation('chat')
  await state.openChatDocument('/api/src/index.ts')
  workspaceStore.folderActiveFileMeta.value = { lineCount: 8, truncated: false }
  assert.equal(buildCurrentFolderWorkspaceState().rootPath, '/personal')
  assert.equal(buildCurrentFolderWorkspaceState().activeRootPath, '/api')
  assert.equal(buildActiveCodeViewContext().rootPath, '/api')
  assert.equal(buildActiveCodeViewContext().filePath, 'src/index.ts')
  await state.openWorkspaceTab('folder', { rootPath: '/shared', activeFilePath: 'index.ts' })
  assert.equal(buildCurrentFolderWorkspaceState().rootPath, '/personal')
  assert.equal(buildCurrentFolderWorkspaceState().activeRootPath, '/shared')
  await state.openWorkspaceTab('folder', { rootPath: '/api', activeFilePath: 'src/index.ts' })
  state.editWorkspace('proj:custom', 'Web', '/personal')
  state.saveWorkspace('Client and shared', ['/shared'])
  assert.deepEqual(workspaceStore.folderAdditionalRoots.value, ['/shared'])
  assert.equal(buildActiveCodeViewContext(), null)
  assert.equal(buildCurrentFolderWorkspaceState().activeFilePath, undefined)
  assert.equal(state.projectGroupNames['proj:custom'], 'Client and shared')
  await state.loadConversation('room')
  assert.deepEqual(workspaceStore.folderAdditionalRoots.value, [])
  await state.loadConversation('chat')
  assert.deepEqual(workspaceStore.folderAdditionalRoots.value, ['/shared'])
  await state.handleNewConversationInProject('custom', '/personal')
  assert.notEqual(state.currentConversationId, created)
  assert.deepEqual(workspaceStore.folderAdditionalRoots.value, ['/shared'])
  state.setProjectGroupName('proj:custom', null)
  assert.deepEqual(workspaceStore.folderAdditionalRoots.value, [])
})

test('deleting the only conversation keeps its folder available for a new chat without a placeholder', async t => {
  const catalog = [{ ...records[0], workspaceRootPath: '/personal', workspaceRootName: 'Website' }]
  sharedChatPanelState.conversationsLoaded.value = false
  sharedChatPanelState.conversations.value = []
  const { state } = await mountChat(t, {
    listConversations: async () => [...catalog],
    deleteConversation: async () => { catalog.length = 0; return true },
    saveConversation: async record => ({ summary: { ...record, workspaceRootPath: record.folderWorkspace.rootPath } })
  })
  await state.deleteConversation('chat')
  assert.deepEqual(state.conversationSidebarItems, [])
  const groups = buildConversationProjectGroups([], [], {}, state.projectGroupNames)
  assert.deepEqual(groups.map(group => [group.workspaceRoot, group.label, group.items]), [['/personal', 'Website', []]])
  await state.handleNewConversationInWorkspace(groups[0].workspaceRoot, groups[0].label)
  assert.equal(workspaceStore.folderRootPath.value, '/personal')
  assert.equal(state.conversationSidebarItems.length, 1)
})

test('forking a chat after closing its folder keeps the sidebar group without reopening the folder', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'worldbase-fork-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const history = new ChatHistoryStorage(dir)
  const chat = { ...records[0], messages: [{ id: 'u', role: 'user', content: 'hello' }] }
  history.save({ ...chat, folderWorkspace: { rootPath: '/personal', rootName: 'Website' } })
  history.save({ ...chat, folderWorkspace: undefined })
  const { state } = await mountChat(t, {
    listConversations: async () => history.list(),
    getConversation: async id => history.get(id),
    saveConversation: async record => ({ success: true, summary: history.save(record) })
  })
  await state.loadConversation(chat.id)
  const first = await state.forkConversation()
  const second = await state.forkFromMessage('u')
  assert.ok(first && second && first !== second)
  assert.equal(workspaceStore.folderRootPath.value, null)
  const groups = buildConversationProjectGroups(state.conversationSidebarItems, [], {}, state.projectGroupNames)
  assert.deepEqual(groups.map(group => [group.groupId, group.label, group.items.length]), [['ws:/personal', 'Website', 3]])
  assert.equal(history.get(second).folderWorkspace, undefined)
  assert.equal(new ChatHistoryStorage(dir).list().find(row => row.id === second).workspaceRootPath, '/personal')
})

test('workspace previews and checkpoints keep the original group until the user picks another folder', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'worldbase-continue-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const history = new ChatHistoryStorage(dir)
  history.save({ ...records[0], messages: [{ id: 'u', role: 'user', content: 'hello' }] })
  const assignments = []
  const { state, props, finish } = await mountStreamingChat(t, {
    listConversations: async () => history.list(),
    getConversation: async id => history.get(id),
    saveConversation: async record => ({ success: true, summary: history.save(record) }),
    updateConversationMetadata: async (id, patch) => {
      assignments.push(patch)
      return { success: true, summary: history.updateMetadata(id, patch) }
    },
    pickFolderWorkspace: async () => ({ rootPath: '/chosen', rootName: 'Chosen' })
  })
  props.workspaceTabRequest = { seq: 1, conversationId: 'chat', kind: 'project', payload: { projectId: 'preview' } }
  await flush()
  assert.deepEqual(assignments, [])
  props.workspaceTabRequest = { seq: 2, conversationId: 'chat', kind: 'folder', payload: { rootPath: '/other' } }
  await flush()
  assert.equal(workspaceStore.folderRootPath.value, '/other')
  state.updateWorkspaceTabState()
  await flush()
  assert.deepEqual(Object.keys(state.projectGroupNames), ['ws:/personal'])
  assert.equal(history.get('chat').folderWorkspace.rootPath, '/other')
  assert.equal(history.list()[0].workspaceRootPath, '/personal')
  state.newConversation()
  props.workspaceTabRequest = { seq: 3, conversationId: 'chat', kind: 'folder', payload: { rootPath: '/background' } }
  await flush()
  await finish()
  assert.equal(workspaceStore.folderRootPath.value, null)
  await state.loadConversation('chat')
  assert.equal(workspaceStore.folderRootPath.value, '/background')
  assert.equal(history.get('chat').messages.at(-1).content, 'Report ready')
  assert.deepEqual(Object.keys(state.projectGroupNames), ['ws:/personal'])
  const fork = await state.forkConversation()
  assert.equal(history.list().find(row => row.id === fork).workspaceRootPath, '/personal')
  await state.openWorkspaceTab('folder', { chooseFolder: true })
  await flush()
  const rows = new ChatHistoryStorage(dir).list()
  assert.equal(rows.find(row => row.id === fork).workspaceRootPath, '/chosen')
  assert.equal(rows.find(row => row.id === 'chat').workspaceRootPath, '/personal')
})

test('an early group click waits only for the local index and never duplicates the saved chat', async t => {
  const catalog = Promise.withResolvers()
  const writes = []
  sharedChatPanelState.conversationsLoaded.value = false
  sharedChatPanelState.conversations.value = []
  const { state } = await mountChat(t, {
    listConversations: () => catalog.promise,
    saveConversation: async record => { writes.push(record); return { summary: record } }
  })
  const first = state.openGroupWorkspaceConversation('online:network')
  const last = state.openGroupWorkspaceConversation('team')
  catalog.resolve(records)
  await Promise.all([first, last])
  assert.equal(state.currentConversationId, 'room')
  assert.deepEqual(writes, [])
})

test('a slow online catalog does not block local room selection or warm history', async t => {
  const online = Promise.withResolvers()
  const history = Promise.withResolvers()
  let snapshots = 0
  const reads = []
  const { state } = await mountChat(t, {
    getOnlineGroupState () { snapshots++; return online.promise },
    getConversation (id) { reads.push(id); return history.promise }
  })
  assert.equal(snapshots, 1)
  assert.ok(state.groupSidebarItems.some(row => row.id === 'team'))
  const opening = state.openGroupWorkspaceConversation('team')
  checkPanels(state, 'members')
  assert.equal(state.conversationReady, false)
  assert.deepEqual(state.messages, [])
  history.resolve({ ...records[1], messages: [{ role: 'assistant', content: 'local' }] })
  await opening
  const original = state.messages
  state.inputText = 'draft'
  state.newConversation()
  const reopening = state.openGroupWorkspaceConversation('team')
  assert.equal(state.conversationDetailState, 'ready')
  assert.equal(state.messages, original)
  assert.equal(state.messages[0].content, 'local')
  assert.equal(state.inputText, 'draft')
  assert.equal(state.targetProjectId, 'team-project')
  assert.deepEqual(reads, ['room'])
  online.resolve(onlineSnapshot('joined'))
  await reopening
  await flush()
  assert.equal(state.messages, original)
  assert.equal(snapshots, 1)
})

test('a newer catalog row and clearing an inactive room both invalidate its history', async t => {
  let notify
  let reads = 0
  const { state } = await mountChat(t, {
    onAgentWorkspaceChanged (callback) { notify = callback },
    getConversation: async () => ({
      ...records[1], messages: ++reads < 3 ? [{ id: 'answer', role: 'assistant', content: String(reads) }] : []
    })
  })
  await state.loadConversation('room')
  state.newConversation()
  sharedChatPanelState.conversations.value = records.map(row => ({ ...row, updatedAt: '2026-01-02T00:00:00Z' }))
  await state.loadConversation('room')
  assert.equal(state.messages[0].content, '2')
  state.newConversation()
  notify({ entity: 'group', action: 'cleared', id: 'team' })
  await state.loadConversation('room')
  assert.equal(reads, 3)
  assert.deepEqual(state.messages, [])
})

function onlineSnapshot (text) {
  return {
    identity: { instanceId: 'self' }, discovery: { peers: [] },
    groups: ['network', 'other'].map(id => ({
      id, name: id, members: [], delegations: [], joinRequests: [],
      messages: [{
        id: id + '-post', groupId: id, senderPeerId: 'peer', senderName: 'Peer',
        kind: 'human', content: id + '-' + text, attachments: [], createdAt: '2026-01-01T00:00:00Z'
      }]
    }))
  }
}

test('online rooms show the cached timeline before refresh and ignore a late previous room snapshot', async t => {
  const refreshes = []
  const reads = []
  let probes = 0
  const { state, api } = await mountChat(t, {
    listConversations: async () => [...records, { ...records[2], id: 'second', groupId: 'online:other' }],
    getConversation: async id => { reads.push(id); return null },
    getOnlineGroupState: async () => onlineSnapshot('cached'),
    discoverLocalAgents: async () => { probes++; return [] }
  })
  api.getOnlineGroupState = () => {
    const refresh = Promise.withResolvers()
    refreshes.push(refresh)
    return refresh.promise
  }
  const opening = state.openOnlineGroupConversation('network')
  assert.equal(state.activeOnlineGroupId, 'network')
  await opening
  assert.equal(state.messages[0].content, 'network-cached')
  state.inputText = 'network draft'
  await state.openGroupWorkspaceConversation('online:other')
  assert.equal(state.messages[0].content, 'other-cached')
  assert.equal(state.inputText, '')
  assert.equal(refreshes.length, 2)
  refreshes[1].resolve(onlineSnapshot('latest'))
  await flush()
  refreshes[0].resolve(onlineSnapshot('late'))
  await flush()
  assert.equal(state.messages[0].content, 'other-latest')
  await state.loadConversation('online')
  refreshes[2].reject(new Error('offline'))
  await flush()
  assert.equal(state.inputText, 'network draft')
  assert.equal(state.messages[0].content, 'network-latest')
  assert.deepEqual(reads, [])
  assert.equal(probes, 1)
  state.newConversation()
  await state.openGroupWorkspaceConversation('online:network')
  assert.equal(state.messages[0]?.content, 'network-latest')
})

test('a group opened from the join dialog uses its snapshot before the catalog refresh', async t => {
  const refresh = Promise.withResolvers()
  const { state, api } = await mountChat(t, {
    getOnlineGroupState: async () => ({ ...onlineSnapshot('before'), groups: [] }),
    saveConversation: async record => ({ summary: record })
  })
  api.getOnlineGroupState = () => refresh.promise
  const opening = state.openOnlineGroupConversation('other', 'partial delivery', onlineSnapshot('joined'))
  await flush()
  assert.equal(state.activeOnlineGroupId, 'other')
  assert.equal(state.messages[0]?.content, 'other-joined')
  refresh.resolve(onlineSnapshot('synced'))
  await opening
  await flush()
  assert.equal(state.uploadFeedback, 'partial delivery')
  assert.equal(state.messages[0]?.content, 'other-synced')
})

test('personal tabs and drafts, local room controls and online presence stay with their conversation', async t => {
  const { state, viewed } = await mountChat(t)
  await state.loadConversation('chat')
  state.inputText = 'personal draft'
  await state.openWorkspaceTab('document', { filePath: '/personal/note.md' })
  const documentId = workspaceStore.activeTabId.value
  checkPanels(state, 'workspace')

  await state.openGroupWorkspaceConversation('team')
  checkPanels(state, 'members')
  assert.equal(state.inputText, '')
  assert.equal(workspaceStore.folderRootPath.value, null)
  assert.deepEqual(workspaceStore.tabs.value, [])
  await state.openGroupSettings()
  assert.equal(state.groupSettingsDrawerOpen, true)
  await state.openLongTermGoal('goal')
  checkPanels(state, 'goal')
  assert.equal(state.groupSettingsDrawerOpen, false)
  assert.equal(state.selectedGroupId, '')
  assert.equal(state.selectedChannelBindingId, '')
  assert.equal(state.agentSelectorValue, '')
  assert.equal(state.targetProjectId, null)

  await state.loadConversation('chat')
  checkPanels(state, 'workspace')
  assert.equal(workspaceStore.activeTabId.value, documentId)
  assert.equal(workspaceStore.folderRootPath.value, '/personal')
  assert.equal(state.inputText, 'personal draft')
  await state.openGroupWorkspaceConversation('online:network')
  checkPanels(state, 'members')
  assert.equal(viewed.at(-1), 'network')
  state.startLongTermGoalCreation()
  await flush()
  checkPanels(state, 'goal')
  assert.equal(state.currentLongTermGoal, null)
  assert.equal(state.activeOnlineGroupId, '')
  assert.equal(viewed.at(-1), null)
  await state.openWorkspace()
  checkPanels(state, 'goal')

  await state.loadConversation('room')
  await state.openWorkspace()
  checkPanels(state, 'workspace')
  await state.loadConversation('online')
  checkPanels(state, 'members')
  await state.loadConversation('room')
  checkPanels(state, 'workspace')
  await state.closeWorkspace()
  checkPanels(state, 'members')
})

test('a pending or failed read never shows the last room, and clicking twice does not cancel a read', async t => {
  const read = Promise.withResolvers()
  const { state, api } = await mountChat(t)
  await state.loadConversation('room')
  const normalRead = api.getConversation
  api.getConversation = () => read.promise
  const first = state.loadConversation('chat')
  await state.loadConversation('chat')
  checkPanels(state, 'none')
  assert.equal(state.selectedGroupId, '')
  assert.equal(state.targetProjectId, null)
  read.reject(new Error('offline'))
  await first
  assert.equal(state.conversationDetailState, 'error')
  checkPanels(state, 'none')
  api.getConversation = normalRead
  await state.loadConversation('chat')
  assert.equal(state.conversationDetailState, 'ready')
  assert.equal(workspaceStore.folderRootPath.value, '/personal')
})

test('chat links keep the current conversation and its other workspace tabs intact', async t => {
  const { state } = await mountChat(t)
  await state.loadConversation('chat')
  state.inputText = 'unfinished draft'
  const folder = workspaceStore.tabs.value[0].id
  const url = 'https://example.test/docs?topic=chat#links'
  await state.openChatLink(url)
  checkPanels(state, 'workspace')
  assert.equal(state.currentConversationId, 'chat')
  assert.equal(state.inputText, 'unfinished draft')
  assert.equal(state.panelTabs[0].id, folder)
  const browser = state.panelTabs.at(-1)
  assert.equal(browser.kind, 'browser')
  assert.equal(browser.state.url, url)
  assert.equal(workspaceStore.activeTabId.value, browser.id)
  await state.loadConversation('room')
  checkPanels(state, 'members')
  assert.deepEqual(state.panelTabs, [])
  await state.openChatLink('http://localhost:3000/')
  checkPanels(state, 'workspace')
  assert.equal(state.currentConversationId, 'room')
  assert.equal(state.panelTabs[0].state.url, 'http://localhost:3000/')
  await state.loadConversation('chat')
  assert.equal(state.inputText, 'unfinished draft')
  assert.equal(workspaceStore.activeTabId.value, browser.id)
})

test('online and Bot chat links use temporary tabs without altering the saved workspace', async t => {
  const { state } = await mountChat(t)
  await state.loadConversation('online')
  checkPanels(state, 'members')
  await state.openChatLink('https://example.test/room')
  assert.equal(state.currentConversationId, 'online')
  assert.equal(state.panelVisible, true)
  assert.equal(state.groupMembersPanelVisible, false)
  assert.equal(state.previewTab.state.url, 'https://example.test/room')
  assert.deepEqual(workspaceStore.tabs.value, [])
  state.closePanelTab(state.previewTab.id)
  checkPanels(state, 'members')
  await state.openChatLink('https://example.test/another')
  await state.openLongTermGoal('goal')
  assert.equal(state.panelVisible, false)
  await state.openChatLink('https://example.test/bot')
  const first = state.previewTab.id
  await state.openChatLink('https://example.test/report')
  assert.equal(state.panelTabs.length, 2)
  state.selectPanelTab(first)
  assert.equal(state.previewTab.state.url, 'https://example.test/bot')
  assert.equal(state.currentLongTermGoal.id, 'goal')
  assert.deepEqual(workspaceStore.tabs.value, [])
  state.closePanel()
  assert.equal(state.panelVisible, false)
  await state.loadConversation('online')
  checkPanels(state, 'members')
  assert.deepEqual(state.panelTabs, [])
})

test('workspace opens with more room for chat and remembers an adjusted divider on reopening', async t => {
  const resizeTargets = []
  const { state } = await mountChat(t, {
    getWindowBounds: async () => ({ width: 1200 }),
    ensureWindowWidth: async width => { resizeTargets.push(width) }
  })
  state.chatPanelWidth = 1000
  state.shellWidth = 52
  const sidebarWidth = state.shellWidth + state.conversationSidebarWidth

  await state.openWorkspaceTab('document', { filePath: '/personal/notes.md' })
  assert.equal(state.workspaceVisible, true)
  assert.equal(state.workspaceLayout.width, 480)
  assert.equal(state.finalMessageViewportWidth, 520)
  assert.deepEqual(resizeTargets, [sidebarWidth + 1000])

  state.handleWorkspaceWidthUpdate(640)
  await flush()
  assert.equal(state.workspaceLayout.width, 640)
  assert.equal(state.finalMessageViewportWidth, 360)
  assert.equal(resizeTargets.length, 1, 'dragging the divider does not resize the native window')

  await state.closeWorkspace()
  await state.openWorkspace()
  assert.equal(state.workspaceVisible, true)
  assert.equal(state.workspaceLayout.width, 640)
})

test('late workspace opens, closes, tab updates and document pickers cannot affect another view', async t => {
  const { state, api } = await mountChat(t)
  await state.loadConversation('chat')
  const oldFolder = workspaceStore.tabs.value[0]
  const resize = Promise.withResolvers()
  const picker = Promise.withResolvers()
  api.ensureWindowWidth = () => resize.promise
  api.pickDocumentFiles = () => picker.promise
  const opening = state.openWorkspace()
  const picking = state.openWorkspaceTab('document')
  await flush()
  await state.loadConversation('room')
  resize.resolve()
  picker.resolve({ filePaths: ['/personal/late.md'] })
  await Promise.all([opening, picking])
  state.handleWorkspaceTabStateUpdate(oldFolder, { rootPath: '/wrong' })
  checkPanels(state, 'members')
  assert.deepEqual(workspaceStore.tabs.value, [])
  assert.equal(workspaceStore.folderRootPath.value, null)

  await state.openWorkspace()
  const bounds = Promise.withResolvers()
  api.getWindowBounds = () => bounds.promise
  const closing = state.closeWorkspace()
  await state.loadConversation('chat')
  api.getWindowBounds = async () => ({ width: 900 })
  await state.openWorkspace()
  bounds.resolve({ width: 1300 })
  await closing
  checkPanels(state, 'workspace')
})

test('output links use one resolved target for preview, native actions and copy, even when the path changed', async t => {
  const actions = []
  let choice = 'reveal'
  const original = '/old/personal/重跑/执行清单.md'
  const resolved = '/personal/重跑/执行清单.md'
  const { state, api } = await mountChat(t, {
    resolveLocalFile: async request => {
      assert.equal(request.rootPath, '/personal')
      assert.equal(request.path, original)
      assert.deepEqual(request.writtenPaths, [resolved])
      return { kind: 'file', filePath: resolved }
    },
    localFileMenu: async (file, enabled) => {
      assert.equal(file.filePath, resolved)
      assert.equal(enabled, true)
      return choice
    },
    localFileAction: async (file, action) => { actions.push([file, action]) }
  })
  await state.loadConversation('chat')
  const options = { menu: true, writtenPaths: [resolved] }
  const initialTabs = workspaceStore.tabs.value.map(tab => tab.id)
  const clipboard = Object.getOwnPropertyDescriptor(navigator, 'clipboard')
  Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText: async value => actions.push([value, 'copy']) } })
  t.after(() => {
    if (clipboard) Object.defineProperty(navigator, 'clipboard', clipboard)
    else delete navigator.clipboard
  })
  for (choice of ['reveal', 'open', 'copy', null]) await state.openChatDocument(original, options)
  assert.deepEqual(actions, [[resolved, 'reveal'], [resolved, 'open'], [resolved, 'copy']])
  assert.deepEqual(workspaceStore.tabs.value.map(tab => tab.id), initialTabs)
  choice = 'preview'
  await state.openChatDocument(original, options)
  assert.equal(workspaceStore.tabs.value.at(-1).state.filePath, resolved)
  api.resolveLocalFile = async () => ({ kind: 'file', filePath: '/personal/记录.zip' })
  await state.openChatDocument('记录.zip')
  assert.equal(workspaceStore.tabs.value.at(-1).kind, 'document')
  assert.equal(workspaceStore.tabs.value.at(-1).state.filePath, '/personal/记录.zip')
  assert.equal(workspaceStore.folderActiveFilePath.value, null)
})

test('late path lookups never reveal a file in a different chat, and background tool opens retain their own root', async t => {
  const pending = Promise.withResolvers()
  const called = []
  const { state, api, props } = await mountChat(t, {
    resolveLocalFile: () => pending.promise,
    localFileMenu: async () => { called.push('menu'); return 'reveal' },
    localFileAction: async () => { called.push('reveal') }
  })
  await state.loadConversation('chat')
  const open = state.openChatDocument('private.pdf', { menu: true })
  sharedChatPanelState.streamingConversationIds.add('chat')
  await state.loadConversation('room')
  pending.resolve({ kind: 'file', filePath: '/personal/private.pdf' })
  await open
  assert.deepEqual(called, [])
  api.resolveLocalFile = async request => {
    called.push([request.rootPath, request.path])
    return { kind: 'file', filePath: request.rootPath + '/' + request.path }
  }
  props.workspaceTabRequest = { seq: 1, conversationId: 'chat', kind: 'document', payload: { filePath: '相对路径/清单.md' } }
  await flush()
  assert.deepEqual(called, [['/personal', '相对路径/清单.md']])
  assert.deepEqual(workspaceStore.tabs.value, [])
  await state.loadConversation('chat')
  assert.equal(workspaceStore.tabs.value.at(-1).state.filePath, '/personal/相对路径/清单.md')
  props.workspaceTabRequest = { seq: 2, conversationId: 'chat', kind: 'document', payload: { filePath: '结果.csv' } }
  await flush()
  assert.equal(workspaceStore.tabs.value.at(-1).state.filePath, '/personal/结果.csv')
})

test('a pending Bot stays in the sidebar through a chat switch, streaming and background confirmation', async t => {
  const reply = Promise.withResolvers()
  const saved = Promise.withResolvers()
  const goal = { id: 'goal', title: 'Existing', openInterventions: [] }
  const catalog = [goal]
  const snapshots = []
  let push
  const { state } = await mountChat(t, {
    listLongTermGoals: async () => [...catalog],
    getLongTermGoalSnapshot: async id => { snapshots.push(id); return { goals: [goal], runs: [], conversations: [] } },
    onLongTermGoalStreamEvent (id, callback) { push = callback; return () => {} },
    streamLongTermGoalCreate: () => reply.promise,
    applyLongTermGoalCreation: () => saved.promise
  })
  const drafts = () => state.longTermGoalSidebarItems.filter(item => item.status === 'draft')
  state.startLongTermGoalCreation()
  assert.equal(drafts().length, 0)
  const sending = state.createLongTermGoal('Track releases', { browserUseEnabled: false, selectedSkillIds: ['notes'] })
  const [row] = drafts()
  assert.equal(row.title, 'Track releases')
  assert.equal(row.subtitle, '待新建')
  assert.equal(row.isActive, true)
  assert.equal(row.isStreaming, true)
  assert.equal(row.isRunning, false)
  assert.equal(state.currentLongTermGoal, null)
  await state.loadConversation('chat')
  assert.equal(drafts()[0].isActive, false)
  push({ type: 'token', content: 'Planning' })
  push({ type: 'tool_start', name: 'search' })
  state.openSidebarRow('goals', row.id)
  checkPanels(state, 'goal')
  assert.equal(state.streamingCreate.message.content, 'Planning')
  assert.equal(state.streamingCreate.userContent, 'Track releases')
  assert.equal(state.creationDraft.settings.browserUseEnabled, false)
  assert.deepEqual(state.creationDraft.settings.selectedSkillIds, ['notes'])
  await state.openLongTermGoal('goal')
  assert.equal(state.streamingCreate, null)
  reply.resolve({
    goal: { id: 'goal_draft_a' }, assistantTurn: { content: 'Ready' },
    changeSet: { id: 'plan' }, proposal: { title: 'Release Bot' }
  })
  await sending
  assert.equal(state.currentLongTermGoal.id, 'goal')
  assert.equal(state.pendingCreationConfirm, null)
  assert.equal(drafts()[0].id, row.id)
  assert.equal(drafts()[0].isStreaming, false)
  assert.equal(drafts()[0].unreadCount, 1)
  assert.equal(drafts()[0].title, 'Release Bot')
  const section = state.capsuleFlyoutSections.find(section => section.key === 'goals')
  state.openSidebarRow('goals', section.rows[0].id)
  assert.deepEqual(snapshots, ['goal'])
  assert.equal(state.currentLongTermGoal, null)
  assert.equal(drafts()[0].unreadCount, 0)
  assert.equal(state.pendingCreationConfirm.changeSet.id, 'plan')
  assert.deepEqual(state.createConversationHistory.map(turn => turn.content), ['Track releases', 'Ready'])
  const confirming = state.applyLongTermGoalCreation('plan')
  await state.loadConversation('chat')
  catalog.push({ ...goal, id: 'saved', title: 'Release Bot' })
  saved.resolve(catalog[1])
  await confirming
  assert.equal(state.currentConversationId, 'chat')
  assert.equal(state.goalMode, false)
  assert.equal(drafts().length, 0)
  assert.deepEqual(state.longTermGoalSidebarItems.map(item => item.id), ['goal', 'saved'])
})

test('background document drafts update the streaming conversation without taking over a room or goal', async t => {
  const { state, props } = await mountChat(t)
  await state.loadConversation('chat')
  await state.openWorkspace()
  sharedChatPanelState.streamingConversationIds.add('chat')
  await state.loadConversation('room')
  props.workspaceDraftRequest = { seq: 1, payload: { conversationId: 'chat', filePath: '/personal/draft.md' } }
  await flush()
  checkPanels(state, 'members')
  assert.deepEqual(workspaceStore.tabs.value, [])
  state.startLongTermGoalCreation()
  props.workspaceTabRequest = { seq: 2, kind: 'document', payload: { filePath: '/no-owner.md' } }
  await flush()
  checkPanels(state, 'goal')
  assert.deepEqual(workspaceStore.tabs.value, [])
  await state.loadConversation('chat')
  checkPanels(state, 'workspace')
  assert.equal(workspaceStore.tabs.value.at(-1).state.filePath, '/personal/draft.md')
})

test('browse code opens a project in its own conversation and preserves the active file on repeat', async t => {
  const project = { id: 'app', name: 'App' }
  const chat = { ...records[0], id: 'app-chat', projectId: project.id, folderWorkspace: undefined }
  const lookups = []
  const { state } = await mountChat(t, {
    listProjects: async () => [project],
    listConversations: async () => [...records, chat],
    getConversation: async id => id === chat.id ? chat : records.find(item => item.id === id),
    getProjectWorkspaceRoot: async id => {
      lookups.push(id)
      return { rootPath: '/projects/app', rootName: 'App' }
    },
    saveConversation: async record => ({ summary: record })
  })
  await state.loadConversation('chat')
  const group = { groupId: 'proj:app', label: 'App', project, items: [chat] }
  assert.deepEqual(lookups, [])
  await state.handleOpenProjectCode(group)
  assert.equal(state.currentConversationId, chat.id)
  assert.equal(state.targetProjectId, null)
  assert.deepEqual(lookups, ['app'])
  assert.equal(workspaceStore.folderRootPath.value, '/projects/app')
  assert.equal(workspaceStore.tabs.value[0].title, 'App')
  checkPanels(state, 'workspace')
  await state.openChatDocument('src/app.ts')
  await state.handleOpenProjectCode({ ...group, items: [{ id: 'older' }, chat] })
  assert.equal(workspaceStore.folderActiveFilePath.value, 'src/app.ts')
  assert.equal(workspaceStore.tabs.value.length, 1)
  await state.loadConversation('chat')
  assert.equal(workspaceStore.folderRootPath.value, '/personal')
})

test('code follows project ownership when unbound, respects manual roots and handles removed projects', async t => {
  const custom = { id: 'local', name: 'Local', rootPath: '/local' }
  const { state } = await mountChat(t, {
    listCustomProjects: async () => [custom],
    getProjectWorkspaceRoot: async () => null,
    saveConversation: async record => ({ summary: record })
  })
  await state.startProjectConversation(custom.id, custom.name)
  await state.openWorkspaceTab('folder')
  assert.equal(workspaceStore.folderRootPath.value, '/local')
  await state.openWorkspaceTab('folder', { rootPath: '/selected' })
  await state.openWorkspaceTab('folder')
  assert.equal(workspaceStore.folderRootPath.value, '/selected')
  state.closeWorkspaceTab(workspaceStore.activeTabId.value)
  await state.openWorkspaceTab('folder')
  assert.equal(workspaceStore.folderRootPath.value, '/local')
  await state.startProjectConversation('gone', 'Removed project')
  await state.openWorkspaceTab('folder')
  assert.equal(workspaceStore.folderRootPath.value, null)
  assert.deepEqual(workspaceStore.tabs.value.map(tab => tab.kind), ['folder'])
})

test('project file links resolve lazily and a late project lookup cannot override another conversation', async t => {
  const pending = Promise.withResolvers()
  const { state, api } = await mountChat(t, {
    getProjectWorkspaceRoot: () => pending.promise,
    saveConversation: async record => ({ summary: record })
  })
  await state.startProjectConversation('old', 'Old')
  const folder = state.openWorkspaceTab('folder')
  const link = state.openChatDocument('src/main.ts')
  await state.startProjectConversation('new', 'New')
  api.getProjectWorkspaceRoot = async id => ({ rootPath: '/projects/' + id, rootName: id })
  await state.openChatDocument('../outside.md')
  await state.openChatDocument('/projects/other/src/main.ts')
  assert.equal(workspaceStore.tabs.value.length, 0)
  await state.openChatDocument('./src/main.ts')
  pending.resolve({ rootPath: '/projects/old', rootName: 'Old' })
  await Promise.all([folder, link])
  assert.equal(workspaceStore.folderRootPath.value, '/projects/new')
  assert.equal(workspaceStore.folderActiveFilePath.value, 'src/main.ts')
  assert.equal(workspaceStore.tabs.value.length, 1)
})

test('the start page offers another folder without reassigning the project or opening a tab on cancel', async t => {
  const project = { id: 'app-start', name: 'Example' }
  const { state, api } = await mountChat(t, {
    listProjects: async () => [project],
    saveConversation: async record => ({ summary: record }),
    pickFolderWorkspace: async () => ({ canceled: true })
  })
  await state.startProjectConversation(project.id, project.name)
  assert.equal(state.codeProjectName, project.name)
  await state.openWorkspaceTab('folder', { chooseFolder: true })
  assert.equal(workspaceStore.tabs.value.length, 0)
  api.pickFolderWorkspace = async () => ({
    canceled: false, rootPath: '/selected', rootName: 'Selected', rootPaths: ['/selected', '/other']
  })
  await state.openWorkspaceTab('folder', { chooseFolder: true })
  assert.equal(workspaceStore.folderRootPath.value, '/selected')
  assert.deepEqual(workspaceStore.folderAdditionalRoots.value, ['/other'])
  assert.equal(state.currentCodeProject(), project.id)
  assert.equal(state.targetProjectId, null)
})

test('adding a folder from the sidebar opens an empty conversation in that project', async t => {
  const launchpadProjects = Promise.withResolvers()
  const folderPick = Promise.withResolvers()
  const project = { id: 'cproj_sidebar', name: 'My folder project', rootPath: '/registered/folder' }
  const registrations = []
  const writes = []
  const { state } = await mountChat(t, {
    listConversations: async () => [],
    listProjects: () => launchpadProjects.promise,
    listCustomProjects: async () => [],
    pickFolderWorkspace: () => folderPick.promise,
    addCustomProject: async (...args) => { registrations.push(args); return project },
    saveConversation: async record => {
      writes.push(record)
      return { summary: { ...record, workspaceRootPath: record.folderWorkspace.rootPath } }
    }
  })
  const adding = state.handleAddProjectFolder()
  assert.equal(state.addingProjectFolder, true)
  await state.handleAddProjectFolder()
  folderPick.resolve({ canceled: false, rootPath: '/picked/folder', rootName: 'folder' })
  await adding
  assert.deepEqual(registrations, [['/picked/folder', 'folder']])
  assert.equal(writes.length, 1)
  assert.equal(writes[0].id, state.currentConversationId)
  assert.equal(writes[0].projectId, project.id)
  assert.deepEqual(writes[0].messages, [])
  assert.equal(writes[0].folderWorkspace.rootPath, project.rootPath)
  assert.equal(workspaceStore.folderRootPath.value, project.rootPath)
  assert.equal(state.inputText, '')
  assert.equal(state.targetProjectId, null)
  assert.equal(state.conversationDetailState, 'ready')
  assert.equal(state.addingProjectFolder, false)
  assert.equal(state.conversationSidebarItems[0].isActive, true)
  assert.equal(state.conversationSidebarItems[0].projectId, project.id)
  assert.deepEqual(state.projectIndex, [project])

  launchpadProjects.resolve([{ id: 'managed', name: 'Launchpad project' }])
  await flush()
  assert.deepEqual(state.projectIndex.map(item => item.id), ['managed', project.id])
})

test('canceling the project folder picker leaves the open conversation in place', async t => {
  const { state } = await mountChat(t, {
    pickFolderWorkspace: async () => ({ canceled: true }),
    addCustomProject: async () => assert.fail('a canceled folder must not be registered'),
    saveConversation: async () => assert.fail('a canceled folder must not create a conversation')
  })
  await state.loadConversation('chat')
  state.inputText = 'Keep this draft'
  await state.handleAddProjectFolder()
  assert.equal(state.currentConversationId, 'chat')
  assert.equal(state.inputText, 'Keep this draft')
  assert.equal(state.addingProjectFolder, false)
})

test('a delayed project save binds the folder only to the new project conversation', async t => {
  const saved = Promise.withResolvers()
  const writes = []
  const { state } = await mountChat(t, { saveConversation: data => { writes.push(data); return saved.promise } })
  const creating = state.startProjectConversation('project', 'My project', { rootPath: '/project' })
  assert.equal(state.inputText, '')
  await state.loadConversation('room')
  saved.resolve({ summary: writes[0] })
  await creating
  assert.equal(writes.length, 1)
  assert.equal(writes[0].folderWorkspace.rootPath, '/project')
  assert.equal(workspaceStore.folderRootPath.value, null)
  checkPanels(state, 'members')
})

test('revisiting a running group does not auto-open the previous diff over its members', async t => {
  const { state } = await mountChat(t)
  const { streamingConversationIds, codingDiffByConversation } = sharedChatPanelState
  t.after(() => codingDiffByConversation.delete('room'))
  await state.loadConversation('room')
  streamingConversationIds.add('room')
  await state.loadConversation('chat')
  codingDiffByConversation.set('room', { files: [{ filePath: 'a.ts' }], updatedAt: 1 })
  await state.loadConversation('room')
  await flush()
  checkPanels(state, 'members')
  codingDiffByConversation.set('room', { files: [{ filePath: 'b.ts' }], updatedAt: 2 })
  await flush()
  checkPanels(state, 'workspace')
})

test('closing the last tab keeps its old folder detached across a group switch', async t => {
  const { state } = await mountChat(t)
  await state.loadConversation('chat')
  await state.openWorkspace()
  state.closeWorkspaceTab(workspaceStore.activeTabId.value)
  await state.loadConversation('room')
  await state.loadConversation('chat')
  checkPanels(state, 'none')
  assert.deepEqual(workspaceStore.tabs.value, [])
  assert.equal(workspaceStore.folderRootPath.value, null)
})

test('side chats survive navigation and hidden background completion until their tab or owner closes', async t => {
  const discarded = []
  registerWorkspaceTab({ kind: 'side-chat', singleton: false, onClose: id => discarded.push(id) })
  const { state } = await mountChat(t, { deleteConversation: async () => true })
  const open = async () => {
    await state.openWorkspaceTab('side-chat')
    return workspaceStore.activeTabId.value
  }
  const draft = await open()
  await state.loadConversation('chat')
  assert.deepEqual(discarded, [draft])
  const first = await open()
  const second = await open()
  assert.notEqual(first, second)
  await assert.rejects(state.applyWorkspaceTabControl({ action: 'close', tabId: second }), /No matching/)
  state.handleWorkspaceWidthUpdate(613)
  await state.closeWorkspace()
  const { streamingConversationIds, backgroundStreamMessages } = sharedChatPanelState
  streamingConversationIds.add('chat')
  await state.loadConversation('room')
  assert.deepEqual(workspaceStore.tabs.value, [])
  assert.deepEqual(backgroundStreamMessages.get('chat').workspace.tabs.map(tab => tab.kind), ['folder'])
  streamingConversationIds.delete('chat')
  backgroundStreamMessages.delete('chat')
  const other = await open()
  await state.loadConversation('chat')
  assert.equal(state.workspaceVisible, false)
  await state.openWorkspace()
  assert.equal(workspaceStore.width.value, 613)
  assert.deepEqual(workspaceStore.tabs.value.slice(1).map(tab => tab.id), [first, second])
  assert.equal(workspaceStore.activeTabId.value, second)
  state.closeWorkspaceTab(first)
  assert.deepEqual(discarded, [draft, first])
  await state.loadConversation('room')
  assert.equal(workspaceStore.activeTabId.value, other)
  await state.deleteConversation('chat')
  assert.deepEqual(discarded, [draft, first, second])
  await state.deleteConversation('room')
  assert.deepEqual(discarded, [draft, first, second, other])
  assert.deepEqual(workspaceStore.tabs.value, [])
})

test('title destinations open the bound directory and never follow a stale project lookup', async t => {
  const opened = []
  const pending = Promise.withResolvers()
  const { state, api } = await mountChat(t, {
    openProjectDirectory: async (...args) => opened.push(args),
    getProjectWorkspaceRoot: () => pending.promise,
    saveConversation: async record => ({ summary: record })
  })
  assert.equal(state.canOpenProject, false)
  await state.loadConversation('chat')
  assert.equal(state.canOpenProject, true)
  await state.openProjectDirectory('file-manager')
  assert.deepEqual(opened, [['/personal', 'file-manager']])
  await state.startProjectConversation('old', 'Old')
  const stale = state.openProjectDirectory('terminal')
  await state.startProjectConversation('new', 'New')
  pending.resolve({ rootPath: '/projects/old', rootName: 'Old' })
  await stale
  assert.equal(opened.length, 1)
  api.getProjectWorkspaceRoot = async () => ({ rootPath: '/projects/new', rootName: 'New' })
  await state.openProjectDirectory('vscode')
  assert.deepEqual(opened[1], ['/projects/new', 'vscode'])
  assert.equal(workspaceStore.folderRootPath.value, null)
  api.getProjectWorkspaceRoot = async () => null
  await state.openProjectDirectory('terminal')
  assert.ok(state.fileFeedback)
  assert.equal(opened.length, 2)
  await state.loadConversation('room')
  assert.equal(state.canOpenProject, false)
})

async function mountStreamingChat (t, overrides = {}) {
  const stream = Promise.withResolvers()
  let emit
  let chat = { ...records[0], messages: [] }
  const mounted = await mountChat(t, {
    getConversation: async id => id === 'chat' ? chat : records.find(row => row.id === id),
    saveConversation: async record => { chat = record; return { summary: record } },
    onStreamEvent (id, callback) { emit = callback; return () => {} },
    chatStream: () => stream.promise,
    ...overrides
  })
  const { state } = mounted
  await state.loadConversation('chat')
  // This setup-only renderer has no MessageList DOM. Simulate a visible tail.
  state.messageListRef = { readingLatest: true }
  state.inputText = 'Write the report'
  const sending = state.sendMessage()
  await flush()
  const row = () => state.conversationSidebarItems.find(item => item.id === 'chat')
  const status = () => conversationStatus(row())
  assert.equal(status(), 'streaming')
  async function finish (event = { type: 'done', message: { role: 'assistant', content: 'Report ready' } }) {
    emit(event)
    stream.resolve()
    await sending
    await flush()
  }
  return { ...mounted, row, status, finish, emit }
}

test('a live creation refreshes the light app library and is a complete reply even without prose', async t => {
  const { state, emit, finish } = await mountStreamingChat(t)
  const app = { id: 'voice', name: 'Pacing', format: 'tsx' }
  let refreshed = 0
  window.addEventListener('worldbase:lightapps-changed', () => refreshed++)
  const call = { name: 'create_lightweight_app', callId: 'a1' }
  emit({ ...call, type: 'tool_start' })
  emit({ ...call, type: 'tool_end', detail: JSON.stringify({ app }) })
  await finish({ type: 'done', message: { role: 'assistant', content: '' } })
  assert.equal(refreshed, 1)
  const reply = state.messages.at(-1)
  assert.equal(reply.content, '')
  assert.deepEqual(buildRenderSegments(reply.blocks).find(segment => segment.lightApp)?.lightApp, app)
})

test('background questions survive navigation and only a finished reply becomes unread', async t => {
  let ask, cancel
  const { state, row, status, finish } = await mountStreamingChat(t, {
    onAskUserRequest (cb) { ask = cb },
    onAskUserCancelled (cb) { cancel = cb },
    respondAskUser () {}
  })
  await state.loadConversation('room')
  const request = { conversationId: 'chat', sessionId: 'native', questions: [{ id: 'q', question: 'Format?', options: [] }] }
  ask({ ...request, requestId: 'expired' })
  assert.equal(status(), 'ask')
  assert.equal(state.currentAskUserRequests.length, 0)
  cancel({ requestId: 'expired' })
  assert.equal(status(), 'streaming')
  assert.equal(row().unreadCount, 0)
  ask({ ...request, requestId: 'live' })
  await state.loadConversation('chat')
  assert.equal(status(), 'ask')
  assert.equal(state.currentAskUserRequests[0].requestId, 'live')
  state.respondToAskUserRequest('live', [{ questionId: 'q', selectedOption: null, customAnswer: 'PDF' }])
  assert.equal(status(), 'streaming')
  await finish()
  assert.equal(status(), 'idle')
  assert.equal(row().unreadCount, 0)
})

test('model review hands the same request to the user and password prompts supersede generation', async t => {
  let auth, resolve, sudo
  const { state, status, finish } = await mountStreamingChat(t, {
    onAuthRequest (cb) { auth = cb },
    onAuthResolved (cb) { resolve = cb },
    onSudoPasswordRequest (cb) { sudo = cb },
    respondSudoPassword () {}
  })
  await state.loadConversation('room')
  const request = { sessionId: sharedChatPanelState.activeStreamSessionIds.get('chat'), requestId: 'permission' }
  auth({ ...request, reviewStatus: 'reviewing' })
  assert.equal(status(), 'reviewing')
  auth({ ...request, reviewStatus: 'manual' })
  assert.equal(status(), 'auth')
  assert.equal(state.currentPendingAuthCount, 0)
  await state.loadConversation('chat')
  assert.equal(state.currentPendingAuthCount, 1)
  assert.equal(status(), 'auth')
  resolve({ requestId: request.requestId, approved: true })
  assert.equal(status(), 'streaming')
  sudo({ conversationId: 'chat', requestId: 'password' })
  assert.equal(status(), 'password')
  state.respondToSudoPasswordRequest('password', null)
  assert.equal(status(), 'streaming')
  sudo({ conversationId: 'chat', requestId: 'another-password' })
  auth({ ...request, requestId: 'another-permission' })
  assert.equal(state.currentSudoPasswordRequest.requestId, 'another-password')
  assert.equal(state.currentPendingAuthCount, 1)
  await finish({ type: 'stopped' })
  assert.equal(state.currentSudoPasswordRequest, null)
  assert.equal(state.currentPendingAuthCount, 0)
  assert.equal(status(), 'stopped')
})

test('a background result stays unread through pending and failed reads until the detail opens', async t => {
  const { state, api, row, status, finish } = await mountStreamingChat(t)
  await state.loadConversation('room')
  await finish()
  assert.equal(status(), 'unread')
  const read = Promise.withResolvers()
  const normalRead = api.getConversation
  api.getConversation = () => read.promise
  const opening = state.loadConversation('chat')
  await flush()
  assert.equal(row().unreadCount, 1)
  read.reject(new Error('offline'))
  await opening
  assert.equal(state.conversationDetailState, 'error')
  assert.equal(status(), 'unread')
  api.getConversation = normalRead
  await state.loadConversation('chat')
  await flush()
  assert.equal(state.messages.at(-1).content, 'Report ready')
  assert.equal(status(), 'idle')
  assert.equal(row().unreadCount, 0)
})

test('only unread result ids and outcomes survive a reload, until their conversation is seen', async t => {
  const { state, finish } = await mountStreamingChat(t)
  const saved = new Map()
  const key = 'worldbase.unread-conversations.v1'
  window.localStorage = {
    getItem: key => saved.get(key) ?? null,
    setItem: (key, value) => saved.set(key, value),
    removeItem: key => saved.delete(key)
  }
  await state.loadConversation('room')
  await finish()
  assert.equal(saved.get(key), '[["chat","completed"]]')
  assert.deepEqual(loadConversationResults().get('chat'), { outcome: 'completed', unread: true })
  await state.loadConversation('chat')
  await flush()
  assert.equal(loadConversationResults().size, 0)
  saved.set(key, '[["other","ask"],[null,"completed"],["chat","failed"]]')
  assert.deepEqual([...loadConversationResults()], [['chat', { outcome: 'failed', unread: true }]])
  saved.set(key, '{')
  assert.equal(loadConversationResults().size, 0)
})

test('a done event without visible output is never labeled as a completed reply', async t => {
  const { state, status, finish } = await mountStreamingChat(t)
  await state.loadConversation('room')
  await finish({ type: 'done' })
  assert.equal(status(), 'failed')
})

test('a selected conversation stays unread until its panel and message list are visible', async t => {
  const { state, props, status, finish } = await mountStreamingChat(t)
  props.visible = false
  await flush()
  await finish()
  assert.equal(status(), 'unread')
  state.messageListRef = null
  props.visible = true
  await flush()
  assert.equal(status(), 'unread')
  state.messageListRef = { readingLatest: true }
  await flush()
  assert.equal(status(), 'idle')
})

test('a reply stays unread while scrolled up and until the window regains focus', async t => {
  const { state, status, finish } = await mountStreamingChat(t)
  state.messageListRef = { readingLatest: false }
  await finish()
  assert.equal(status(), 'unread')
  document.hasFocus = () => false
  window.dispatchEvent({ type: 'blur' })
  state.messageListRef.readingLatest = true
  await flush()
  assert.equal(status(), 'unread')
  document.hasFocus = () => true
  window.dispatchEvent({ type: 'focus' })
  await flush()
  assert.equal(status(), 'idle')
})

for (const [type, expected] of [['error', 'failed'], ['stopped', 'stopped']]) {
  test(`a ${expected} background turn has its own unread status`, async t => {
    const { state, row, status, finish } = await mountStreamingChat(t)
    await state.loadConversation('room')
    await finish(type === 'error' ? { type, error: 'offline' } : { type })
    assert.equal(status(), expected)
    assert.equal(row().unreadCount, 1)
    await state.loadConversation('chat')
    await flush()
    assert.equal(row().unreadCount, 0)
  })
}

test('Bot approvals are visible only on the matching Bot and stay actionable across navigation', async t => {
  let auth, ask
  const decisions = []
  const { state } = await mountChat(t, {
    onAuthRequest (cb) { auth = cb },
    onAskUserRequest (cb) { ask = cb },
    respondAuth: (...args) => decisions.push(args),
    respondAskUser: (...args) => decisions.push(args)
  })
  await state.loadConversation('chat')
  auth({ conversationId: 'bot:goal', requestId: 'bot-auth' })
  ask({ conversationId: 'bot:goal', requestId: 'bot-ask', questions: [] })
  assert.equal(state.currentPendingAuthRequest, null)
  assert.equal(state.currentAskUserRequests.length, 0)
  assert.equal(state.longTermGoalSidebarItems[0].pendingAuthCount, 2)
  await state.openLongTermGoal('goal')
  assert.equal(state.currentPendingAuthRequest.requestId, 'bot-auth')
  assert.equal(state.currentAskUserRequests[0].requestId, 'bot-ask')
  state.respondToAuthRequest('bot-auth', false)
  state.respondToAskUserRequest('bot-ask', null)
  assert.deepEqual(decisions, [['bot-auth', false], ['bot-ask', null]])
  assert.equal(state.longTermGoalSidebarItems[0].pendingAuthCount, 0)
})


test('background Bot teams can request approval without a chat stream and retract it on cancellation', async t => {
  let auth, resolve
  const decisions = []
  const { state } = await mountChat(t, {
    onAuthRequest (cb) { auth = cb },
    onAuthResolved (cb) { resolve = cb },
    respondAuth: (...args) => decisions.push(args)
  })
  await state.loadConversation('chat')
  const request = { conversationId: 'bot:goal', sessionId: 'bot-run', requestId: 'bot-team', purpose: 'team_package' }
  auth(request)
  assert.equal(state.currentPendingAuthRequest, null)
  assert.deepEqual(decisions, [])
  assert.equal(state.longTermGoalSidebarItems[0].pendingAuthCount, 1)
  await state.openLongTermGoal('goal')
  assert.equal(state.currentPendingAuthRequest.requestId, request.requestId)
  resolve({ requestId: request.requestId, approved: false })
  assert.equal(state.currentPendingAuthRequest, null)
  auth({ ...request, requestId: 'new', sessionId: 'new-run' })
  state.respondToAuthRequest('new', true)
  assert.deepEqual(decisions, [['new', true]])
  resolve({ requestId: 'new', approved: true })
  assert.equal(state.currentPendingAuthRequest, null)
  auth({ ...request, requestId: 'ordinary', conversationId: 'chat' })
  auth({ ...request, requestId: 'room', purpose: 'room_workspace' })
  auth({ ...request, requestId: 'anonymous', sessionId: undefined })
  sharedChatPanelState.activeStreamSessionIds.set(request.conversationId, 'current')
  auth({ ...request, requestId: 'stale' })
  sharedChatPanelState.activeStreamSessionIds.delete(request.conversationId)
  assert.deepEqual(decisions.slice(1), [['ordinary', false], ['room', false], ['anonymous', false], ['stale', false]])
  assert.equal(state.longTermGoalSidebarItems[0].pendingAuthCount, 0)
})

test('parallel side chats share live main context but isolate tools, approvals, quotes and close callbacks', async t => {
  registerWorkspaceTab({ kind: 'side-chat', singleton: false, onClose: disposeSideChat })
  let host, auth, ask, sudo
  const probe = { setup () { host = inject(sideChatHostKey); return () => null } }
  const listen = new Map()
  const runs = []
  const stopped = []
  const decisions = []
  const saves = []
  const { state } = await mountChat(t, {
    onAuthRequest (cb) { auth = cb },
    onAskUserRequest (cb) { ask = cb },
    onSudoPasswordRequest (cb) { sudo = cb },
    respondAuth: (...args) => decisions.push(args),
    respondAskUser: (...args) => decisions.push(args),
    respondSudoPassword: (...args) => decisions.push(args),
    stopChatStream: async id => { stopped.push(id) },
    onStreamEvent (id, cb) { listen.set(id, cb); return () => listen.delete(id) },
    chatStream (history, id, tabId, ...args) {
      const call = Promise.withResolvers()
      runs.push({ id, tabId, history, args, emit: listen.get(id), done: call.resolve })
      return call.promise
    },
    saveConversation: async record => { saves.push(record); return { summary: record } }
  }, { ...panel, render: () => h(probe) })
  await state.loadConversation('chat')
  state.messages = [{ role: 'user', content: 'main' }, { role: 'assistant', content: '' }]
  const quote = addSelectionQuote('main draft text')
  state.inputText = quote
  const open = async () => {
    await state.openWorkspaceTab('side-chat')
    return useSideChat(workspaceStore.activeTabId.value, host)
  }
  const first = await open()
  first.inputText.value = 'first'
  const firstSend = first.send()
  await flush()
  const a = runs[0]
  assert.deepEqual(a.history.map(message => message.content), ['main', 'first'])
  assert.deepEqual(a.args.slice(-2), ['first', true])
  assert.equal(a.args[10], '/personal')
  assert.deepEqual([a.args[8], a.args[12], a.args[13]], [undefined, undefined, undefined])
  const second = await open()
  second.inputText.value = 'second'
  second.changeAuthMode('review')
  const secondSend = second.send()
  await flush()
  const b = runs[1]
  assert.deepEqual(b.history.map(message => message.content), ['main', 'second'])
  assert.equal(state.currentAuthMode, 'strict')
  assert.equal(b.args[3], 'review')
  a.emit({ type: 'tool_start', name: 'read_file', callId: 'read' })
  a.emit({ type: 'tool_end', name: 'read_file', callId: 'read' })
  auth({ requestId: 'approve', sessionId: a.id })
  ask({ requestId: 'ask', conversationId: b.tabId, sessionId: 'native-id', questions: [] })
  sudo({ requestId: 'sudo', conversationId: b.tabId })
  assert.equal(state.currentPendingAuthCount, 0)
  assert.equal(state.currentAskUserRequests.length, 0)
  assert.equal(first.currentPendingAuthRequest.value.requestId, 'approve')
  assert.equal(second.currentAskUserRequests.value[0].requestId, 'ask')
  first.respondToAuthRequest('approve', true)
  second.respondToAskUserRequest('ask', null)
  assert.deepEqual(decisions, [['approve', true], ['ask', null]])
  state.closeWorkspaceTab(b.tabId)
  assert.deepEqual(stopped, [b.id])
  assert.equal(listen.has(b.id), false)
  assert.equal(second.currentSudoPasswordRequest.value, null)
  b.emit({ type: 'token', content: 'late' })
  ask({ requestId: 'late-ask', conversationId: b.tabId, questions: [] })
  assert.deepEqual(decisions.at(-1), ['late-ask', null])
  assert.equal(state.currentAskUserRequests.length, 0)
  b.done()
  await secondSend
  assert.deepEqual(second.messages.value, [])
  sudo({ requestId: 'pending-at-end', conversationId: a.tabId })
  a.emit({ type: 'done', message: { role: 'assistant', content: 'first answer' } })
  a.done()
  await firstSend
  assert.equal(first.currentSudoPasswordRequest.value, null)
  assert.equal(first.messages.value[1].toolRuns[0].status, 'completed')
  state.messages[1].content = 'new main answer'
  sharedChatPanelState.targetProjectId.value = 'updated-project'
  const restored = useSideChat(a.tabId, host)
  restored.inputText.value = 'follow up'
  const followUp = restored.send()
  await flush()
  assert.deepEqual(runs[2].history.filter(m => m.role !== 'system').map(m => m.content),
    ['main', 'new main answer', 'first', 'first answer', 'follow up'])
  assert.equal(runs[2].args[2], 'updated-project')
  assert.equal(state.inputText, quote)
  assert.equal(getSelectionQuoteText([...quote.matchAll(SELECTION_QUOTE_TAG_PATTERN)][0][1]), 'main draft text')
  assert.deepEqual(state.messages.map(m => m.content), ['main', 'new main answer'])
  assert.deepEqual(saves, [])
  state.closeWorkspaceTab(a.tabId)
  runs[2].done()
  await followUp
  assert.equal(listen.size, 0)
  assert.deepEqual(first.messages.value, [])
  assert.deepEqual(saves, [])

  await state.loadConversation('room')
  const privateChat = await open()
  privateChat.inputText.value = 'private question'
  const privateSend = privateChat.send()
  await state.loadConversation('chat')
  assert.deepEqual(runs[3].args.slice(5, 8), ['planner', undefined, undefined])
  assert.equal(runs[3].args[2], 'team-project')
  assert.notEqual(privateChat.messages.value[1].speakerName, 'Team')
  runs[3].done()
  await privateSend
  await state.loadConversation('room')
  state.closeWorkspaceTab(runs[3].tabId)
  assert.deepEqual(saves, [])
})

test('the folded project list keeps pins first and promotes a resumed conversation', async t => {
  const rows = ['pinned', 'resumed', 'new'].map((id, index) => ({
    id, title: id, projectId: 'app',
    createdAt: `2026-01-0${index + 1}T00:00:00Z`,
    updatedAt: `2026-01-0${index + 1}T00:00:00Z`
  }))
  const { state } = await mountChat(t, {
    listProjects: async () => [{ id: 'app', name: 'App' }],
    listConversations: async () => rows,
    getConversation: async id => ({ ...rows.find(row => row.id === id), messages: [] })
  })
  state.sidebarGroupingMode = 'project'
  state.conversationLayout.pinConversation('pinned')
  const order = () => state.capsuleFlyoutSections.find(section => section.label === 'App').rows.map(row => row.id)
  assert.deepEqual(order(), ['pinned', 'new', 'resumed'])
  sharedChatPanelState.conversations.value.find(row => row.id === 'resumed').updatedAt = '2026-01-04T00:00:00Z'
  assert.deepEqual(order(), ['pinned', 'resumed', 'new'])

  // The project shortcut should follow the same order even with mixed UTC offsets.
  state.conversationLayout.unpinConversation('pinned')
  sharedChatPanelState.conversations.value.find(row => row.id === 'new').updatedAt = '2026-01-03T23:30:00-05:00'
  assert.deepEqual(order(), ['new', 'resumed', 'pinned'])
  const [group] = buildConversationProjectGroups(state.conversationSidebarItems, state.projectIndex, {})
  await state.handleOpenProjectCode(group)
  assert.equal(state.currentConversationId, 'new')
  assert.equal(state.conversationDetailState, 'ready')
})

test('the title and sidebar share titles and pins while the sidebar is folded away', async t => {
  const sidebar = await loadSetupComponent(new URL('../src/renderer/components/chat/layout/ConversationSidebar.vue', import.meta.url))
  const { state } = await mountChat(t, { renameConversation: async () => ({ success: true }) }, {
    ...panel,
    render (_ctx, _cache, _props, panelState) {
      if (panelState.conversationSidebarCollapsed) return null
      return h(sidebar, {
        ref: 'conversationSidebarRef', conversationLayout: panelState.conversationLayout,
        conversationItems: panelState.conversationSidebarItems, conversationListLoaded: panelState.conversationsLoaded,
        agentItems: [], groupItems: [], longTermGoalItems: []
      })
    }
  })
  assert.equal(state.headerConversation, undefined)
  await state.loadConversation('chat')
  state.toggleConversationSidebar()
  await flush()
  assert.equal(state.conversationSidebarRef, null)
  state.conversationLayout.togglePinConversation(state.headerConversation.id)
  await state.renameConversation('chat', 'New title')
  assert.equal(state.headerConversation.title, 'New title')
  state.toggleConversationSidebar()
  await flush()
  const list = state.conversationSidebarRef.$.setupState
  assert.equal(list.groupedEntries[0].item.isPinned, true)
  assert.equal(list.groupedEntries[0].item.title, 'New title')
  list.togglePinConversation('chat')
  assert.deepEqual(state.conversationLayout.pinnedIds.value, [])
  await state.loadConversation('room')
  assert.equal(state.headerConversation, undefined)
})

test('a slow save puts a new chat at the top of its folder without moving the folder', async t => {
  const sidebar = await loadSetupComponent(new URL('../src/renderer/components/chat/layout/ConversationSidebar.vue', import.meta.url))
  const saved = Promise.withResolvers()
  const writes = []
  let panelState
  const storage = new Map([['conversation-sidebar-layout', JSON.stringify({
    folders: [{ id: 'folder', name: 'Folder', conversationIds: ['chat'], collapsed: true }],
    topLevelOrder: ['conversation:outside', 'folder:folder']
  })]])
  sharedChatPanelState.conversationsLoaded.value = false
  sharedChatPanelState.conversations.value = []
  const { state } = await mountChat(t, {
    listConversations: async () => [records[0], { ...records[0], id: 'outside', title: 'Outside' }],
    saveConversation: record => { writes.push(record); return saved.promise }
  }, {
    ...panel,
    setup (props, context) {
      window.localStorage = { getItem: key => storage.get(key) ?? null, setItem: (key, value) => storage.set(key, value) }
      panelState = panel.setup(props, context)
      return panelState
    },
    render () {
      return h(sidebar, {
        ref: 'conversationSidebarRef', groupingMode: 'folders', conversationLayout: panelState.conversationLayout,
        conversationItems: panelState.conversationSidebarItems.value, conversationListLoaded: panelState.conversationsLoaded.value,
        agentItems: [], groupItems: [], longTermGoalItems: []
      })
    }
  })
  const sidebarState = state.conversationSidebarRef.$.setupState
  const placement = () => sidebarState.groupedEntries.map(entry => entry.kind === 'folder'
    ? [entry.folder.id, entry.items.map(item => item.id)]
    : entry.item.id)
  assert.deepEqual(placement(), ['outside', ['folder', ['chat']]])
  assert.equal(sidebarState.groupedEntries[1].folder.collapsed, true)

  const creating = state.handleNewConversationInFolder('folder')
  await flush()
  assert.equal(writes.length, 1)
  const [record] = writes
  assert.equal(state.currentConversationId, record.id)
  assert.equal(sidebarState.groupedEntries[1].folder.collapsed, false)
  assert.deepEqual(placement(), ['outside', ['folder', [record.id, 'chat']]])
  assert.equal(sidebarState.groupedEntries[1].items[0].isActive, true)

  saved.resolve({ summary: record })
  await creating
  await flush()
  assert.deepEqual(placement(), ['outside', ['folder', [record.id, 'chat']]])
})

test('navigation releases old diagnostic callbacks and keeps only live, current and recent diffs', async t => {
  const { state } = await mountChat(t, { getConversation: async id => ({ id, messages: [] }) })
  const { codingRunActionsByConversation: actions, codingDiffByConversation: diffs,
    codingStatusByConversation: statuses, streamingConversationIds: running } = sharedChatPanelState
  t.after(() => { diffs.clear(); statuses.clear() })
  running.add('busy')
  diffs.set('busy', { files: [], updatedAt: 1 })
  for (let index = 1; index <= 40; index++) {
    const id = 'history-' + index
    await state.loadConversation(id)
    statuses.set(id, { phase: 'complete', updatedAt: 10 + index })
    diffs.set(id, { files: [], updatedAt: 10 + index })
    assert.deepEqual([...actions.keys()], [id])
  }
  assert.equal(statuses.size, 5)
  assert.equal(diffs.size, 6)
  assert.ok(diffs.has('busy'))
  running.delete('busy')
  await flush()
  assert.ok(!diffs.has('busy'))
  state.newConversation()
  await flush()
  assert.equal(actions.size, 0)
  assert.equal(diffs.size, 4)
})

test('opening the oldest parked view does not evict its own draft when the cache is full', async t => {
  const { state } = await mountChat(t, { getConversation: async id => ({ id, messages: [] }) })
  for (let index = 0; index <= 12; index++) {
    await state.loadConversation('draft-' + index)
    state.inputText = 'pending ' + index
  }
  await state.loadConversation('draft-0')
  assert.equal(state.inputText, 'pending 0')
  await state.loadConversation('draft-12')
  assert.equal(state.inputText, 'pending 12')
})

test('a parked unsaved editor survives view eviction and is only released on confirmed successful deletion', async t => {
  const { isWorkspaceTabDirty, setWorkspaceTabDirty } = await import('../src/renderer/components/workspace/workspace-store.ts')
  let deleted = false
  const removed = []
  const { state } = await mountChat(t, {
    getConversation: async id => ({ id, messages: [] }),
    deleteConversation: async id => { removed.push(id); return deleted }
  })
  await state.loadConversation('chat')
  const editor = { id: 'edited', kind: 'document', title: 'Notes', state: { filePath: '/notes.md' } }
  workspaceStore.tabs.value = [editor]
  setWorkspaceTabDirty(editor.id, true)
  t.after(() => setWorkspaceTabDirty(editor.id, false))
  for (let index = 0; index < 20; index++) {
    state.inputText = 'remember me'
    await state.loadConversation('other-' + index)
  }
  await state.loadConversation('chat')
  assert.equal(workspaceStore.tabs.value[0]?.id, editor.id)
  await state.loadConversation('other')
  window.confirm = () => false
  await state.deleteConversation('chat')
  assert.deepEqual(removed, [])
  assert.ok(isWorkspaceTabDirty(editor.id))
  window.confirm = () => true
  await state.deleteConversation('chat')
  assert.ok(isWorkspaceTabDirty(editor.id))
  deleted = true
  await state.deleteConversation('chat')
  assert.deepEqual(removed, ['chat', 'chat'])
  assert.equal(isWorkspaceTabDirty(editor.id), false)
})

test('delegated work uses the target history and model, preserves the foreground draft and reports only after save', async t => {
  const { ConversationTasks } = await import('../electron/main-process/ai/conversation-tool.ts')
  const dir = mkdtempSync(join(tmpdir(), 'worldbase-cross-chat-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const history = new ChatHistoryStorage(dir)
  history.save({ ...records[0], messages: [{ id: 'mine', role: 'user', content: 'private original' }] })
  history.save({ id: 'destination', title: 'Target', manualTitle: true, authMode: 'auto', agentId: 'qa',
    folderWorkspace: { rootPath: '/target', rootName: 'Target' }, targetProjectId: 'target-project',
    providerId: 'qa-provider', selectedModel: 'qa-model', reasoningStrength: 'high',
    messages: [{ id: 'old', role: 'assistant', content: 'target context' }] })
  let deliver, emit, submitted
  const stream = Promise.withResolvers()
  const saved = Promise.withResolvers()
  const receipts = []
  const tasks = new ConversationTasks({ history, busy: () => false, deliver: task => { void deliver(task) } })
  const { state } = await mountChat(t, {
    listConversations: async () => history.list(),
    getConversation: async id => history.get(id),
    saveConversation: async (row, version) => {
      if (version) {
        const summary = await tasks.append(row, version)
        return { success: Boolean(summary), summary }
      }
      if (row.id === 'destination' && row.messages.at(-1)?.role === 'assistant') await saved.promise
      return { summary: history.save(row) }
    },
    onConversationTask (handler) { deliver = handler; return () => {} },
    resolveConversationTask (result) { receipts.push(result); tasks.settle(result) },
    onStreamEvent (id, handler) { emit = handler; return () => {} },
    chatStream (messages, sessionId, id, ...args) {
      tasks.claim(sessionId, id, messages.at(-1).content)
      submitted = { messages, sessionId, id, args }
      return stream.promise
    }
  })
  await state.loadConversation('chat')
  state.inputText = 'Unsent private draft'
  sharedChatPanelState.streamingConversationIds.add('chat')
  const call = tasks.registration({ conversationId: 'chat', sessionId: 'source', signal: new AbortController().signal,
    allowedToolNames: [], deniedToolNames: [] }).handler
  const { taskId } = await call({ action: 'dispatch', conversationId: 'destination', message: 'Verify totals' })
  await flush()
  assert.equal(submitted?.id, 'destination')
  assert.equal(submitted.sessionId, taskId)
  assert.deepEqual(submitted.messages.map(m => m.content), ['target context', 'Verify totals'])
  assert.deepEqual(submitted.args.slice(0, 6), ['qa-provider', 'qa-model', 'target-project', 'strict', 'high', 'qa'])
  assert.equal(submitted.args[10], '/target')
  assert.equal(submitted.args[11], false)
  assert.equal(submitted.args[16], '')
  assert.equal(state.currentConversationId, 'chat')
  assert.equal(state.inputText, 'Unsent private draft')
  assert.deepEqual(state.messages.map(m => m.content), ['private original'])
  assert.equal(history.get('destination').authMode, 'auto')
  assert.ok(sharedChatPanelState.streamingConversationIds.has('destination'))
  await state.loadConversation('destination')
  assert.equal(state.messages.at(-2).handoff.sourceId, 'chat')
  assert.equal(state.messages.at(-2).blocks[0].content, 'Verify totals')
  assert.equal(state.messages.at(-2).id, taskId)
  emit({ type: 'done', message: { role: 'assistant', content: 'Checked totals' } })
  stream.resolve({ ok: true })
  await flush()
  assert.deepEqual(receipts, [])
  saved.resolve()
  await flush()
  assert.deepEqual(receipts, [{ taskId, outcome: 'completed' }])
  assert.equal((await call({ action: 'status', taskId })).answer, 'Checked totals')
  assert.equal(history.get('destination').title, 'Target')
  assert.equal(history.get('destination').folderWorkspace.rootPath, '/target')
  await state.loadConversation('chat')
  assert.equal(state.inputText, 'Unsent private draft')
})

test('an Agent can change its conversation preferences for the next turn without reloading the active draft', async t => {
  const { ConversationTasks } = await import('../electron/main-process/ai/conversation-tool.ts')
  const dir = mkdtempSync(join(tmpdir(), 'worldbase-conversation-edit-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const history = new ChatHistoryStorage(dir)
  history.save({ ...records[0], messages: [{ id: 'u', role: 'user', content: 'hello' }] })
  let edited
  const { state, finish } = await mountStreamingChat(t, {
    listConversations: async () => history.list(),
    getConversation: async id => history.get(id),
    saveConversation: async row => ({ summary: history.save(row) }),
    onConversationEdit (handler) { edited = handler; return () => {} }
  })
  const tasks = new ConversationTasks({ history, busy: () => true, changed: edit => edited(edit) })
  const call = tasks.registration({ conversationId: 'chat', sessionId: 'session', signal: new AbortController().signal,
    allowedToolNames: [], deniedToolNames: [] }).handler
  state.inputText = 'next draft'
  const title = 'New title'
  assert.equal((await call({ action: 'rename', conversationId: 'chat', title })).title, title)
  assert.equal((await call({ action: 'update', conversationId: 'chat', updates: { temperature: 0.25 } })).temperature, 0.25)
  await flush()
  assert.equal(state.inputText, 'next draft')
  assert.equal(sharedChatPanelState.conversationTemperature.value, 0.25)
  await finish()
  assert.equal(history.get('chat').messages.at(-1).content, 'Report ready')
  assert.equal(history.get('chat').title, title)
  assert.equal(history.get('chat').temperature, 0.25)
})
