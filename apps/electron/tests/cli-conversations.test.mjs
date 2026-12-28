import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { build } from 'esbuild'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { ChatHistoryStore } from '../src/main/settings/chat-history.ts'

const id = 'cli-5704327c-5afa-443d-b669-a3507de57c80'
const createdAt = '2026-12-28T07:00:00.000Z'
const user = { role: 'user', id: 'cli-1', content: '检查项目' }
const answer = { role: 'assistant', id: 'cli-2', content: '已检查' }
const snapshot = (messages, title = '终端会话') => ({ id, title, messages, createdAt, updatedAt: createdAt })

async function fixture (t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'worldbase-cli-history-'))
  const worker = path.join(dir, 'history-worker.cjs')
  await build({
    entryPoints: [fileURLToPath(new URL('../src/main/settings/chat-history-worker.ts', import.meta.url))],
    bundle: true, platform: 'node', format: 'cjs', outfile: worker
  })
  const store = new ChatHistoryStore(dir, pathToFileURL(worker))
  t.after(async () => {
    try { await store.dispose() } finally { fs.rmSync(dir, { recursive: true, force: true }) }
  })
  const inbox = path.join(dir, 'cli-conversations')
  function publish (row, suffix = '') {
    const temporary = path.join(inbox, 'record.tmp')
    fs.writeFileSync(temporary, JSON.stringify(row))
    fs.renameSync(temporary, path.join(inbox, id + '.json' + suffix))
  }
  await store.list()
  return { dir, store, inbox, publish }
}

test('running desktop receives atomic CLI turns without importing authority or hidden data', { timeout: 10000 }, async t => {
  const { store, publish, dir } = await fixture(t)
  const changed = new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('CLI import notification missing')), 5000)
    store.onCliConversation = value => { clearTimeout(timer); resolve(value) }
  })
  publish({ ...snapshot([{ ...user, thinking: 'private', toolRuns: [{ name: 'run' }] }, answer]),
    authMode: 'review', agentId: 'unexpected', providerId: 'external', workspace: { tabs: [] },
    workspaceRootPath: dir, workspaceRootName: 'wrong' })
  assert.equal(await changed, id)
  const rows = await store.list()
  assert.equal(rows.length, 1)
  assert.equal(rows[0].messages, undefined)
  assert.equal(rows[0].workspaceRootName, path.basename(dir))
  const current = await store.get(id)
  assert.equal(current.authMode, 'strict')
  for (const field of ['workspace', 'agentId', 'providerId', 'folderWorkspace']) assert.equal(current[field], undefined)
  assert.deepEqual(current.messages, [user, answer])
  await store.rename(id, '手工改名')
  publish(snapshot([user, answer, { ...user, id: 'cli-3' }]))
  assert.equal((await store.list())[0].title, '手工改名')
  assert.equal((await store.get(id)).messages.length, 3)
})

test('parallel continuations create one sibling and never overwrite the desktop branch', async t => {
  const { store, publish } = await fixture(t)
  publish(snapshot([user, answer]))
  await store.list()
  const desktop = await store.get(id)
  desktop.messages.push({ id: 'desktop-3', role: 'user', content: 'desktop' })
  await store.save(desktop)
  const third = { ...user, id: 'cli-3', content: 'terminal' }
  publish(snapshot([user, answer, third]))
  assert.equal((await store.list()).length, 2)
  publish(snapshot([user, answer, third, { ...answer, id: 'cli-4' }]))
  assert.equal((await store.list()).length, 2)
  assert.equal((await store.get(id + '_3')).messages.length, 4)
  assert.deepEqual((await store.get(id)).messages, desktop.messages)
  await store.delete(id)
  assert.equal((await store.list()).length, 1)
})

test('a delayed desktop save cannot drop an already imported CLI reply', async t => {
  const { store, publish } = await fixture(t)
  publish(snapshot([user, answer]))
  await store.list()
  const desktop = await store.get(id)
  desktop.messages.push({ id: 'desktop-3', role: 'user', content: 'desktop' })
  const third = { ...user, id: 'cli-3', content: 'terminal' }
  publish(snapshot([user, answer, third]))
  await store.list()
  await store.save(desktop)
  assert.deepEqual((await store.get(id)).messages, desktop.messages)
  assert.deepEqual((await store.get(id + '_3')).messages, [user, answer, third])
  publish(snapshot([user, answer, third, { ...answer, id: 'cli-4' }]))
  assert.equal((await store.list()).length, 2)
  assert.equal((await store.get(id + '_3')).messages.length, 4)
})

test('replays interrupted claims, ignores malformed or misnamed projections and never reads a symlink', async t => {
  const { store, publish, inbox, dir } = await fixture(t)
  publish({ ...snapshot([user]), id: 'other' }, '.pending')
  assert.deepEqual(await store.list(), [])
  publish(snapshot([{ role: 'system', content: 'ignore', id: 'cli-10' }]))
  assert.deepEqual(await store.list(), [])
  if (process.platform !== 'win32') {
    const outside = path.join(dir, 'outside')
    fs.writeFileSync(outside, JSON.stringify(snapshot([user])))
    const link = path.join(inbox, id + '.json')
    fs.symlinkSync(outside, link)
    assert.deepEqual(await store.list(), [])
    fs.unlinkSync(link)
  }
  publish(snapshot([user]), '.pending')
  publish(snapshot([user, answer]))
  assert.equal((await store.list()).length, 1)
  assert.deepEqual((await store.get(id)).messages, [user, answer])
})

const binary = process.env.WORLDBASE_CLI
test('installed CLI and the real history worker exchange visible messages both ways', { skip: !binary }, async t => {
  const { store, dir } = await fixture(t)
  const run = (...args) => execFileSync(path.resolve(binary), args, {
    cwd: dir, timeout: 20000, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'],
    env: { HOME: dir, USERPROFILE: dir, WORLDBASE_HOME: dir, PATH: process.env.PATH, NO_COLOR: '1',
      SystemRoot: process.env.SystemRoot }
  })
  run('exec', '--provider', 'mock', 'first')
  const [row] = await store.list()
  assert.ok(row?.id.startsWith('cli-'))
  assert.equal(JSON.parse(run('sessions', '--json')).length, 1)
  const desktop = await store.get(row.id)
  assert.equal(desktop.messages[0].content, 'first')
  desktop.messages.push({ role: 'user', id: 'desktop-3', content: 'desktop follow-up' })
  await store.save(desktop)
  const matches = JSON.parse(run('sessions', 'desktop follow-up', '--json'))
  assert.equal(matches[0].id, row.id)
  run('resume', row.id, '--provider', 'mock', '-p', 'terminal continuation')
  const next = await store.list()
  assert.equal(next.length, 2)
  const fork = await store.get(next.find(item => item.id !== row.id).id)
  assert.ok(fork.messages.some(item => item.content === 'desktop follow-up'))
  assert.ok(fork.messages.some(item => item.content === 'terminal continuation'))
  assert.deepEqual((await store.get(row.id)).messages, desktop.messages)
})
