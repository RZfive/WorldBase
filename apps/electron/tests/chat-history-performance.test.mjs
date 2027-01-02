import assert from 'node:assert/strict'
import test from 'node:test'
import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { build } from 'esbuild'
import { computed, ref } from 'vue'
import './register-ts-hooks.mjs'
import { ChatHistoryStore } from '../src/main/settings/chat-history.ts'
import { ChatHistoryStorage } from '../src/main/settings/chat-history-storage.ts'
import { validateConversationMetadata } from '../src/shared/conversation-metadata.ts'
import { createChatConversationStorage } from '../src/renderer/components/chat/panel/conversation-storage.ts'
import { createChatProviderState } from '../src/renderer/components/chat/panel/provider-state.ts'
import { createChatConversationNavigation } from '../src/renderer/components/chat/panel/conversation-navigation.ts'
import { rendererFixture } from './helpers/renderer-fixture.mjs'

const date = '2026-09-12T00:00:00.000Z'
const record = id => ({ id, title: id, messages: [{ id: `${id}-1`, role: 'user', content: 'hello' }], createdAt: date, updatedAt: date, providerId: 'a', selectedModel: 'a1' })
function temporary (t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'worldbase-history-test-'))
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  return dir
}

function chatFixture (t, api = {}) {
  const environment = rendererFixture(t)
  environment.window.electronAPI = api
  const clearedUnread = []
  const options = {
    t: key => key,
    formatAttachmentConversationTitle: names => names.join(', '),
    conversations: ref(['alpha', 'beta', 'gamma'].map(id => { const { messages, ...summary } = record(id); return summary })),
    conversationsLoaded: ref(true),
    currentConversationId: ref('alpha'),
    messages: ref(record('alpha').messages),
    inputText: ref(''), targetProjectId: ref(null), currentAuthMode: ref('strict'),
    providers: ref([{ id: 'a', models: ['a1', 'a2'], activeModel: 'a1' }, { id: 'b', models: ['b1', 'b2'], activeModel: 'b1' }]),
    providersConfig: ref({ providers: [], activeProviderId: 'a', enabledProviderIds: ['a', 'b'] }),
    activeProviderId: ref('a'), selectedModel: ref('a1'), reasoningStrength: ref('high'),
    conversationPersistentReasoning: ref(null),
    conversationTemperature: ref(null), selectedAgentId: ref(''), selectedGroupId: ref(''), selectedChannelBindingId: ref(''),
    selectedLongTermGoalId: ref(null), syncingProviderOptions: ref(false),
    activeStreamSessionIds: new Map(), backgroundStreamMessages: new Map(), streamingConversationIds: new Set(),
    conversationTargets: new Map(), pendingImages: ref([]), pendingFiles: ref([]), uploadFeedback: ref(''),
    agentsById: computed(() => new Map()), shouldUseConversationProviderOverride: computed(() => true),
    groupsById: computed(() => new Map()), getDefaultAgentId: () => '', getPinnedContextTitle: () => null,
    buildCurrentDocumentWorkspaceState: () => undefined, buildCurrentFolderWorkspaceState: () => undefined,
    applyDocumentWorkspaceState: () => {}, applyFolderWorkspaceState: () => {},
    resetDocumentWorkspaceState: () => {}, resetFolderWorkspaceState: () => {},
    resetTransientStreamState: () => {}, clearConversationUnread: id => clearedUnread.push(id)
  }
  options.providersById = computed(() => new Map(options.providers.value.map(provider => [provider.id, provider])))
  const storage = createChatConversationStorage(options)
  const providers = createChatProviderState({ ...options, saveConversationMetadata: storage.saveConversationMetadata })
  const navigation = createChatConversationNavigation({ ...options, ...storage, ...providers })
  return { ...options, storage, providersState: providers, navigation, clearedUnread }
}

test('fixed reasoning on an opted-in model survives navigation and metadata saves, and resets in a new chat', async t => {
  const patches = []
  const fixture = chatFixture(t, {
    getConversation: async id => ({ ...record(id), persistentReasoning: false, reasoningStrength: 'low' }),
    updateConversationMetadata: async (_, patch) => { patches.push(validateConversationMetadata(patch)); return {} }
  })
  await fixture.navigation.loadConversation('beta')
  assert.equal(fixture.conversationPersistentReasoning.value, false)
  assert.equal(fixture.reasoningStrength.value, 'low')
  await fixture.storage.saveConversationMetadata('beta')
  assert.equal(patches[0].persistentReasoning, false)
  assert.throws(() => validateConversationMetadata({ persistentReasoning: 'true' }))
  fixture.navigation.newConversation()
  assert.equal(fixture.conversationPersistentReasoning.value, null)
})

test('review mode follows the direct conversation through a live update, a restart and a background stream', async t => {
  const dir = temporary(t)
  let history = new ChatHistoryStorage(dir)
  history.save(record('alpha'))
  history.save({ ...record('beta'), groupId: 'room', authMode: 'review' })
  const updates = []
  const fixture = chatFixture(t, {
    getConversation: async id => history.get(id),
    updateConversationMetadata: async (id, patch) => ({ summary: history.updateMetadata(id, patch) }),
    updateChatSessionAuthMode: async (...args) => { updates.push(args) }
  })
  fixture.activeStreamSessionIds.set('alpha', 'stream')
  await fixture.providersState.handleAuthModeChange('review')
  assert.deepEqual(updates, [['stream', 'review']])
  history = new ChatHistoryStorage(dir)
  assert.equal(history.list().find(item => item.id === 'alpha').authMode, 'review')
  fixture.navigation.newConversation()
  assert.equal(fixture.currentAuthMode.value, 'strict')
  await fixture.navigation.loadConversation('alpha')
  assert.equal(fixture.currentAuthMode.value, 'review')
  fixture.streamingConversationIds.add('alpha')
  await fixture.navigation.loadConversation('beta')
  assert.equal(fixture.currentAuthMode.value, 'strict')
  await fixture.providersState.handleAuthModeChange('review')
  assert.equal(history.get('beta').authMode, 'strict')
  await fixture.navigation.loadConversation('alpha')
  assert.equal(fixture.currentAuthMode.value, 'review')
  await fixture.providersState.handleGroupSelectionChange('room')
  assert.equal(fixture.currentAuthMode.value, 'strict')
  assert.deepEqual(updates.at(-1), ['stream', 'strict'])
})

