import assert from 'node:assert/strict'
import { createHash, generateKeyPairSync, sign } from 'node:crypto'
import { setTimeout as wait } from 'node:timers/promises'
import JSZip from 'jszip'
import syncFs from 'node:fs'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { app } from 'electron'
import { getHotRoot, resetBootState, writeCurrentPointer, HOT_PAYLOAD_PUBLIC_KEYS } from '../src/main/app-update/hot-payload-store.ts'
import { getOrCreateInstallId } from '../src/main/app-start-report/install-id.ts'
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
  const createUpdater = (state = null, config = {}) => new UpdateService({
    getAppUpdateConfig: () => config,
    getAppUpdateState: () => state,
    saveAppUpdateState: () => {}
  })
  return { home, root, createUpdater }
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

const proxy = 'https://worldbase.world/api/app-update/events'
const version = '1.7.18'
const sha256 = value => createHash('sha256').update(value).digest('hex')

async function signedPayload (t, corrupt = false) {
  const { privateKey, publicKey } = generateKeyPairSync('ed25519')
  HOT_PAYLOAD_PUBLIC_KEYS.push(publicKey.export({ type: 'spki', format: 'der' }).toString('base64'))
  t.after(() => HOT_PAYLOAD_PUBLIC_KEYS.pop())
  const file = Buffer.from('fixture')
  const manifest = Buffer.from(JSON.stringify({
    version, kind: 'hot_payload', files: [{ path: 'app.asar', size: file.length, sha256: sha256(file) }]
  }))
  const zip = new JSZip()
  zip.file('manifest.json', manifest)
  zip.file('manifest.sig', sign(null, manifest, privateKey).toString('base64'))
  zip.file('app.asar', corrupt ? 'damaged' : file)
  const bytes = await zip.generateAsync({ type: 'nodebuffer' })
  const asset = {
    kind: 'hot_payload', fileName: 'fixture.zip', downloadUrl: 'https://test.invalid/fixture.zip',
    size: bytes.length, sha256: sha256(bytes)
  }
  return { bytes, asset, state: { status: 'update_available', asset, latestVersion: version } }
}

async function until (condition) {
  for (let i = 0; i < 300; i++) {
    if (condition()) return
    await wait(5)
  }
  assert.fail('timed out waiting for the update event queue')
}

function queued (home) {
  return syncFs.readdirSync(home).filter(file => /^pending-update-events-.*\.json$/.test(file))
    .flatMap(file => JSON.parse(syncFs.readFileSync(path.join(home, file), 'utf8')))
}

test('a stalled report never blocks hot activation and every unacknowledged phase survives relaunch', async t => {
  const { home, root, createUpdater } = await fixture(t)
  const { asset, bytes, state } = await signedPayload(t)
  const requests = []
  let release
  const stalled = new Promise(resolve => { release = resolve })
  t.mock.method(globalThis, 'fetch', async (url, init) => {
    if (url === asset.downloadUrl) return new Response(bytes)
    requests.push({ url, init, body: JSON.parse(init.body) })
    if (requests.length === 1) await stalled
    return Response.json({ ok: true }, { status: 201 })
  })

  const updater = createUpdater(state)
  assert.equal((await updater.downloadUpdate()).status, 'applied')
  await until(() => requests.length === 1)
  const pending = queued(home)
  assert.deepEqual(pending.map(e => e.phase), ['downloaded', 'verified', 'applied'])
  assert.ok(pending.every(e => !e.deviceId))
  updater.dispose()
  release()

  process.env.WORLDBASE_HOT_RESOURCES = path.join(root, version)
  const next = createUpdater()
  await next.confirmHotBoot()
  await next.confirmHotBoot()
  await until(() => queued(home).length === 0)
  const deliveries = requests.slice(1)
  assert.deepEqual(deliveries.map(r => r.body.phase), ['downloaded', 'verified', 'applied', 'boot_ok'])
  assert.deepEqual(deliveries.slice(0, 3).map(r => r.body.eventId), pending.map(e => e.eventId))
  assert.equal(requests[0].body.eventId, deliveries[0].body.eventId)
  assert.equal(new Set(deliveries.map(r => r.body.eventId)).size, 4)
  const id = await getOrCreateInstallId()
  for (const { url, init, body } of deliveries) {
    assert.equal(url, proxy)
    assert.equal(init.method, 'POST')
    assert.equal(init.redirect, 'manual')
    assert.match(body.eventId, /^[\da-f]{8}-[\da-f]{4}-4[\da-f]{3}-[89ab][\da-f]{3}-[\da-f]{12}$/)
    assert.equal(body.kind, 'hot_payload')
    assert.equal(body.channel, 'stable')
    assert.equal(body.fromVersion, '1.7.9')
    assert.equal(body.toVersion, version)
    assert.equal(body.deviceId, id)
  }
  resetBootState(version)
  await next.confirmHotBoot()
  await until(() => queued(home).length === 0)
  assert.equal(requests.filter(r => r.body.phase === 'boot_ok').length, 2)
})

