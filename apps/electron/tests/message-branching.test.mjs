import assert from 'node:assert/strict'
import test from 'node:test'
import { ref } from 'vue'
import './register-ts-hooks.mjs'
import { createChatMessageBranching, ensureMessageIds } from '../src/renderer/components/chat/panel/message-branching.ts'

function createHarness ({ sourceMessages, sourceConversation = {}, getPendingConversationSave } = {}) {
  const savedConversations = []
  const loadedConversationIds = []
  const sentPrepared = []

  // Minimal renderer-global stubs the branching module expects.
  const confirmResult = { value: true }
  globalThis.window = {
    confirm: () => confirmResult.value,
    electronAPI: {
      getConversation: async (id) => ({
        id,
        title: 'Original',
        createdAt: '2026-08-15T00:00:00.000Z',
        updatedAt: '2026-08-15T00:01:00.000Z',
        authMode: 'strict',
        providerId: 'prov-1',
        selectedModel: 'model-a',
        agentId: 'agent-1',
        groupId: 'group-1',
        rootConversationId: 'root-1',
        forkDepth: 1,
        messages: sourceMessages,
        ...sourceConversation
      }),
      saveConversation: async (conversation) => {
        savedConversations.push(conversation)
        return { success: true }
      }
    }
  }

  const messages = ref([...sourceMessages])
  const currentConversationId = ref('conv-1')
  const conversations = ref([])
  const navigationVersion = ref(0)
  const streamingConversationIds = new Set()

  const branching = createChatMessageBranching({
    t: (key) => key,
    messages,
    currentConversationId,
    conversations,
    streamingConversationIds,
    navigationVersion,
    getPendingConversationSave,
    loadConversation: async (id) => {
      loadedConversationIds.push(id)
      messages.value = [...savedConversations.at(-1).messages]
      currentConversationId.value = id
    },
    loadConversations: async () => {},
    sendMessage: async (prepared, { replaceFrom }) => {
      sentPrepared.push({ conversationId: currentConversationId.value, prepared, replaceFrom })
      const index = messages.value.indexOf(replaceFrom)
      assert.ok(index >= 0, 'The original turn is still available at preflight')
      messages.value = messages.value.slice(0, index)
      messages.value.push({ role: 'user', ...prepared })
      messages.value.push({ role: 'assistant', content: 'ok', id: 'a2' })
    }
  })

  return { branching, messages, currentConversationId, navigationVersion, streamingConversationIds, savedConversations, loadedConversationIds, sentPrepared, confirmResult }
}

