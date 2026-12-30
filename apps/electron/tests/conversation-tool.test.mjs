import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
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
    userDataPath: root, history, busy: () => false, deliver: task => deliveries.push(task),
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
  tasks.settle({ taskId: first.taskId, outcome: 'completed' })
  assert.equal((await call({ action: 'status', taskId: first.taskId })).status, 'queued')
  const other = tasks.registration({ ...source, conversationId: 'other', sessionId: 'other-run' })
  assert.ok((await other.handler({ action: 'cancel', taskId: first.taskId })).error)
  assert.ok((await other.handler({ action: 'status', taskId: first.taskId })).error)
  assert.equal((await call({ action: 'cancel', taskId: second.taskId })).status, 'stopped')
  busy = false
  await delay(550)
  assert.deepEqual(deliveries.map(task => task.taskId), [first.taskId])
  tasks.settle({ taskId: first.taskId, outcome: 'completed' })
  assert.equal((await call({ action: 'status', taskId: first.taskId })).status, 'starting')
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

test('private companion chats may originate handoffs but never appear as targets or accept edits', async t => {
  const { history, host, tasks, call, deliveries, updates } = fixture(t)
  const id = 'wb-companion-owner'
  const other = 'wb-companion-secondary'
  const opened = []
  host.openConversation = id => { opened.push(id); return true }
  for (const chatId of [id, other]) history.save({ id: chatId, title: 'Private journal', messages: [] })
  const trusted = tasks.registration({ ...source, conversationId: id, canReadOverview: true }).handler
  const spoof = tasks.registration({ ...source, conversationId: id }).handler
  assert.ok((await spoof(dispatch)).error)
  for (const handler of [call, trusted]) {
    const { conversations } = await handler({ action: 'list' })
    assert.deepEqual(conversations.map(row => row.conversationId).sort(), ['other', 'source', 'target'])
    for (const conversationId of [id, id.toUpperCase(), other]) {
      for (const action of ['dispatch', 'open', 'rename', 'update', 'tasks']) {
        assert.ok((await handler({ action, conversationId, message: 'do work', title: 'rename', updates: { projectId: 'work' } })).error)
      }
    }
  }
  assert.deepEqual(deliveries, [])
  assert.deepEqual(opened, [])
  assert.deepEqual(updates, [])
  assert.equal(history.get(id).title, 'Private journal')
  assert.equal(history.get(other).projectId, undefined)
  const task = await trusted(dispatch)
  await delay(0)
  assert.equal(deliveries[0].sourceId, id)
  assert.equal((await trusted({ action: 'tasks' })).tasks[0].taskId, task.taskId)
  assert.equal((await trusted({ action: 'overview' })).tasks[0].sourceId, id)
  assert.equal((await trusted({ action: 'status', taskId: task.taskId })).status, 'starting')
  assert.ok((await call({ action: 'status', taskId: task.taskId })).error)
  assert.deepEqual((await call({ action: 'tasks' })).tasks, [])
  await trusted({ action: 'cancel', taskId: task.taskId })
  assert.equal((await new ConversationTasks(host).overview())[0].status, 'stopped')
})

