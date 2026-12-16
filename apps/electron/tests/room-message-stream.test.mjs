import assert from 'node:assert/strict'
import test from 'node:test'
import { computed, reactive, ref } from 'vue'
import { createChatMessageSender } from '../src/renderer/components/chat/panel/message-sender.ts'
import { addSelectionQuote } from '../src/renderer/components/chat/panel/selection-quote-state.ts'
import { addWebQuote } from '../src/renderer/components/chat/panel/web-quote-state.ts'
import { buildRenderSegments } from '../src/renderer/components/chat/message-segments.ts'
import {
  formatRoomHandoffMessage,
  isVerbatimRoomForward,
  stripRedundantHandoffInstructions
} from '../src/shared/group-mentions.ts'
import { findMentionChipRanges } from '../src/renderer/components/chat/markdown.ts'

function createStreamFixture (context, groupId = 'room') {
  const messages = ref([])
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
      chatStream (_messages, sessionId, ...options) {
        const result = Promise.withResolvers()
        const emit = events.get(sessionId)
        streams.push({ emit, options, resolve: roomReplies => result.resolve({ ok: true, roomReplies }), reject: result.reject })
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
  const sender = createChatMessageSender({
    t: key => key,
    getActivePageContext: () => null,
    getActiveTerminalContext: () => null,
    getActiveCodeContext: () => null,
    messages,
    currentConversationId: ref('conversation'),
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
    isLoading: computed(() => streamingConversationIds.has('conversation')),
    isUploadingFiles: ref(false),
    computerUseEnabled: ref(false),
    streamingConversationIds,
    activeStreamSessionIds,
    activeCleanups,
    activeGroupSessionIds: new Set(),
    backgroundStreamMessages: new Map(),
    unreadConversationIds: new Set(),
    codingStatusByConversation: new Map(),
    codingDiffByConversation: new Map(),
    resolveAssistantSpeaker: () => ({ speakerName: 'Member', speakerIcon: '🎨' }),
    async saveConversation (_conversationId, snapshot) { saves.push(JSON.parse(JSON.stringify(snapshot))) },
    resetTransientStreamState: () => {},
    clearPendingAskUserRequests: () => {}
  })
  return {
    messages,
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
