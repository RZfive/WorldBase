import assert from 'node:assert/strict'
import test from 'node:test'
import { reactive } from 'vue'
import { flush, loadSetupComponent, rendererFixture } from './helpers/renderer-fixture.mjs'
import { cleanupSharedChatPanelResources } from '../src/renderer/components/chat/panel/shared-state.ts'
import { INLINE_CHAT_TEXT_CHARS } from '../src/shared/chat-attachments.ts'

const load = name => loadSetupComponent(new URL(`../src/renderer/components/${name}.vue`, import.meta.url))
const QuickAsk = await load('chat/layout/QuickAskPopover')
const DocumentWriting = await load('workspace/tabs/DocumentWriting')
const SubagentThread = await load('workspace/tabs/SubagentThread')

test('quick questions retain answer depth, isolate the editor menu and refocus after generation', async t => {
  const fixture = rendererFixture(t)
  const asks = []
  let closes = 0, focuses = 0
  const { state, props } = fixture.mount(QuickAsk, {
    state: { turns: [] }, onAsk: item => asks.push(item), onClose: () => closes++
  })
  state.inputRef = {
    focus: () => focuses++, getAttachments: () => ({ files: [], images: [] }),
    get canSubmit () { return !!state.question.trim() }, clearAttachments () {}
  }
  await flush()
  state.submit('detailed')
  assert.equal(state.lastMode, 'detailed')
  assert.equal(asks.length, 0)
  state.question = '  [[project:test]]  why?  '
  state.submit(state.lastMode)
  assert.deepEqual(asks, [{ mode: 'detailed', question: '[[project:test]]  why?' }])
  const before = focuses
  props.state = { turns: [{ ...asks[0], status: 'generating' }] }
  await flush()
  state.submit('quick')
  assert.equal(focuses, before)
  assert.equal(state.lastMode, 'detailed')
  fixture.window.dispatchEvent({ type: 'wheel', target: { closest: selector => selector.includes('.chat-input-context-menu') } })
  fixture.document.dispatchEvent({ type: 'mousedown', target: { closest: selector => selector.includes('.attachment-lightbox') } })
  fixture.document.querySelector = selector => selector === '.attachment-lightbox'
  fixture.document.dispatchEvent({ type: 'keydown', key: 'Escape' })
  fixture.document.dispatchEvent({ type: 'keydown', key: 'Escape', isComposing: true })
  fixture.document.dispatchEvent({ type: 'keydown', key: 'Escape', defaultPrevented: true })
  assert.equal(closes, 0)
  props.state = { turns: [{ ...asks[0], status: 'done' }] }
  await flush()
  assert.equal(focuses, before + 1)
  assert.equal(state.question, '')
  fixture.document.dispatchEvent({ type: 'mousedown', target: {} })
  assert.equal(closes, 1)
})