test('full access persists for the original direct chat, legacy auto loads as review', async t => {
  const dir = temporary(t)
  let history = new ChatHistoryStorage(dir)
  history.save({ ...record('alpha'), authMode: 'auto' })
  history.save({ ...record('beta'), authMode: 'full', channelBindingId: 'remote' })
  assert.equal(history.get('beta').authMode, 'strict')
  const updates = []
  const fixture = chatFixture(t, {
    getConversation: async id => history.get(id),
    updateConversationMetadata: async (id, patch) => ({ summary: history.updateMetadata(id, validateConversationMetadata(patch)) }),
    updateChatSessionAuthMode: async (...args) => { updates.push(args) }
  })
  fixture.navigation.newConversation()
  await fixture.navigation.loadConversation('alpha')
  assert.equal(fixture.currentAuthMode.value, 'review')
  fixture.activeStreamSessionIds.set('alpha', 'stream')
  await fixture.providersState.handleAuthModeChange('full')
  assert.deepEqual(updates, [['stream', 'full']])
  history = new ChatHistoryStorage(dir)
  fixture.navigation.newConversation()
  assert.equal(fixture.currentAuthMode.value, 'strict')
  await fixture.navigation.loadConversation('alpha')
  assert.equal(fixture.currentAuthMode.value, 'full')
  await fixture.providersState.handleGroupSelectionChange('room')
  assert.equal(history.get('alpha').authMode, 'strict')
})

test('unknown stored modes fall back to strict and clearing a group cannot revive review mode', t => {
  const dir = temporary(t)
  const store = new ChatHistoryStorage(dir)
  assert.equal(store.save({ ...record('alpha'), authMode: 'unknown' }).authMode, 'strict')
  store.save({ ...record('beta'), authMode: 'auto' })
  fs.writeFileSync(path.join(dir, 'conversations', 'metadata', 'beta.json'), JSON.stringify({ updatedAt: date, patch: { authMode: 'unknown' } }))
  assert.equal(store.get('beta').authMode, 'strict')
  store.updateMetadata('alpha', { authMode: 'review' })
  assert.equal(store.updateMetadata('alpha', { groupId: 'room' }).authMode, 'strict')
  assert.equal(store.updateMetadata('alpha', { groupId: null }).authMode, 'strict')
  assert.equal(store.get('alpha').authMode, 'strict')
})

test('provider/model switches send metadata only: no history serialization or catalog/list refresh', async t => {
  const patches = []
  const failHeavyWork = () => { throw new Error('Heavy history work on selection') }
  const fixture = chatFixture(t, {
    getProviders: failHeavyWork, listConversations: failHeavyWork, saveConversation: failHeavyWork,
    updateConversationMetadata: async (id, patch) => {
      patches.push({ id, patch })
      return { success: true, summary: { ...record(id), messages: undefined, ...patch } }
    }
  })
  Object.defineProperty(fixture.messages, 'value', { get: failHeavyWork })
  await fixture.providersState.handleProviderSelectionChange('b')
  await fixture.providersState.handleModelSelectionChange('b2')
  assert.equal(fixture.activeProviderId.value, 'b')
  assert.equal(fixture.selectedModel.value, 'b2')
  assert.equal(patches.length, 2)
  assert.equal(patches[1].patch.selectedModel, 'b2')
  assert.equal(patches[1].id, 'alpha')
  assert.ok(JSON.stringify(patches[1]).length < 512)
  assert.ok(!Object.hasOwn(patches[1].patch, 'messages'))
})

test('history saves update one summary instead of reloading the complete sidebar', async t => {
  let lists = 0
  const fixture = chatFixture(t, {
    listConversations: () => { lists++; throw new Error('unexpected rescan') },
    saveConversation: async value => { const { messages, ...summary } = value; return { success: true, summary } }
  })
  await fixture.storage.saveConversation('alpha', record('alpha').messages)
  assert.equal(lists, 0)
  assert.equal(fixture.conversations.value.length, 3)
})

test('turn durations survive saving and reopening a chat without filling in older replies', async t => {
  const dir = temporary(t)
  const history = new ChatHistoryStorage(dir)
  const fixture = chatFixture(t, {
    saveConversation: async value => ({ success: true, summary: history.save(value) }),
    getConversation: async id => new ChatHistoryStorage(dir).get(id)
  })
  await fixture.storage.saveConversation('alpha', [
    ...fixture.messages.value,
    { role: 'assistant', content: 'Old reply' },
    { role: 'user', content: 'Continue' },
    { role: 'assistant', content: 'Done', turnDurationMs: 134000 }
  ])
  fixture.navigation.newConversation()
  await fixture.navigation.loadConversation('alpha')
  assert.deepEqual(fixture.messages.value.map(m => m.turnDurationMs), [undefined, undefined, undefined, 134000])
})

test('a fork keeps its ancestry through optimistic, checkpoint and final history saves', async t => {
  const dir = temporary(t)
  const history = new ChatHistoryStorage(dir)
  const lineage = {
    forkedFromConversationId: 'parent', forkedFromMessageId: 'reply',
    rootConversationId: 'grandparent', forkDepth: 2, forkedAt: date
  }
  history.save({ ...record('alpha'), ...lineage })
  const fixture = chatFixture(t, {
    listConversations: async () => history.list(),
    saveConversation: async value => ({ success: true, summary: history.save(value) })
  })
  const check = row => {
    for (const [key, value] of Object.entries(lineage)) assert.equal(row[key], value)
  }
  await fixture.storage.loadConversations()
  const initial = fixture.storage.saveConversation('alpha', fixture.messages.value)
  check(fixture.conversations.value[0])
  await initial
  await fixture.storage.saveConversation('alpha', fixture.messages.value, { refreshSidebar: false })
  check(history.get('alpha'))
  await fixture.storage.saveConversation('alpha', [...fixture.messages.value, { role: 'assistant', content: 'done' }])
  check(new ChatHistoryStorage(dir).get('alpha'))
  check(fixture.conversations.value[0])
})

test('streaming checkpoint saves do not reorder or repaint the live sidebar', async t => {
  const fixture = chatFixture(t, {
    saveConversation: async value => {
      const { messages, ...summary } = value
      return {
        success: true,
        summary: { ...summary, previewText: 'checkpoint should stay out of the live catalog' }
      }
    }
  })
  const before = fixture.conversations.value
  const beforeAlpha = before.find(conversation => conversation.id === 'alpha')

  await fixture.storage.saveConversation('alpha', record('alpha').messages, { refreshSidebar: false })

  assert.equal(fixture.conversations.value, before)
  assert.equal(fixture.conversations.value.find(conversation => conversation.id === 'alpha'), beforeAlpha)
  assert.equal(fixture.conversations.value.find(conversation => conversation.id === 'alpha').previewText, undefined)
})

test('a first user turn appears in the sidebar before the history write finishes', async t => {
  let release
  const fixture = chatFixture(t, {
    saveConversation: () => new Promise(resolve => { release = resolve })
  })
  const conversationId = 'brand-new'
  const saving = fixture.storage.saveConversation(conversationId, [
    { id: 'user-1', role: 'user', content: '先显示这条会话' }
  ])

  assert.ok(fixture.conversations.value.some(conversation => conversation.id === conversationId))
  assert.equal(fixture.conversations.value.find(conversation => conversation.id === conversationId).title, '先显示这条会话')

  release({
    success: true,
    summary: {
      id: conversationId,
      title: '先显示这条会话',
      createdAt: fixture.conversations.value.find(conversation => conversation.id === conversationId).createdAt,
      updatedAt: fixture.conversations.value.find(conversation => conversation.id === conversationId).updatedAt,
      previewText: '先显示这条会话'
    }
  })
  await saving
  assert.equal(fixture.conversations.value[0].previewText, '先显示这条会话')
})

