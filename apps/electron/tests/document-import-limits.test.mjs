import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { ref } from 'vue'
import { createChatMessageSender } from '../src/renderer/components/chat/panel/message-sender.ts'
import { workspaceStore } from '../src/renderer/components/workspace/workspace-store.ts'
import ExcelJS from 'exceljs'
import JSZip from 'jszip'
import { buildUploadedFilesPrompt, readUploadedAttachment } from '../src/renderer/components/chat/panel/attachment-utils.ts'
import { createChatAttachmentState } from '../src/renderer/components/chat/panel/attachment-state.ts'
import { readUploadedAttachmentFromBuffer, readUploadedAttachmentFromPath } from '../electron/main-process/media/attachments.ts'
import { ChatAttachmentStaging } from '../electron/main-process/media/chat-attachment-staging.ts'
import {
  INLINE_CHAT_FILE_BYTES, INLINE_CHAT_TEXT_CHARS, MAX_STAGED_CHAT_BYTES,
  CHAT_ATTACHMENT_CHUNK_BYTES, stageChatAttachment
} from '../src/shared/chat-attachments.ts'

test('office attachments keep inline extraction for smaller files and reference large files without parsing them', { timeout: 30_000 }, async context => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'worldbase-large-xlsx-'))
  context.after(() => fs.rmSync(root, { recursive: true, force: true }))

  const workbook = new ExcelJS.Workbook()
  const sheet = workbook.addWorksheet('Data')
  sheet.addRow(['name', 'value'])
  sheet.addRow(['large workbook', 'ok'])
  const base = await workbook.xlsx.writeBuffer()
  const zip = await JSZip.loadAsync(base)
  zip.file('xl/media/large.bin', randomBytes(11 * 1024 * 1024), {
    binary: true,
    compression: 'STORE'
  })
  const largeXlsx = await zip.generateAsync({ type: 'nodebuffer', compression: 'STORE' })
  const filePath = path.join(root, 'large.xlsx')
  fs.writeFileSync(filePath, largeXlsx)
  assert.ok(fs.statSync(filePath).size > 10 * 1024 * 1024)

  const uploaded = await readUploadedAttachmentFromPath(filePath)
  assert.equal(uploaded.fileType, 'xlsx')
  assert.match(uploaded.content, /large workbook/)
  assert.equal(uploaded.mode, 'excerpt')
  const pasted = await readUploadedAttachmentFromBuffer(largeXlsx, { fileName: 'large.xlsx' })
  assert.equal(pasted.mode, 'excerpt')
  assert.match(pasted.content, /large workbook/)

  const tooLarge = path.join(root, 'too-large.xlsx')
  fs.writeFileSync(tooLarge, '')
  const size = 3 * 1024 ** 3 + 13
  fs.truncateSync(tooLarge, size)
  const reference = await readUploadedAttachmentFromPath(tooLarge)
  assert.deepEqual(reference, {
    mode: 'reference', filePath: tooLarge, fileName: 'too-large.xlsx', size, fileType: 'xlsx', content: ''
  })
})

test('desktop attachments read large Office files from their local path before IPC bytes', async () => {
  const calls = []
  const previousWindow = globalThis.window
  globalThis.window = {
    electronAPI: {
      async readUploadedAttachmentFile (filePath) {
        calls.push(['path', filePath])
        return { filePath, fileName: 'large.xlsx', size: 11 * 1024 * 1024, fileType: 'xlsx', content: 'ok' }
      },
      async readUploadedAttachmentBuffer () {
        calls.push(['buffer'])
        throw new Error('Buffer path should not be used when a local file path exists')
      }
    }
  }
  try {
    const file = {
      name: 'large.xlsx',
      type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
      size: 11 * 1024 * 1024,
      path: '/tmp/large.xlsx',
      async arrayBuffer () {
        calls.push(['arrayBuffer'])
        return new ArrayBuffer(0)
      }
    }
    const result = await readUploadedAttachment(file)
    assert.equal(result.fileType, 'xlsx')
    assert.deepEqual(calls, [['path', '/tmp/large.xlsx']])
  } finally {
    globalThis.window = previousWindow
  }
})

function mockWindow (context, electronAPI) {
  const previous = globalThis.window
  globalThis.window = { electronAPI }
  context.after(() => { globalThis.window = previous })
}