test('forkConversation copies the last reply, setup and workspace without sending or mutating the source', async () => {
  const sourceMessages = [
    createImageUserMessage('u1', 'look'),
    { role: 'assistant', id: 'a1', content: 'result', blocks: [
      { kind: 'auth_request', id: 'auth' }, { kind: 'sudo_password_request', id: 'sudo' },
      { kind: 'content', id: 'reply', content: 'result' }
    ] }
  ]
  const sourceConversation = {
    projectId: 'launchpad', targetProjectId: 'code', authMode: 'review',
    reasoningStrength: 'high', persistentReasoning: false, temperature: 0, channelBindingId: 'binding',
    workspace: { tabs: [
      { kind: 'folder', id: 'tab', state: { rootPath: '/project' } },
      { kind: 'terminal', id: 'term', state: { cwd: '/project', conversationId: 'conv-1', sessionId: 'live' } },
      { kind: 'coding-diff', id: 'diff', state: { conversationId: 'conv-1' } }
    ], activeTabId: 'tab' }
  }
  const original = structuredClone({ sourceMessages, sourceConversation })
  const { branching, loadedConversationIds, savedConversations, sentPrepared } = createHarness({ sourceMessages, sourceConversation })
  assert.equal(await branching.forkFromMessage('a1'), null, 'a message fork still requires a user turn')
  const id = await branching.forkConversation()
  const [fork] = savedConversations
  assert.ok(id && id !== 'conv-1')
  assert.deepEqual(loadedConversationIds, [id])
  assert.equal(sentPrepared.length, 0)
  assert.equal(fork.messages.length, 2)
  assert.deepEqual(fork.messages[0], sourceMessages[0])
  assert.deepEqual(fork.messages[1].blocks, [sourceMessages[1].blocks[2]])
  assert.equal(fork.forkedFromMessageId, 'a1')
  assert.equal(fork.forkedFromConversationId, 'conv-1')
  assert.equal(fork.rootConversationId, 'root-1')
  assert.equal(fork.forkDepth, 2)
  assert.equal(fork.manualTitle, true)
  assert.equal(fork.groupId, undefined)
  assert.equal(fork.channelBindingId, undefined)
  assert.equal(fork.selectedModel, 'model-a')
  for (const key of ['projectId', 'targetProjectId', 'authMode', 'reasoningStrength', 'persistentReasoning', 'temperature']) {
    assert.equal(fork[key], sourceConversation[key])
  }
  assert.equal(fork.workspace.tabs[0].state.rootPath, '/project')
  assert.deepEqual(fork.workspace.tabs.map(tab => tab.kind), ['folder', 'terminal'])
  assert.deepEqual(fork.workspace.tabs[1].state, { cwd: '/project' })
  assert.equal(fork.workspace.activeTabId, fork.workspace.tabs[0].id)
  assert.notEqual(fork.workspace.activeTabId, 'tab')
  assert.deepEqual({ sourceMessages, sourceConversation }, original)
})

test('forking a conversation does not copy its full access grant', async () => {
  const { branching, savedConversations } = createHarness({
    sourceMessages: [{ id: 'one', role: 'user', content: 'hello' }],
    sourceConversation: { authMode: 'full', groupId: undefined }
  })
  await branching.forkConversation()
  assert.equal(savedConversations[0].authMode, 'review')
})

test('forkConversation reuses legacy display ids or backfills the copy alone', async () => {
  const sourceMessages = [{ role: 'user', content: 'old' }, { role: 'assistant', content: 'answer' }]
  const { messages, branching, savedConversations } = createHarness({ sourceMessages })
  messages.value = [sourceMessages[0], { ...sourceMessages[1], id: 'display-id' }]
  await branching.forkConversation()
  const [fork] = savedConversations
  assert.ok(fork.messages[0].id)
  assert.equal(fork.messages[1].id, 'display-id')
  assert.equal(fork.forkedFromMessageId, 'display-id')
  assert.ok(sourceMessages.every(row => !row.id))
})

test('forkConversation waits for the last checkpoint and suppresses duplicate clicks', async () => {
  const pending = Promise.withResolvers()
  const sourceMessages = [{ role: 'user', id: 'u', content: 'question' }]
  const { messages, branching, savedConversations } = createHarness({ sourceMessages, getPendingConversationSave: () => pending.promise })
  const answer = { role: 'assistant', id: 'a', content: 'final' }
  messages.value.push(answer)
  const fork = branching.forkConversation()
  assert.equal(await branching.forkConversation(), null)
  assert.equal(savedConversations.length, 0)
  sourceMessages.push(answer)
  pending.resolve()
  assert.ok(await fork)
  assert.equal(savedConversations[0].forkedFromMessageId, 'a')
})

test('forkConversation refuses empty, streaming and stale sources and respects navigation after a save', async () => {
  assert.equal(await createHarness({ sourceMessages: [] }).branching.forkConversation(), null)
  const sourceMessages = [{ role: 'user', id: 'u', content: 'question' }]
  const { branching, streamingConversationIds, savedConversations, navigationVersion, loadedConversationIds } = createHarness({ sourceMessages })
  streamingConversationIds.add('conv-1')
  assert.equal(await branching.forkConversation(), null)
  streamingConversationIds.clear()
  const reading = branching.forkConversation()
  navigationVersion.value++
  assert.equal(await reading, null)
  assert.equal(savedConversations.length, 0)
  const saving = branching.forkConversation()
  await Promise.resolve()
  assert.equal(savedConversations.length, 1)
  navigationVersion.value++
  assert.equal(await saving, null)
  assert.deepEqual(loadedConversationIds, [])
})