test('cached hot payloads resume through full verification, retaining the custom update origin', async t => {
  const { home, createUpdater } = await fixture(t)
  const { bytes, asset, state } = await signedPayload(t)
  const downloadedFilePath = path.join(home, 'updates', version, asset.fileName)
  await fs.mkdir(path.dirname(downloadedFilePath), { recursive: true })
  await fs.writeFile(downloadedFilePath, bytes)
  await fs.writeFile(path.join(home, 'install-id.json'), JSON.stringify({ id: 'existing-id' }))
  const updater = createUpdater({ ...state, status: 'downloaded', downloadedFilePath }, {
    updateApiUrl: 'https://custom.invalid:8071/api/releases?custom=1'
  })
  const urls = []
  const events = []
  t.mock.method(globalThis, 'fetch', async (url, init) => {
    if (url instanceof URL) return Response.json({ status: 'update_available', version, hotPayload: asset })
    urls.push(url)
    events.push(JSON.parse(init.body))
    return Response.json({ ok: true })
  })
  assert.equal(updater.getState().status, 'update_available')
  assert.equal((await updater.checkForUpdates()).status, 'update_available')
  assert.equal((await updater.downloadUpdate()).status, 'applied')
  await until(() => queued(home).length === 0)
  assert.deepEqual(events.map(e => e.phase), ['downloaded', 'verified', 'applied'])
  assert.ok(events.every(e => e.deviceId === 'existing-id'))
  assert.deepEqual(urls, Array(3).fill('https://custom.invalid:8071/api/app-update/events'))
})

test('failed downloads, checksums and signed manifests with corrupt files never report verified or applied', async t => {
  const { home, createUpdater } = await fixture(t)
  const { bytes, asset, state } = await signedPayload(t, true)
  let response = () => { throw new Error('offline: /Users/test/private/path') }
  const events = []
  t.mock.method(globalThis, 'fetch', async (url, init) => {
    if (url === asset.downloadUrl) return response()
    events.push(JSON.parse(init.body))
    return Response.json({ ok: true })
  })
  const updater = createUpdater(state)
  assert.equal((await updater.downloadUpdate()).status, 'failed')
  response = () => new Response('invalid zip')
  assert.equal((await updater.downloadUpdate()).status, 'failed')
  response = () => new Response(bytes)
  assert.equal((await updater.downloadUpdate()).status, 'failed')
  await until(() => queued(home).length === 0)
  assert.deepEqual(events.map(e => e.phase), ['failed', 'failed', 'downloaded', 'failed'])
  assert.deepEqual(events.map(e => e.error), ['download_failed', 'checksum_failed', undefined, 'apply_failed'])
  assert.ok(!JSON.stringify(events).includes('private/path'))
})

