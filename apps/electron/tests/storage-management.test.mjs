import assert from 'node:assert/strict'
import { diskFs as fs } from '../src/main/app-update/hot-storage.ts'
import os from 'node:os'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import test from 'node:test'
import { app } from 'electron'
import { StorageManager } from '../src/main/settings/storage-management.ts'
import { UpdateService } from '../src/main/app-update/update-service.ts'

const previewDir = 'document-render-cache/' + 'a'.repeat(40)
const preview = previewDir + '/plan.zh-CN.preview.html'
const oldDate = new Date(Date.now() - 8 * 86400000)

async function fixture (t, { externalHot = false, hotUpdateBusy } = {}) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'wb-storage-'))
  t.after(() => fs.rm(root, { recursive: true, force: true }))
  const dataPath = path.join(root, 'WorldBase')
  const hotPath = path.join(externalHot ? root : dataPath, 'hot')
  const previousEnv = process.env
  process.env = { ...previousEnv, WORLDBASE_HOT_RESOURCES: '' }
  t.after(() => { process.env = previousEnv })
  await fs.mkdir(dataPath)
  t.mock.method(app, 'getPath', () => dataPath)
  t.mock.method(app, 'getVersion', () => '1.10.0')
  const updates = new UpdateService({
    getAppUpdateConfig: () => ({}),
    getAppUpdateState: () => null
  })
  const sessions = []
  const manager = new StorageManager({
    dataPath, sessions, hotPath, hotUpdateBusy, isObsoleteDownload: file => updates.isObsoleteDownload(file)
  })
  async function write (name, content, date) {
    const file = path.join(dataPath, name)
    await fs.mkdir(path.dirname(file), { recursive: true })
    await fs.writeFile(file, typeof content === 'number' ? Buffer.alloc(content) : content)
    if (date) await fs.utimes(file, date, date)
    return file
  }
  async function payload (version, dir = version) {
    const base = path.relative(dataPath, path.join(hotPath, dir))
    const manifest = JSON.stringify({
      kind: 'hot_payload', appId: 'com.theworld.app', version,
      files: [{ path: 'app.asar' }, { path: 'app.asar.unpacked/native.node' }, { path: 'notes.txt' }]
    })
    const files = [
      await write(path.join(base, 'manifest.json'), manifest),
      await write(path.join(base, 'manifest.sig'), 8),
      await write(path.join(base, 'app.asar'), 31),
      await write(path.join(base, 'app.asar.unpacked/native.node'), 10)
    ]
    return { files, bytes: Buffer.byteLength(manifest) + 8 + 31 + 10 }
  }
  return { manager, write, dataPath, sessions, hotPath, payload }
}

function cacheSession (storagePath, size) {
  return {
    storagePath,
    getCacheSize: async () => size,
    clearCache: async () => { size = 0 }
  }
}

test('storage totals cover app-owned files once, without following links or double-counting HTTP caches', async t => {
  const { manager, write, dataPath, sessions } = await fixture(t)
  const partition = 'Partitions/the-world-browser'
  sessions.push(cacheSession(dataPath, 21), cacheSession(path.join(dataPath, partition), 42))
  await write('Cache/Cache_Data/index', 100)
  await write(partition + '/Cache/Cache_Data/index', 200)
  const cookie = await write(partition + '/Cookies', 9)
  const file = await write('projects/app/Cache/source', 12)
  await fs.link(file, file + '.link')
  await fs.symlink(dataPath, path.join(dataPath, 'projects', 'loop'), 'junction')
  const outside = await write('../external/media.png', 128)
  await fs.symlink(path.dirname(outside), path.join(dataPath, 'linked-project'), 'junction')
  await write('snapshots/app/v1.zip', 8)
  await write('image-library/source.png', 16)
  await write('creative-canvas-video/movie.mp4', 4)
  await write('creative-canvas-audio/recording.wav', 2)
  await write('conversations/chat.json', 3)
  await write('agent-memory/memory.sqlite', 5)
  await write('settings.json', 1)
  await write(preview, 11)
  const usage = await manager.getUsage()
  assert.equal(usage.partial, false)
  assert.equal(usage.dataPath, dataPath)
  assert.ok(usage.disk.totalBytes >= usage.disk.freeBytes)
  assert.deepEqual(usage.bytes, {
    projects: 12, snapshots: 8, media: 22, conversations: 8, other: 10,
    webCache: 63, previews: 11, installers: 0, hot: 0, logs: 0
  })
  const project = path.join('projects', 'app')
  assert.deepEqual(usage.largestFolders.slice(0, 2), [
    { name: 'image-library', bytes: 16 }, { name: project, bytes: 12 }
  ])
  assert.equal(await manager.resolveFolder(project), await fs.realpath(path.join(dataPath, project)))
  await assert.rejects(manager.resolveFolder('../external'), /Unknown storage folder/)
  assert.deepEqual(await manager.clean(['webCache']), { freedBytes: 63, failed: [] })
  assert.equal((await manager.getUsage()).bytes.webCache, 0)
  for (const kept of [cookie, outside, file, path.join(dataPath, preview)]) await fs.access(kept)
})