test('clearing a group waits for queued saves and keeps the empty room selected', async t => {
  const saveStarted = Promise.withResolvers()
  const finishSave = Promise.withResolvers()
  const calls = []
  const summary = { ...record('alpha'), messages: undefined, groupId: 'room' }
  const fixture = chatFixture(t, {
    async saveConversation () {
      calls.push('save')
      saveStarted.resolve()
      await finishSave.promise
      return { success: true, summary }
    },
    async deleteConversation () { calls.push('clear'); return true },
    async listConversations () { return [summary] }
  })
  fixture.selectedGroupId.value = 'room'
  fixture.targetProjectId.value = 'keep-project'
  fixture.inputText.value = 'old draft'
  const saving = fixture.storage.saveConversation('alpha', fixture.messages.value)
  await saveStarted.promise
  const clear = fixture.navigation.deleteConversation('alpha')
  assert.equal(fixture.storage.isDeletingConversation('alpha'), true)
  await fixture.storage.saveConversation('alpha', fixture.messages.value)
  assert.deepEqual(calls, ['save'])
  finishSave.resolve()
  await saving
  assert.equal(await clear, true)
  assert.deepEqual(calls, ['save', 'clear'])
  assert.equal(fixture.currentConversationId.value, 'alpha')
  assert.equal(fixture.selectedGroupId.value, 'room')
  assert.equal(fixture.targetProjectId.value, 'keep-project')
  assert.deepEqual(fixture.messages.value, [])
  assert.equal(fixture.inputText.value, '')
  assert.equal(fixture.storage.isDeletingConversation('alpha'), false)
})

test('deleting a room from settings discards the open chat and cached room messages', async t => {
  const { messages: _, ...otherConversation } = record('beta')
  const fixture = chatFixture(t, { async listConversations () { return [otherConversation] } })
  fixture.conversations.value[0].groupId = 'room'
  fixture.selectedGroupId.value = 'room'
  fixture.backgroundStreamMessages.set('alpha', { messages: fixture.messages.value, groupId: 'room' })
  fixture.conversationTargets.set('alpha', 'old-room-project')
  fixture.conversationTargets.set('beta', 'keep-project')
  await fixture.navigation.onRoomHistoryRemoved('room', true)
  assert.equal(fixture.currentConversationId.value, null)
  assert.equal(fixture.selectedGroupId.value, '')
  assert.deepEqual(fixture.messages.value, [])
  assert.equal(fixture.backgroundStreamMessages.has('alpha'), false)
  assert.deepEqual([...fixture.conversationTargets], [['beta', 'keep-project']])
  assert.deepEqual(fixture.conversations.value.map(conversation => conversation.id), ['beta'])
})

test('rapid conversation switches discard stale loads and only select cached providers', async t => {
  const pending = new Map()
  let catalogReads = 0
  const fixture = chatFixture(t, {
    getConversation: id => new Promise(resolve => pending.set(id, resolve)),
    getProviders: () => { catalogReads++; throw new Error('unneeded catalog read') }
  })
  const first = fixture.navigation.loadConversation('beta')
  const last = fixture.navigation.loadConversation('gamma')
  pending.get('gamma')({ ...record('gamma'), providerId: 'b', selectedModel: 'b2' })
  await last
  pending.get('beta')(record('beta'))
  await first
  assert.equal(fixture.currentConversationId.value, 'gamma')
  assert.equal(fixture.activeProviderId.value, 'b')
  assert.equal(fixture.selectedModel.value, 'b2')
  assert.equal(catalogReads, 0)
})

test('opening a just-finished background chat waits for its final reply and preserves its workspace', async t => {
  const checkpoint = Promise.withResolvers()
  const reads = []
  let saved = record('alpha')
  const fixture = chatFixture(t, {
    getConversation (id) {
      reads.push(id)
      return id === 'alpha' ? saved : { ...record(id), providerId: 'b', selectedModel: 'b2' }
    },
    async saveConversation (value) {
      if (value.messages.length === 1) await checkpoint.promise
      saved = value
      const { messages, ...summary } = value
      return { summary }
    }
  })
  const messages = fixture.messages.value
  fixture.streamingConversationIds.add('alpha')
  await fixture.navigation.loadConversation('beta')
  const workspace = { tabs: [{ id: 'job', kind: 'project', state: { projectId: 'one' } }] }
  fixture.storage.updateBackgroundConversationWorkspace('alpha', workspace)
  const partial = fixture.storage.saveConversation('alpha', messages, { refreshSidebar: false })
  fixture.streamingConversationIds.delete('alpha')
  fixture.backgroundStreamMessages.delete('alpha')
  const final = fixture.storage.saveConversation('alpha', [...messages, { id: 'answer', role: 'assistant', content: 'done' }])
  const opening = fixture.navigation.loadConversation('alpha')
  assert.equal(fixture.navigation.conversationDetailState.value, 'loading')
  assert.deepEqual(reads, ['beta'])
  assert.deepEqual(fixture.clearedUnread, [])
  checkpoint.resolve()
  await Promise.all([partial, final, opening])
  assert.deepEqual(reads, ['beta', 'alpha'])
  assert.equal(fixture.navigation.conversationDetailState.value, 'ready')
  assert.equal(fixture.messages.value.at(-1).content, 'done')
  assert.equal(fixture.activeProviderId.value, 'a')
  assert.deepEqual(saved.workspace, workspace)
})

test('waiting for a save leaves other chats responsive and skips a superseded history read', async t => {
  const write = Promise.withResolvers()
  const reads = []
  const fixture = chatFixture(t, {
    saveConversation: () => write.promise,
    getConversation (id) { reads.push(id); return record(id) }
  })
  const saving = fixture.storage.saveConversation('beta', record('beta').messages)
  const first = fixture.navigation.loadConversation('beta')
  const next = fixture.navigation.loadConversation('gamma')
  assert.deepEqual(reads, ['gamma'])
  write.resolve({ summary: { id: 'beta', updatedAt: date } })
  await Promise.all([saving, first, next])
  assert.deepEqual(reads, ['gamma'])
  assert.equal(fixture.currentConversationId.value, 'gamma')
  assert.equal(fixture.messages.value[0].id, 'gamma-1')
  assert.deepEqual(fixture.clearedUnread, [])
})

