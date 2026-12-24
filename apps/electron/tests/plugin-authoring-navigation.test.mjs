import assert from 'node:assert/strict'
import test from 'node:test'
import { readFile } from 'node:fs/promises'
import { computed, reactive, ref } from 'vue'
import { createChatMessageSender } from '../src/renderer/components/chat/panel/message-sender.ts'
import {
  addPluginTask,
  getPluginTask,
  NEW_PLUGIN_ID,
  removePluginTask
} from '../src/renderer/components/chat/panel/plugin-task-state.ts'
import { flush, loadSetupComponent, rendererFixture } from './helpers/renderer-fixture.mjs'
import { cleanupSharedChatPanelResources, sharedChatPanelState } from '../src/renderer/components/chat/panel/shared-state.ts'
import { registerWorkspaceTab } from '../src/renderer/components/workspace/tab-registry.ts'

const panel = await loadSetupComponent(new URL('../src/renderer/components/chat/panel/ChatPanelContainer.vue', import.meta.url))
for (const kind of ['folder', 'document', 'project']) {
  registerWorkspaceTab({ kind, singleton: kind === 'folder' })
}

const records = [{ id: 'chat', title: 'chat', messages: [], updatedAt: '2026-01-01T00:00:00Z' }]

function createSenderFixture (context) {
  const messages = ref([])
  const currentConversationId = ref('conversation')
  const activeComputerUseConversationId = ref(null)
  const computerUseEnabled = ref(false)
  const currentAuthMode = ref('strict')
  const inputText = ref('')
  const pendingFiles = ref([])
  const pendingImages = ref([])
  const persistentReasoning = ref(false)
  const streamingConversationIds = reactive(new Set())
  const activeStreamSessionIds = new Map()
  const activeCleanups = new Map()
  const events = new Map()
  const streams = []
  let streamStarted = Promise.withResolvers()
  const previousWindow = globalThis.window
  globalThis.window = {
    setTimeout: () => 0,
    clearTimeout: () => {},
    electronAPI: {
      onStreamEvent (sessionId, callback) {
        events.set(sessionId, callback)
        return () => events.delete(sessionId)
      },
      chatStream (outgoing, sessionId, ...options) {
        const result = Promise.withResolvers()
        streams.push({ emit: events.get(sessionId), options, outgoing, resolve: result.resolve })
        streamStarted.resolve(streams.at(-1))
        streamStarted = Promise.withResolvers()
        return result.promise
      },
      async stopChatStream () { return { ok: true, stopped: true } }
    }
  }
  context.after(() => {
    activeStreamSessionIds.clear()
    for (const cleanup of activeCleanups.values()) cleanup()
    for (const stream of streams) stream.resolve()
    globalThis.window = previousWindow
  })
  const options = {
    t: key => key,
    getActivePageContext: () => null,
    getActiveTerminalContext: () => null,
    getActiveCodeContext: () => null,
    messages,
    currentConversationId,
    targetProjectId: ref(null),
    currentAuthMode,
    inputText,
    reasoningStrength: ref('medium'),
    persistentReasoning,
    conversationTemperature: ref(null),
    pendingImages,
    pendingFiles,
    uploadFeedback: ref(''),
    filePreview: ref({ active: false, filePath: '', lineCount: 0, added: 0, removed: 0 }),
    selectedAgentId: ref(''),
    selectedGroupId: ref(''),
    selectedChannelBindingId: ref(''),
    activeProviderId: ref(''),
    selectedModel: ref(''),
    shouldUseConversationProviderOverride: ref(true),
    currentModelLabel: ref('Test model'),
    isDeletingConversation: () => false,
    isLoading: computed(() => streamingConversationIds.has(currentConversationId.value)),
    isUploadingFiles: ref(false),
    computerUseEnabled,
    activeComputerUseConversationId,
    verifyComputerUse: async () => true,
    streamingConversationIds,
    activeStreamSessionIds,
    activeCleanups,
    activeGroupSessionIds: new Set(),
    backgroundStreamMessages: new Map(),
    conversationResults: new Map(),
    codingStatusByConversation: new Map(),
    codingDiffByConversation: new Map(),
    setConversationTarget: () => {},
    resolveAssistantSpeaker: () => ({ speakerName: 'Assistant', speakerIcon: '🤖' }),
    saveConversation: async () => {},
    resetTransientStreamState: () => {},
    clearPendingRequests: () => {}
  }
  const sender = createChatMessageSender(options)
  return {
    messages,
    inputText,
    async sendDraft (draft) {
      const started = streamStarted.promise
      inputText.value = draft
      const finished = sender.sendMessage()
      const stream = await started
      stream.resolve()
      await finished
      return stream
    }
  }
}

