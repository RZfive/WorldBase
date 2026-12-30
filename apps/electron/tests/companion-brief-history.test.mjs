import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { build } from 'esbuild'
import { ChatHistoryStore } from '../src/main/settings/chat-history.ts'
import { ChatHistoryStorage } from '../src/main/settings/chat-history-storage.ts'
import { briefExcerpt } from '../src/shared/companion-brief.ts'

const owner = 'wb-companion-me'
const request = { companionId: owner, handoffs: [] }
const user = (content, fields) => ({ role: 'user', content, ...fields })
const assistant = (content, fields) => ({ role: 'assistant', content, ...fields })
const turn = name => [user('question ' + name), assistant('answer ' + name)]
function chat (id, messages = turn(id), fields) {
  const now = new Date().toISOString()
  return { id, title: id, createdAt: now, updatedAt: now, messages, ...fields }
}
function fixture (t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wb-brief-'))
  t.after(() => fs.rmSync(dir, { force: true, recursive: true }))
  const store = new ChatHistoryStorage(dir)
  store.save(chat(owner, []))
  return { store, dir }
}

test('history worker returns completed public turns without sending full conversations, prompts, attachments or tools', async t => {
  const { dir } = fixture(t)
  const output = path.join(dir, 'worker.cjs')
  const entry = fileURLToPath(new URL('../src/main/settings/chat-history-worker.ts', import.meta.url))
  await build({ entryPoints: [entry], bundle: true, platform: 'node', format: 'cjs', outfile: output, logLevel: 'silent' })
  const history = new ChatHistoryStore(dir, pathToFileURL(output))
  try {
    await history.save(chat(owner, [...turn('old'), ...turn(1), ...turn(2), ...turn(3), user('pending')]))
    await history.save(chat('ordinary', [
      ...turn('old'),
      user('secret-prompt', { blocks: [
        { kind: 'content', content: 'Please review' }, { kind: 'attachment', previewText: 'secret-file' }
      ] }),
      assistant([{ type: 'text', text: 'Answer' }, { type: 'image_url', image_url: { url: 'secret-image' } }], {
        thinking: 'secret-reasoning', annotations: [{ text: 'secret-note' }],
        blocks: [
          { kind: 'content', content: 'secret-intermediate' },
          { kind: 'auth_request', status: 'approved', detail: 'secret-auth' },
          { kind: 'tool', toolRun: { status: 'completed', progress: [{ stage: 'secret-tool' }] } }
        ]
      }),
      user('start ' + 'a'.repeat(300) + ' end'),
      assistant('start ' + 'b'.repeat(700) + ' end token=secret-value 密码：secret-password'),
      user('secret', { blocks: [{ kind: 'attachment', previewText: 'secret' }] }), assistant('secret'),
      user('【用户附件：secret】'), assistant('secret'),
      user('【文档选区：secret】'), assistant('secret'),
      user('【文档全文：secret】'), assistant('secret'),
      user('secret'), assistant('secret', { blocks: [{ kind: 'error', message: 'secret' }] }),
      user('secret'), assistant('secret', { webReplyStatus: 'stopped' }),
      user('secret'), assistant('secret', { blocks: [{ kind: 'auth_request', status: 'pending' }] }),
      user('secret'), assistant('secret', { toolRuns: [{ status: 'running' }] }),
      user('secret'), assistant('(无响应)'),
      user('secret'), assistant('')
    ], { title: 'Test apiKey=secret-title' }))
    const brief = await history.readCompanionBrief(request, [])
    assert.equal(brief.incomplete, false)
    assert.deepEqual(brief.conversations.map(row => row.id), [owner, 'ordinary'])
    assert.deepEqual(brief.conversations[0].turns.map(turn => turn.user), ['question 1', 'question 2', 'question 3'])
    const [first, last] = brief.conversations[1].turns
    assert.deepEqual(first, { user: 'Please review', assistant: 'Answer' })
    assert.match(last.user, /^start .*….* end$/)
    assert.match(last.assistant, /^start .*….* end token=\[redacted\]/)
    assert.ok(last.user.length <= 180 && last.assistant.length <= 600)
    assert.doesNotMatch(JSON.stringify(brief), /secret|pending|old/)
    assert.equal((await history.get('ordinary')).messages[0].content, 'question old')
  } finally {
    await history.dispose()
  }
})

