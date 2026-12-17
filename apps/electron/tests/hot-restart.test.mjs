import assert from 'node:assert/strict'
import syncFs from 'node:fs'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { app } from 'electron'
import { getHotRoot, resetBootState, writeCurrentPointer } from '../src/main/app-update/hot-payload-store.ts'
import { UpdateService } from '../src/main/app-update/update-service.ts'

async function fixture (t) {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), 'wb-hot-restart-'))
  const savedEnv = process.env
  process.env = { ...savedEnv, LOCALAPPDATA: home, XDG_DATA_HOME: home }
  t.after(async () => {
    process.env = savedEnv
    delete app.getName
    delete app.relaunch
    delete app.exit
    await fs.rm(home, { recursive: true, force: true })
  })
  t.mock.method(app, 'getPath', () => home)
  t.mock.method(app, 'getVersion', () => '1.7.9')
  app.getName = () => 'WorldBase'
  const root = getHotRoot()
  for (const version of ['1.7.16', '1.7.17']) {
    const dir = path.join(root, version)
    await fs.mkdir(dir, { recursive: true })
    await fs.writeFile(path.join(dir, 'manifest.json'), JSON.stringify({ kind: 'hot_payload', version }))
    writeCurrentPointer(version)
  }
  resetBootState('1.7.17')
  process.env.WORLDBASE_HOT_RESOURCES = path.join(root, '1.7.16')
  const createUpdater = (state = null) => new UpdateService({
    getAppUpdateConfig: () => ({}),
    getAppUpdateState: () => state,
    saveAppUpdateState: () => {}
  })
  return { root, createUpdater }
}

test('hot restart clears the old directory before invoking even a legacy installer loader', async t => {
  const { createUpdater } = await fixture(t)
  const updater = createUpdater()
  Object.assign(updater.state, { status: 'applied', latestVersion: '1.7.17', asset: { kind: 'hot_payload' } })
  const calls = []
  t.mock.method(globalThis, 'fetch', async () => { throw new Error('unexpected update check') })
  assert.equal((await updater.checkForUpdates()).status, 'applied')
  assert.equal(fetch.mock.callCount(), 0)
  app.relaunch = () => calls.push(['relaunch', process.env.WORLDBASE_HOT_RESOURCES])
  app.exit = code => calls.push(['exit', code])
  t.mock.timers.enable({ apis: ['setTimeout'] })
  assert.equal((await updater.installDownloadedUpdate()).success, true)
  assert.equal(calls.length, 0)
  t.mock.timers.runAll()
  assert.deepEqual(calls, [['relaunch', undefined], ['exit', 0]])
})

test('a failed pointer replacement preserves the last valid version and prevents a false restart', async t => {
  const { root, createUpdater } = await fixture(t)
  const pointer = path.join(root, 'current.json')
  const before = await fs.readFile(pointer, 'utf8')
  t.mock.method(syncFs, 'renameSync', () => { throw new Error('write failed') })
  assert.throws(() => writeCurrentPointer('1.7.18'), /write failed/)
  assert.equal(await fs.readFile(pointer, 'utf8'), before)
  const updater = createUpdater()
  Object.assign(updater.state, { status: 'applied', latestVersion: '1.7.18', asset: { kind: 'hot_payload' } })
  assert.equal((await updater.installDownloadedUpdate()).success, false)
})

test('only the running payload can report its version and confirm a successful boot', async t => {
  const { root, createUpdater } = await fixture(t)
  const bootState = async () => JSON.parse(await fs.readFile(path.join(root, 'boot-state.json'), 'utf8'))
  const updater = createUpdater()
  const events = []
  updater.reportUpdateEvent = async (...args) => events.push(args)
  await updater.confirmHotBoot()
  assert.deepEqual(await bootState(), { version: '1.7.17', attempts: 0 })
  assert.deepEqual(events, [])
  assert.equal(updater.getAboutInfo().version, '1.7.16')
  assert.equal(updater.getState().currentVersion, '1.7.16')

  delete process.env.WORLDBASE_HOT_RESOURCES
  assert.equal(createUpdater().getAboutInfo().version, '1.7.9')
  process.env.WORLDBASE_HOT_RESOURCES = path.join(root, '1.7.17')
  const next = createUpdater({ status: 'install_triggered', latestVersion: '1.7.17', asset: { kind: 'hot_payload' } })
  assert.equal(next.getState().status, 'up_to_date')
  assert.equal(next.getState().currentVersion, '1.7.17')
  next.reportUpdateEvent = updater.reportUpdateEvent
  await next.confirmHotBoot()
  assert.ok((await bootState()).lastOkAt)
  assert.deepEqual(events, [['boot_ok', '1.7.17', 'hot_payload']])
})