async function mountChat (t, overrides = {}, props = {}) {
  t.after(() => {
    cleanupSharedChatPanelResources()
    sharedChatPanelState.streamingConversationIds.clear()
    sharedChatPanelState.backgroundStreamMessages.clear()
  })
  const view = rendererFixture(t)
  const saves = []
  const api = view.window.electronAPI = {
    listConversations: async () => records,
    getConversation: async id => records.find(row => row.id === id),
    listAgents: async () => [],
    listChannelBindings: async () => [],
    listAgentGroups: async () => [],
    listLongTermGoals: async () => [],
    getOnlineGroupState: async () => ({
      identity: { instanceId: 'self' }, discovery: { peers: [] }, groups: []
    }),
    setOnlineGroupViewed: () => {},
    saveConversation: async record => { saves.push(record); return { summary: record } },
    ...overrides
  }
  const { state } = view.mount(panel, { visible: true, ...props })
  await flush()
  return { state, api, saves, view }
}

test('send pipeline expands plugin tags into the prompt block, strips them from approval intent and clears entries', async t => {
  const sender = createSenderFixture(t)
  const tag = addPluginTask({ id: 'demo-chat', name: 'Demo Chat' })
  const stream = await sender.sendDraft(`${tag}\n请修改请求格式`)
  const outgoingText = JSON.stringify(stream.outgoing)
  assert.ok(outgoingText.includes('【插件任务：Demo Chat（id: demo-chat）】'))
  assert.ok(outgoingText.includes('manage_plugins'))
  assert.ok(outgoingText.includes('plugin:demo-chat'))
  assert.ok(outgoingText.includes('插件「Demo Chat」'))
  assert.ok(outgoingText.includes('请修改请求格式'))
  assert.ok(!outgoingText.includes('[[plugin:'))
  assert.equal(stream.options.at(-1), '请修改请求格式')
  assert.equal(sender.inputText.value, '')
  assert.equal(getPluginTask('demo-chat'), undefined)
})

test('send pipeline uses the create-new-plugin prompt for the new-plugin placeholder', async t => {
  const sender = createSenderFixture(t)
  const tag = addPluginTask({ id: NEW_PLUGIN_ID, name: '生成新插件' })
  const stream = await sender.sendDraft(`${tag}\n帮我接入一个自定义接口`)
  const outgoingText = JSON.stringify(stream.outgoing)
  assert.ok(outgoingText.includes('【插件任务：生成新插件（id: new-plugin）】'))
  assert.ok(outgoingText.includes('自行起一个合适的插件 id'))
  assert.ok(outgoingText.includes('帮我接入一个自定义接口'))
  assert.ok(!outgoingText.includes('用户在本对话中要新建/修改这个插件'))
  assert.equal(stream.options.at(-1), '帮我接入一个自定义接口')
  assert.equal(getPluginTask(NEW_PLUGIN_ID), undefined)
})

test('startPluginAuthoringConversation opens an update conversation with a plugin tag', async t => {
  const { state } = await mountChat(t)
  await state.startPluginAuthoringConversation({ id: 'demo-chat', name: 'Demo Chat' })
  assert.ok(state.currentConversationId)
  assert.notEqual(state.currentConversationId, 'chat')
  assert.equal(state.targetProjectId, null)
  assert.equal(state.conversationDetailState, 'ready')
  assert.ok(state.inputText.startsWith('[[plugin:demo-chat|Demo Chat]]\n'))
  assert.deepEqual(getPluginTask('demo-chat'), { id: 'demo-chat', name: 'Demo Chat' })
  removePluginTask('demo-chat')
})

test('startPluginAuthoringConversation opens a create conversation with the new-plugin placeholder tag', async t => {
  const { state } = await mountChat(t)
  await state.startPluginAuthoringConversation({ id: null, name: null })
  assert.ok(state.currentConversationId)
  assert.match(state.inputText, /^\[\[plugin:new-plugin\|[^\]]+\]\]\n/)
  const entry = getPluginTask(NEW_PLUGIN_ID)
  assert.ok(entry)
  assert.equal(entry.id, NEW_PLUGIN_ID)
  removePluginTask(NEW_PLUGIN_ID)
})