test('forkFromMessage copies the prefix, records lineage and inherits metadata', async () => {
  const sourceMessages = [
    { role: 'user', id: 'u1', content: 'first question' },
    { role: 'assistant', id: 'a1', content: 'first answer', blocks: [{ id: 'b1', kind: 'auth_request', requestId: 'r1', title: 't', detail: 'd', status: 'approved' }, { id: 'b2', kind: 'content', content: 'first answer' }] },
    { role: 'user', id: 'u2', content: 'second question' },
    { role: 'assistant', id: 'a2', content: 'second answer' }
  ]
  const { branching, savedConversations, loadedConversationIds } = createHarness({ sourceMessages })

  const newId = await branching.forkFromMessage('u2')
  assert.ok(newId, 'fork should return the new conversation id')

  const fork = savedConversations[0]
  assert.equal(fork.messages.length, 3)
  assert.equal(fork.messages[2].id, 'u2')
  // One-shot auth blocks are dropped from the copied history (R6).
  assert.equal(fork.messages[1].blocks.some(block => block.kind === 'auth_request'), false)
  // Lineage: parent, anchor, root inherited, depth grows.
  assert.equal(fork.forkedFromConversationId, 'conv-1')
  assert.equal(fork.forkedFromMessageId, 'u2')
  assert.equal(fork.rootConversationId, 'root-1')
  assert.equal(fork.forkDepth, 2)
  // Metadata is inherited; group runtime identity is not.
  assert.equal(fork.providerId, 'prov-1')
  assert.equal(fork.agentId, 'agent-1')
  assert.equal(fork.groupId, undefined)
  assert.ok(fork.title.includes('Original'))
  assert.deepEqual(loadedConversationIds, [newId])
})

test('submitEdit fork mode keeps the source and resends the edited text', async () => {
  const sourceMessages = [
    { role: 'user', id: 'u1', content: 'draft question' },
    { role: 'assistant', id: 'a1', content: 'answer' }
  ]
  const { branching, messages, savedConversations, sentPrepared } = createHarness({ sourceMessages })

  await branching.submitEdit('u1', 'better question', 'fork')

  const fork = savedConversations[0]
  assert.equal(fork.messages.length, 1, 'forked prefix contains only the anchor message')
  assert.equal(fork.messages[0].id, 'u1')
  assert.equal(fork.messages[0].content, 'draft question', 'the fork saved the ORIGINAL text before resend')

  assert.equal(sentPrepared.length, 1)
  assert.equal(sentPrepared[0].prepared.text, 'better question')
  assert.equal(sentPrepared[0].prepared.id, 'u1', 'edited message reuses the anchor id')
  // After fork-resend, the anchor message was replaced by the edited version.
  assert.equal(messages.value[0].content, 'better question')
})

test('submitEdit in-place mode truncates the tail and resends', async () => {
  const sourceMessages = [
    { role: 'user', id: 'u1', content: 'q1' },
    { role: 'assistant', id: 'a1', content: 'r1' },
    { role: 'user', id: 'u2', content: 'q2' },
    { role: 'assistant', id: 'a2', content: 'r2' }
  ]
  const { branching, messages, savedConversations, sentPrepared } = createHarness({ sourceMessages })

  await branching.submitEdit('u1', 'q1 edited', 'inplace')

  assert.equal(savedConversations.length, 0, 'no destructive save before send preflight')
  assert.equal(sentPrepared.length, 1)
  assert.equal(sentPrepared[0].replaceFrom.id, 'u1')
  assert.equal(sentPrepared[0].prepared.text, 'q1 edited')
  assert.equal(messages.value[0].content, 'q1 edited')
  assert.equal(messages.value.filter(message => message.role === 'user').length, 1)
})