test('a companion creates a project chat, opens the saved target, dispatches into it and follows the receipt', async t => {
  const { history, host, tasks, updates, deliveries } = fixture(t)
  const id = 'wb-companion-work'
  history.save({ id, title: 'Companion', messages: [], createdAt: new Date().toISOString() })
  const call = tasks.registration({ ...source, conversationId: id, canReadOverview: true }).handler
  const opened = []
  host.openConversation = target => { opened.push(target); return true }
  host.listProjects = async () => [
    { id: 'work', name: 'WorldBase', kind: 'project' },
    { id: 'folder', name: '发行', kind: 'folder', rootPath: '/private/not-in-list' },
    { id: 'site', name: '发行', kind: 'project' }
  ]
  host.resolveFolder = async project => {
    assert.equal(project, 'folder')
    return { rootPath: '/private/verified', rootName: '发行' }
  }
  const projects = await call({ action: 'projects' })
  assert.deepEqual(projects.projects.map(p => p.projectId), ['work', 'folder', 'site'])
  assert.doesNotMatch(JSON.stringify(projects), /private/)
  const create = { action: 'create', title: '核对发版' }
  const duplicate = await call({ ...create, projectName: '发行' })
  assert.equal(duplicate.choices.length, 2)
  assert.doesNotMatch(JSON.stringify(duplicate), /private/)
  for (const choice of [{ projectName: 'World' }, { projectId: '../unknown' }, { projectId: null }, { projectName: '' },
    { projectName: '发行', projectId: 'site' }, { updates: { projectId: 'work' } }, { folderWorkspace: { rootPath: '/' } }]) {
    assert.ok((await call({ ...create, ...choice })).error)
  }
  assert.equal(updates.length, 0)
  const bound = await call({ ...create, projectName: ' worldBASE ' })
  const saved = history.get(bound.conversationId)
  assert.equal(saved.targetProjectId, 'work')
  assert.equal(saved.projectId, 'work')
  assert.equal(saved.folderWorkspace, undefined)
  const local = await call({ ...create, projectId: 'folder' })
  assert.equal(local.targetProjectId, 'folder')
  assert.doesNotMatch(JSON.stringify(local), /private/)
  const row = history.get(local.conversationId)
  assert.equal(row.authMode, 'strict')
  assert.equal(row.folderWorkspace.rootPath, '/private/verified')
  assert.equal(row.projectId, 'folder')
  assert.deepEqual(updates.map(([change]) => change.id), [saved.id, row.id])
  assert.ok((await call({ action: 'open', conversationId: 'group' })).error)
  assert.ok((await call({ action: 'open', conversationId: row.id })).navigationRequested)
  assert.deepEqual(opened, [row.id])
  const task = await call({ ...dispatch, conversationId: row.id })
  await delay(0)
  assert.equal(deliveries[0].conversationId, row.id)
  assert.equal(deliveries[0].sourceId, id)
  const receipt = await call({ action: 'status', taskId: task.taskId })
  assert.equal(receipt.conversationId, row.id)
  await call({ action: 'cancel', taskId: task.taskId })
})

test('a disconnected folder or cancellation during lookup cannot silently create an unbound chat', async t => {
  const { history, host, updates, tasks } = fixture(t)
  const controller = new AbortController()
  const call = tasks.registration({ ...source, signal: controller.signal }).handler
  const before = history.list().length
  host.listProjects = async () => [{ id: 'folder', name: 'Work', kind: 'folder' }]
  const create = { action: 'create', title: 'Do work', projectName: 'Work' }
  host.resolveFolder = async () => { throw new Error('/private/not-available') }
  assert.match((await call(create)).error, /unavailable/)
  host.resolveFolder = async () => { controller.abort(); return { rootPath: '/private' } }
  assert.ok((await call(create)).error)
  assert.equal(updates.length, 0)
  assert.equal(history.list().length, before)
})