test('only chosen generated previews, old WorldBase downloads and stale AI logs can be removed', async t => {
  const { manager, write } = await fixture(t)
  const html = await write(preview, 10)
  const grid = await write(previewDir + '/sheet.en-US.preview.html.grid-v5.html', 14)
  const log = await write('ai-logs/c_1.json', 20, oldDate)
  const old = await write('updates/1.9.9/WorldBase-1.9.9-arm64.dmg', 30)
  const oldZip = await write('updates/1.9.9/WorldBase-hot-1.9.9-arm64.zip', 12)
  const interrupted = await write('updates/1.9.9/WorldBase-setup.exe.download', 3)
  const retained = [
    await write('ai-logs/current.json', 50),
    await write('conversations/c_1.json', 52, oldDate),
    await write('ai-logs/archive/backup.json', 20, oldDate),
    await write('updates/1.10.0/WorldBase-current.exe', 1),
    await write('updates/1.11.0/WorldBase-next.exe', 2),
    await write('updates/1.9.9/unrelated.zip', 4),
    await write('hot/1.9.9/WorldBase-hot-1.9.9.zip', 5),
    await write(previewDir + '/original.docx', 6),
    await write('document-render-cache/user/plan.zh-CN.preview.html', 7),
    await write('projects/user/' + preview, 8)
  ]
  const { bytes } = await manager.getUsage()
  assert.equal(bytes.logs, 20)
  assert.equal(bytes.previews, 24)
  assert.equal(bytes.installers, 45)
  for (const value of [null, [], 'logs', ['previews', 'projects'], ['../'], [{}]]) {
    await assert.rejects(manager.clean(value), /Invalid storage selection/)
  }
  assert.deepEqual(await manager.clean(['installers', 'previews']), { freedBytes: 69, failed: [] })
  await fs.access(log)
  for (const file of [old, oldZip, interrupted, html, grid]) await assert.rejects(fs.access(file), { code: 'ENOENT' })
  assert.equal((await manager.getUsage()).bytes.logs, 20)
  assert.deepEqual(await manager.clean(['logs']), { freedBytes: 20, failed: [] })
  await assert.rejects(fs.access(log), { code: 'ENOENT' })
  for (const file of retained) await fs.access(file)
})

test('hot cleanup only removes known unused payload files and preserves active and rollback versions', async t => {
  const { manager, write, hotPath, payload } = await fixture(t)
  const current = await payload('1.10.0')
  const previous = await payload('1.9.9')
  const running = await payload('1.9.8')
  process.env.WORLDBASE_HOT_RESOURCES = path.join(hotPath, '1.9.8')
  const pointer = await write('hot/current.json', JSON.stringify({
    version: '1.10.0', dir: '1.10.0', previous: { version: '1.9.9', dir: '1.9.9' }
  }))
  const unused = await payload('1.9.7')
  const staging = await payload('1.9.6', 'staging-abcd')
  const retained = [
    pointer, ...current.files, ...previous.files, ...running.files,
    await write('hot/1.9.7/notes.txt', 13),
    await write('hot/1.9.7/app.asar.unpacked/private.dat', 18),
    await write('hot/1.9.5/app.asar', 30),
    await write('hot/1.9.5/manifest.json', '{'),
    await write('hot/boot-state.json', 16)
  ]
  const outside = await write('../elsewhere/app.asar', 128)
  await fs.symlink(path.dirname(outside), path.join(hotPath, '1.9.4'), 'junction')
  const usage = await manager.getUsage()
  const removable = unused.bytes + staging.bytes
  const protectedBytes = (await Promise.all(retained.map(file => fs.stat(file)))).reduce((sum, stat) => sum + stat.size, 0)
  assert.equal(usage.bytes.hot, removable)
  assert.equal(usage.bytes.other, protectedBytes)
  assert.deepEqual(usage.largestFolders, [{ name: 'hot', bytes: removable + protectedBytes }])
  assert.deepEqual(await manager.clean(['hot']), { freedBytes: removable, failed: [] })
  for (const file of [...unused.files, ...staging.files]) await assert.rejects(fs.access(file), { code: 'ENOENT' })
  await assert.rejects(fs.access(path.join(hotPath, 'staging-abcd')), { code: 'ENOENT' })
  for (const file of [...retained, outside]) await fs.access(file)
  assert.equal((await manager.getUsage()).bytes.hot, 0)
})

