import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { test } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import './register-ts-hooks.mjs'
import { WebConversations, textPage, updateWebTurn } from '../electron/main-process/web-conversations.ts'
import { ChatHistoryStorage } from '../src/main/settings/chat-history-storage.ts'
import { USER_ABORT_MESSAGE } from '../src/main/ai-harness/abort-utils.ts'

function system (t, overrides = {}) {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'wb-web-chat-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const db = new ChatHistoryStorage(dir)
  const updated = []
  const runs = []
  const host = {
    history: () => db,
    provider: (providerId = 'default', model = 'demo') => ({ providerId, model }),
    desktopRun () {},
    streamId: () => 'local-only-stream',
    changed: id => updated.push(id),
    async *stream (history, options) {
      runs.push({ history, options })
      yield { type: 'token', content: 'Thinking' }
      yield { type: 'done', message: { content: 'answer' } }
    },
    ...overrides
  }
  const api = new WebConversations(host)
  const ask = (op, data) => api.request({ op, ...data })
  const wait = async id => {
    for (let n = 0; n < 200 && api.busy(id); n++) await delay(5)
    assert.ok(!api.busy(id))
    return ask('read', { id })
  }
  return { db, ask, api, dir, updated, runs, wait }
}
const user = content => ({ id: randomUUID(), role: 'user', content })
const assistant = content => ({ id: randomUUID(), role: 'assistant', content })
const chat = (id, rest = {}) => ({ id, title: '同名', messages: [user('提问'), assistant('答复')], createdAt: new Date().toISOString(), ...rest })

test('web questions, final answers and continuation use one desktop record and the original provider', async t => {
  const { ask, db, runs, dir, updated, wait } = system(t)
  const { id, status } = await ask('send', { text: ' 一条消息 ' })
  assert.equal(status, 'running')
  const first = await wait(id)
  assert.equal(first.status, 'completed')
  assert.equal(first.writable, true)
  assert.deepEqual(first.messages.map(m => m.text), ['一条消息', 'answer'])
  assert.deepEqual((await ask('catalog')).chats.map(c => c.title), ['一条消息'])
  assert.equal((await ask('send', { id, revision: first.revision, text: '继续' })).id, id)
  const next = await wait(id)
  assert.equal((await ask('send', { id, revision: first.revision, text: '过期' })).reason, 'changed')
  assert.notEqual(next.revision, first.revision)
  assert.equal((await ask('read', { id })).revision, next.revision)
  assert.deepEqual(updated, [id, id, id, id])
  const reopened = new ChatHistoryStorage(dir)
  assert.deepEqual(reopened.get(id).messages.map(m => m.content), ['一条消息', 'answer', '继续', 'answer'])
  assert.equal(db.list().length, 1)
  assert.deepEqual(runs[1].history.map(m => m.content), ['一条消息', 'answer', '继续'])
  const { options } = runs[1]
  assert.equal(options.providerConfig.providerId, 'default')
  assert.equal(options.sideChat, true)
  assert.deepEqual(options.allowedToolNames, ['__electron_policy_denied_all_tools__'])
  assert.deepEqual(options.deniedToolNames, ['search_tools'])
  assert.equal(options.subagents.mode, 'off')
  assert.equal(options.authMode, 'strict')
  assert.equal(options.computerUseEnabled, false)
  assert.deepEqual(options.memoryScopes, [])
})