test('a failed final save leaves the reply unread and avoids loading an older checkpoint', async t => {
  const write = Promise.withResolvers()
  const fixture = chatFixture(t, {
    saveConversation: () => write.promise,
    getConversation: () => record('beta')
  })
  const saving = fixture.storage.saveConversation('beta', record('beta').messages)
  const opening = fixture.navigation.loadConversation('beta')
  write.reject(new Error('write failed'))
  await assert.rejects(saving, /write failed/)
  await opening
  assert.equal(fixture.navigation.conversationDetailState.value, 'error')
  assert.equal(fixture.navigation.conversationDetailError.value, 'write failed')
  assert.deepEqual(fixture.messages.value, [])
  assert.deepEqual(fixture.clearedUnread, [])
})

test('starting a new chat invalidates pending loads; reselecting the current chat does no IO', async t => {
  let resolve
  let reads = 0
  const fixture = chatFixture(t, { getConversation: () => { reads++; return new Promise(done => { resolve = done }) } })
  await fixture.navigation.loadConversation('alpha')
  assert.equal(reads, 0)
  const pending = fixture.navigation.loadConversation('beta')
  fixture.navigation.newConversation()
  resolve(record('beta'))
  await pending
  assert.equal(fixture.currentConversationId.value, null)
  assert.deepEqual(fixture.messages.value, [])
})

test('leaving a streaming chat keeps references without serializing, and background saves retain its provider', async t => {
  const saved = []
  const fixture = chatFixture(t, {
    getConversation: async id => ({ ...record(id), providerId: 'b', selectedModel: 'b2' }),
    saveConversation: async value => {
      saved.push(value)
      const { messages, ...summary } = value
      return { success: true, summary }
    }
  })
  const messages = fixture.messages.value
  fixture.streamingConversationIds.add('alpha')
  await fixture.navigation.loadConversation('beta')
  assert.equal(saved.length, 0)
  assert.equal(fixture.backgroundStreamMessages.get('alpha').messages, messages)
  await fixture.storage.saveConversation('alpha', messages)
  assert.equal(saved[0].providerId, 'a')
  assert.equal(saved[0].selectedModel, 'a1')
  assert.equal(fixture.activeProviderId.value, 'b')
})


test('catalog rows never include message payloads and restart reads catalog instead of histories', t => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.parse(date) })
  const dir = temporary(t)
  const first = new ChatHistoryStorage(dir)
  first.save({ ...record('alpha'), messages: [{ role: 'user', content: 'first' }, { role: 'assistant', content: 'last' }] })
  t.mock.timers.tick(1)
  first.save({ ...record('beta'), messages: [{ role: 'user', content: 'beta' }] })
  const catalogPath = path.join(dir, 'conversations', 'catalog.json')
  assert.ok(fs.existsSync(catalogPath))
  const catalog = JSON.parse(fs.readFileSync(catalogPath, 'utf8'))
  assert.ok(catalog.every(item => !('messages' in item) && !('searchText' in item)))

  const restarted = new ChatHistoryStorage(dir)
  // Steady-state restart: the one-time grouping-root heal has already run and
  // left its marker, so the catalog read must not touch history files.
  fs.writeFileSync(path.join(dir, 'conversations', '.grouping-root-healed'), new Date().toISOString(), 'utf8')
  const originalRead = fs.readFileSync
  const reads = []
  t.mock.method(fs, 'readFileSync', (...args) => { reads.push(String(args[0])); return originalRead(...args) })
  const rows = restarted.list()
  assert.deepEqual(rows.map(row => row.id), ['beta', 'alpha'])
  assert.ok(reads.some(file => file.endsWith('catalog.json')))
  assert.ok(reads.every(file => !file.endsWith('alpha.json') && !file.endsWith('beta.json')))
  assert.equal(restarted.get('alpha').messages.length, 2)
})

test('metadata validation rejects message payloads, unexpected keys and invalid values', () => {
  for (const patch of [null, [], { messages: [] }, { __proto__: null, title: 'no' }, { temperature: Infinity }, { authMode: 'allow-all' }]) {
    assert.throws(() => validateConversationMetadata(patch))
  }
  assert.deepEqual(validateConversationMetadata({ providerId: null, temperature: 0, authMode: 'auto' }), { providerId: null, temperature: 0, authMode: 'auto' })
})

test('summary cache avoids rereading unrelated histories and stays correct after mutations', t => {
  const dir = temporary(t)
  const store = new ChatHistoryStorage(dir)
  store.save(record('alpha'))
  store.save(record('beta'))
  const originalRead = fs.readFileSync
  const reads = []
  t.mock.method(fs, 'readFileSync', (...args) => { reads.push(args[0]); return originalRead(...args) })
  assert.equal(store.list().length, 2)
  assert.equal(reads.length, 0)
  for (let i = 0; i < 20; i++) store.list()
  assert.equal(reads.length, 0)
  const summary = store.updateMetadata('alpha', { providerId: 'b', temperature: null })
  assert.equal(summary.providerId, 'b')
  assert.equal(reads.length, 0, 'metadata-only changes never read a large history')
  assert.equal(store.list().find(item => item.id === 'alpha').providerId, 'b')
  assert.equal(reads.length, 0)
  assert.ok(store.rename('alpha', 'Manual title'))
  assert.equal(store.list().find(item => item.id === 'alpha').title, 'Manual title')
  store.delete('beta')
  assert.equal(store.list().length, 1)
  assert.throws(() => store.get('../alpha'))
})


test('conversation details load independently after list selection and stale loads never replace the active chat', async t => {
  const pending = new Map()
  const fixture = chatFixture(t, {
    getConversation: id => new Promise(resolve => pending.set(id, resolve))
  })
  const loading = fixture.navigation.loadConversation('beta')
  assert.equal(fixture.navigation.conversationDetailState.value, 'loading')
  assert.equal(fixture.currentConversationId.value, 'beta')
  assert.deepEqual(fixture.messages.value, [])
  const other = fixture.navigation.loadConversation('gamma')
  pending.get('beta')({ ...record('beta'), messages: [{ id: 'beta-message', role: 'assistant', content: 'stale' }] })
  pending.get('gamma')({ ...record('gamma'), messages: [{ id: 'gamma-message', role: 'assistant', content: 'current' }] })
  await Promise.all([loading, other])
  assert.equal(fixture.currentConversationId.value, 'gamma')
  assert.equal(fixture.navigation.conversationDetailState.value, 'ready')
  assert.equal(fixture.messages.value[0].id, 'gamma-message')
})

async function workerFixture (t) {
  const dir = temporary(t)
  const output = path.join(dir, 'chat-history-worker.cjs')
  const entry = fileURLToPath(new URL('../src/main/settings/chat-history-worker.ts', import.meta.url))
  await build({ entryPoints: [entry], bundle: true, platform: 'node', format: 'cjs', outfile: output, logLevel: 'silent' })
  const store = new ChatHistoryStore(dir, pathToFileURL(output))
  // Tests explicitly drain/close before temporary data is removed.
  return { store, dir }
}