test('an external hot directory can be cleaned unless it was redirected after scanning', async t => {
  const { manager, hotPath, payload } = await fixture(t, { externalHot: true })
  const unused = await payload('1.9.7')
  const usage = await manager.getUsage()
  assert.equal(usage.bytes.hot, unused.bytes)
  assert.equal(await manager.resolveFolder('hot'), await fs.realpath(hotPath))
  assert.deepEqual(await manager.clean(['hot']), { freedBytes: unused.bytes, failed: [] })
  const redirected = await payload('1.9.6')
  assert.equal((await manager.getUsage()).bytes.hot, redirected.bytes)
  const moved = hotPath + '-moved'
  await fs.rename(hotPath, moved)
  await fs.symlink(moved, hotPath, 'junction')
  await assert.rejects(manager.resolveFolder('hot'), /folder has changed/)
  assert.deepEqual(await manager.clean(['hot']), { freedBytes: 0, failed: ['hot'] })
  for (const file of redirected.files) await fs.access(file)
  assert.equal((await manager.getUsage()).bytes.hot, 0)
})

test('hot cleanup rechecks update activity and the current pointer, failing closed on corrupt state', async t => {
  let busy = false
  const { manager, write, payload } = await fixture(t, { hotUpdateBusy: () => busy })
  const candidate = await payload('1.9.9')
  assert.equal((await manager.getUsage()).bytes.hot, candidate.bytes)
  busy = true
  assert.deepEqual(await manager.clean(['hot']), { freedBytes: 0, failed: ['hot'] })
  assert.equal((await manager.getUsage()).bytes.hot, 0)
  busy = false
  assert.equal((await manager.getUsage()).bytes.hot, candidate.bytes)
  await write('hot/current.json', JSON.stringify({ version: '1.9.9', dir: '1.9.9' }))
  assert.deepEqual(await manager.clean(['hot']), { freedBytes: 0, failed: ['hot'] })
  assert.equal((await manager.getUsage()).bytes.hot, 0)
  await write('hot/current.json', '{')
  const usage = await manager.getUsage()
  assert.equal(usage.partial, true)
  assert.equal(usage.bytes.hot, 0)
  for (const file of candidate.files) await fs.access(file)
})

test('project sizes include every direct project directory, even below the top ten', async t => {
  const { manager, write, dataPath } = await fixture(t)
  const expected = []
  for (let i = 1; i <= 12; i++) {
    const id = 'proj_' + i
    await write('projects/' + id + '/main.js', i)
    await write('projects/' + id + '/assets/icon.png', 7)
    expected.push({ id, bytes: i + 7 })
  }
  await fs.mkdir(path.join(dataPath, 'projects', 'empty'))
  await write('projects/index.json', 1)
  await write('snapshots/proj_1/version.zip', 30)
  await fs.symlink(dataPath, path.join(dataPath, 'projects', 'loop'), 'junction')
  const usage = await manager.getUsage()
  assert.equal(usage.largestFolders.length, 10)
  assert.deepEqual(usage.projectSizes.sort((a, b) => a.bytes - b.bytes), [{ id: 'empty', bytes: 0 }, ...expected])
})

test('conversation sizes link history, metadata, logs and token counts by exact ID and exclude orphaned data', async t => {
  const { manager, write, dataPath } = await fixture(t)
  await write('conversations/c_1.json', 41)
  await write('conversations/metadata/c_1.json', 12)
  await write('ai-logs/c_1.json', 27, oldDate)
  await write('conversations/c_10.json', 18)
  await write('ai-logs/c_10.json', 9)
  await write('conversations/catalog.json', 51)
  await write('conversations/c_1.json.tmp', 30)
  await write('conversations/metadata/orphan.json', 6)
  await write('ai-logs/orphan.json', 13)
  const db = new DatabaseSync(path.join(dataPath, 'app.sqlite'))
  try {
    db.exec("CREATE TABLE usage (conversation_id TEXT, input_tokens INTEGER, output_tokens INTEGER); INSERT INTO usage VALUES ('c_1', 10, 2), ('c_1', 13, 5), ('orphan', 33, 3)")
  } finally {
    db.close()
  }
  const usage = await manager.getUsage()
  assert.deepEqual(usage.conversationSizes.sort((a, b) => a.id.localeCompare(b.id)), [
    { id: 'c_1', historyBytes: 41, metadataBytes: 12, logBytes: 27, inputTokens: 23, outputTokens: 7 },
    { id: 'c_10', historyBytes: 18, metadataBytes: 0, logBytes: 9 }
  ])
  assert.deepEqual(await manager.clean(['logs']), { freedBytes: 27, failed: [] })
  const refreshed = await manager.getUsage()
  assert.deepEqual(refreshed.conversationSizes.find(item => item.id === 'c_1'), {
    id: 'c_1', historyBytes: 41, metadataBytes: 12, logBytes: 0, inputTokens: 23, outputTokens: 7
  })
})