test('a child chat has at most the intersection of the two agent policies and cannot re-delegate', () => {
  const target = { allowedToolNames: ['read', 'write'], deniedToolNames: ['download'] }
  const restricted = delegatedPolicy({ ...source, allowedToolNames: ['read', 'download'], deniedToolNames: ['install'] }, target)
  assert.deepEqual(restricted.allowedToolNames, ['read'])
  for (const tool of ['install', 'download', 'search_conversations', 'manage_conversations', 'manage_app_settings', 'manage_providers', 'memory_add', 'memory_delete']) {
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
  const handoff = { sourceId: task.sourceId, conversationId: task.conversationId, createdAt: task.createdAt }
  stale.messages.push({ id: task.taskId, role: 'user', content: task.message, handoff })
  for (const fields of [{ conversationId: 'other' }, { createdAt: 'old' }, { answerId: 'unrelated' }, { outcome: 'completed' }]) {
    const invalid = structuredClone(stale)
    Object.assign(invalid.messages.at(-1).handoff, fields)
    assert.equal(await tasks.append(invalid, version), null)
  }
  history.appendIfCurrent('target', version.updatedAt, version.count, version.lastId, [{ id: 'fresh', role: 'user', content: 'new' }])
  assert.equal(await tasks.append(stale, version), null)
  assert.equal(history.get('target').messages.at(-1).id, 'fresh')
  history.delete('target')
  assert.equal(await tasks.append(stale, version), null)
  assert.equal(history.get('target'), null)
})

test('restart distinguishes unsent and interrupted work without storing prompts or replaying tasks', async t => {
  const { tasks, call, host, history, deliveries } = fixture(t)
  const running = await call(dispatch)
  await delay(0)
  tasks.claim(running.taskId, 'target', dispatch.message)
  tasks.progress(running.taskId, 'private-tool')
  const queued = await call({ ...dispatch, message: 'Unsent private prompt' })
  assert.deepEqual((await tasks.overview()).map(row => row.status), ['queued', 'running'])
  const disk = readFileSync(join(host.userDataPath, 'conversation-tasks.json'), 'utf8')
  assert.doesNotMatch(disk, /reports|private|Chat target|source-run|allowedToolNames/)
  assert.deepEqual(Object.keys(JSON.parse(disk)[0]).sort(), ['conversationId', 'createdAt', 'sourceId', 'status', 'taskId'])

  const restarted = new ConversationTasks(host)
  const after = restarted.registration(source).handler
  history.rename('target', 'Current title')
  const overview = await restarted.overview()
  assert.deepEqual(overview.map(row => [row.status, row.sourceTitle, row.targetTitle]), [
    ['unsent', 'Chat source', 'Current title'], ['interrupted', 'Chat source', 'Current title']
  ])
  assert.doesNotMatch(JSON.stringify(overview), /reports|private|untouched|expose/)
  const listed = await after({ action: 'tasks' })
  assert.deepEqual(listed.tasks.map(row => row.taskId), [queued.taskId, running.taskId])
  assert.equal((await after({ action: 'status', taskId: running.taskId })).status, 'interrupted')
  assert.equal((await after({ action: 'status', taskId: queued.taskId })).status, 'unsent')
  const other = restarted.registration({ ...source, conversationId: 'other' }).handler
  assert.deepEqual((await other({ action: 'tasks' })).tasks, [])
  assert.ok((await other({ action: 'status', taskId: queued.taskId })).error)
  assert.throws(() => restarted.claim(running.taskId, 'target', dispatch.message))
  await delay(0)
  assert.deepEqual(deliveries.map(row => row.taskId), [running.taskId])
})

test('only a new authorized dispatch can replace a recovered receipt, once and in the same chats', async t => {
  const { call, host, deliveries } = fixture(t)
  const gone = new Set()
  host.watchWindow = callback => { gone.add(callback); return () => gone.delete(callback) }
  const first = await call(dispatch)
  await delay(0)
  const second = await call({ ...dispatch, message: 'Private backlog' })
  for (const stop of gone) stop()
  await delay(0)
  assert.equal((await call({ action: 'status', taskId: first.taskId })).status, 'interrupted')
  assert.equal((await call({ action: 'status', taskId: second.taskId })).status, 'unsent')
  const reboot = new ConversationTasks(host)
  const fresh = reboot.registration({ ...source, deniedToolNames: ['write'], sessionId: 'fresh' }).handler
  const replacement = { ...dispatch, retryOf: second.taskId, message: 'Only check remaining counts' }
  for (const override of [{ message: undefined }, { conversationId: 'other' }, { retryOf: 'unknown' }, { retryOf: 123 }]) {
    assert.ok((await fresh({ ...replacement, ...override })).error)
  }
  for (const override of [{ conversationId: 'other' }, { deniedToolNames: ['manage_conversations'] }]) {
    assert.ok((await reboot.registration({ ...source, ...override }).handler(replacement)).error)
  }
  assert.equal(deliveries.length, 1)
  const retry = await fresh(replacement)
  await delay(0)
  assert.equal(retry.retryOf, second.taskId)
  assert.notEqual(retry.taskId, second.taskId)
  assert.equal(deliveries.at(-1).message, replacement.message)
  assert.deepEqual(reboot.claim(retry.taskId, 'target', replacement.message).deniedToolNames, ['write'])
  assert.equal((await fresh(replacement)).taskId, retry.taskId)
  assert.ok((await fresh({ ...replacement, retryOf: retry.taskId })).error)
  reboot.settle({ taskId: retry.taskId, outcome: 'stopped' })
  const again = new ConversationTasks(host).registration(source).handler
  assert.equal((await again({ action: 'status', taskId: second.taskId })).retriedBy, retry.taskId)
  assert.ok((await again(replacement)).error)
  assert.equal(deliveries.length, 2)
})

for (const crash of ['renderer', 'app']) test(crash + ' crash after the final save respects the recorded outcome and prevents another dispatch', async t => {
  const { tasks, call, host, history, deliveries } = fixture(t)
  let gone
  host.watchWindow = callback => { gone = callback; return () => {} }
  const { taskId } = await call(dispatch)
  await delay(0)
  const [{ conversationId, sourceId, createdAt }] = deliveries
  tasks.claim(taskId, conversationId, dispatch.message)
  const row = history.get(conversationId)
  row.messages.push(
    { role: 'user', id: taskId, content: dispatch.message, handoff: { conversationId, sourceId, createdAt, outcome: 'completed', answerId: 'final' } },
    { role: 'assistant', id: 'final', content: 'Saved report', thinking: 'private' }
  )
  history.save(row)
  if (crash === 'renderer') gone()
  const reboot = crash === 'renderer' ? tasks : new ConversationTasks(host)
  const after = reboot.registration(source).handler
  assert.ok((await after({ ...dispatch, retryOf: taskId })).error)
  assert.equal((await reboot.overview())[0].status, 'completed')
  assert.equal((await after({ action: 'status', taskId })).answer, 'Saved report')
  assert.doesNotMatch(JSON.stringify(await after({ action: 'tasks' })), /Saved report|private/)
  assert.equal(deliveries.length, 1)
})

test('deleting either chat revokes pending tickets and removes their local index', async t => {
  for (const id of ['source', 'target']) {
    const { tasks, call, host, deliveries, stops, history } = fixture(t)
    const first = await call(dispatch)
    await delay(0)
    tasks.claim(first.taskId, 'target', dispatch.message)
    await call({ ...dispatch, message: 'queued' })
    history.delete(id)
    tasks.forget(id)
    await delay(0)
    assert.deepEqual(stops, [first.taskId])
    assert.deepEqual(await new ConversationTasks(host).overview(), [])
    assert.equal(readFileSync(join(host.userDataPath, 'conversation-tasks.json'), 'utf8'), '[]')
    assert.equal(deliveries.length, 1)
  }
})

test('if a durable receipt cannot be created, nothing is handed to the renderer', async t => {
  const { call, host, deliveries, tasks } = fixture(t)
  mkdirSync(join(host.userDataPath, 'conversation-tasks.json'))
  assert.match((await call(dispatch)).error, /Nothing was sent/)
  assert.deepEqual(deliveries, [])
  assert.deepEqual(await tasks.overview(), [])
})

test('overview needs a local companion registration and both existing tool permissions', async t => {
  const { tasks, history } = fixture(t)
  const id = 'wb-companion-main'
  const local = { ...source, conversationId: id, canReadOverview: true }
  history.save({ id, title: 'Companion', messages: [] })
  for (const override of [
    { canReadOverview: undefined }, { canReadOverview: false }, { conversationId: 'source' },
    { sessionId: 'handoff-other' }, { deniedToolNames: ['search_conversations'] }, { deniedToolNames: ['manage_conversations'] },
    { allowedToolNames: ['manage_conversations'] }, { allowedToolNames: ['search_conversations'] }
  ]) {
    const restricted = tasks.registration({ ...local, ...override })
    assert.ok(!restricted.definition.parameters.properties.action.enum.includes('overview'))
    assert.ok((await restricted.handler({ action: 'overview' })).error)
    assert.ok((await restricted.handler({ action: 'overview', canReadOverview: true })).error)
  }
  const overview = tasks.registration({ ...local, allowedToolNames: ['manage_conversations', 'search_conversations'] })
  assert.deepEqual(await overview.handler({ action: 'overview' }), { tasks: [], nextOffset: null })
  for (const extra of [{ offset: -1 }, { offset: null }, { offset: 0.5 }, { offset: '0' }, { offset: 1e30 },
    { conversationId: 'target' }, { taskId: 'other' }, { message: 'leak' }, { updates: { projectId: 'work' } }]) {
    assert.ok((await overview.handler({ action: 'overview', ...extra })).error)
  }
  history.save({ id, title: 'Companion', groupId: 'room', messages: [] })
  assert.ok((await overview.handler({ action: 'overview' })).error)
  history.delete(id)
  assert.ok((await overview.handler({ action: 'overview' })).error)
})

test('overview lists only bounded handoff metadata across chats without granting result or retry access', async t => {
  const { tasks, host, history, deliveries, stops } = fixture(t)
  const id = 'wb-companion-personal'
  history.save({ id, title: 'Companion', messages: [] })
  const local = { ...source, conversationId: id, canReadOverview: true }
  const gone = new Set()
  host.watchWindow = fn => { gone.add(fn); return () => gone.delete(fn) }
  const ids = []
  for (let i = 0; i < 32; i++) {
    const run = { ...source, conversationId: i % 2 ? 'source' : 'other' }
    const message = 'Secret delegation ' + i
    const { taskId } = await tasks.registration(run).handler({ ...dispatch, message })
    await delay(0)
    ids.push(taskId)
    tasks.claim(taskId, 'target', message)
    tasks.progress(taskId, 'private_tool')
    if (i === 31) break
    if (i === 0) {
      const { conversationId, sourceId, createdAt } = deliveries[0]
      const chat = history.get(conversationId)
      chat.messages.push(
        { role: 'user', id: taskId, content: message, handoff: { conversationId, sourceId, createdAt, outcome: 'completed', answerId: 'answer' } },
        { role: 'assistant', id: 'answer', content: 'Private answer', thinking: 'Private thinking' }
      )
      history.save(chat)
      tasks.settle({ taskId, outcome: 'completed' })
    } else tasks.settle({ taskId, outcome: 'stopped' })
  }
  for (const close of gone) close()
  const reboot = new ConversationTasks(host)
  const call = reboot.registration(local).handler
  const first = await call({ action: 'overview' })
  assert.equal(first.tasks.length, 30)
  assert.equal(first.nextOffset, 30)
  const last = await call({ action: 'overview', offset: first.nextOffset })
  assert.equal(last.nextOffset, null)
  const all = [...first.tasks, ...last.tasks]
  assert.deepEqual(all.map(row => row.taskId), ids.slice().reverse())
  assert.deepEqual(new Set(all.map(row => row.sourceId)), new Set(['source', 'other']))
  assert.deepEqual(all, await reboot.overview())
  for (const row of all) {
    assert.deepEqual(Object.keys(row).sort(), ['conversationId', 'createdAt', 'sourceId', 'sourceTitle', 'status', 'targetTitle', 'taskId'])
  }
  assert.doesNotMatch(JSON.stringify(all), /secret|private|expose|untouched|message|answer/i)
  assert.deepEqual((await call({ action: 'tasks' })).tasks, [])
  assert.deepEqual((await call({ action: 'tasks', conversationId: 'target' })).tasks, [])
  assert.ok((await call({ action: 'status', conversationId: 'target', taskId: ids[0] })).error)
  assert.ok((await call({ action: 'cancel', taskId: ids.at(-1) })).error)
  assert.ok((await call({ ...dispatch, retryOf: ids.at(-1) })).error)
  assert.equal(deliveries.length, 32)
  assert.deepEqual(stops, [])
  const retried = await reboot.registration(source).handler({ ...dispatch, retryOf: ids.at(-1) })
  const updated = await call({ action: 'overview' })
  assert.equal(updated.tasks[0].retryOf, ids.at(-1))
  assert.equal(updated.tasks[1].retriedBy, retried.taskId)
  for (const close of gone) close()
})