test('opening an older chat restores only unambiguous logged timings in the worker, without rewriting history', async t => {
  const { store, dir } = await workerFixture(t)
  const session = (prompt, answer) => ({
    status: 'completed', startedAt: date, finishedAt: '2026-09-12T00:07:30.464Z',
    uploadedMessages: [{ role: 'user', content: prompt }],
    finalAssistantMessage: { role: 'assistant', content: answer }
  })
  const pair = (prompt, answer, turnDurationMs) => [
    { role: 'user', content: prompt }, { role: 'assistant', content: answer, turnDurationMs }
  ]
  const messages = [
    ...pair('first', 'done'), ...pair('next', 'done', 9000), ...pair('retry', 'again'),
    ...pair('bad', 'time'), ...pair('still', 'running'), ...pair('repeat', 'same'), ...pair('repeat', 'same')
  ]
  const log = {
    id: 'alpha',
    sessions: [
      session('next', 'done'), session('first', 'done'), session('retry', 'again'), session('retry', 'again'),
      { ...session('bad', 'time'), finishedAt: 'not a timestamp' },
      { ...session('still', 'running'), status: 'running' }, session('repeat', 'same')
    ]
  }
  try {
    await store.save({ ...record('alpha'), messages })
    const logFile = path.join(dir, 'ai-logs', 'alpha.json')
    fs.mkdirSync(path.dirname(logFile))
    const read = async () => (await store.get('alpha', { includeTurnDurations: true })).messages
      .filter(m => m.role === 'assistant').map(m => m.turnDurationMs)
    const original = [undefined, 9000, undefined, undefined, undefined, undefined, undefined]
    assert.deepEqual(await read(), original)
    fs.writeFileSync(logFile, JSON.stringify(log))
    assert.deepEqual(await read(), [450464, ...original.slice(1)])
    assert.equal((await store.get('alpha')).messages[1].turnDurationMs, undefined)
    fs.writeFileSync(logFile, JSON.stringify({ ...log, id: 'other' }))
    assert.deepEqual(await read(), original)
    fs.writeFileSync(logFile, '{')
    assert.deepEqual(await read(), original)
  } finally { await store.dispose() }
})

test('worker preserves messages, fork metadata and cleared overrides across save/patch/restart', async t => {
  const { store, dir } = await workerFixture(t)
  try {
    const conversation = { ...record('alpha'), forkedFromConversationId: 'root', manualTitle: true, temperature: 1.5 }
    const summary = await store.save(conversation)
    assert.equal(summary.messages, undefined)
    await store.updateMetadata('alpha', { providerId: 'b', selectedModel: 'b2', temperature: null })
    const loaded = await store.get('alpha')
    assert.deepEqual(loaded.messages, conversation.messages)
    assert.equal(loaded.forkedFromConversationId, 'root')
    assert.equal(loaded.manualTitle, true)
    assert.equal(loaded.providerId, 'b')
    assert.equal(loaded.temperature, undefined)
    await assert.rejects(store.updateMetadata('alpha', { messages: [] }), /metadata/)
    const later = await store.get('alpha')
    assert.deepEqual(later.messages, conversation.messages)
  } finally { await store.dispose() }
  const persisted = new ChatHistoryStorage(dir)
  assert.equal(persisted.get('alpha').selectedModel, 'b2')
  assert.ok(fs.readdirSync(path.join(dir, 'conversations')).every(file => !file.endsWith('.tmp')))
})

test('worker shutdown drains accepted writes, clone errors do not leak pending requests', async t => {
  const { store, dir } = await workerFixture(t)
  await assert.rejects(store.save({ ...record('bad'), fn: () => {} }), /clone|cloned/i)
  assert.equal(store.pending.size, 0)
  const saving = store.save(record('alpha'))
  const patching = store.updateMetadata('alpha', { providerId: 'b' })
  const closing = store.dispose()
  await Promise.all([saving, patching, closing])
  assert.equal(new ChatHistoryStorage(dir).get('alpha').providerId, 'b')
  await assert.rejects(store.get('alpha'), /closing|exited/)
})

test('slow or failed workers reject requests without falling back to blocking main-thread IO', async t => {
  const dir = temporary(t)
  const script = path.join(dir, 'silent-worker.cjs')
  fs.writeFileSync(script, "require('node:worker_threads').parentPort.on('message', () => {})")
  const store = new ChatHistoryStore(dir, pathToFileURL(script), 30)
  await assert.rejects(store.list(), /timed out/)
  assert.equal(store.pending.size, 0)
  await store.dispose().catch(() => {})
  const missing = new ChatHistoryStore(dir, pathToFileURL(path.join(dir, 'missing.cjs')))
  await assert.rejects(missing.list(), /Cannot find module|exited/)
  await missing.dispose().catch(() => {})
})

test('large legacy history indexing runs while the calling event loop remains responsive', async t => {
  const { store, dir } = await workerFixture(t)
  // A legacy directory has no summary cache yet. No user data is read here.
  const conversationsDir = path.join(dir, 'conversations')
  fs.mkdirSync(conversationsDir, { recursive: true })
  const large = 'word '.repeat(40_000)
  for (let i = 0; i < 40; i++) {
    fs.writeFileSync(path.join(conversationsDir, `history-${i}.json`), JSON.stringify({ ...record(`history-${i}`), messages: [{ role: 'user', content: large }] }))
  }
  let ticks = 0
  const timer = setInterval(() => { ticks++ }, 1)
  try {
    const summaries = await store.list()
    assert.equal(summaries.length, 40)
    assert.ok(ticks > 0, 'event loop must be able to service UI/IPC during indexing')
    assert.ok(summaries.every(summary => !('messages' in summary) && !('searchText' in summary) && (summary.previewText?.length || 0) <= 99))
  } finally {
    clearInterval(timer)
    await store.dispose()
  }
})

test('metadata-only writes stay small and never rewrite screenshot history; content saves fold overrides safely', t => {
  const dir = temporary(t)
  const store = new ChatHistoryStorage(dir)
  const old = { ...record('alpha'), temperature: 1.5, messages: [{ role: 'user', content: [{ type: 'image_url', image_url: { url: 'data:image/png;base64,' + 'x'.repeat(2_000_000) } }] }] }
  store.save(old)
  store.list()
  const file = path.join(dir, 'conversations', 'alpha.json')
  const original = fs.readFileSync(file, 'utf-8')
  for (let i = 0; i < 10; i++) store.updateMetadata('alpha', { providerId: `b-${i}`, temperature: null })
  assert.equal(fs.readFileSync(file, 'utf-8'), original)
  const metadataFile = path.join(dir, 'conversations', 'metadata', 'alpha.json')
  assert.ok(fs.statSync(metadataFile).size < 512)
  const restarted = new ChatHistoryStorage(dir)
  assert.equal(restarted.list()[0].providerId, 'b-9')
  assert.equal(restarted.get('alpha').temperature, undefined)
  restarted.save({ ...old, providerId: 'stale-provider', messages: [...old.messages, { role: 'assistant', content: 'done' }] })
  assert.equal(restarted.get('alpha').providerId, 'b-9')
  assert.equal(restarted.get('alpha').temperature, undefined)
  assert.equal(restarted.get('alpha').messages.length, 2)
  assert.equal(fs.existsSync(metadataFile), false)
})