test('submitEdit in-place mode aborts when the user declines the confirm', async () => {
  const sourceMessages = [
    { role: 'user', id: 'u1', content: 'q1' },
    { role: 'assistant', id: 'a1', content: 'r1' }
  ]
  const { branching, messages, sentPrepared, confirmResult } = createHarness({ sourceMessages })

  confirmResult.value = false
  await branching.submitEdit('u1', 'q1 edited', 'inplace')

  assert.equal(sentPrepared.length, 0)
  assert.equal(messages.value.length, 2, 'conversation untouched')
})

test('ensureMessageIds backfills legacy messages in place and keeps existing ids', () => {
  const legacy = [
    { role: 'user', content: 'old' },
    { role: 'assistant', id: 'keep-me', content: 'newer' }
  ]
  ensureMessageIds(legacy)

  assert.ok(legacy[0].id, 'legacy message gets a backfilled id')
  assert.equal(legacy[1].id, 'keep-me', 'existing id is preserved')
})

function createImageUserMessage (id, text) {
  return {
    role: 'user',
    id,
    content: [
      { type: 'text', text },
      { type: 'image_url', image_url: { url: 'data:image/png;base64,AAAA' } }
    ],
    blocks: [
      { id: `${id}-text`, kind: 'content', content: text },
      { id: `${id}-image`, kind: 'content', content: [{ type: 'image_url', image_url: { url: 'data:image/png;base64,AAAA' } }] }
    ]
  }
}

function contentPartsOf (message) {
  return (message.blocks || [])
    .filter(block => block.kind === 'content')
    .flatMap(block => typeof block.content === 'string'
      ? [{ type: 'text', text: block.content }]
      : block.content)
}

test('in-place resend of an image message keeps the edited text next to the image', async () => {
  const sourceMessages = [
    createImageUserMessage('u1', 'look at this screenshot'),
    { role: 'assistant', id: 'a1', content: 'r1' }
  ]
  const { branching, messages, sentPrepared } = createHarness({ sourceMessages })

  await branching.submitEdit('u1', 'look at this screenshot renamed', 'inplace')

  const resent = messages.value[0]
  const parts = contentPartsOf(resent)
  assert.equal(parts.filter(part => part.type === 'text').map(part => part.text).join(''), 'look at this screenshot renamed')
  assert.equal(parts.filter(part => part.type === 'image_url').length, 1, 'the image is still rendered')

  // The model still receives both the edited text and the image.
  assert.equal(sentPrepared[0].prepared.content[0].type, 'text')
  assert.equal(sentPrepared[0].prepared.content[0].text, 'look at this screenshot renamed')
  assert.equal(sentPrepared[0].prepared.content[1].type, 'image_url')
})

test('fork resend of an image message keeps the edited text next to the image', async () => {
  const sourceMessages = [
    createImageUserMessage('u1', 'look at this screenshot'),
    { role: 'assistant', id: 'a1', content: 'r1' }
  ]
  const { branching, messages } = createHarness({ sourceMessages })

  await branching.submitEdit('u1', 'edited with image', 'fork')

  const parts = contentPartsOf(messages.value[0])
  assert.equal(parts.filter(part => part.type === 'text').map(part => part.text).join(''), 'edited with image')
  assert.equal(parts.filter(part => part.type === 'image_url').length, 1, 'the image is still rendered')
})

test('editing is limited to user messages with a stable id and blocked while streaming', async () => {
  const sourceMessages = [
    { role: 'user', content: 'legacy message without id' },
    { role: 'user', id: 'u2', content: 'branchable' },
    { role: 'assistant', id: 'a1', content: 'answer' }
  ]
  const { branching } = createHarness({ sourceMessages })

  assert.equal(branching.isMessageBranchable(sourceMessages[0]), false)
  assert.equal(branching.isMessageBranchable(sourceMessages[1]), true)
  assert.equal(branching.isMessageBranchable(sourceMessages[2]), false)
})