test('web chat excludes group, channel, quick, side, private content and model internals while retaining the complete desktop file', async t => {
  const { db, ask, runs, wait } = system(t)
  for (const record of [chat('group', { groupId: 'g' }), chat('bridge', { channelBindingId: 'c' }), chat('side-chat-1'), chat('quick-1')]) {
    db.save(record)
    assert.equal(await ask('read', { id: record.id }), null)
  }
  const one = chat('a', { providerId: 'provider-a', selectedModel: 'pinned', workspaceRootPath: '/private',
    messages: [{ role: 'system', content: 'private instructions' }, user([{ type: 'text', text: 'text' }, { type: 'image_url', image_url: { url: 'private' } }]),
      { ...assistant('回答'), thinking: 'private', blocks: [{ kind: 'attachment', previewText: 'private' }] }, { role: 'tool', content: 'private tool result' }] })
  db.save(one)
  db.save(chat('b'))
  const { chats } = await ask('catalog')
  assert.equal(chats.length, 2)
  assert.equal(chats[0].title, chats[1].title)
  assert.notEqual(chats[0].id, chats[1].id)
  const page = await ask('read', { id: one.id })
  assert.deepEqual(page.messages.map(m => m.text), ['text', '回答'])
  assert.ok(!JSON.stringify([page, chats]).includes('private'))
  assert.equal((await ask('send', { id: one.id, revision: page.revision, text: '再问' })).id, one.id)
  await wait(one.id)
  assert.equal(runs[0].options.providerConfig.model, 'pinned')
  assert.equal(runs[0].options.providerConfig.providerId, 'provider-a')
  assert.ok(!JSON.stringify(runs[0].history).includes('private'))
  assert.deepEqual(db.get(one.id).messages.slice(0, 4), one.messages)
  assert.equal(db.get(one.id).workspaceRootPath, '/private')
  assert.equal(db.get('b').messages.length, 2)
  assert.equal(await ask('read', { id: '../outside' }), null)
  assert.equal(await ask('send', { text: 'x'.repeat(1001) }), null)
})

test('project user display blocks, never the desktop prompt containing files, imported text or excerpts', async t => {
  const { db, ask, wait, runs } = system(t)
  const text = { kind: 'content', content: '看看这份报告' }
  const file = { kind: 'attachment', fileName: 'private.txt', previewText: 'private' }
  db.save(chat('attachments', { messages: [
    { ...user('看看这份报告\n\nprivate pasted document'), blocks: [text, file] },
    { ...user('private uploaded text'), blocks: [file] },
    user('【用户附件：private.txt】\nprivate\n【附件结束】'),
    assistant('报告已看完')
  ] }))
  const page = await ask('read', { id: 'attachments' })
  assert.deepEqual(page.messages.map(m => m.text), ['看看这份报告', '报告已看完'])
  await ask('send', { id: 'attachments', revision: page.revision, text: '再总结一下' })
  await wait('attachments')
  assert.equal(JSON.stringify(runs[0].history).includes('private'), false)
  assert.ok(db.get('attachments').messages[0].content.includes('private'))
})

test('a live desktop answer is visible without exposing other messages or starting a competing run', async t => {
  let live
  const { ask, db } = system(t, { desktopRun: id => id === 'desk' ? live : undefined })
  db.save(chat('desk'))
  const initial = await ask('read', { id: 'desk' })
  live = { sessionId: 'd', text: { user: '追问', answer: '进行中' } }
  const page = await ask('read', { id: 'desk' })
  assert.equal(page.status, 'running')
  assert.equal(page.writable, false)
  assert.equal(page.streamId, 'local-only-stream')
  assert.notEqual(page.revision, initial.revision)
  assert.deepEqual(page.messages.map(m => m.text), ['提问', '答复', '追问', '进行中'])
  updateWebTurn(live.text, { type: 'thinking', content: 'hidden' })
  updateWebTurn(live.text, { type: 'token', content: '…' })
  assert.equal((await ask('read', { id: 'desk' })).messages.at(-1).text, '进行中…')
  updateWebTurn(live.text, { type: 'reset' })
  assert.equal((await ask('read', { id: 'desk' })).messages.at(-1).text, '追问')
  assert.equal((await ask('send', { id: 'desk', text: 'busy', revision: initial.revision })).reason, 'busy')
})