test('failed metadata writes leave the previous body, settings and summary intact', t => {
  const dir = temporary(t)
  const store = new ChatHistoryStorage(dir)
  store.save(record('alpha'))
  store.list()
  store.updateMetadata('alpha', { providerId: 'b' })
  const originalRename = fs.renameSync
  t.mock.method(fs, 'renameSync', (from, to) => {
    if (to.includes(`${path.sep}metadata${path.sep}`)) throw new Error('disk failure')
    return originalRename(from, to)
  })
  assert.throws(() => store.updateMetadata('alpha', { providerId: 'c' }), /disk failure/)
  assert.equal(store.get('alpha').providerId, 'b')
  assert.equal(store.list()[0].providerId, 'b')
  assert.ok(fs.readdirSync(path.join(dir, 'conversations', 'metadata')).every(file => !file.endsWith('.tmp')))
})

test('a slow startup catalog cannot overwrite a newer settings change', async t => {
  let resolve
  const fixture = chatFixture(t, { getProviders: () => new Promise(done => { resolve = done }) })
  const oldLoad = fixture.providersState.loadProviders()
  const newer = { providers: [{ id: 'new', models: ['new-model'], activeModel: 'new-model' }], activeProviderId: 'new', enabledProviderIds: ['new'] }
  await fixture.providersState.applyProvidersConfig(newer)
  resolve({ providers: [{ id: 'old', models: ['old-model'] }], activeProviderId: 'old', enabledProviderIds: ['old'] })
  await oldLoad
  assert.equal(fixture.providersConfig.value.activeProviderId, 'new')
  assert.equal(fixture.activeProviderId.value, 'new')
})

test('auth changes retain the original conversation when the user navigates during the session RPC', async t => {
  let finishSessionUpdate
  const saved = []
  const fixture = chatFixture(t, {
    updateConversationMetadata: async (id, patch) => { saved.push({ id, patch }); return { success: true, summary: null } },
    updateChatSessionAuthMode: () => new Promise(resolve => { finishSessionUpdate = resolve })
  })
  fixture.activeStreamSessionIds.set('alpha', 'alpha-stream')
  const changing = fixture.providersState.handleAuthModeChange('full')
  fixture.currentConversationId.value = 'beta'
  finishSessionUpdate({ ok: true })
  await changing
  assert.equal(saved.length, 1)
  assert.equal(saved[0].id, 'alpha')
  assert.equal(saved[0].patch.authMode, 'full')
})

test('combined picker selection persists the final provider/model pair once, with no intermediate default model', async t => {
  const patches = []
  const failHeavyWork = () => { throw new Error('unexpected history/catalog work') }
  const fixture = chatFixture(t, {
    getProviders: failHeavyWork, listConversations: failHeavyWork, saveConversation: failHeavyWork,
    updateConversationMetadata: async (id, patch) => {
      patches.push({ id, patch })
      const { messages, ...summary } = record(id)
      return { success: true, summary: { ...summary, ...patch } }
    }
  })
  Object.defineProperty(fixture.messages, 'value', { get: failHeavyWork })
  await fixture.providersState.handleProviderModelSelectionChange({ providerId: 'b', model: 'b2' })
  assert.equal(fixture.activeProviderId.value, 'b')
  assert.equal(fixture.selectedModel.value, 'b2')
  assert.equal(patches.length, 1)
  assert.equal(patches[0].patch.providerId, 'b')
  assert.equal(patches[0].patch.selectedModel, 'b2')
  assert.equal(patches[0].id, 'alpha')
  await fixture.providersState.handleProviderModelSelectionChange({ providerId: 'b', model: 'b2' })
  assert.equal(patches.length, 1, 'reselecting the same model does not write or reorder anything')
})

test('one-summary updates retain descending timestamp order without refreshing the catalog', async t => {
  const fixture = chatFixture(t, { updateConversationMetadata: async (id, patch) => ({ success: true, summary: { ...record(id), ...patch, messages: undefined, updatedAt: '2026-09-12T01:30:00.000Z' } }) })
  fixture.conversations.value = [
    { ...record('gamma'), updatedAt: '2026-09-12T02:00:00.000Z' },
    { ...record('beta'), updatedAt: '2026-09-12T01:00:00.000Z' },
    { ...record('alpha'), updatedAt: date }
  ]
  const unrelated = fixture.conversations.value[0]
  await fixture.storage.saveConversationMetadata('alpha')
  assert.deepEqual(fixture.conversations.value.map(item => item.id), ['gamma', 'alpha', 'beta'])
  assert.equal(fixture.conversations.value[0], unrelated)
})

test('closing the folder tab between saves keeps the project grouping root sticky', t => {
  const dir = temporary(t)
  const store = new ChatHistoryStorage(dir)
  const folderTab = rootPath => ({ id: 'folder-1', kind: 'folder', state: { rootPath, rootName: 'agentwan' } })
  const terminalTab = cwd => ({ id: 'term-1', kind: 'terminal', state: { cwd } })
  const first = store.save({ ...record('alpha'), workspace: { tabs: [folderTab('/tmp/agentwan')], activeTabId: 'folder-1' } })
  assert.equal(first.workspaceRootPath, '/tmp/agentwan')

  // The folder tab is gone on the next save (closed, background context lost):
  // the conversation must stay in the group it was already grouped under.
  const second = store.save({ ...record('alpha'), workspace: { tabs: [terminalTab('/tmp/agentwan')], activeTabId: 'term-1' } })
  assert.equal(second.workspaceRootPath, '/tmp/agentwan')
  assert.equal(second.workspaceRootName, 'agentwan')

  // A newly present root is a deliberate move and still reassigns.
  const moved = store.save({ ...record('alpha'), workspace: { tabs: [folderTab('/tmp/other')], activeTabId: 'folder-1' } })
  assert.equal(moved.workspaceRootPath, '/tmp/other')
  assert.equal(new ChatHistoryStorage(dir).list().find(row => row.id === 'alpha').workspaceRootPath, '/tmp/other')
})