test('files created, modified or redirected between scan and cleanup are protected', async t => {
  const { manager, write, dataPath } = await fixture(t)
  const html = await write(preview, 10)
  const log = await write('ai-logs/changed.json', 20, oldDate)
  const kept = await write('ai-logs/shared.json', 16, oldDate)
  await fs.link(kept, path.join(dataPath, 'important.json'))
  assert.equal((await manager.getUsage()).bytes.logs, 20)
  await fs.appendFile(log, 'in use')
  const newer = await write('ai-logs/new.json', 25, oldDate)
  const moved = path.join(dataPath, '..', 'redirected')
  await fs.rename(path.dirname(html), moved)
  await fs.symlink(moved, path.dirname(html), 'junction')
  await fs.rename(path.join(dataPath, 'ai-logs'), path.join(dataPath, 'old-logs'))
  await fs.symlink(path.join(dataPath, 'old-logs'), path.join(dataPath, 'ai-logs'), 'junction')
  await assert.rejects(manager.resolveFolder('ai-logs'), /folder has changed/)
  const result = await manager.clean(['previews', 'logs'])
  assert.deepEqual(result.failed.sort(), ['logs', 'previews'])
  assert.equal(result.freedBytes, 0)
  for (const file of [html, log, newer, kept]) await fs.access(file)
})

test('unavailable caches report partial results, independent cleanup succeeds and concurrent requests are guarded', async t => {
  const { manager, write, dataPath, sessions } = await fixture(t)
  await write(preview, 9)
  sessions.push({
    storagePath: dataPath,
    getCacheSize: async () => 15,
    clearCache: async () => { throw new Error('in use') }
  }, cacheSession(null, -1))
  const scan = manager.getUsage()
  await assert.rejects(manager.clean(['previews']), /busy/)
  assert.equal((await scan).partial, true)
  const cleaning = manager.clean(['previews', 'webCache'])
  await assert.rejects(manager.clean(['previews']), /busy/)
  const refresh = manager.getUsage()
  assert.deepEqual(await cleaning, { freedBytes: 9, failed: ['webCache'] })
  assert.equal((await refresh).bytes.previews, 0)
})

test('managed storage actions require the exact scanned folder, chat and log', async t => {
  const { manager, write, dataPath } = await fixture(t)
  await write('projects/demo/index.js', 19)
  await write('projects/other/index.js', 20)
  const log = await write('ai-logs/c_1.json', 12)
  const chat = await write('conversations/c_1.json', 22)
  await write('conversations/catalog.json', 50)
  await assert.rejects(manager.assertManaged('projects', 'demo'), /Unknown storage item/)
  await manager.getUsage()
  await manager.assertManaged('projects', 'demo')
  await manager.assertManaged('conversations', 'c_1')
  await manager.assertManaged('ai-logs', 'c_1')
  for (const id of ['demo ', '.', '..', '../other', 'other/index.js', 'other\\index.js']) {
    await assert.rejects(manager.assertManaged('projects', id), /Invalid storage item/)
  }
  await assert.rejects(manager.assertManaged('conversations', 'catalog'), /Unknown storage item/)
  await write('projects/new/index.js', 3)
  await assert.rejects(manager.assertManaged('projects', 'new'), /Unknown storage item/)
  const demo = path.join(dataPath, 'projects', 'demo')
  await fs.rename(demo, demo + '-original')
  await fs.symlink(path.join(dataPath, 'projects', 'other'), demo, 'junction')
  await assert.rejects(manager.assertManaged('projects', 'demo'), /has changed/)
  await fs.symlink(path.join(dataPath, 'ai-logs'), path.join(dataPath, 'conversations', 'metadata'), 'junction')
  await assert.rejects(manager.assertManaged('conversations', 'c_1'), /metadata directory/)
  await fs.rename(log, log + '-original')
  await fs.symlink(chat, log)
  await assert.rejects(manager.assertManaged('ai-logs', 'c_1'), /has changed/)
})