test('history projection rechecks edits and channel membership and never moves attachment payloads outside the worker', t => {
  const { db } = system(t)
  const image = { type: 'image_url', image_url: { url: 'data:image/png;base64,' + 'A'.repeat(400_000) } }
  db.save(chat('large', { messages: [user([image, { type: 'text', text: 'first' }])] }))
  const view = db.readWebChat('large')
  assert.ok(Buffer.byteLength(JSON.stringify(view)) < 512)
  assert.equal(view.messages[0].text, 'first')
  assert.equal(db.readWebChat('large'), view)
  const next = db.get('large')
  next.messages[0].content[1].text = 'other'
  db.save(next)
  assert.equal(db.readWebChat('large').messages[0].text, 'other')
  db.updateMetadata('large', { channelBindingId: 'bound' })
  assert.equal(db.readWebChat('large'), null)
  db.updateMetadata('large', { channelBindingId: null })
  assert.equal(db.readWebChat('large').messages[0].text, 'other')
  db.delete('large')
  assert.equal(db.readWebChat('large'), null)
})

test('a removed provider cannot redirect prior history to a different provider', async t => {
  const { db, ask, runs } = system(t, { provider: () => ({ model: 'fallback', providerId: 'different' }) })
  db.save(chat('pinned', { providerId: 'private', selectedModel: 'original' }))
  const page = await ask('read', { id: 'pinned' })
  const result = await ask('send', { id: 'pinned', revision: page.revision, text: '继续' })
  assert.equal(result.reason, 'provider')
  assert.equal(runs.length, 0)
  assert.equal(db.get('pinned').messages.length, 2)
})

for (const action of ['edit', 'delete']) test('a late browser reply cannot undo a local ' + action, async t => {
  const gate = Promise.withResolvers()
  const { ask, db, wait } = system(t, { async *stream () {
    yield { type: 'token', content: '片段' }
    await gate.promise
    yield { type: 'done', message: { content: '晚到的结果' } }
  } })
  const { id } = await ask('send', { text: 'hello' })
  await delay(5)
  const page = await ask('read', { id })
  assert.equal(page.messages.at(-1).text, '片段')
  assert.equal(page.writable, false)
  assert.equal((await ask('send', { id, revision: page.revision, text: 'again' })).reason, 'busy')
  if (action === 'edit') db.save(chat(id, { messages: [user('桌面修改')] }))
  else db.delete(id)
  gate.resolve()
  await wait(id)
  if (action === 'edit') assert.deepEqual(db.get(id).messages.map(m => m.content), ['桌面修改'])
  else assert.equal(db.get(id), null)
})

test('failure and stop are reported without reflecting provider secrets or manufacturing an answer', async t => {
  for (const [error, status] of [[USER_ABORT_MESSAGE, 'stopped'], ['private credentials', 'failed']]) {
    const { db, dir, ask, wait } = system(t, { async *stream () { throw new Error(error) } })
    const { id } = await ask('send', { text: 'hey' })
    const page = await wait(id)
    assert.equal(page.status, status)
    assert.equal(db.get(id).messages.length, 1)
    const afterRestart = system(t, { history: () => new ChatHistoryStorage(dir) })
    assert.equal((await afterRestart.ask('read', { id })).status, status)
    assert.ok(!JSON.stringify(page).includes(error))
  }
  const { db, ask } = system(t, { provider: () => undefined })
  assert.equal((await ask('send', { text: 'hey' })).reason, 'provider')
  assert.deepEqual(db.list(), [])
})

test('pages reassemble large CJK, emoji, quotes and newlines within the encrypted response budget', () => {
  const rows = Array.from({ length: 92 }, (_, n) => ({ role: 'user', text: String(n) }))
  rows.push({ role: 'assistant', text: '中文🌍\n"\\'.repeat(18_000) })
  const out = new Array(rows.length).fill('')
  let cursor, count = 0
  do {
    const { messages, before } = textPage(rows, cursor)
    assert.ok(Buffer.byteLength(JSON.stringify(messages)) < 32_500)
    assert.ok(++count < 100 && messages.length > 0 && messages.length <= 40)
    for (const m of messages) {
      assert.equal(m.text.isWellFormed(), true)
      out[m.index] = m.text + out[m.index]
    }
    cursor = before
  } while (cursor)
  assert.deepEqual(out, rows.map(m => m.text))
  assert.equal(textPage(rows, { index: 2, offset: 93 }), null)
  assert.equal(textPage(rows, { index: -1, offset: 0 }), null)
})