test('a legacy fork with no directory rejoins its unchanged parent using just the catalog', t => {
  const dir = temporary(t)
  const folder = path.join(dir, 'conversations')
  const history = new ChatHistoryStorage(dir)
  history.save({ ...record('parent'), folderWorkspace: { rootPath: '/web', rootName: 'Website' } })
  const parent = history.list()[0]
  const fork = {
    ...record('fork'), forkedFromConversationId: 'parent', forkedAt: parent.updatedAt,
    updatedAt: parent.updatedAt, forkDepth: 1
  }
  const rows = [
    { ...fork, id: 'nested', forkedFromConversationId: 'fork', forkDepth: 2 },
    fork, parent,
    { ...fork, id: 'changed', workspaceRootPath: '/other' },
    { ...fork, id: 'assigned', projectId: 'manual' },
    { ...fork, id: 'older', forkedAt: '2001-01-01T00:00:00.000Z' }
  ]
  fs.writeFileSync(path.join(folder, 'catalog.json'), JSON.stringify(rows))
  fs.writeFileSync(path.join(folder, '.grouping-root-healed'), date)
  const restored = new ChatHistoryStorage(dir)
  const byId = new Map(restored.list().map(row => [row.id, row]))
  assert.equal(byId.get('fork').workspaceRootPath, '/web')
  assert.equal(byId.get('nested').workspaceRootName, 'Website')
  assert.equal(byId.get('changed').workspaceRootPath, '/other')
  assert.equal(byId.get('assigned').workspaceRootPath, undefined)
  assert.equal(byId.get('older').workspaceRootPath, undefined)
  assert.equal(restored.save(fork).workspaceRootPath, '/web')
  assert.equal(restored.get('fork').folderWorkspace, undefined)
})

test('a coding target cannot displace a workspace group on metadata changes or saves', async t => {
  const dir = temporary(t)
  const history = new ChatHistoryStorage(dir)
  history.save({ ...record('alpha'), folderWorkspace: { rootPath: '/original', rootName: 'Original' } })
  const fixture = chatFixture(t, {
    listConversations: async () => history.list(),
    saveConversation: async record => ({ success: true, summary: history.save(record) })
  })
  assert.equal(history.updateMetadata('alpha', { targetProjectId: 'target' }).projectId, undefined)
  await fixture.storage.loadConversations()
  fixture.storage.setConversationTarget('alpha', 'target')
  await fixture.storage.saveConversation('alpha', fixture.messages.value, { refreshSidebar: false })
  await fixture.storage.saveConversation('alpha', fixture.messages.value)
  const restored = new ChatHistoryStorage(dir)
  const [row] = restored.list()
  assert.equal(row.workspaceRootPath, '/original')
  assert.equal(row.targetProjectId, 'target')
  assert.equal(row.projectId, undefined)
  assert.equal(restored.get('alpha').workspaceRootPath, '/original')
  assert.equal(restored.updateMetadata('alpha', { projectId: 'chosen' }).projectId, 'chosen')
  assert.equal(restored.save({ ...record('beta'), targetProjectId: 'legacy' }).projectId, 'legacy')
})

test('continuing a chat before the sidebar list arrives preserves its ownership and fork edge', async t => {
  const history = new ChatHistoryStorage(temporary(t))
  history.save({
    ...record('beta'), projectId: 'project', workspaceRootPath: '/original',
    forkedFromConversationId: 'parent', forkDepth: 1,
    folderWorkspace: { rootPath: '/preview', rootName: 'Preview' }
  })
  const fixture = chatFixture(t, {
    getConversation: async id => history.get(id),
    saveConversation: async record => ({ success: true, summary: history.save(record) })
  })
  fixture.conversations.value = []
  await fixture.navigation.loadConversation('beta')
  await fixture.storage.saveConversation('beta', fixture.messages.value)
  const row = history.list()[0]
  assert.equal(row.projectId, 'project')
  assert.equal(row.workspaceRootPath, '/original')
  assert.equal(row.forkedFromConversationId, 'parent')
  assert.equal('messages' in fixture.conversations.value[0], false)
})

test('one-time heal re-roots conversations whose terminal cwd matches an existing grouping root', t => {
  const dir = temporary(t)
  const store = new ChatHistoryStorage(dir)
  store.save({ ...record('sibling'), workspace: { tabs: [{ id: 'f', kind: 'folder', state: { rootPath: '/tmp/agentwan', rootName: 'agentwan' } }], activeTabId: 'f' } })
  store.save({ ...record('k8s'), workspace: { tabs: [{ id: 't1', kind: 'terminal', state: { cwd: '/tmp/agentwan' } }], activeTabId: 't1' } })
  store.save({ ...record('stray'), workspace: { tabs: [{ id: 't2', kind: 'terminal', state: { cwd: '/tmp/nowhere-else' } }], activeTabId: 't2' } })
  store.save({ ...record('mixed'), workspace: { tabs: [{ id: 't3', kind: 'terminal', state: { cwd: '/tmp/agentwan' } }, { id: 't4', kind: 'terminal', state: { cwd: '/tmp/other' } }], activeTabId: 't3' } })

  // Reproduce the pre-sticky wipe: the k8s JSON lost its folder tab and its
  // catalog row lost the grouping root, as an old build saved it.
  const conversationsDir = path.join(dir, 'conversations')
  const k8s = JSON.parse(fs.readFileSync(path.join(conversationsDir, 'k8s.json'), 'utf8'))
  k8s.workspace = { tabs: [{ id: 't1', kind: 'terminal', state: { cwd: '/tmp/agentwan' } }], activeTabId: 't1' }
  fs.writeFileSync(path.join(conversationsDir, 'k8s.json'), JSON.stringify(k8s))
  const catalog = JSON.parse(fs.readFileSync(path.join(conversationsDir, 'catalog.json'), 'utf8'))
  for (const row of catalog) if (row.id === 'k8s') { delete row.workspaceRootPath; delete row.workspaceRootName }
  fs.writeFileSync(path.join(conversationsDir, 'catalog.json'), JSON.stringify(catalog))
  fs.rmSync(path.join(conversationsDir, '.grouping-root-healed'), { force: true })

  const rows = new ChatHistoryStorage(dir).list()
  assert.equal(rows.find(row => row.id === 'k8s').workspaceRootPath, '/tmp/agentwan')
  assert.equal(rows.find(row => row.id === 'k8s').workspaceRootName, 'agentwan')
  // Conservative: unknown and ambiguous terminal directories never invent groups.
  assert.equal(rows.find(row => row.id === 'stray').workspaceRootPath, undefined)
  assert.equal(rows.find(row => row.id === 'mixed').workspaceRootPath, undefined)
  assert.ok(fs.existsSync(path.join(conversationsDir, '.grouping-root-healed')))
})

test('optimistic summary keeps the grouping root while the save round trip is in flight', async t => {
  let release
  const fixture = chatFixture(t, { saveConversation: () => new Promise(resolve => { release = resolve }) })
  fixture.conversations.value = [{ ...record('alpha'), workspaceRootPath: '/tmp/agentwan', workspaceRootName: 'agentwan' }]
  const saving = fixture.storage.saveConversation('alpha', record('alpha').messages)
  const row = fixture.conversations.value.find(item => item.id === 'alpha')
  assert.equal(row.workspaceRootPath, '/tmp/agentwan')
  assert.equal(row.workspaceRootName, 'agentwan')
  release({ success: true, summary: { ...record('alpha'), workspaceRootPath: '/tmp/agentwan', workspaceRootName: 'agentwan' } })
  await saving
  assert.equal(fixture.conversations.value.find(item => item.id === 'alpha').workspaceRootPath, '/tmp/agentwan')
})