test('modern Electron resolves picker/drop/paste paths without a File.path property or copying data', async context => {
  const calls = []
  mockWindow(context, {
    getPathForFile: file => '/work/' + file.name,
    readUploadedAttachmentFile: async filePath => {
      calls.push(filePath)
      return { filePath, fileName: path.basename(filePath), fileType: 'xlsx', size: 1_000_000_000, mode: 'reference', content: '' }
    },
    readUploadedAttachmentBuffer: () => assert.fail('large files should stay on disk')
  })
  const state = {
    t: key => key, pendingFiles: { value: [] }, pendingImages: { value: [] },
    inputText: { value: '' }, uploadFeedback: { value: '' }, isUploadingFiles: { value: false }
  }
  const flow = createChatAttachmentState(state)
  await flow.addAttachments(['picked.xlsx', 'dropped.txt', 'pasted.png'].map(name => ({
    name, size: 1_000_000_000, type: name.endsWith('.png') ? 'image/png' : '',
    arrayBuffer: () => assert.fail('should not materialize a file')
  })))
  assert.deepEqual(calls, ['/work/picked.xlsx', '/work/dropped.txt', '/work/pasted.png'])
  assert.equal(state.pendingImages.value.length, 0)
  assert.equal(state.pendingFiles.value.length, 3)
  assert.equal(state.uploadFeedback.value, '')
  const prompt = buildUploadedFilesPrompt(state.pendingFiles.value)
  assert.match(prompt, /本地引用/)
  assert.match(prompt, /未读取正文/)
  assert.ok(calls.every(file => prompt.includes(file)))
  assert.ok(prompt.length < 1000)
})

test('text clipping is explicit and the combined prompt has one bounded text budget', async () => {
  const raw = 'a'.repeat(INLINE_CHAT_TEXT_CHARS - 1) + '📝' + 'excluded'
  const result = await readUploadedAttachmentFromBuffer(Buffer.from(raw), { fileName: 'notes.txt' })
  assert.equal(result.mode, 'excerpt')
  assert.equal(result.content.length, INLINE_CHAT_TEXT_CHARS - 1)
  const files = [
    { ...result, name: 'notes.txt', filePath: '/files/notes.txt', promptContent: result.content },
    { name: 'second.txt', fileType: 'txt', filePath: '', promptContent: 'z'.repeat(500) }
  ]
  const prompt = buildUploadedFilesPrompt(files)
  assert.match(prompt, /节选/)
  assert.match(prompt, /部分提取/)
  assert.match(prompt, /没有可用的本地路径/)
  assert.ok(!prompt.includes('excluded') && !prompt.includes('zz'))
  assert.match(buildUploadedFilesPrompt([{ name: 'ok', fileType: 'txt', promptContent: 'hello' }]), /文件内容如下：\nhello/)
})

test('pathless large attachments are staged sequentially in small chunks and removed with their window', async context => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wb-clipboard-'))
  context.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  const staging = new ChatAttachmentStaging(dir)
  const size = INLINE_CHAT_FILE_BYTES + 99
  let inFlight = 0
  const calls = []
  const send = async request => {
    assert.equal(inFlight++, 0)
    if (request.action === 'chunk') {
      assert.ok(request.bytes.length <= CHAT_ATTACHMENT_CHUNK_BYTES)
      calls.push(request.bytes.length)
    }
    try { return await staging.receive(7, request) } finally { inFlight-- }
  }
  mockWindow(context, {
    getPathForFile: () => '',
    stageChatAttachment: file => stageChatAttachment(file, send),
    readUploadedAttachmentBuffer: () => assert.fail('must not pass a large buffer through IPC')
  })
  const file = {
    name: 'clipboard.txt', size, type: 'text/plain',
    arrayBuffer: () => assert.fail('entire file read'),
    slice (start, end) {
      const length = Math.min(size, end) - start
      return { arrayBuffer: async () => new Uint8Array(length).fill(start / CHAT_ATTACHMENT_CHUNK_BYTES).buffer }
    }
  }
  const result = await readUploadedAttachment(file)
  assert.equal(result.mode, 'reference')
  assert.equal(result.fileName, file.name)
  assert.ok(result.filePath.startsWith(dir + path.sep))
  assert.notEqual(path.basename(result.filePath), file.name)
  assert.equal(result.content, '')
  assert.equal(fs.statSync(result.filePath).size, size)
  assert.equal(calls.at(-1), 99)
  const tail = Buffer.alloc(1)
  const fd = fs.openSync(result.filePath, 'r')
  fs.readSync(fd, tail, 0, 1, size - 1)
  fs.closeSync(fd)
  assert.equal(tail[0], calls.length - 1)
  await assert.rejects(staging.receive(9, { action: 'cancel', id: result.temporaryId }))
  assert.ok(fs.existsSync(result.filePath))
  await staging.releaseOwner(7)
  assert.equal(fs.existsSync(result.filePath), false)
})