test('ChatPanelContainer consumes pluginAuthoringRequest, emits consumed and focuses the composer after nextTick', async t => {
  t.after(() => {
    cleanupSharedChatPanelResources()
    sharedChatPanelState.streamingConversationIds.clear()
    sharedChatPanelState.backgroundStreamMessages.clear()
  })
  let consumed = 0
  const view = rendererFixture(t)
  const focused = []
  view.window.addEventListener('world:focus-composer', () => focused.push(1))
  view.window.electronAPI = {
    listConversations: async () => records,
    getConversation: async id => records.find(row => row.id === id),
    listAgents: async () => [],
    listChannelBindings: async () => [],
    listAgentGroups: async () => [],
    listLongTermGoals: async () => [],
    getOnlineGroupState: async () => ({ identity: { instanceId: 'self' }, discovery: { peers: [] }, groups: [] }),
    setOnlineGroupViewed: () => {},
    saveConversation: async record => ({ summary: record })
  }
  const { state } = view.mount(panel, {
    visible: true,
    pluginAuthoringRequest: { id: 'demo-chat', name: 'Demo Chat' },
    onPluginAuthoringRequestConsumed: () => { consumed += 1 }
  })
  await flush()
  await flush()
  assert.equal(consumed, 1)
  assert.equal(focused.length, 1)
  assert.ok(state.inputText.startsWith('[[plugin:demo-chat|Demo Chat]]\n'))
  removePluginTask('demo-chat')
})

test('ChatInput, App, ChatPanel and container wire plugin tags and authoring jump-back', async () => {
  const input = await readFile(new URL('../src/renderer/components/chat/layout/ChatInput.vue', import.meta.url), 'utf8')
  assert.ok(input.includes('PLUGIN_TASK_TAG_PATTERN, removePluginTask'))
  assert.ok(input.includes('const pluginTags = computed<PluginTaskChip[]>'))
  // Plugin references and light app actions now share the same chip row.
  assert.ok(input.includes('const toolTags = computed(() => [...pluginTags.value, ...actionReferences('))
  assert.ok(input.includes("t(tag.id.startsWith('action:') ? 'common.remove' : 'chatUi.removePluginTask')"))
  assert.ok(input.includes('@click="removeToolTag(tag.id)"'))
  assert.ok(input.includes("if (!id.startsWith('action:')) removePluginTask(id)"))
  assert.ok(input.includes('plugin-tag-chip'))
  assert.ok(input.includes('.replace(PLUGIN_TASK_TAG_PATTERN, \'\')'))
  assert.ok(input.includes('const toolSegment = toolTags.value.map('))
  assert.ok(input.includes('removeToolTag(toolTags.value[toolTags.value.length - 1].id)'))

  const app = await readFile(new URL('../src/App.vue', import.meta.url), 'utf8')
  assert.ok(app.includes('const pluginAuthoringRequest = ref<PluginAuthoringRequest | null>(null)'))
  assert.ok(app.includes('function handleAuthorPlugin (request: PluginAuthoringRequest)'))
  assert.ok(app.includes('pluginAuthoringRequest.value = { id: request.id ?? null, name: request.name ?? null }'))
  assert.ok(app.includes('function handlePluginAuthoringRequestConsumed ()'))
  assert.ok(app.includes(':plugin-authoring-request="pluginAuthoringRequest"'))
  assert.ok(app.includes('@plugin-authoring-request-consumed="handlePluginAuthoringRequestConsumed"'))
  assert.ok(app.includes('@author-plugin="handleAuthorPlugin"'))

  const chatPanel = await readFile(new URL('../src/renderer/components/chat/ChatPanel.vue', import.meta.url), 'utf8')
  assert.ok(chatPanel.includes(':plugin-authoring-request="props.pluginAuthoringRequest"'))
  assert.ok(chatPanel.includes('@plugin-authoring-request-consumed="emit(\'pluginAuthoringRequestConsumed\')"'))

  const container = await readFile(new URL('../src/renderer/components/chat/panel/ChatPanelContainer.vue', import.meta.url), 'utf8')
  assert.ok(container.includes('watch(() => props.pluginAuthoringRequest'))
  assert.ok(container.includes("emit('pluginAuthoringRequestConsumed')"))
  assert.ok(container.includes('await nextTick()'))
  assert.ok(container.includes("window.dispatchEvent(new CustomEvent('world:focus-composer'))"))
})