test('a stale initial history read cannot remove a newly saved conversation from the sidebar', async t => {
  const staleRead = Promise.withResolvers()
  const freshRead = Promise.withResolvers()
  const initial = record('older')
  let current
  let reads = 0
  const fixture = chatFixture(t, {
    listConversations: () => ++reads === 1 ? staleRead.promise : freshRead.promise,
    saveConversation: async record => { current = record; return { summary: record } }
  })
  fixture.conversations.value = []
  const loading = fixture.storage.loadConversations()
  await fixture.storage.saveConversation('new', [], { allowEmpty: true })
  staleRead.resolve([initial])
  await Promise.resolve()
  assert.deepEqual(fixture.conversations.value.map(row => row.id), ['new'])
  freshRead.resolve([current, initial])
  await loading
  assert.deepEqual(fixture.conversations.value.map(row => row.id), ['new', 'older'])
})

test('slow writes coalesce pending stream saves but preserve submission and final save ordering', async t => {
  const first = Promise.withResolvers()
  const writes = []
  const fixture = chatFixture(t, {
    saveConversation (value) {
      const { messages, ...summary } = value
      writes.push(messages[0].content)
      return writes.length === 1 ? first.promise : { success: true, summary }
    }
  })
  const save = (content, options) => fixture.storage.saveConversation('alpha', [{ role: 'user', content }], options)
  const submitted = save('submitted')
  const queued = save('0', { refreshSidebar: false })
  for (let i = 1; i <= 1000; i++) assert.equal(save(String(i), { refreshSidebar: false }), queued)
  const final = save('complete')
  const next = save('new run', { refreshSidebar: false })
  assert.notEqual(next, queued)
  assert.deepEqual(writes, ['submitted'])
  first.resolve({ success: true, summary: { id: 'alpha', updatedAt: date } })
  await Promise.all([submitted, queued, final, next])
  assert.deepEqual(writes, ['submitted', '1000', 'complete', 'new run'])
})

test('background workspace survives a failed checkpoint until the final save and is then released', async t => {
  const first = Promise.withResolvers()
  const writes = []
  const fixture = chatFixture(t, {
    getConversation: async id => record(id),
    saveConversation (value) {
      writes.push(value)
      return writes.length === 1 ? first.promise : { success: true, summary: { id: 'alpha', updatedAt: date } }
    }
  })
  const messages = fixture.messages.value
  fixture.streamingConversationIds.add('alpha')
  await fixture.navigation.loadConversation('beta')
  const checkpoint = fixture.storage.saveConversation('alpha', messages, { refreshSidebar: false })
  const workspace = { tabs: [{ id: 'job', kind: 'project', state: { projectId: 'one' } }] }
  fixture.storage.updateBackgroundConversationWorkspace('alpha', workspace)
  fixture.streamingConversationIds.delete('alpha')
  fixture.backgroundStreamMessages.delete('alpha')
  const final = fixture.storage.saveConversation('alpha', messages)
  fixture.storage.releaseConversationContext('alpha')
  first.reject(new Error('write failed'))
  await assert.rejects(checkpoint, /write failed/)
  await final
  assert.deepEqual(writes[1].workspace, workspace)
  fixture.storage.updateBackgroundConversationWorkspace('alpha', workspace)
  await fixture.storage.saveConversation('alpha', messages)
  assert.equal(writes[2].workspace, undefined, 'a completed stream must no longer own a workspace snapshot')
})

test('chat IPC snapshots detach nested Vue proxies and share repeated image parts within a save', async t => {
  let saved
  const fixture = chatFixture(t, {
    saveConversation (value) {
      saved = structuredClone(value)
      return { success: true, summary: { id: 'alpha', updatedAt: date } }
    }
  })
  const image = ref({ type: 'image_url', image_url: { url: 'data:image/png;base64,' + 'A'.repeat(1024 * 1024) } }).value
  const input = ref([{ role: 'user', content: [image], blocks: [{ id: 'image', kind: 'content', content: [image] }] }])
  await fixture.storage.saveConversation('alpha', input.value.slice())
  image.image_url.url = 'changed'
  assert.equal(saved.messages[0].content[0], saved.messages[0].blocks[0].content[0])
  assert.ok(saved.messages[0].content[0].image_url.url.length > 1024 * 1024)
  assert.ok(!Object.hasOwn(saved, 'workspace'))
})

test('coding checkpoints keep the same UTF-8 suffix budget without serializing discarded file bodies', async () => {
  const { capCodingDiffState } = await import('../src/renderer/components/chat/panel/coding-status-storage.ts')
  const changes = Array.from({ length: 4000 }, (_, i) => ({
    operation: 'edit', before: 'a'.repeat(400), after: '中文🎨"\n' + i
  }))
  const file = { filePath: '目录/文档.md', operationCount: changes.length, changes }
  const diff = { updatedAt: 42, files: [file] }
  const last = { ...diff, files: [{ ...file, changes: changes.slice(-3) }] }
  const bytes = Buffer.byteLength(JSON.stringify(last))
  assert.deepEqual(capCodingDiffState(diff, bytes), last)
  assert.deepEqual(capCodingDiffState(diff, bytes - 1).files[0].changes, changes.slice(-2))
  const other = { ...file, filePath: 'other.md', changes: changes.slice(-1) }
  assert.deepEqual(capCodingDiffState({ ...diff, files: [file, other] }, bytes), { ...diff, files: [other] })
  assert.equal(changes.length, 4000)
})

test('memory folder labels match only requested scopes from the loaded local catalog', async t => {
  const { store, dir } = await workerFixture(t)
  const workspaceRootPath = '/Users/local/Projects/Notebook'
  const id = 'folder-phbpiegnnkahfocpfjfcdcgidbgdhnkd'
  try {
    await store.save({ ...record('remote'), workspaceRootPath, channelBindingId: 'inbox' })
    assert.deepEqual(await store.memoryFolderNames([id]), {})
    await store.save({ ...record('alpha'), workspaceRootPath, workspaceRootName: '/not/the/folder' })
    assert.deepEqual(await store.memoryFolderNames(['another-folder']), {})
    assert.deepEqual(await store.memoryFolderNames([id]), { [id]: 'Notebook' })
    // A cold lookup must not load the catalog or the transcript.
    assert.deepEqual(new ChatHistoryStorage(dir).memoryFolderNames([id]), {})
    await store.delete('alpha')
    assert.deepEqual(await store.memoryFolderNames([id]), {})
  } finally { await store.dispose() }
})