test('staging rejects arbitrary paths and oversized or incomplete transfers, including interrupted reads', async context => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wb-stage-'))
  context.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  const staging = new ChatAttachmentStaging(dir)
  const begin = { action: 'begin', name: 'test.csv', size: INLINE_CHAT_FILE_BYTES + 3 }
  const send = request => staging.receive(17, request)
  await assert.rejects(send({ ...begin, name: '../outside' }))
  await assert.rejects(send({ ...begin, size: MAX_STAGED_CHAT_BYTES + 1 }))
  const first = await send(begin)
  const second = await send(begin)
  await assert.rejects(send(begin))
  await assert.rejects(send({ action: 'finish', id: first.id }))
  await assert.rejects(send({ action: 'chunk', id: second.id, bytes: new Uint8Array(CHAT_ATTACHMENT_CHUNK_BYTES + 1) }))
  const failed = { ...begin, slice () { throw new Error('interrupted') } }
  await assert.rejects(stageChatAttachment(failed, send), /interrupted/)
  assert.deepEqual(fs.readdirSync(path.join(dir, 'temporary-chat-attachments')), [])
  mockWindow(context, { getPathForFile: () => '', readUploadedAttachmentBuffer: () => assert.fail('no fallback buffer') })
  await assert.rejects(readUploadedAttachment(failed, '', 'select from disk'), /select from disk/)
})

test('adding and sending a large local file never reopens its bytes, even when conversation history is built', async context => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'wb-send-'))
  context.after(() => fs.rmSync(root, { recursive: true, force: true }))
  const filePath = path.join(root, 'agenda.txt')
  const size = 3 * 1024 ** 3
  fs.writeFileSync(filePath, 'private file body')
  fs.truncateSync(filePath, size)
  let byteReads = 0
  for (const key of ['open', 'readFile']) {
    const original = fs.promises[key]
    context.mock.method(fs.promises, key, async (name, ...args) => {
      if (name === filePath) {
        byteReads++
        throw Error('the attachment should only need stat')
      }
      return original(name, ...args)
    })
  }
  const outgoing = [], snapshots = [], reads = []
  mockWindow(context, {
    getPathForFile: () => filePath,
    readUploadedAttachmentFile: async name => { reads.push(name); return readUploadedAttachmentFromPath(name) },
    readUploadedAttachmentBuffer: () => assert.fail('large file copied into IPC'),
    onStreamEvent: () => () => {},
    chatStream: async messages => { outgoing.push(messages); return { ok: true } }
  })
  const { state, sender } = attachmentChat({ saveConversation: async (_, data) => { snapshots.push(JSON.stringify(data)) } })
  await createChatAttachmentState(state).addAttachments([{ name: 'agenda.txt', type: 'text/plain', size }])
  assert.equal(state.pendingFiles.value[0].mode, 'reference')
  await sender.sendMessage()
  state.inputText.value = '接着处理'
  await sender.sendMessage()
  assert.equal(outgoing.length, 2)
  for (const payload of [...outgoing, ...snapshots]) {
    const text = typeof payload === 'string' ? payload : JSON.stringify(payload)
    assert.ok(text.includes(filePath))
    assert.match(text, /本地引用/)
    assert.ok(!text.includes('private file body'))
    assert.ok(text.length < 4096)
  }
  assert.ok(snapshots.length > 0)
  assert.deepEqual(reads, [filePath])
  assert.equal(byteReads, 0)
})

