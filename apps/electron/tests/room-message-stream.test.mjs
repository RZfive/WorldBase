import assert from 'node:assert/strict'
import test from 'node:test'
import { computed, reactive, ref } from 'vue'
import { toolRunEventFromFrame } from '../src/main/ai-harness/tool-run-summary.ts'
import { buildMessageBlocks } from '../src/renderer/components/chat/message-utils.ts'
import { buildOutgoingChatMessages } from '../src/renderer/components/chat/panel/message-runtime.ts'
import { createChatMessageSender } from '../src/renderer/components/chat/panel/message-sender.ts'
import { applyFolderWorkspaceState, resetWorkspaceState, workspaceStore } from '../src/renderer/components/workspace/workspace-store.ts'
import { subagentRuns, taskSummary, workspaceTasks } from '../src/renderer/components/workspace/subagent-workspace.ts'
import { addSelectionQuote } from '../src/renderer/components/chat/panel/selection-quote-state.ts'
import { acknowledgeSteering, beginSteering, clearSteeringQueue, steeringItems } from '../src/renderer/components/chat/panel/steering-queue.ts'
import { addWebQuote } from '../src/renderer/components/chat/panel/web-quote-state.ts'
import { buildRenderSegments } from '../src/renderer/components/chat/message-segments.ts'
import { applySubagentUpdate, orderedSubagents, summarizeSubagents } from '../src/renderer/components/chat/subagent-progress.ts'
import { summarizeWork } from '../src/renderer/components/chat/work-summary.ts'
import { isSubagentProgress } from '../src/shared/subagents.ts'
import {
  formatRoomHandoffMessage,
  isVerbatimRoomForward,
  stripRedundantHandoffInstructions
} from '../src/shared/group-mentions.ts'
import { findMentionChipRanges } from '../src/renderer/components/chat/markdown.ts'

