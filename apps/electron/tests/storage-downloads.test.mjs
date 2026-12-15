import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { app } from 'electron'
import { UpdateService } from '../src/main/app-update/update-service.ts'

async function fixture (t, runningHotVersion) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'wb-downloads-'))
  t.after(() => fs.rm(root, { recursive: true, force: true }))
  t.mock.method(app, 'getPath', () => root)
  t.mock.method(app, 'getVersion', () => '1.7.3')
  const previousEnv = process.env
  const env = { ...previousEnv, WORLDBASE_HOT_RESOURCES: runningHotVersion ? path.join(root, 'hot', runningHotVersion) : '' }
  process.env = env
  t.after(() => { process.env = previousEnv })
  const updater = new UpdateService({
    getAppUpdateConfig: () => ({}),
    getAppUpdateState: () => null
  })
  const file = relative => path.join(root, 'updates', relative)
  const eligible = relative => updater.isObsoleteDownload(file(relative))
  return { updater, file, eligible, env }
}

test('download cleanup recognizes release names, timestamp uploads, API slugs and interrupted downloads', async t => {
  const { eligible } = await fixture(t)
  for (const name of [
    '1.6.2/1790564104614-WorldBase-1.6.2-arm64.dmg',
    '1.6.5/worldbase-1-6-5-arm64',
    '1.6.9/worldbase-hot-1-6-9-darwin-arm64.download',
    '1.7.0/WorldBase Setup 1.7.0.exe',
    '1.7.0/WorldBase-Setup-1.7.0.exe.download',
    '1.7.0/WorldBase-setup.exe.download',
    '1.7.0/WorldBase-1.7.0.AppImage',
    '1.7.2/WorldBase-hot-1.7.2-linux-x64.zip',
    '1.7.3/worldbase-hot-1-7-3-win32-x64'
  ]) assert.equal(eligible(name), true, name)
})

test('hot runtime supersedes the base installer and only its ZIP or slug is reclaimable at equal version', async t => {
  const { eligible } = await fixture(t, '1.7.13')
  assert.equal(eligible('1.7.12/WorldBase-1.7.12-arm64.dmg'), true)
  assert.equal(eligible('1.7.13/worldbase-hot-1-7-13-darwin-arm64'), true)
  assert.equal(eligible('1.7.13/WorldBase-hot-1.7.13-darwin-arm64.zip'), true)
  assert.equal(eligible('1.7.13/WorldBase-1.7.13-arm64.dmg'), false)
  assert.equal(eligible('1.7.14/worldbase-hot-1-7-14-darwin-arm64'), false)
})

test('only known packages of matching versions can be removed', async t => {
  const { eligible } = await fixture(t)
  for (const name of [
    '../hot/1.6.1/WorldBase-1.6.1-arm64.dmg',
    '1.6.1/nested/WorldBase-1.6.1-arm64.dmg',
    '1.6.1/worldbase-hot-1-7-14-darwin-arm64',
    '1.6.1/WorldBase-notes.zip',
    '1.6.1/WorldBase-1.6.1-arm64.txt',
    '1.6.1/other.zip.download',
    '1.7.3/WorldBase-1.7.3.AppImage',
    '1.7.10/WorldBase-1.7.10-arm64.dmg.download'
  ]) assert.equal(eligible(name), false, name)
})

test('cleanup checks active updates, queued installers and the running AppImage on every call', async t => {
  const { updater, file, eligible, env } = await fixture(t, '1.7.13')
  const name = '1.7.12/WorldBase-1.7.12.AppImage'
  assert.equal(eligible(name), true)
  env.APPIMAGE = file(name)
  assert.equal(eligible(name), false)
  delete env.APPIMAGE
  updater.pendingInstallerPath = file(name)
  assert.equal(eligible(name), false)
  updater.pendingInstallerPath = null
  updater.state.downloadedFilePath = file(name)
  assert.equal(eligible(name), false)
  updater.state.downloadedFilePath = null
  updater.state.latestVersion = '1.7.12'
  for (const status of ['downloading', 'downloaded', 'applying', 'applied', 'installing', 'install_triggered']) {
    updater.state.status = status
    assert.equal(eligible(name), false, status)
    assert.equal(eligible(name + '.download'), false, status)
  }
  updater.state.status = 'up_to_date'
  assert.equal(eligible(name), true)
})