test('legacy rollback survives redirects, false success pages, HTTP failures and offline restarts', async t => {
  const { root, home, createUpdater } = await fixture(t)
  const legacy = path.join(root, 'pending-events.json')
  await fs.writeFile(legacy, JSON.stringify([{
    kind: 'hot_payload', fromVersion: '1.7.7', toVersion: '1.8.0-beta.1', phase: 'rolled_back',
    error: 'hot payload failed to boot 2 times'
  }, {
    kind: 'hot_payload', fromVersion: '1.8.0', toVersion: '1.7.17', phase: 'rolled_back',
    error: 'hot payload is missing or incompatible'
  }]))
  const failures = [
    () => new Response(null, { status: 302, headers: { location: 'https://login.invalid/' } }),
    () => new Response('<html>Login</html>', { headers: { 'content-type': 'text/html' } }),
    () => new Response('<html>', { headers: { 'content-type': 'application/json' } }),
    () => Response.json({ ok: false }),
    () => Response.json({ ok: true }, { status: 503 }),
    () => { throw new Error('offline') }
  ]
  const reports = []
  const devices = []
  t.mock.method(globalThis, 'fetch', async (url, init) => {
    if (url instanceof URL) {
      devices.push(url.searchParams.get('device'))
      return Response.json({ status: 'up_to_date', version: '1.7.16' })
    }
    reports.push(JSON.parse(init.body))
    return failures.length ? failures.shift()() : Response.json({ ok: true })
  })
  const [id, other] = await Promise.all([getOrCreateInstallId(), getOrCreateInstallId()])
  assert.equal(id, other)
  while (failures.length) {
    const updater = createUpdater()
    assert.equal((await updater.checkForUpdates()).status, 'up_to_date')
    await until(() => updater.updateEvents.retry)
    assert.equal(queued(home).length, 1)
    assert.equal(queued(home)[0].eventId, reports[0].eventId)
    updater.dispose()
  }
  assert.equal(syncFs.existsSync(legacy), false)
  const alternate = createUpdater(null, { updateApiUrl: 'https://other.invalid/api/releases' })
  await alternate.checkForUpdates()
  assert.equal(queued(home).length, 1)
  await createUpdater().checkForUpdates()
  await until(() => queued(home).length === 0)
  assert.equal(reports.length, 7)
  assert.ok(devices.every(device => device === id))
  for (const report of reports) {
    assert.deepEqual(report, reports[0])
    assert.equal(report.phase, 'rolled_back')
    assert.equal(report.toVersion, '1.8.0-beta.1')
    assert.equal(report.fromVersion, '1.7.7')
    assert.equal(report.deviceId, id)
    assert.equal(report.channel, 'beta')
  }
})

test('a failed acknowledgement is retried in the same session without another update check', async t => {
  const { home, createUpdater } = await fixture(t)
  const updater = createUpdater()
  const requests = []
  t.mock.timers.enable({ apis: ['setTimeout'] })
  t.mock.method(globalThis, 'fetch', async (url, init) => {
    requests.push(JSON.parse(init.body))
    return Response.json({ ok: requests.length > 1 })
  })
  updater.reportUpdateEvent('failed', version, 'hot_payload', 'download_failed')
  await until(() => updater.updateEvents.retry)
  t.mock.timers.tick(29_999)
  assert.equal(requests.length, 1)
  assert.equal(queued(home).length, 1)
  t.mock.timers.tick(1)
  await until(() => queued(home).length === 0)
  assert.equal(requests.length, 2)
  assert.deepEqual(requests[0], requests[1])
})

test('a rollback is delivered on base app startup without checking for updates', async t => {
  const { home, root, createUpdater } = await fixture(t)
  delete process.env.WORLDBASE_HOT_RESOURCES
  const legacy = path.join(root, 'pending-events.json')
  await fs.writeFile(legacy, JSON.stringify([{
    kind: 'hot_payload', fromVersion: '1.7.9', toVersion: '1.8.2', phase: 'rolled_back',
    error: 'hot payload failed to boot 2 times'
  }]))
  const requests = []
  t.mock.method(globalThis, 'fetch', async (url, init) => {
    requests.push({ url, body: JSON.parse(init.body) })
    return Response.json({ ok: true })
  })
  const updater = createUpdater()
  await until(() => requests.length && queued(home).length === 0)
  updater.dispose()
  assert.equal(requests.length, 1)
  assert.equal(requests[0].url, proxy)
  assert.equal(requests[0].body.phase, 'rolled_back')
  assert.equal(syncFs.existsSync(legacy), false)
})