test('only this companion’s exact, successful handoff replies are included, never delegated prompts or unrelated messages', t => {
  const { store } = fixture(t)
  function pair (id, patch, answer) {
    const handoff = { sourceId: owner, conversationId: 'target', outcome: 'completed', answerId: 'a-' + id, ...patch }
    requestIds.push({ taskId: id, conversationId: 'target' })
    return [user('hidden', { id, handoff }), assistant(answer || 'hidden', { id: 'a-' + id })]
  }
  const requestIds = []
  store.save(chat('target', [
    ...pair('exact', {}, 'Saved ' + 'x'.repeat(900) + ' verified'),
    assistant('hidden later answer'),
    ...pair('partial', { outcome: 'partial' }, 'Remaining work'),
    ...pair('foreign', { sourceId: 'other' }),
    ...pair('failed', { outcome: 'failed' }),
    ...pair('wrong-target', { conversationId: 'other' }),
    ...pair('wrong-answer', { answerId: 'a-exact' }),
    ...pair('too-many', {}, 'hidden'),
    ...turn('normal')
  ]))
  const input = { ...request, handoffs: requestIds }
  const brief = store.readCompanionBrief(input, [])
  assert.equal(brief.handoffs.length, 2)
  assert.equal(brief.handoffs[0].taskId, 'exact')
  assert.match(brief.handoffs[0].result, /^Saved .*….* verified$/)
  assert.ok(brief.handoffs[0].result.length <= 700)
  assert.deepEqual(brief.handoffs[1], { taskId: 'partial', result: 'Remaining work' })
  assert.deepEqual(brief.conversations[0].turns, [{ user: 'question normal', assistant: 'answer normal' }])
  assert.doesNotMatch(JSON.stringify(brief), /hidden/)
  assert.deepEqual(store.readCompanionBrief(input, ['target']), { conversations: [], handoffs: [], incomplete: false })
})

test('selection is limited to the current companion and five recent direct chats, even with no handoffs', t => {
  const { store, dir } = fixture(t)
  const rows = [
    chat(owner), chat('wb-companion-another'), chat('WB-COMPANION-SECOND'), chat('quick-1'),
    chat('side-chat-1'), chat('lightapp_1'), chat('group', undefined, { groupId: 'room' }),
    chat('channel', undefined, { channelBindingId: 'binding' }), chat('busy'),
    ...Array.from({ length: 7 }, (_, i) => chat('chat-' + i, undefined, { updatedAt: new Date(Date.now() - i * 60000).toISOString() })),
    chat('stale', undefined, { updatedAt: new Date(Date.now() - 8 * 86400000).toISOString() })
  ]
  const write = (id, row) => fs.writeFileSync(path.join(dir, 'conversations', id + '.json'), JSON.stringify(row))
  for (const row of rows) write(row.id, row)
  write('catalog', rows.map(({ messages, ...summary }) => summary))
  const history = new ChatHistoryStorage(dir)
  const ids = busy => history.readCompanionBrief(request, ['busy', ...busy]).conversations.map(row => row.id)
  assert.deepEqual(ids([]), [owner, 'chat-0', 'chat-1', 'chat-2', 'chat-3', 'chat-4'])
  assert.deepEqual(ids([owner, 'chat-1', 'chat-2', 'chat-3']), ['chat-0', 'chat-4', 'chat-5', 'chat-6'])
  for (const companionId of ['chat-1', 'wb-companion-missing', 'wb-companion-../abc']) {
    assert.deepEqual(history.readCompanionBrief({ ...request, companionId }, []), { conversations: [], handoffs: [], incomplete: true })
  }
  write(owner, chat(owner, undefined, { updatedAt: new Date(Date.now() - 8 * 86400000).toISOString() }))
  assert.deepEqual(ids([]), ['chat-0', 'chat-1', 'chat-2', 'chat-3', 'chat-4'])
  write(owner, chat('wb-companion-another'))
  assert.deepEqual(history.readCompanionBrief(request, []), { conversations: [], handoffs: [], incomplete: true })
  assert.deepEqual(store.readWebChat(owner), null)
})

test('excerpts scrub common secrets, keys and inline images before cutting either end', () => {
  const text = 'Authorization: Bearer hidden\npassword=hidden\n-----BEGIN RSA PRIVATE KEY-----\nhidden\n-----END RSA PRIVATE KEY-----\n' +
    '验证码：hidden\ndata:image/png;base64,hidden\n token=' + 'hidden'.repeat(50)
  for (const limit of [1, 2, 60, 180, 600]) {
    const result = briefExcerpt(text, limit)
    assert.ok(result.length <= limit)
    assert.doesNotMatch(result, /hidden|PRIVATE KEY|data:image/)
  }
  assert.equal(briefExcerpt('Hello 😀😀😀😀😀 end', 12).isWellFormed(), true)
})

test('a deleted, oversized or damaged transcript cannot hide other recent progress', t => {
  const { store, dir } = fixture(t)
  for (const id of ['deleted', 'oversized', 'damaged', 'ordinary']) store.save(chat(id))
  const file = id => path.join(dir, 'conversations', id + '.json')
  fs.unlinkSync(file('deleted'))
  fs.truncateSync(file('oversized'), 40 * 1024 * 1024)
  fs.writeFileSync(file('damaged'), '{')
  const brief = store.readCompanionBrief(request, [])
  assert.equal(brief.incomplete, true)
  assert.deepEqual(brief.conversations.map(row => row.id), ['ordinary'])
})
