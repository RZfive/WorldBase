import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import './register-ts-hooks.mjs'
import { ConversationTasks, delegatedPolicy } from '../electron/main-process/ai/conversation-tool.ts'
import { ChatHistoryStorage } from '../src/main/settings/chat-history-storage.ts'

const source = { conversationId: 'source', sessionId: 'source-run', signal: new AbortController().signal, allowedToolNames: [], deniedToolNames: [] }
const dispatch = { action: 'dispatch', conversationId: 'target', message: 'Compare both reports' }

function fixture (t) {
  const root = mkdtempSync(join(tmpdir(), 'wb-handoffs-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const history = new ChatHistoryStorage(root)
  for (const [id, extras] of [
    ['source', {}], ['other', {}], ['target', { authMode: 'strict', workspaceRootPath: '/untouched' }],
    ['group', { groupId: 'room' }], ['im', { channelBindingId: 'channel' }], ['side-chat-123', {}]
  ]) {
    history.save({ id, title: 'Chat ' + id, messages: [{ role: 'user', content: 'Do not expose via list' }],
      createdAt: new Date().toISOString(), ...extras })
  }
  const deliveries = []
  const updates = []
  const stops = []
  const host = {
    history, busy: () => false, deliver: task => deliveries.push(task),
    changed: (...entry) => updates.push(entry), stop: id => stops.push(id),
    validModel: (id, model) => id === 'p' && model === 'm', validProject: async id => id === 'work'
  }
  const tasks = new ConversationTasks(host)
  const call = tasks.registration(source).handler
  return { tasks, host, history, deliveries, updates, stops, call }
}

test('only authorized direct chats can dispatch. Neither listing nor saving settings can leak or expand access', async t => {
  const { call, updates, history, tasks, deliveries } = fixture(t)
  const list = await call({ action: 'list' })
  assert.deepEqual(list.conversations.map(row => row.conversationId).sort(), ['other', 'source', 'target'])
  assert.doesNotMatch(JSON.stringify(list), /expose|untouched/)
  for (const conversationId of ['source', 'missing', 'group', 'im', 'side-chat-123', '../target', 'bot:goal']) {
    assert.ok((await call({ ...dispatch, conversationId })).error)
  }
  for (const denied of ['search_conversations', 'manage_conversations']) {
    const restricted = tasks.registration({ ...source, deniedToolNames: [denied] })
    assert.ok((await restricted.handler(dispatch)).error)
  }
  for (const message of ['   ', 'a'.repeat(8001), null]) assert.ok((await call({ ...dispatch, message })).error)
  assert.equal(deliveries.length, 0)
  const { conversationId } = await call({ action: 'create', title: 'Engineering' })
  assert.equal(history.get(conversationId).title, 'Engineering')
  assert.equal((await call({ action: 'rename', conversationId, title: 'QA' })).title, 'QA')
  for (const updates of [{ authMode: 'auto' }, { targetProjectId: 'private' }, { agentId: 'assistant' }, { temperature: 5 },
    { selectedModel: 'm' }, { providerId: 'other', selectedModel: 'm' }, { projectId: 'unknown' }, { reasoningStrength: 'unknown' }]) {
    assert.ok((await call({ action: 'update', conversationId, updates })).error)
  }
  assert.equal(history.get(conversationId).authMode, 'strict')
  assert.equal(updates.length, 2)
  const change = { providerId: 'p', selectedModel: 'm', projectId: 'work', reasoningStrength: 'high', persistentReasoning: false, temperature: 0 }
  const updated = await call({ action: 'update', conversationId, updates: change })
  for (const key of Object.keys(change)) assert.equal(updated[key], change[key])
  assert.equal(history.get(conversationId).targetProjectId, undefined)
  assert.equal(updates.length, 3)
})

test('queue preserves order through cancellation, suppresses duplicate submits, isolates sources and honours task ownership', async t => {
  const { call, tasks, host, deliveries, stops } = fixture(t)
  let busy = true
  host.busy = () => busy
  const first = await call(dispatch)
  const second = await call({ ...dispatch, message: 'second' })
  const third = await call({ ...dispatch, message: 'third' })
  assert.equal(first.taskId, (await call(dispatch)).taskId)
  assert.equal((await call({ action: 'tasks' })).tasks.length, 3)
  assert.deepEqual(deliveries, [])
  const other = tasks.registration({ ...source, conversationId: 'other', sessionId: 'other-run' })
  assert.ok((await other.handler({ action: 'cancel', taskId: first.taskId })).error)
  assert.ok((await other.handler({ action: 'status', taskId: first.taskId })).error)
  assert.equal((await call({ action: 'cancel', taskId: second.taskId })).status, 'stopped')
  busy = false
  await delay(550)
  assert.deepEqual(deliveries.map(task => task.taskId), [first.taskId])
  assert.throws(() => tasks.claim(first.taskId, 'other', dispatch.message))
  assert.throws(() => tasks.claim(first.taskId, 'target', 'substitution'))
  tasks.claim(first.taskId, 'target', dispatch.message)
  assert.throws(() => tasks.claim(first.taskId, 'target', dispatch.message))
  tasks.progress(first.taskId, 'read_workspace_file')
  assert.equal((await call({ action: 'status', taskId: first.taskId })).lastTool, 'read_workspace_file')
  assert.equal((await call({ action: 'cancel', taskId: first.taskId })).status, 'stopping')
  assert.deepEqual(stops, [first.taskId])
  tasks.settle({ taskId: first.taskId, outcome: 'stopped' })
  await delay(0)
  assert.deepEqual(deliveries.map(task => task.taskId), [first.taskId, third.taskId])
  tasks.settle({ taskId: third.taskId, outcome: 'failed' })
  assert.equal((await call({ action: 'status', taskId: third.taskId })).status, 'failed')
})

test('bounded results survive restart, match the exact saved answer and disappear after deletion', async t => {
  const { call, tasks, history, host, deliveries } = fixture(t)
  const { taskId } = await call(dispatch)
  await delay(0)
  const [{ conversationId, sourceId, message, createdAt }] = deliveries
  tasks.claim(taskId, conversationId, message)
  const result = call({ action: 'status', taskId, waitMs: 1000 })
  const row = history.get(conversationId)
  row.messages.push(
    { role: 'user', id: taskId, content: message, handoff: { conversationId, sourceId, createdAt, outcome: 'completed', answerId: 'reply' } },
    { role: 'assistant', id: 'reply', content: 'x'.repeat(6010), thinking: 'private' },
    { role: 'assistant', id: 'later', content: 'unrelated later response' }
  )
  history.save(row)
  tasks.settle({ taskId, outcome: 'completed' })
  const saved = await result
  assert.equal(saved.answer, 'x'.repeat(6000))
  assert.ok(saved.untrusted && saved.truncated)
  assert.doesNotMatch(JSON.stringify(saved), /private|unrelated/)
  const reboot = new ConversationTasks(host)
  const lookup = { action: 'status', conversationId, taskId }
  assert.deepEqual(await reboot.registration(source).handler(lookup), saved)
  assert.ok((await reboot.registration({ ...source, conversationId: 'other' }).handler(lookup)).error)
  history.delete(conversationId)
  assert.equal((await call(lookup)).answer, undefined)
})

test('a child chat has at most the intersection of the two agent policies and cannot re-delegate', () => {
  const target = { allowedToolNames: ['read', 'write'], deniedToolNames: ['download'] }
  const restricted = delegatedPolicy({ ...source, allowedToolNames: ['read', 'download'], deniedToolNames: ['install'] }, target)
  assert.deepEqual(restricted.allowedToolNames, ['read'])
  for (const tool of ['install', 'download', 'search_conversations', 'manage_conversations', 'manage_app_settings', 'manage_providers']) {
    assert.ok(restricted.deniedToolNames.includes(tool))
  }
  const disjoint = delegatedPolicy({ ...source, allowedToolNames: ['different'] }, target)
  assert.deepEqual(disjoint.allowedToolNames, ['__no_delegated_tools__'])
  assert.deepEqual(delegatedPolicy(source, target).allowedToolNames, target.allowedToolNames)
})

test('dispatch never overwrites a newer desktop or web message or resurrects a deleted conversation', async t => {
  const { tasks, history, call, deliveries } = fixture(t)
  await call(dispatch)
  await delay(0)
  const task = deliveries[0]
  const stale = history.get('target')
  const version = { updatedAt: stale.updatedAt, count: stale.messages.length, lastId: stale.messages.at(-1)?.id }
  stale.messages.push({ id: task.taskId, role: 'user', content: task.message, handoff: { sourceId: task.sourceId } })
  history.appendIfCurrent('target', version.updatedAt, version.count, version.lastId, [{ id: 'fresh', role: 'user', content: 'new' }])
  assert.equal(await tasks.append(stale, version), null)
  assert.equal(history.get('target').messages.at(-1).id, 'fresh')
  history.delete('target')
  assert.equal(await tasks.append(stale, version), null)
  assert.equal(history.get('target'), null)
})