test('quick questions send extracted text and images only once, retain failed drafts and isolate annotations', async t => {
  const Panel = await load('chat/panel/ChatPanelContainer')
  const Input = await load('chat/layout/ChatInput')
  t.after(cleanupSharedChatPanelResources)
  const fixture = rendererFixture(t)
  const requests = []
  fixture.window.electronAPI = {
    listAgents: async () => [], listChannelBindings: async () => [], listAgentGroups: async () => [],
    listConversations: async () => [], setOnlineGroupViewed: () => {}, listLongTermGoals: async () => [],
    quickAsk: async request => requests.push(request) === 1
      ? { ok: false, error: 'Provider echoed private content' } : { ok: true, answer: 'Done' }
  }
  const panel = fixture.mount(Panel, { visible: true }).state
  await flush()
  panel.messages = [{ role: 'assistant', id: 'answer', content: 'Selection' }]
  const anchor = { messageId: 'answer', messageIndex: 0, text: 'Selection' }
  panel.handleOpenQuickAsk(anchor)
  const draftId = panel.quickAskState.draftId
  let request
  const popup = fixture.mount(QuickAsk, {
    state: panel.quickAskState, onAsk: item => { request = panel.handleQuickAskFlight(item) }
  })
  const input = fixture.mount(Input, { embedded: true, attachments: true, attachmentPolicy: 'quick', modelValue: '' }).state
  popup.state.inputRef = {
    focus () {}, get canSubmit () { return input.canSubmit },
    getAttachments: input.getAttachments, clearAttachments: input.clearAttachments
  }
  const png = 'data:image/png;base64,AA=='
  input.attachmentsView.pendingImages.push({ base64: png, mimeType: 'image/png' })
  input.attachmentsView.pendingFiles.push({
    id: 'local', name: 'notes.txt', filePath: '/private/path', promptContent: 'private content', mode: 'excerpt'
  })
  input.attachmentsView.isUploadingFiles = true
  popup.state.submit('quick')
  assert.equal(requests.length, 0)
  input.attachmentsView.isUploadingFiles = false
  input.attachmentsView.pendingFiles.unshift({
    id: 'first', name: 'first.txt', promptContent: 'x'.repeat(INLINE_CHAT_TEXT_CHARS)
  })
  assert.equal(popup.state.incompleteFile.name, 'notes.txt')
  popup.state.submit('quick')
  assert.equal(requests.length, 0)
  input.removeAttachmentFile('first')
  assert.equal(popup.state.incompleteFile, undefined)
  assert.equal(popup.state.hasExcerpt, true)
  for (let attempt = 1; attempt <= 2; attempt++) {
    popup.state.submit('detailed')
    popup.props.state = panel.quickAskState
    await request
    popup.props.state = panel.quickAskState
    await flush()
    assert.equal(requests.length, attempt)
    assert.deepEqual(requests.at(-1).images, [png])
    assert.match(requests.at(-1).selection, /Selection.*private content/s)
    assert.doesNotMatch(requests.at(-1).selection, /private\/path/)
    assert.ok(requests.at(-1).question)
    assert.equal(panel.quickAskState.draftId, draftId)
    assert.doesNotMatch(JSON.stringify(panel.messages[0].annotations), /private content|data:image|notes.txt/)
    assert.equal(input.attachmentsView.pendingImages.length, 2 - attempt)
    assert.equal(input.attachmentsView.pendingFiles.length, 2 - attempt)
  }
  assert.equal(panel.messages[0].annotations[0].turns.at(-1).answer, 'Done')
  panel.handleOpenQuickAsk(anchor)
  assert.notEqual(panel.quickAskState.draftId, draftId)
})

test('document writing keeps the custom instruction separate from selected text until explicit acceptance', async t => {
  const fixture = rendererFixture(t)
  const requests = [], applied = []
  fixture.window.electronAPI = {
    async rewriteDocumentText (payload) { requests.push(payload); return { ok: true, text: '改写结果' } }
  }
  const { state } = fixture.mount(DocumentWriting, { fileType: 'pdf' })
  state.target = { text: '原文', apply: text => applied.push(text) }
  state.instruction = '  更简短  '
  await state.run('custom')
  assert.deepEqual(requests, [{ action: 'custom', selection: '原文', instruction: '更简短' }])
  assert.deepEqual(applied, [])
  state.hotkey({ key: 'Escape', defaultPrevented: true })
  await state.accept()
  assert.deepEqual(applied, ['改写结果'])
  assert.equal(state.instruction, '')
})

test('subagent instructions retain the draft on rejection and clear it only after acceptance', async t => {
  const fixture = rendererFixture(t)
  const calls = []
  fixture.window.electronAPI = { async controlSubagent (...args) { return calls.push(args) > 1 } }
  const thread = reactive({ draft: '  继续\n  第二行 ', editing: 'steer', pending: undefined, busy: false, stopping: false, error: '' })
  const { state } = fixture.mount(SubagentThread, {
    state: thread, task: { taskId: 'task', status: 'running', seq: 1, activity: [] }, identity: {}, sessionId: 'session', now: 0
  })
  state.sendInstruction()
  state.sendInstruction()
  await flush()
  assert.equal(calls.length, 1)
  assert.equal(thread.draft, '  继续\n  第二行 ')
  assert.equal(thread.pending, undefined)
  state.sendInstruction()
  await flush()
  assert.deepEqual(calls[1], ['session', 'task', { type: 'steer', text: '继续\n  第二行' }])
  assert.equal(thread.draft, '')
  assert.equal(thread.editing, undefined)
  assert.equal(thread.pending.text, '继续\n  第二行')
})