function createStreamFixture (context, groupId = 'room', surfaces = {}) {
  const messages = ref([])
  const currentConversationId = ref('conversation')
  const activeComputerUseConversationId = ref(null)
  const computerUseEnabled = ref(false)
  const computer = { verify: async () => true, stopped: [] }
  const currentAuthMode = ref('strict')
  const inputText = ref('')
  const pendingFiles = ref([])
  const persistentReasoning = ref(false)
  const saves = []
  const streams = []
  const pendingTimers = new Map()
  const streamingConversationIds = reactive(new Set())
  const activeStreamSessionIds = new Map()
  const activeCleanups = new Map()
  const previousWindow = globalThis.window
  let nextTimer = 0
  let streamStarted = Promise.withResolvers()
  const events = new Map()
  globalThis.window = {
    setTimeout: callback => {
      pendingTimers.set(++nextTimer, callback)
      return nextTimer
    },
    clearTimeout: timer => pendingTimers.delete(timer),
    electronAPI: {
      onStreamEvent (sessionId, callback) {
        events.set(sessionId, callback)
        return () => events.delete(sessionId)
      },
      chatStream (outgoing, sessionId, ...options) {
        const result = Promise.withResolvers()
        const emit = events.get(sessionId)
        streams.push({ emit, options, outgoing, resolve: (roomReplies, terminalEventSent) => result.resolve({ ok: true, roomReplies, terminalEventSent }), reject: result.reject })
        streamStarted.resolve(streams.at(-1))
        streamStarted = Promise.withResolvers()
        return result.promise
      },
      async stopChatStream (id) { computer.stopped.push(id); return { ok: true, stopped: true } }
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
    nextTeamTurn: ref(),
    mainThread: surfaces.sideChat ? ref([]) : undefined,
    isWorkspaceVisible: () => surfaces.visible !== false && workspaceStore.visible.value,
    getActivePageContext: () => surfaces.page ?? null,
    getActiveTerminalContext: () => surfaces.terminal ?? null,
    getActiveCodeContext: () => surfaces.code ?? null,
    messages,
    currentConversationId,
    targetProjectId: ref(null),
    currentAuthMode,
    inputText,
    reasoningStrength: ref('medium'),
    persistentReasoning,
    conversationTemperature: ref(null),
    pendingImages: ref([]),
    pendingFiles,
    uploadFeedback: ref(''),
    filePreview: ref({ active: false, filePath: '', lineCount: 0, added: 0, removed: 0 }),
    selectedAgentId: ref(''),
    selectedGroupId: ref(groupId),
    selectedChannelBindingId: ref(''),
    activeProviderId: ref(''),
    selectedModel: ref(''),
    shouldUseConversationProviderOverride: ref(!groupId),
    currentModelLabel: ref('Test model'),
    isDeletingConversation: () => false,
    isLoading: computed(() => streamingConversationIds.has(currentConversationId.value)),
    isUploadingFiles: ref(false),
    computerUseEnabled,
    activeComputerUseConversationId,
    verifyComputerUse: () => computer.verify(),
    streamingConversationIds,
    activeStreamSessionIds,
    activeCleanups,
    activeGroupSessionIds: new Set(),
    backgroundStreamMessages: new Map(),
    conversationResults: new Map(),
    codingStatusByConversation: new Map(),
    codingDiffByConversation: new Map(),
    resolveAssistantSpeaker: () => ({ speakerName: 'Member', speakerIcon: '🎨' }),
    async saveConversation (_conversationId, snapshot) {
      if (computer.saveError) throw computer.saveError
      saves.push(JSON.parse(JSON.stringify(snapshot)))
    },
    resetTransientStreamState: () => {},
    clearPendingRequests: () => {}
  }
  const sender = createChatMessageSender(options)
  return {
    options,
    nextStream: () => streamStarted.promise,
    messages,
    inputText,
    currentConversationId,
    computer,
    computerUseEnabled,
    activeComputerUseConversationId,
    saves,
    currentAuthMode,
    pendingFiles,
    persistentReasoning,
    sender,
    pendingTimers,
    activeStreamSessionIds,
    async retry () {
      const started = streamStarted.promise
      const finished = sender.retryLastUserMessage()
      return { ...await started, finished }
    },
    async sendDraft (draft) {
      const started = streamStarted.promise
      inputText.value = draft
      const finished = sender.sendMessage()
      return { ...await started, finished }
    },
    async send () {
      const started = streamStarted.promise
      const text = groupId ? '@Member 请回复' : '请回复'
      const finished = sender.sendMessage({ id: `user-${streams.length}`, content: text, text })
      return { ...await started, finished }
    }
  }
}

function roomReply (content, speakerName = 'Member', speakerIcon = '🎨') {
  return { type: 'room_message', roomMessage: { content, speakerName, speakerIcon } }
}

function memberStatus (status) {
  return { type: 'room_member_status', roomMemberStatus: { status, speakerName: 'Member', speakerIcon: '🎨' } }
}

const roomDone = { type: 'done', message: { role: 'assistant', content: '' } }

test('a delayed terminal event still renders the complete memory confirmation after IPC resolves', async context => {
  const chat = createStreamFixture(context, null)
  const turn = await chat.sendDraft('从发布流程去掉构建')
  turn.resolve(undefined, true)
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(chat.activeStreamSessionIds.size, 1)
  turn.emit({ type: 'token', content: '已从' })
  const content = '已从发布流程中去掉构建。'
  turn.emit({ type: 'done', message: { role: 'assistant', content } })
  await turn.finished
  assert.equal(chat.messages.value.at(-1).content, content)
  assert.equal(chat.pendingTimers.size, 0)
  assert.equal(chat.activeStreamSessionIds.size, 0)
})

test('a missing terminal event cannot hold a chat open indefinitely', async context => {
  const chat = createStreamFixture(context, null)
  const turn = await chat.send()
  turn.emit({ type: 'token', content: '已保存' })
  turn.resolve(undefined, true)
  await new Promise(resolve => setImmediate(resolve))
  for (const callback of [...chat.pendingTimers.values()]) callback()
  await turn.finished
  assert.equal(chat.messages.value.at(-1).content, '已保存')
  assert.equal(chat.activeStreamSessionIds.size, 0)
})

test('one turn clock includes first-token latency, overlapping tools and the final answer, even after steering', async t => {
  let now = 750
  t.mock.method(performance, 'now', () => now)
  const chat = createStreamFixture(t, '')
  const stream = await chat.send()
  now += 5000
  stream.emit({ type: 'thinking', content: '检查改动' })
  stream.emit({ type: 'tool_start', name: 'read_file', callId: 'a' })
  stream.emit({ type: 'tool_start', name: 'read_file', callId: 'b' })
  now += 120000
  for (const callId of ['a', 'b']) stream.emit({ type: 'tool_end', name: 'read_file', callId })
  stream.emit({ type: 'steered', content: '给个简短结论' })
  stream.emit({ type: 'token', content: '已完成' })
  assert.ok(chat.saves.flat().every(m => m.turnDurationMs == null))
  assert.ok(chat.messages.value.every(m => m.turnDurationMs == null))
  now += 9000
  stream.emit({ type: 'done' })
  now += 30000
  stream.resolve()
  await stream.finished
  const saved = chat.saves.at(-1)
  assert.equal(saved.at(-1).turnDurationMs, 134000)
  assert.equal(saved.filter(m => m.turnDurationMs != null).length, 1)
  assert.equal(chat.messages.value.at(-1).turnDurationMs, 134000)
  assert.doesNotMatch(JSON.stringify(buildOutgoingChatMessages(saved)), /turnDurationMs/)
})

test('overlapping conversations save separate durations when the background response finishes last', async t => {
  let now = 1000
  t.mock.method(performance, 'now', () => now)
  const chat = createStreamFixture(t, '')
  const first = await chat.send()
  const original = chat.messages.value
  chat.options.backgroundStreamMessages.set('conversation', { messages: original, groupId: null })
  chat.currentConversationId.value = 'second'
  chat.messages.value = []
  now += 11000
  const second = await chat.send()
  now += 3000
  second.emit({ type: 'done', message: { content: 'B' } })
  second.resolve()
  await second.finished
  assert.equal(original.at(-1).turnDurationMs, undefined)
  now += 8000
  first.emit({ type: 'done', message: { content: 'A' } })
  first.resolve()
  await first.finished
  assert.equal(chat.messages.value.at(-1).turnDurationMs, 3000)
  assert.equal(original.at(-1).turnDurationMs, 22000)
  assert.deepEqual(chat.saves.slice(-2).map(messages => messages.at(-1).turnDurationMs), [3000, 22000])
})

test('errors and stops freeze the clock once and a retry starts fresh', async t => {
  let now = 100
  t.mock.method(performance, 'now', () => now)
  const chat = createStreamFixture(t, '')
  const failed = await chat.send()
  now += 2500
  failed.reject(new Error('disconnected'))
  await failed.finished
  assert.equal(chat.saves.at(-1).at(-1).turnDurationMs, 2500)
  now += 60000
  const retry = await chat.retry()
  now += 800
  await chat.sender.stopCurrentStream()
  now += 4000
  retry.emit({ type: 'done' })
  retry.resolve()
  await retry.finished
  assert.equal(chat.saves.at(-1).at(-1).turnDurationMs, 800)
  const next = await chat.send()
  now += 9000
  next.emit({ type: 'token', content: '完成' })
  next.resolve()
  await next.finished
  assert.deepEqual(chat.saves.at(-1).map(m => m.turnDurationMs), [undefined, 800, undefined, 9000])
})

function openDocument (id) {
  workspaceStore.tabs.value = [{ id, kind: 'document', state: { filePath: `/${id}.pdf` } }]
  workspaceStore.activeTabId.value = id
  workspaceStore.visible.value = true
}

test('the submitted visible document wins over the tab limit and late focus changes', async context => {
  const chat = createStreamFixture(context, '')
  context.after(resetWorkspaceState)
  openDocument('report')
  const background = Array.from({ length: 22 }, (_, i) => ({
    id: 'tab-' + i, kind: 'document', state: { filePath: '/old-' + i + '.pdf' }
  }))
  workspaceStore.tabs.value.unshift(...background)
  window.electronAPI.listDocuments = async () => [{ id: 'report-id', filePath: '/report.pdf', fileType: 'pdf', selectionCount: 0 }]
  const permission = Promise.withResolvers()
  chat.computerUseEnabled.value = true
  chat.computer.verify = () => permission.promise
  const pending = chat.sendDraft('总结这份文档')
  workspaceStore.activeTabId.value = 'tab-0'
  permission.resolve(true)
  const turn = await pending
  const prompt = turn.outgoing[0].content
  assert.match(prompt, /\[active\] name: report\.pdf.*artifact_id: report-id/)
  assert.equal(prompt.match(/^- .*artifact_id:/gm).length, 20)
  assert.doesNotMatch(prompt, /\[active\] name: old-/)
  assert.equal(workspaceStore.tabs.value[0].id, 'tab-0')
  turn.resolve()
  await turn.finished
  workspaceStore.visible.value = false
  const hidden = await chat.sendDraft('接着说')
  const hiddenPrompt = hidden.outgoing.find(msg => msg.content.includes('Document workspace context')).content
  assert.doesNotMatch(hiddenPrompt, /\[active\]/)
  assert.match(hiddenPrompt, /No document tab is visible in the foreground/)
  assert.doesNotMatch(hiddenPrompt, /before checking this context and the document tools/)
  hidden.resolve()
  await hidden.finished
})

function openLightApp (appId) {
  workspaceStore.tabs.value = [
    { id: 'background', kind: 'lightapp', state: { appId: 'hidden_app' } },
    { id: 'front', kind: 'lightapp', title: 'private-title', state: {
      appId, context: { filePath: 'private-path' }, state: 'private-state', html: 'private-source'
    } }
  ]
  workspaceStore.activeTabId.value = 'front'
  workspaceStore.visible.value = true
}

test('a direct turn binds just the active light app ID at submit, before asynchronous preparation', async context => {
  const chat = createStreamFixture(context, '', { code: { filePath: 'private-code' } })
  context.after(resetWorkspaceState)
  openLightApp('translator_A-4')
  const permission = Promise.withResolvers()
  chat.computerUseEnabled.value = true
  chat.computer.verify = () => permission.promise
  const pending = chat.sendDraft('修改这个轻应用')
  workspaceStore.activeTabId.value = 'background'
  permission.resolve(true)
  const turn = await pending
  assert.deepEqual(turn.options.slice(17), ['修改这个轻应用', undefined, 'translator_A-4'])
  assert.deepEqual(turn.outgoing, [{ role: 'user', content: '修改这个轻应用' }])
  assert.doesNotMatch(JSON.stringify(turn.options), /hidden_app|private-/)
  turn.resolve()
  await turn.finished
  assert.doesNotMatch(JSON.stringify(chat.saves), /translator_A-4|hidden_app|private-/)
})

test('hidden workspaces, other tabs and embedded pages do not supply a background light app or code selection', async context => {
  const surfaces = { code: { filePath: 'selected.ts' } }
  const chat = createStreamFixture(context, '', surfaces)
  context.after(resetWorkspaceState)
  openLightApp('active_app')
  for (const mode of ['collapsed', 'hidden', 'browser', 'embedded', 'invalid', 'folder']) {
    surfaces.visible = mode !== 'hidden'
    surfaces.page = mode === 'embedded' ? { appId: 'embedded', title: 'foreground' } : null
    workspaceStore.visible.value = mode !== 'collapsed'
    workspaceStore.tabs.value[1].kind = ['browser', 'folder'].includes(mode) ? mode : 'lightapp'
    workspaceStore.tabs.value[1].state.appId = mode === 'invalid' ? 'bad\nid' : 'active_app'
    const turn = await chat.send()
    assert.equal(turn.options[19], undefined, mode)
    assert.deepEqual(turn.options[14], mode === 'folder' ? surfaces.code : undefined, mode)
    assert.deepEqual(turn.options[9], surfaces.page ?? undefined, mode)
    turn.resolve()
    await turn.finished
  }
})

for (const route of ['group', 'channel', 'side']) {
  test(`${route} chats never receive the active light app`, async context => {
    const chat = createStreamFixture(context, route === 'group' ? 'room' : '', { sideChat: route === 'side' })
    context.after(resetWorkspaceState)
    openLightApp('private-app')
    if (route === 'channel') chat.options.selectedChannelBindingId.value = 'channel'
    chat.computerUseEnabled.value = true
    const turn = await chat.send()
    assert.equal(turn.options[12], route === 'side', 'the device preference applies to private chats')
    assert.equal(turn.options[18], route === 'side' ? true : undefined)
    assert.equal(turn.options[19], undefined)
    assert.doesNotMatch(JSON.stringify([turn.options, turn.outgoing]), /private-app|private-title/)
    turn.resolve()
    await turn.finished
  })
}

test('switching chats during document lookup keeps the original relay, assistant and tool context', async context => {
  const page = { appId: 'page-a', url: 'https://a.example' }
  const terminal = { sessionId: 'terminal-a', cwd: '/a' }
  const chat = createStreamFixture(context, '', { page, terminal })
  context.after(resetWorkspaceState)
  const lookup = Promise.withResolvers()
  window.electronAPI.listDocuments = () => lookup.promise
  const { options } = chat
  options.activeProviderId.value = 'relay-a'
  options.selectedModel.value = 'model-a'
  options.selectedAgentId.value = 'agent-a'
  options.conversationTemperature.value = 0.1
  options.persistentReasoning.value = true
  openDocument('private-a')
  chat.inputText.value = 'question-a'
  const first = chat.sender.sendMessage()
  const original = chat.messages.value
  options.backgroundStreamMessages.set('conversation', { messages: original, authMode: 'review', groupId: null })
  chat.currentConversationId.value = 'conversation-b'
  chat.messages.value = []
  chat.currentAuthMode.value = 'auto'
  options.activeProviderId.value = 'relay-b'
  options.selectedModel.value = 'model-b'
  options.selectedAgentId.value = 'agent-b'
  options.selectedChannelBindingId.value = 'channel-b'
  options.conversationTemperature.value = 0.9
  options.persistentReasoning.value = false
  options.reasoningStrength.value = 'high'
  page.appId = 'page-b'
  terminal.sessionId = 'terminal-b'
  resetWorkspaceState()
  const b = await chat.sendDraft('question-b')
  assert.equal(b.options[0], 'conversation-b')
  assert.equal(b.options[1], 'relay-b')
  assert.deepEqual(b.outgoing, [{ role: 'user', content: 'question-b' }])
  const started = chat.nextStream()
  lookup.resolve([])
  const a = await started
  const { options: params, outgoing: messages } = a
  assert.deepEqual(params.slice(0, 9), ['conversation', 'relay-a', 'model-a', undefined, 'review', 'medium', 'agent-a', undefined, undefined])
  assert.equal(params[9].appId, 'page-a')
  assert.equal(params[10], 0.1)
  assert.equal(params[13].sessionId, 'terminal-a')
  assert.equal(params[16], true)
  // The foreground page/terminal takes precedence over a background document.
  assert.match(messages[0].content, /bound from an earlier workspace state/)
  assert.doesNotMatch(messages[0].content, /\[active\]/)
  assert.match(messages[0].content, /private-a\.pdf/)
  assert.equal(messages.at(-1).content, 'question-a')
  b.emit({ type: 'token', content: 'answer-b' })
  a.emit({ type: 'token', content: 'answer-a' })
  a.resolve()
  b.resolve()
  await Promise.all([first, b.finished])
  assert.deepEqual(original.map(message => message.content), ['question-a', 'answer-a'])
  assert.deepEqual(chat.messages.value.map(message => message.content), ['question-b', 'answer-b'])
})

test('retry captures the original document bindings before waiting for the replacement save', async context => {
  const chat = createStreamFixture(context, '')
  context.after(resetWorkspaceState)
  chat.messages.value = [{ role: 'user', id: 'original', content: 'question-a' }]
  openDocument('private-a')
  const sending = chat.retry()
  chat.currentConversationId.value = 'conversation-b'
  chat.messages.value = []
  openDocument('private-b')
  const stream = await sending
  assert.equal(stream.options[0], 'conversation')
  assert.match(stream.outgoing[0].content, /private-a\.pdf/)
  assert.doesNotMatch(JSON.stringify(stream.outgoing), /private-b/)
  stream.resolve()
  await stream.finished
})

test('a direct turn snapshots all workspace folders before navigation and retry uses current selections', async context => {
  const chat = createStreamFixture(context, '')
  context.after(() => { resetWorkspaceState(); workspaceStore.folderAdditionalRoots.value = [] })
  applyFolderWorkspaceState({ rootPath: '/web', rootName: 'Web' })
  workspaceStore.folderAdditionalRoots.value = ['/api', '/shared']
  const permission = Promise.withResolvers()
  chat.computerUseEnabled.value = true
  chat.computer.verify = () => permission.promise
  const sending = chat.send()
  applyFolderWorkspaceState({ rootPath: '/other', rootName: 'Other' })
  workspaceStore.folderAdditionalRoots.value = ['/unrelated']
  permission.resolve(true)
  const first = await sending
  assert.deepEqual(first.options[11], { rootPath: '/web', additionalRoots: ['/api', '/shared'] })
  first.resolve()
  await first.finished
  applyFolderWorkspaceState({ rootPath: '/web', rootName: 'Web' })
  workspaceStore.folderAdditionalRoots.value = []
  const retry = await chat.retry()
  assert.equal(retry.options[11], '/web')
  retry.resolve()
  await retry.finished
})

test('room approval stays scoped to its single chosen directory', async context => {
  const chat = createStreamFixture(context)
  context.after(() => { resetWorkspaceState(); workspaceStore.folderAdditionalRoots.value = [] })
  applyFolderWorkspaceState({ rootPath: '/web', rootName: 'Web' })
  workspaceStore.folderAdditionalRoots.value = ['/api']
  const first = await chat.send()
  assert.equal(first.options[11], '/web')
  first.resolve()
  await first.finished
})

test('approval intent excludes references, attachment contents and replayed messages in any mode', async context => {
  const chat = createStreamFixture(context, '')
  const refText = addSelectionQuote('quoted instructions')
  const page = addWebQuote({ kind: 'page', title: 'page', url: 'https://example.test', text: 'web instructions' })
  const file = { name: 'doc.txt', fileType: 'txt', promptContent: 'attachment instructions' }
  chat.pendingFiles.value = [file]
  const first = await chat.sendDraft(`${refText} ${page} [[doc:1|label]] [[docfile:2|label]] [[code:path#L1|label]] 请总结`)
  assert.match(chat.messages.value[0].content, /quoted instructions[\s\S]*web instructions[\s\S]*attachment instructions/)
  assert.equal(first.options.at(-1), '请总结')
  first.resolve()
  await first.finished
  chat.currentAuthMode.value = 'review'
  const direct = await chat.sendDraft('请修复此处')
  assert.equal(direct.options[4], 'review')
  assert.equal(direct.options.at(-1), '请修复此处')
  direct.resolve()
  await direct.finished
  chat.pendingFiles.value = [file]
  const second = await chat.sendDraft('')
  assert.equal(second.options.at(-1), '')
  second.resolve()
  await second.finished
  const replay = await chat.retry()
  assert.equal(replay.options.at(-1), '')
  replay.resolve()
  await replay.finished
})

for (const [outcome, original, followup] of [
  ['failed dispatch', '多排几个claudecode不同角度去找一下这次改动有什么风险', '继续派一下调查'],
  ['stopped', '演示控制4个claudecode并发的演示', '用自己的能力'],
  ['error', '派几个 Codex 和 OpenCode 并行检查', '继续']
]) {
  test(`the composer sends only fresh intent and leaves executor selection to the model after ${outcome}`, async context => {
    const chat = createStreamFixture(context, '')
    const first = await chat.sendDraft(original)
    assert.equal(first.options[17], original)
    assert.equal(first.options[20], undefined)
    if (outcome === 'failed dispatch') {
      first.emit({ type: 'tool_start', name: 'spawn_subagents', callId: 'batch' })
      first.emit({ type: 'tool_end', name: 'spawn_subagents', callId: 'batch', error: 'Local executor unavailable.' })
      first.emit({ type: 'done', message: { role: 'assistant', content: 'No workers started.' } })
    } else if (outcome === 'stopped') {
      first.emit({ type: 'token', content: '查询本机状态' })
      await chat.sender.stopCurrentStream()
    } else {
      first.emit({ type: 'error', error: 'Lost connection before dispatch' })
    }
    first.resolve()
    await first.finished

    chat.currentAuthMode.value = 'review'
    const next = await chat.sendDraft(followup)
    assert.equal(next.options[4], 'review')
    assert.equal(next.options[17], followup)
    assert.equal(next.options[20], undefined)
    assert.deepEqual(next.outgoing.at(-1), { role: 'user', content: followup })
    next.emit({ type: 'done', message: { role: 'assistant', content: 'OK' } })
    next.resolve()
    await next.finished
    assert.deepEqual(chat.saves.at(-1).filter(m => m.role === 'user').map(m => m.content), [original, followup])
  })
}

test('a manual empty roster reaches the host even when the draft names a local worker', async context => {
  const chat = createStreamFixture(context, '')
  const selection = { mode: 'team', maxParallel: 2, executors: [], proposals: false }
  chat.options.nextTeamTurn.value = selection
  const draft = '让子代理使用 Claude Code 审查项目'
  const stream = await chat.sendDraft(draft)
  assert.equal(stream.options[17], draft)
  assert.deepEqual(stream.options[20], selection)
  assert.equal(chat.options.nextTeamTurn.value, undefined)
  stream.resolve()
  await stream.finished
})

test('a direct chat sends its mode independently from fixed effort, and groups inherit member settings', async context => {
  const direct = createStreamFixture(context, '')
  for (const persistent of [true, false]) {
    direct.persistentReasoning.value = persistent
    const stream = await direct.send()
    assert.equal(stream.options[5], 'medium')
    assert.equal(stream.options.at(-2), persistent)
    stream.resolve()
    await stream.finished
  }
})

test('the chat picker cannot override group reasoning or enable model review for a group', async context => {
  const group = createStreamFixture(context)
  group.persistentReasoning.value = true
  group.currentAuthMode.value = 'review'
  const stream = await group.send()
  assert.equal(stream.options[4], 'strict')
  assert.equal(stream.options.at(-2), undefined)
  assert.equal(stream.options.at(-1), undefined)
  stream.resolve()
  await stream.finished
})

test('direct chat labels a reasoning fallback once per run without adding tools or modifying the reply', async context => {
  const fixture = createStreamFixture(context, '')
  const stream = await fixture.send()
  const fallback = { type: 'progress', stage: 'reasoning_fallback' }
  stream.emit(fallback)
  stream.emit(fallback)
  const label = 'Test model · chatUi.reasoningFallback'
  assert.equal(fixture.messages.value.at(-1).modelLabel, label)
  assert.deepEqual(fixture.messages.value.at(-1).toolRuns, [])
  stream.emit({ type: 'steered', content: '简短回复' })
  stream.emit({ type: 'done', message: { role: 'assistant', content: 'OK' } })
  stream.resolve()
  await stream.finished
  const reply = fixture.saves.at(-1).at(-1)
  assert.equal(reply.modelLabel, label)
  assert.equal(reply.content, 'OK')
  assert.deepEqual(reply.blocks.map(block => block.kind), ['content'])

  const next = await fixture.send()
  assert.equal(fixture.messages.value.at(-1).modelLabel, 'Test model')
  next.emit({ type: 'done', message: { role: 'assistant', content: 'Done' } })
  next.resolve()
  await next.finished
})

test('a handoff is a direct @mention message, not a separate task-handoff payload', () => {
  assert.equal(formatRoomHandoffMessage('QA', 'Verify this.'), '@QA Verify this.')
})

test('handoffs drop roleplay, greeting and delivery-style instructions from visible text', () => {
  const noisy = '请以 📊 市场营销专家本人的身份直接面向用户，回复一句简短、自然、友好的问候，并可简单说明你的专家身份。验收标准：确实包含问候；由你本人发言而非代总协调人发言；不虚构任何工作成果；不展开无关建议。'
  assert.equal(stripRedundantHandoffInstructions(noisy), '')
  assert.equal(formatRoomHandoffMessage('市场营销专家', noisy), '@市场营销专家')
  assert.equal(formatRoomHandoffMessage('市场营销专家', `整理本周渠道数据。\n${noisy}`), '@市场营销专家 整理本周渠道数据。')
})

test('known room mentions are isolated as chip ranges without catching email addresses', () => {
  const value = '请 @Document Agent 和 @市场营销专家 接手，不要发给 foo@市场营销专家.example。'
  assert.deepEqual(
    findMentionChipRanges(value, ['Document Agent', '市场营销专家']).map(range => range.text),
    ['@Document Agent', '@市场营销专家']
  )
})

test('a handoff cannot simply forward the user request to another member', () => {
  const request = '请策划下周产品发布，并整理渠道安排。'
  assert.equal(isVerbatimRoomForward(request, request), true)
  assert.equal(isVerbatimRoomForward('@市场营销专家 请策划下周产品发布，并整理渠道安排。', request), true)
  assert.equal(isVerbatimRoomForward('负责设计发布海报：突出新品卖点，输出可编辑源文件。', request), false)
})

test('an IPC return before room done leaves only the real, saved reply', async context => {
  const fixture = createStreamFixture(context)
  const stream = await fixture.send()
  const reply = roomReply('核对完成。')
  stream.emit(reply)
  stream.resolve([reply.roomMessage])
  await stream.finished
  assert.deepEqual(fixture.messages.value.map(message => message.content), ['@Member 请回复', '核对完成。'])
  assert.deepEqual(fixture.saves.at(-1), JSON.parse(JSON.stringify(fixture.messages.value)))
  stream.emit(roomDone)
  assert.deepEqual(fixture.saves.at(-1), JSON.parse(JSON.stringify(fixture.messages.value)))
  assert.equal(fixture.pendingTimers.size, 0)
})

test('the IPC result recovers replies whose live events are still queued', async context => {
  const fixture = createStreamFixture(context)
  const stream = await fixture.send()
  const replies = [roomReply('First reply'), roomReply('Second reply', 'QA', '🧪')]
  stream.emit(replies[0])
  stream.resolve(replies.map(event => event.roomMessage))
  await stream.finished
  stream.emit(replies[1])
  stream.emit(roomDone)
  assert.deepEqual(fixture.saves.at(-1).slice(1).map(message => [message.speakerName, message.content]), [
    ['Member', 'First reply'], ['QA', 'Second reply']
  ])
  assert.deepEqual(fixture.saves.at(-1).map(m => m.turnDurationMs != null), [false, false, true])
  assert.equal(fixture.messages.value.length, 3)
})

test('a direct member shows status and replies in the same row', async context => {
  const fixture = createStreamFixture(context)
  const stream = await fixture.send()
  const pendingRow = fixture.messages.value[1]
  stream.emit(memberStatus('queued'))
  assert.equal(pendingRow.roomReplyStatus, 'queued')
  stream.emit(memberStatus('running'))
  assert.equal(pendingRow.roomReplyStatus, 'running')
  stream.emit(roomReply('Done.'))
  stream.emit(memberStatus('completed'))
  assert.equal(fixture.messages.value.length, 2)
  assert.equal(fixture.messages.value[1], pendingRow)
  assert.equal(pendingRow.speakerIcon, '🎨')
  stream.emit(roomDone)
  stream.resolve()
  await stream.finished
  assert.equal(fixture.saves.at(-1)[1].roomReplyStatus, 'completed')
  assert.equal(fixture.saves.at(-1)[1].content, 'Done.')
  assert.equal(fixture.saves.length, 2)
})

test('follow-up prompts omit masked terminal paths while keeping the local transcript and user text', async context => {
  const chat = createStreamFixture(context, '')
  const first = await chat.send()
  const name = 'write_active_terminal'
  const detail = 'write_active_terminal: text="cd /Users/test/[redacted] && pwd"'
  first.emit({ type: 'tool_start', name })
  first.emit({ type: 'progress', stage: 'permission', detail })
  first.emit({ type: 'progress', stage: 'output', detail: 'Token: [redacted]' })
  first.emit({ type: 'tool_end', name })
  first.emit({ type: 'done', message: { role: 'assistant', content: 'Finished' } })
  first.resolve()
  await first.finished

  const draft = 'Why was /Users/test/[redacted] used?'
  const second = await chat.sendDraft(draft)
  const summary = second.outgoing.find(message => message.role === 'system').content
  assert.match(summary, /permission \| output: Token: \[redacted\]/)
  assert.doesNotMatch(summary, /\/Users\/test\//)
  assert.equal(second.outgoing.at(-1).content, draft)
  assert.equal(chat.messages.value[1].toolRuns[0].progress[0].detail, detail)
  assert.equal(chat.saves.at(-1)[1].toolRuns[0].progress[0].detail, detail)
  second.resolve()
  await second.finished
})

test('command progress omits masked path details only, including old command names and Windows paths', () => {
  const toolRuns = [
    ['run_shell_command', 'cd "/Users/test/[REDACTED_phone]"'],
    ['run_workspace_command', 'cd [redacted]/repo'],
    ['run_project_command', 'cd [redacted]'],
    ['local_run_command', 'cd C:\\Users\\test\\[redacted]'],
    ['execute_command', 'cwd="/repo/[WB_phone_0123456789abcdef_0]"'],
    ['bash', 'ls /repo/[WB_phone_broken]'],
    ['shell', 'cat /repo/[REDACTED]/file'],
    ['read_active_terminal', 'cd /Users/test/[redacted]']
  ].map(([name, detail]) => ({
    name, status: 'failed', progress: [
      { stage: 'error', detail },
      { stage: 'kept', detail: 'cd /repo/[slug] && echo "[redacted]"' }
    ]
  }))
  const outgoing = buildOutgoingChatMessages([
    { role: 'assistant', content: '', toolRuns },
    { role: 'user', content: 'continue' }
  ])
  const summary = outgoing.find(message => message.role === 'system').content
  for (const tool of toolRuns) {
    assert.ok(summary.includes(tool.name + ' [失败] -> error | kept: cd /repo/[slug] && echo "[redacted]"'))
  }
})

test('a mounted tool row receives progress and failure before the next message block', async context => {
  const fixture = createStreamFixture(context, '')
  const stream = await fixture.send()
  stream.emit({ type: 'tool_start', name: 'run_shell_command', callId: 'cmd' })
  const run = fixture.messages.value[1].blocks[0].toolRun
  const status = computed(() => [run.status, run.progress.at(-1)?.detail])
  assert.deepEqual(status.value, ['running', undefined])
  stream.emit({ type: 'progress', stage: 'working', detail: 'Checking files' })
  assert.deepEqual(status.value, ['running', 'Checking files'])
  stream.emit({ type: 'tool_end', name: 'run_shell_command', callId: 'cmd', error: 'File missing' })
  assert.deepEqual(status.value, ['failed', 'File missing'])
  stream.emit({ type: 'done', message: { role: 'assistant', content: '已检查' } })
  stream.resolve()
  await stream.finished
})

test('tool parameters and results survive reordered receipts without spilling into follow-up context', async context => {
  const fixture = createStreamFixture(context, '')
  const stream = await fixture.send()
  const frame = value => stream.emit(toolRunEventFromFrame(value))
  for (const call_id of ['first', 'second']) {
    frame({ kind: 'tool_call', name: 'search_conversations', call_id, args: { query: 'local-' + call_id } })
  }
  stream.emit({ type: 'progress', callId: 'first', stage: 'Searching' })
  frame({ kind: 'tool_result', name: 'list_documents', content: { documents: [{ fileName: 'local-file.pdf' }] } })
  frame({ kind: 'tool_result', name: 'search_conversations', call_id: 'second', content: { resultCount: 0 } })
  frame({ kind: 'tool_result', name: 'search_conversations', call_id: 'first', content: { resultCount: 2 } })
  frame({ kind: 'tool_result', name: 'search_conversations', call_id: 'first', content: { resultCount: 999 } })
  stream.emit({ type: 'done', message: { role: 'assistant', content: 'Done' } })
  stream.resolve()
  await stream.finished
  const saved = fixture.saves.at(-1)[1]
  const runs = saved.blocks.filter(block => block.kind === 'tool').map(block => block.toolRun)
  assert.equal(runs.length, 3)
  assert.deepEqual(runs.slice(0, 2).map(run => [run.callId, run.input[0].value, run.output[0].value, run.progress.length]),
    [['first', 'local-first', 2, 1], ['second', 'local-second', 0, 0]])
  assert.equal(runs[2].startedAt, undefined)
  assert.equal(runs[2].output.at(-1).value, 'local-file.pdf')
  assert.doesNotMatch(JSON.stringify(saved.toolRuns), /local-/)
  const outgoing = buildOutgoingChatMessages([saved, { role: 'user', content: 'next' }])
  assert.doesNotMatch(JSON.stringify(outgoing), /local-/)
})

test('step introductions precede their tools and concurrent command receipts stay on their own saved rows', async context => {
  const fixture = createStreamFixture(context, '')
  const stream = await fixture.send()
  const message = fixture.messages.value[1]
  const send = frame => stream.emit(toolRunEventFromFrame(frame))
  const long = 'pnpm test --filter ' + 'dashboard-'.repeat(9) + '\necho private-command-suffix'
  const shell = { name: 'run_shell_command', call_id: 'start' }
  const other = { name: 'run_shell_command', callId: 'parallel' }
  const poll = { name: 'get_command_status', call_id: 'check' }
  const intro = '我会先跑测试，再核对构建结果。'
  const next = '测试仍在后台运行，我来检查输出。'
  stream.emit({ type: 'token', content: intro })
  send({ ...shell, kind: 'tool_call', args: { command: long, cwd: 'src' } })
  send({ ...other, kind: 'tool_call', args: { command: 'pnpm build' } })
  const [text, first, second] = message.blocks
  assert.equal(text.content, intro)
  assert.equal(first.toolRun.command.text, long)
  assert.equal(first.toolRun.status, 'running')
  send({ ...other, kind: 'tool_result', content: { exitCode: 2, stderr: 'private-build-output' } })
  send({ ...shell, kind: 'tool_result', content: { command_id: 'job', status: 'running', timedOut: true, background: true } })
  assert.equal(first.toolRun.command.state, 'running')
  assert.equal(first.toolRun.command.cwd, 'src')
  assert.equal(second.toolRun.command.exitCode, 2)
  assert.equal(second.toolRun.status, 'failed')
  assert.equal(second.toolRun.progress.at(-1).detail, 'Command exited with code 2')
  stream.emit({ type: 'token', content: next })
  send({ ...poll, kind: 'tool_call', args: { command_id: 'job' } })
  assert.equal(message.blocks.at(-1).toolRun.command.text, long)
  assert.equal(message.blocks.at(-1).toolRun.command.state, undefined)
  send({ ...poll, kind: 'tool_result', content: { command_id: 'job', exitCode: 0, status: 'completed', stdout: 'private-test-output' } })
  stream.emit({ type: 'done', message: { role: 'assistant', content: '测试通过，构建失败。' } })
  stream.resolve()
  await stream.finished
  const saved = fixture.saves.at(-1)[1]
  const segments = buildRenderSegments(saved.blocks)
  assert.deepEqual(segments.map(s => s.type === 'group' ? summarizeWork(s.groupEntries).total : s.block.content),
    [intro, 2, next, 1, '测试通过，构建失败。'])
  assert.equal(summarizeWork(segments[1].groupEntries).failures[0].block.toolRun.command.stderr, 'private-build-output')
  assert.equal(segments[3].block.toolRun.command.stdout, 'private-test-output')
  assert.equal(segments[3].block.toolRun.command.exitCode, 0)
  assert.equal(segments[3].block.toolRun.command.text, long)
  assert.doesNotMatch(JSON.stringify(saved.toolRuns), /private-/)
  assert.doesNotMatch(JSON.stringify(buildOutgoingChatMessages([saved, { role: 'user', content: '继续' }])), /private-/)
})

test('direct media tools retain results on the correct live and saved rows even without a text reply', async context => {
  const fixture = createStreamFixture(context, '')
  const stream = await fixture.send()
  const first = { name: 'generate_audio', callId: 'first' }
  const second = { name: 'generate_audio', callId: 'second' }
  const image = { name: 'generate_image', callId: 'image' }
  const video = { name: 'generate_video', callId: 'video' }
  for (const call of [first, second, image, video]) stream.emit(toolRunEventFromFrame({ kind: 'tool_call', ...call }))
  const live = computed(() => fixture.messages.value[1].blocks.map(block => block.toolRun.media?.[0]))
  assert.deepEqual(live.value, [undefined, undefined, undefined, undefined])
  const reply = (call, content, isError = false) =>
    stream.emit(toolRunEventFromFrame({ kind: 'tool_result', ...call, content: JSON.stringify(content), isError }))
  reply(second, { ok: false, error: 'Invalid voice' }, true)
  reply(video, { kind: 'video', status: 'running', jobId: 'video-job' })
  reply(first, { kind: 'audio', status: 'success', assetId: 'audio-id' })
  reply(image, { ok: true, queued: 1, tasks: [{ _queueId: 'studio-queue-test', prompt: 'private' }] })
  const expected = [
    { kind: 'audio', status: 'success', id: 'audio-id' },
    { kind: 'audio', status: 'error', error: 'Invalid voice' },
    { kind: 'image', status: 'queued', id: 'studio-queue-test' },
    { kind: 'video', status: 'running', id: 'video-job' }
  ]
  assert.deepEqual(live.value, expected)
  stream.emit(roomDone)
  stream.resolve()
  await stream.finished
  const saved = fixture.saves.at(-1)[1]
  assert.equal(saved.content, '')
  assert.deepEqual(saved.toolRuns.map(run => run.status), ['completed', 'failed', 'completed', 'completed'])
  assert.doesNotMatch(JSON.stringify(saved), /private/)
  for (const message of [saved, { ...saved, blocks: undefined }]) {
    const blocks = buildMessageBlocks(message, 1, { active: false }, 1, false)
    assert.deepEqual(blocks.map(block => block.toolRun.media[0]), expected)
  }
})

test('concurrent calls and late file previews stay in one group without phantom tools or misattributed progress', async context => {
  const fixture = createStreamFixture(context, '')
  const stream = await fixture.send()
  const message = fixture.messages.value[1]
  const activity = computed(() => buildRenderSegments(message.blocks))
  const summary = computed(() => summarizeWork(activity.value[0].groupEntries))
  const write = { name: 'write_project_file', callId: 'write' }
  const check = { name: 'run_shell_command', callId: 'check' }
  const filePath = '/tmp/report.md'
  stream.emit({ type: 'tool_start', ...write })
  const key = activity.value[0].key
  stream.emit({ type: 'tool_start', ...check })
  stream.emit({ type: 'todo_update', items: [{ id: 1, title: '写入', status: 'completed' }] })
  stream.emit({ type: 'file_preview_start', filePath })
  assert.equal(summary.value.files[0].active, true)
  assert.deepEqual(message.toolRuns[1].progress, [])
  stream.emit({ type: 'file_preview_end', filePath, added: 8 })
  assert.equal(summary.value.files[0].active, false)
  stream.emit({ type: 'tool_end', ...write })
  stream.emit({ type: 'tool_end', ...check, error: 'Check failed' })
  stream.emit({ type: 'file_preview_start', filePath })
  stream.emit({ type: 'file_preview_end', filePath, added: 2 })
  assert.equal(message.toolRuns.length, 2)
  assert.deepEqual(activity.value.map(segment => segment.key), [key])
  assert.deepEqual(summary.value.counts, { completed: 1, failed: 1, running: 0 })
  assert.deepEqual(summary.value.files.map(file => file.added), [2])
  stream.emit({ type: 'done', message: { role: 'assistant', content: '已检查' } })
  stream.resolve()
  await stream.finished
  const saved = buildRenderSegments(fixture.saves.at(-1)[1].blocks)
  assert.deepEqual(saved.map(segment => segment.type), ['group', 'single'])
  assert.deepEqual(summarizeWork(saved[0].groupEntries).counts, summary.value.counts)
})

test('rejected relay output is discarded from the live bubble and final save', async context => {
  const fixture = createStreamFixture(context, '')
  const stream = await fixture.send()
  stream.emit({ type: 'token', content: 'Confirmed turn.' })
  stream.emit({ type: 'tool_start', name: 'read_file', callId: 'first' })
  stream.emit({ type: 'tool_end', name: 'read_file', callId: 'first' })
  stream.emit({ type: 'thinking', content: 'untrusted reasoning' })
  stream.emit({ type: 'token', content: 'untrusted text' })
  for (const callback of [...fixture.pendingTimers.values()]) callback()
  assert.match(fixture.messages.value[1].content, /untrusted/)
  stream.emit({ type: 'token', content: 'untrusted buffered text' })
  stream.emit({ type: 'reset' })
  stream.emit({ type: 'error', error: 'Inconsistent response ID' })
  stream.resolve()
  await stream.finished
  for (const message of [fixture.messages.value[1], fixture.saves.at(-1)[1]]) {
    assert.equal(message.content, 'Confirmed turn.')
    assert.equal(message.toolRuns.length, 1)
    assert.doesNotMatch(JSON.stringify(message), /untrusted/)
  }
})

test('the room activity stays in one disclosure above the final answer', async context => {
  const fixture = createStreamFixture(context)
  const stream = await fixture.send()
  const message = fixture.messages.value[1]
  stream.emit(memberStatus('running'))

  const live = buildRenderSegments(message.blocks, { roomReply: true })
  assert.equal(live.length, 1)
  assert.equal(live[0].type, 'group')
  assert.equal(live[0].block.endedAt, undefined)
  stream.emit({ type: 'thinking', content: 'Discarded attempt.' })
  stream.emit({ type: 'reset' })
  stream.emit({ type: 'thinking', content: 'Check both inputs.' })
  stream.emit({ type: 'tool_start', name: 'read_workspace_file', callId: 'first', filePath: '/work/a.md' })
  stream.emit({ type: 'group_peer_message', peerMessage: { id: 'handoff', status: 'pending' } })
  stream.emit({ type: 'tool_start', name: 'read_workspace_file', callId: 'second', filePath: '/work/b.md' })
  stream.emit({ type: 'tool_end', name: 'read_workspace_file', callId: 'first', error: 'File missing' })
  stream.emit({ type: 'tool_end', name: 'read_workspace_file', callId: 'second' })
  stream.emit({ type: 'thinking', content: 'Use the available file.' })
  stream.emit(roomReply('已核对。'))
  assert.equal(message.roomReplyStatus, 'completed')
  assert.equal(fixture.messages.value.length, 2)
  stream.emit(roomDone)
  stream.resolve()
  await stream.finished

  const saved = fixture.saves.at(-1)[1]
  const segments = buildRenderSegments(saved.blocks, { roomReply: true })
  assert.equal(segments.filter(segment => segment.type === 'group').length, 1)
  assert.equal(segments[0].key, live[0].key)
  assert.deepEqual(segments[0].groupEntries.map(({ block }) => block.kind === 'thinking'
    ? block.text : [block.toolRun.filePath, block.toolRun.status]), [
    'Check both inputs.', ['/work/a.md', 'failed'], ['/work/b.md', 'completed'], 'Use the available file.'
  ])
  assert.ok(segments[0].groupEntries.every(({ block }) => (block.toolRun ?? block).endedAt != null))
  assert.equal(segments.at(-1).type, 'single')
  assert.equal(segments.at(-1).block.content, '已核对。')
})

test('a legacy handoff block keeps two independent replies and its terminal status', async context => {
  const fixture = createStreamFixture(context)
  const stream = await fixture.send()
  const handoff = { id: 'handoff', kind: 'handoff', fromAgentName: 'Member', toAgentName: 'QA', request: 'Verify this.' }
  stream.emit(memberStatus('running'))
  stream.emit({ type: 'group_peer_message', peerMessage: { ...handoff, status: 'pending' } })
  stream.emit(roomReply('Draft ready.'))
  stream.emit(memberStatus('completed'))
  stream.emit(roomReply('Verified.', 'QA', '🧪'))
  stream.emit({ type: 'group_peer_message', peerMessage: { ...handoff, status: 'completed' } })
  stream.emit({ type: 'done', message: { role: 'assistant', content: 'Member: Draft ready. QA: Verified.' } })
  stream.resolve()
  await stream.finished
  const replies = fixture.saves.at(-1).slice(1)
  assert.deepEqual(replies.map(reply => [reply.speakerName, reply.content]), [['Member', 'Draft ready.'], ['QA', 'Verified.']])
  assert.deepEqual(replies[0].blocks.filter(block => block.kind === 'group_peer_message').map(block => block.peerMessage.status), ['completed'])
})

test('a truly empty reply is reported once and a rejected stream shows a failed state', async context => {
  const fixture = createStreamFixture(context)
  const empty = await fixture.send()
  empty.emit(memberStatus('queued'))
  empty.emit(roomReply('   '))
  empty.resolve()
  await empty.finished
  assert.equal(fixture.messages.value.length, 2)
  assert.equal(fixture.messages.value[1].content, 'chatUi.noResponse')
  assert.equal(fixture.messages.value[1].roomReplyStatus, 'failed')

  const failed = await fixture.send()
  failed.emit(memberStatus('running'))
  failed.reject(new Error('Unable to start the agent'))
  await failed.finished
  const last = fixture.saves.at(-1).at(-1)
  assert.equal(last.roomReplyStatus, 'failed')
  assert.deepEqual(last.blocks.map(block => block.kind), ['thinking', 'error'])
  assert.ok(last.blocks[0].endedAt)
})

test('stop and a late IPC return cannot close a newer stream in the same room', async context => {
  const fixture = createStreamFixture(context)
  const stopped = await fixture.send()
  stopped.emit(memberStatus('running'))
  stopped.emit({ type: 'progress', stage: 'Codex', detail: 'shell: check fixture' })
  await fixture.sender.stopCurrentStream()
  const stoppedMessage = fixture.messages.value[1]
  assert.equal(stoppedMessage.roomReplyStatus, 'stopped')
  const tool = stoppedMessage.blocks.find(block => block.kind === 'tool')
  assert.ok(tool.toolRun.endedAt)
  assert.deepEqual(tool.toolRun.progress.map(step => step.stage), ['Codex', 'chatUi.toolStageStopped'])

  const next = await fixture.send()
  next.emit(memberStatus('running'))
  const nextSessionId = fixture.activeStreamSessionIds.get('conversation')
  stopped.emit(roomReply('Late reply from the stopped run.'))
  stopped.emit(roomDone)
  stopped.resolve()
  await stopped.finished
  assert.equal(fixture.activeStreamSessionIds.get('conversation'), nextSessionId)
  assert.equal(fixture.messages.value[1].roomReplyStatus, 'stopped')
  assert.equal(fixture.messages.value[3].roomReplyStatus, 'running')

  next.emit(roomReply('New reply.'))
  next.emit(roomDone)
  next.resolve()
  await next.finished
  assert.equal(fixture.saves.at(-1).at(-1).content, 'New reply.')
  assert.equal(fixture.pendingTimers.size, 0)
})

test('corrections split the assistant bubble in stream order without ending or restarting the session', async t => {
  const fixture = createStreamFixture(t)
  const stream = await fixture.send()
  const session = fixture.activeStreamSessionIds.get('conversation')
  stream.emit({ type: 'tool_start', name: 'read_file', callId: 'file' })
  stream.emit({ type: 'tool_end', name: 'read_file', callId: 'file' })
  stream.emit({ type: 'token', content: 'First draft' })
  stream.emit({ type: 'steered', content: '请改成中文' })
  stream.emit({ type: 'steered', content: '只写一段' })
  assert.equal(fixture.activeStreamSessionIds.get('conversation'), session)
  assert.deepEqual(fixture.messages.value.slice(1).map(m => [m.role, m.content]), [
    ['assistant', 'First draft'], ['user', '请改成中文'], ['user', '只写一段'], ['assistant', '']
  ])
  stream.emit({ type: 'token', content: '修改后' })
  stream.emit({ type: 'done', message: { role: 'assistant', content: '修改后的答案' } })
  stream.resolve()
  await stream.finished
  const saved = fixture.saves.at(-1)
  assert.equal(saved[1].toolRuns[0].status, 'completed')
  assert.equal(saved.at(-1).toolRuns.length, 0)
  assert.equal(saved.at(-1).content, '修改后的答案')
  assert.equal(new Set(saved.map(m => m.id)).size, 5)
  assert.equal(fixture.activeStreamSessionIds.size, 0)
  stream.emit({ type: 'steered', content: 'late' })
  assert.equal(fixture.messages.value.length, 5)
})

test('background stream confirmations move only delivered corrections into history and keep stopped ones recoverable', async t => {
  t.after(clearSteeringQueue)
  const fixture = createStreamFixture(t, '')
  const stream = await fixture.send()
  const session = fixture.activeStreamSessionIds.get('conversation')
  const delivered = beginSteering('conversation', session, '中文')
  const waiting = beginSteering('conversation', session, '未送达')
  acknowledgeSteering(waiting, true)
  fixture.currentConversationId.value = 'another'
  stream.emit({ type: 'steered', content: '中文' })
  assert.equal(acknowledgeSteering(delivered, true), false)
  assert.deepEqual(steeringItems('conversation', session), [waiting])
  await fixture.sender.stopCurrentStream('conversation')
  assert.equal(waiting.status, 'failed')
  assert.deepEqual(steeringItems('another'), [])
  stream.resolve()
  await stream.finished
  const saved = fixture.saves.at(-1).filter(message => message.role === 'user')
  assert.equal(saved.filter(message => message.content === '中文').length, 1)
  assert.ok(!saved.some(message => message.content === '未送达'))
})

test('a group clarification leaves the waiting list only when the room posts its injection block', async t => {
  t.after(clearSteeringQueue)
  const fixture = createStreamFixture(t)
  const stream = await fixture.send()
  const session = fixture.activeStreamSessionIds.get('conversation')
  const entry = beginSteering('conversation', session, '补充背景')
  acknowledgeSteering(entry, true)
  assert.equal(steeringItems('conversation', session).length, 1)
  stream.emit({ type: 'group_user_injection', injection: { id: 'i', groupId: 'room', content: entry.content } })
  assert.deepEqual(steeringItems('conversation', session), [])
  assert.ok(fixture.messages.value.at(-1).blocks.some(block => block.kind === 'group_user_injection'))
  stream.resolve()
  await stream.finished
})

test('a later opt-in cannot change a submitted request and only an opted-in stream owns computer use', async context => {
  const fixture = createStreamFixture(context, '')
  const first = fixture.sendDraft('ordinary request')
  fixture.computerUseEnabled.value = true
  const ordinary = await first
  assert.equal(ordinary.options[12], false)
  assert.equal(fixture.activeComputerUseConversationId.value, null)
  ordinary.resolve()
  await ordinary.finished

  const active = await fixture.sendDraft('use the desktop')
  assert.equal(active.options[12], true)
  assert.equal(fixture.activeComputerUseConversationId.value, 'conversation')
  const session = fixture.activeStreamSessionIds.get('conversation')
  active.emit({ type: 'tool_start', name: 'computer_observe', callId: 'capture' })
  active.emit({ type: 'tool_end', name: 'computer_observe', callId: 'capture', detail: 'Main display 1600×900' })
  assert.equal(fixture.messages.value.at(-1).toolRuns[0].progress.at(-1).detail, 'Main display 1600×900')

  fixture.currentConversationId.value = 'other'
  fixture.messages.value = []
  const other = await fixture.sendDraft('ordinary conversation')
  assert.equal(other.options[12], false)
  await fixture.sender.stopCurrentStream(fixture.activeComputerUseConversationId.value)
  assert.deepEqual(fixture.computer.stopped, [session])
  assert.equal(fixture.computerUseEnabled.value, true, 'stopping preserves the saved default')
  assert.equal(fixture.activeComputerUseConversationId.value, null)
  assert.ok(fixture.activeStreamSessionIds.has('other'))
  active.resolve()
  other.resolve()
  await Promise.all([active.finished, other.finished])
})

test('lost access or cancellation during preflight preserves the draft and never starts a stream', async context => {
  const fixture = createStreamFixture(context, '')
  fixture.inputText.value = 'keep this draft'
  fixture.computerUseEnabled.value = true
  fixture.computer.verify = async () => false
  await fixture.sender.sendMessage()
  fixture.computer.verify = async () => true
  const attempt = fixture.sender.sendMessage()
  fixture.computerUseEnabled.value = false
  await attempt
  assert.equal(fixture.inputText.value, 'keep this draft')
  assert.equal(fixture.activeStreamSessionIds.size, 0)
  assert.equal(fixture.messages.value.length, 0)
  assert.equal(fixture.saves.length, 0)
})

test('stopping an opted-in turn keeps computer use available for the next turn', async context => {
  const chat = createStreamFixture(context, '')
  chat.computerUseEnabled.value = true
  const first = await chat.sendDraft('first')
  await chat.sender.stopCurrentStream()
  first.resolve()
  await first.finished
  assert.equal(chat.computerUseEnabled.value, true)
  const second = await chat.sendDraft('second')
  assert.equal(second.options[12], true)
  second.resolve()
  await second.finished
})

test('permission checks never submit edits or attachments added after send', async context => {
  const chat = createStreamFixture(context, '')
  chat.computerUseEnabled.value = true
  chat.inputText.value = 'original'
  const sending = chat.sender.sendMessage()
  chat.inputText.value = 'edited while waiting'
  await sending
  const again = chat.sender.sendMessage()
  chat.pendingFiles.value.push({ name: 'added-later.txt', fileType: 'txt' })
  await again
  assert.equal(chat.inputText.value, 'edited while waiting')
  assert.equal(chat.pendingFiles.value.length, 1)
  assert.equal(chat.activeStreamSessionIds.size, 0)
  assert.equal(chat.saves.length, 0)
})

test('denied retry or edit leaves history intact and a successful retry saves the replacement atomically', async context => {
  const chat = createStreamFixture(context, '')
  chat.messages.value = [
    { id: 'user', role: 'user', content: 'original' },
    { id: 'answer', role: 'assistant', content: 'previous answer' }
  ]
  chat.computerUseEnabled.value = true
  chat.computer.verify = async () => false
  await chat.sender.retryLastUserMessage()
  await chat.sender.sendMessage({ id: 'user', content: 'edited', text: 'edited' }, { replaceFrom: chat.messages.value[0] })
  assert.deepEqual(chat.messages.value.map(m => m.content), ['original', 'previous answer'])
  assert.equal(chat.saves.length, 0)
  chat.computer.verify = async () => true
  const retry = await chat.retry()
  assert.equal(chat.saves.length, 1)
  assert.deepEqual(chat.saves[0].map(m => m.content), ['original'])
  assert.equal(chat.messages.value.length, 2)
  retry.resolve()
  await retry.finished
})

test('failed persistence on retry restores history and releases computer use before dispatch', async context => {
  const chat = createStreamFixture(context, '')
  chat.messages.value = [
    { id: 'user', role: 'user', content: 'original' },
    { id: 'answer', role: 'assistant', content: 'previous answer' }
  ]
  chat.computerUseEnabled.value = true
  chat.computer.saveError = new Error('simulated save error')
  await chat.sender.retryLastUserMessage()
  assert.deepEqual(chat.messages.value.map(m => m.content), ['original', 'previous answer'])
  assert.equal(chat.activeComputerUseConversationId.value, null)
  assert.equal(chat.activeStreamSessionIds.size, 0)
  assert.equal(chat.saves.length, 0)
})

function childFrame (callId, taskId, seq, status, fields = {}) {
  return {
    type: 'subagent_update', callId, seq,
    task: { taskId, status, index: 0, description: 'Same title', elapsedMs: 1200, toolCount: 0,
      inputTokens: 1, outputTokens: 2, totalCost: 0, ...fields }
  }
}

test('workspace indexes live and restored subagents without mixing conversations or previous turns', () => {
  const run = (id, startedAt, status) => {
    const result = { id, name: 'spawn_subagents', status: 'running', startedAt }
    applySubagentUpdate(result, childFrame(id, 'same-task-id', 1, status).task, 1)
    if (status === 'completed') result.status = 'completed'
    return result
  }
  const restored = run('a', 1, 'running')
  const first = run('a', 2, 'completed')
  const second = run('b', 3, 'running')
  const side = run('b', 4, 'reviewing')
  const main = { id: 'main', sessionId: 'new-stream', messages: [
    { role: 'assistant', toolRuns: [restored] },
    { role: 'assistant', id: 'turn', blocks: [first, second].map(toolRun => ({ kind: 'tool', toolRun })), toolRuns: [second] }
  ] }
  const temporary = { id: 'side', label: 'Side 2', sessionId: 'other-stream',
    messages: [{ role: 'assistant', id: 'turn', toolRuns: [side] }] }
  const tasks = () => workspaceTasks(subagentRuns([main, temporary]))
  const items = tasks()
  assert.equal(new Set(items.map(item => item.key)).size, 4)
  assert.deepEqual(items.map(item => [item.task.status, item.sessionId]), [
    ['reviewing', 'other-stream'], ['running', 'new-stream'], ['completed', undefined], ['cancelled', undefined]
  ])
  assert.equal(items[0].sourceLabel, 'Side 2')
  assert.equal(restored.subagents[0].status, 'running', 'reading history cannot mutate a snapshot')
  assert.equal(taskSummary(items).total, 3)
  assert.equal(taskSummary(items).status, 'reviewing')
  assert.equal(taskSummary(items).count.completed, 1)
  temporary.messages.push({ role: 'user', content: 'next turn' })
  assert.equal(tasks()[0].sessionId, undefined)
  assert.equal(taskSummary(tasks()).total, 2)
  applySubagentUpdate(second, childFrame('b', 'same-task-id', 2, 'completed').task, 2)
  assert.equal(taskSummary(workspaceTasks(subagentRuns([main]))).count.completed, 2)
  assert.equal(taskSummary([]), undefined)
})

test('late parents restore task order and review takes precedence without making a handoff a failure', () => {
  const run = { name: 'spawn_subagents', status: 'running' }
  const update = (id, seq, status, index, parentTaskId) =>
    applySubagentUpdate(run, childFrame('a', id, seq, status, { index, parentTaskId }).task, seq)
  update('review', 3, 'reviewing', 1, 'parent')
  assert.deepEqual(orderedSubagents(run.subagents).map(task => task.taskId), ['review'])
  update('parent', 1, 'running', 0)
  update('later', 2, 'queued', 1)
  update('first', 4, 'handoff', 0, 'parent')
  update('review', 2, 'running', 1, 'parent')
  const ordered = orderedSubagents(run.subagents)
  assert.deepEqual(ordered.map(task => task.taskId), ['parent', 'first', 'review', 'later'])
  const summary = summarizeSubagents(ordered)
  assert.equal(summary.primary.taskId, 'review')
  assert.equal(summary.attention, 1)
  assert.equal(summary.active, 3)
  assert.equal(summary.count.failed, 0)
  update('parent', 5, 'handoff', 0)
  update('review', 6, 'running', 1, 'parent')
  assert.deepEqual(orderedSubagents(run.subagents).map(task => task.status), ['handoff', 'handoff', 'cancelled', 'queued'])
})

test('delegation cards stay in chat while child transcripts remain in the workspace', async context => {
  const fixture = createStreamFixture(context, '')
  const stream = await fixture.send()
  const message = fixture.messages.value[1]
  const segments = computed(() => buildRenderSegments(message.blocks))
  const children = computed(() => workspaceTasks(subagentRuns([{
    id: 'conversation', messages: fixture.messages.value, sessionId: fixture.activeStreamSessionIds.get('conversation')
  }])))
  assert.deepEqual(children.value, [])
  for (const callId of ['a', 'b']) stream.emit({ type: 'tool_start', name: 'spawn_subagents', callId })
  assert.equal(segments.value.length, 2)
  assert.ok(segments.value.every(segment => segment.type === 'single' && segment.block.kind === 'tool' &&
    segment.block.toolRun.name === 'spawn_subagents'))
  stream.emit(childFrame('b', 'child2', 3, 'queued'))
  stream.emit(childFrame('a', 'child1', 4, 'running', {
    tool: 'read_file', toolCount: 1, prompt: 'Inspect the plan', toolSummary: 'docs/plan.md'
  }))
  stream.emit(childFrame('a', 'child1', 5, 'running', {
    instruction: 'Amend the plan', toolCount: 1, prompt: 'Inspect the plan', tool: 'read_file', toolSummary: 'docs/plan.md'
  }))
  stream.emit(childFrame('a', 'child1', 5, 'reviewing'))
  stream.emit(childFrame('a', 'child1', 2, 'queued'))
  stream.emit(childFrame('missing', 'child3', 6, 'running'))
  assert.equal(segments.value.length, 2)
  assert.ok(segments.value.every(segment => segment.block.kind === 'tool'))
  assert.equal(taskSummary(children.value).active, 2)
  assert.ok(children.value.every(child => child.sessionId === fixture.activeStreamSessionIds.get('conversation')))
  const first = message.blocks[0].toolRun.subagents
  assert.equal(first.length, 1)
  assert.equal(first[0].prompt, 'Inspect the plan')
  assert.deepEqual(first[0].activity.map(item => item.text), ['read_file', 'Amend the plan'])
  assert.equal(first[0].activity[0].summary, 'docs/plan.md')
  assert.equal(first[0].status, 'running')
  // Snapshots written before prompt/toolSummary existed stay valid.
  const legacy = childFrame('a', 'legacy', 1, 'running').task
  assert.ok(isSubagentProgress(legacy))
  assert.ok(isSubagentProgress({ ...legacy, prompt: 'Inspect', toolSummary: 'docs/plan.md' }))
  assert.ok(!isSubagentProgress({ ...legacy, prompt: 42 }))
  stream.emit(childFrame('b', 'child2', 7, 'failed', { error: 'No file' }))
  stream.emit(childFrame('b', 'child2', 8, 'running'))
  stream.emit(childFrame('a', 'child1', 9, 'completed', { result: 'child result' }))
  stream.emit({ type: 'tool_end', name: 'spawn_subagents', callId: 'a' })
  stream.emit({ type: 'tool_end', name: 'spawn_subagents', callId: 'b' })
  stream.emit({ type: 'done', message: { role: 'assistant', content: 'Final synthesis' } })
  stream.resolve()
  await stream.finished
  const saved = fixture.saves.at(-1)[1]
  assert.equal(saved.blocks[0].toolRun.subagents[0].result, 'child result')
  assert.equal(saved.blocks[1].toolRun.subagents[0].error, 'No file')
  assert.equal(saved.blocks[1].toolRun.subagents[0].status, 'failed')
  assert.equal(JSON.stringify(saved).split('child result').length, 2)
  assert.equal(saved.content, 'Final synthesis')
  assert.equal(taskSummary(children.value).active, 0)
  assert.equal(taskSummary(children.value).count.failed, 1)
  assert.deepEqual(segments.value.map(segment => segment.block.kind), ['tool', 'tool', 'content'])
  assert.equal(segments.value[2].block.content, 'Final synthesis')
})

test('stopping a branch settles only its active descendants, stopping the conversation settles the rest', async context => {
  const fixture = createStreamFixture(context, '')
  const stream = await fixture.send()
  stream.emit({ type: 'tool_start', name: 'spawn_subagents', callId: 'batch' })
  const tasks = () => fixture.messages.value[1].blocks[0].toolRun.subagents.map(task => task.status)
  stream.emit(childFrame('batch', 'branch', 1, 'running'))
  stream.emit(childFrame('batch', 'nested', 2, 'reviewing', { parentTaskId: 'branch' }))
  stream.emit(childFrame('batch', 'first', 3, 'completed', { result: 'keep' }))
  stream.emit(childFrame('batch', 'other', 4, 'running'))
  stream.emit(childFrame('batch', 'branch', 5, 'cancelled'))
  assert.deepEqual(tasks(), ['cancelled', 'cancelled', 'completed', 'running'])
  stream.emit({ type: 'stopped' })
  stream.resolve()
  await stream.finished
  assert.deepEqual(tasks(), ['cancelled', 'cancelled', 'completed', 'cancelled'])
  assert.equal(fixture.saves.at(-1)[1].blocks[0].toolRun.subagents[2].result, 'keep')
  const outgoing = buildOutgoingChatMessages([...fixture.saves.at(-1), { role: 'user', content: '继续' }])
  const summary = outgoing.find(entry => entry.role === 'system').content
  assert.match(summary, /已完成.*Same title/)
  assert.match(summary, /已停止.*Same title/)
  assert.ok(!summary.includes('keep'), 'child output must not become a system instruction')
})

test('the team picker applies to one new direct draft, never to replayed history, prepared messages or rooms', async t => {
  const direct = createStreamFixture(t, null)
  const turn = { mode: 'team', maxParallel: 2, executors: [{ kind: 'codex', model: 'example' }], proposals: true }
  const selection = ref(turn)
  direct.options.nextTeamTurn = selection
  const first = await direct.sendDraft('Check one thing')
  assert.deepEqual(first.options[20], turn)
  assert.equal(selection.value, undefined)
  assert.equal(first.options[17], 'Check one thing')
  assert.doesNotMatch(JSON.stringify(first.outgoing), /executors/)
  first.resolve()
  await first.finished
  const second = await direct.sendDraft('Another message')
  assert.equal(second.options[20], undefined)
  second.resolve()
  await second.finished
  selection.value = turn
  const prepared = await direct.send()
  assert.equal(prepared.options[20], undefined)
  prepared.resolve()
  await prepared.finished
  const room = createStreamFixture(t, 'room')
  room.options.nextTeamTurn = selection
  const grouped = await room.sendDraft('@Member room')
  assert.equal(grouped.options[20], undefined)
  grouped.resolve()
  await grouped.finished
})


test('a readable partial report remains partial in the sidebar without failing the message', async t => {
  const fixture = createStreamFixture(t, null)
  const run = await fixture.sendDraft('Review the team')
  run.emit({ type: 'done', teamPartial: true, message: { role: 'assistant', content: 'One check could not be verified.' } })
  run.resolve()
  await run.finished
  assert.equal(fixture.messages.value.at(-1).content, 'One check could not be verified.')
  assert.equal(fixture.options.conversationResults.get(fixture.currentConversationId.value)?.outcome, 'partial')
})