function attachmentChat (options = {}) {
  const state = {
    t: key => key, pendingFiles: ref([]), pendingImages: ref([]),
    inputText: ref('检查附件'), uploadFeedback: ref(''), isUploadingFiles: ref(false),
    messages: ref([]), isLoading: ref(false), isDeletingConversation: () => false,
    currentConversationId: ref('test-reference'), targetProjectId: ref(null),
    currentAuthMode: ref('strict'), reasoningStrength: ref('medium'), conversationTemperature: ref(null),
    persistentReasoning: ref(false),
    filePreview: ref({ active: false }), selectedAgentId: ref(''), selectedGroupId: ref(''),
    selectedChannelBindingId: ref(''), activeProviderId: ref(''), selectedModel: ref(''),
    shouldUseConversationProviderOverride: ref(false), currentModelLabel: ref('mock'), computerUseEnabled: ref(false),
    activeComputerUseConversationId: ref(null), verifyComputerUse: async () => true,
    getActivePageContext: () => null, getActiveTerminalContext: () => null, getActiveCodeContext: () => null,
    streamingConversationIds: new Set(), activeStreamSessionIds: new Map(), activeCleanups: new Map(),
    activeGroupSessionIds: new Set(), backgroundStreamMessages: new Map(), conversationResults: new Map(),
    codingStatusByConversation: new Map(), codingDiffByConversation: new Map(),
    resolveAssistantSpeaker: () => ({}), saveConversation: async () => {},
    resetTransientStreamState: () => {}, clearPendingRequests: () => {}, ...options
  }
  return { state, sender: createChatMessageSender(state) }
}

test('direct chat sends only dropped documents and the submitted tab snapshot as separate paths', async context => {
  const workbook = 'C:\\Users\\123\\Desktop\\工作簿1.xlsx'
  const report = '\\\\?\\D:\\Quarterly reports\\Q1.docx'
  const files = [workbook, report, '/files/data.csv', '/files/script.ts', '/files/photo.png', 'relative.pdf']
  const calls = []
  const previousTabs = workspaceStore.tabs.value
  context.after(() => { workspaceStore.tabs.value = previousTabs })
  workspaceStore.tabs.value = ['c:/Users/123/Desktop/工作簿1.xlsx', '/files/notes.pdf', '/files/another.js']
    .map((filePath, id) => ({ kind: 'document', id: String(id), state: { filePath } }))
  mockWindow(context, {
    getPathForFile: file => file.nativePath,
    readUploadedAttachmentFile: async filePath => ({
      filePath, fileName: path.win32.basename(filePath), fileType: path.extname(filePath).slice(1),
      size: 1024, mode: filePath === report ? 'excerpt' : filePath.endsWith('.csv') ? 'reference' : undefined,
      content: '{"localPath":"/files/unselected.xlsx"}'
    }),
    listDocuments: async () => { workspaceStore.tabs.value = []; return [] },
    onStreamEvent: () => () => {},
    chatStream: async (...args) => { calls.push(args); return { ok: true } }
  })
  const team = { mode: 'team', maxParallel: 2, executors: [] }
  const { state, sender } = attachmentChat({ nextTeamTurn: ref(team) })
  await createChatAttachmentState(state).addAttachments(files.map(filePath => ({
    name: path.win32.basename(filePath), type: '', nativePath: filePath, size: filePath.endsWith('.png') ? 30 * 1024 * 1024 : 1024
  })))
  const [first] = state.pendingFiles.value
  state.pendingFiles.value.push({ ...first, filePath: '' }, { ...first, filePath: '/tmp/staged.xlsx', temporaryId: 'staged' })
  await sender.sendMessage()
  assert.equal(calls[0][19], '检查附件')
  assert.deepEqual(calls[0][22], team)
  assert.deepEqual(calls[0][23], [workbook, report, '/files/data.csv', '/files/notes.pdf'])
  assert.equal(calls[0][13], undefined)

  state.pendingFiles.value = [first]
  await sender.retryLastUserMessage()
  assert.equal(calls[1][19], '')
  assert.equal(calls[1].length, 20)
  state.inputText.value = '按年度汇总到工作簿'
  await sender.sendMessage()
  assert.deepEqual(calls[2].slice(19), ['按年度汇总到工作簿', undefined, undefined, undefined, [workbook]])
  state.inputText.value = '接着处理'
  await sender.sendMessage()
  assert.equal(calls[3].length, 20)
})

test('side chats, groups and channel turns do not receive document paths', async context => {
  const calls = []
  mockWindow(context, {
    onStreamEvent: () => () => {},
    chatStream: async (...args) => { calls.push(args); return { ok: true } }
  })
  for (const options of [{ mainThread: ref([]) }, { selectedGroupId: ref('group') }, { selectedChannelBindingId: ref('channel') }]) {
    const { state, sender } = attachmentChat(options)
    state.pendingFiles.value.push({ name: 'book.xlsx', filePath: '/docs/book.xlsx', fileType: 'xlsx', promptContent: 'data' })
    await sender.sendMessage()
  }
  assert.deepEqual(calls.map(args => args.length), [21, 20, 20])
})
