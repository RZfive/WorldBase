import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import './register-ts-hooks.mjs'
import { launcherTool } from '../electron/main-process/ai/launcher-tool.ts'
import { SettingsStore } from '../src/main/settings/settings-store.ts'

function fixture (t) {
  const root = mkdtempSync(join(tmpdir(), 'worldbase-launcher-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const store = new SettingsStore(root)
  store.write({
    apiKey: 'private-value',
    webApps: [{ id: 'web', url: 'https://example.org/private-path?token=private-token', name: 'Old shortcut' }],
    pinnedDockApps: [{ id: 'other', kind: 'project', name: 'Other' }],
    launchpadLayout: {
      folders: [{ id: 'group', name: 'Original', projectIds: ['web', 'lightapp:abc'] }],
      topLevelOrder: ['project:other', 'folder:group', 'project:app']
    },
    projectLaunchModes: { other: 'window' }
  })
  const controller = new AbortController()
  const publish = t.mock.fn()
  const rpc = { call: async name => {
    if (name === 'project.list') return { projects: [{ id: 'app', name: 'App', kind: 'web', path: '/private-dir' }, { id: 'other', name: 'Other' }] }
    if (name === 'lightapp.list') return { apps: [{ id: 'abc', name: 'Light' }] }
    throw new Error('unexpected rpc')
  } }
  const tool = launcherTool(store, controller.signal, async () => rpc, publish)
  return { run: (action, args = {}) => tool.handler({ action, ...args }), store, root, publish, controller, rpc }
}

test('list reports folder order and dock pins without exporting URLs or project paths', async t => {
  const { run, publish, rpc } = fixture(t)
  const result = await run('list')
  assert.doesNotMatch(JSON.stringify(result), /private-|token=/)
  assert.equal(result.items.find(row => row.id === 'app').kind, 'project')
  assert.equal(result.items.find(row => row.id === 'other').dockIndex, 0)
  assert.equal(result.items.find(row => row.id === 'group').index, 1)
  assert.equal(result.items.find(row => row.id === 'lightapp:abc').folderId, 'group')
  assert.equal(result.items.find(row => row.id === 'web').index, 0)
  rpc.call = async () => { throw new Error('private provider error') }
  const partial = await run('list')
  assert.equal(partial.projectsAvailable, false)
  assert.equal(partial.items.find(row => row.id === 'web').folderId, 'group')
  assert.equal(publish.mock.callCount(), 0)
})

test('web shortcuts are edited and removed together with linked pins, preserving unrelated layout and configuration', async t => {
  const { run, store, root } = fixture(t)
  const initial = store.getLaunchpadLayout()
  const { id } = await run('add_web', { url: 'https://docs.example.org/a' })
  assert.match(id, /^web_/)
  assert.equal(store.getWebApps().at(-1).name, 'docs.example.org')
  assert.ok((await run('add_web', { url: 'https://docs.example.org/a' })).error)
  assert.equal((await run('pin', { id, index: 0 })).status, 'complete')
  assert.equal((await run('pin', { id })).status, 'no_changes')
  assert.equal((await run('edit_web', { id, name: '参考文档', url: 'https://docs.example.org/b' })).status, 'complete')
  assert.equal(store.getPinnedDockApps()[0].name, '参考文档')
  assert.equal(store.getPinnedDockApps()[0].url, 'https://docs.example.org/b')
  await run('move', { id, folderId: 'group', index: 1 })
  assert.deepEqual(store.getLaunchpadLayout().folders[0].projectIds, ['web', id, 'lightapp:abc'])
  await run('remove_web', { id })
  const reopened = new SettingsStore(root)
  assert.deepEqual(reopened.getLaunchpadLayout(), initial)
  assert.deepEqual(reopened.getPinnedDockApps().map(row => row.id), ['other'])
  assert.deepEqual(reopened.getWebApps().map(row => row.id), ['web'])
  assert.equal(reopened.read().apiKey, 'private-value')
})

test('project startup defaults, pinning and folder edits are incremental', async t => {
  const { run, store } = fixture(t)
  await run('launch_mode', { id: 'app', mode: 'window' })
  assert.deepEqual(store.read().projectLaunchModes, { other: 'window', app: 'window' })
  await run('pin', { id: 'app' })
  assert.equal(store.getPinnedDockApps()[1].kind, 'project')
  await run('unpin', { id: 'other' })
  assert.deepEqual(store.getPinnedDockApps().map(row => row.id), ['app'])
  const { id } = await run('create_folder', { name: 'My folder', index: 1 })
  await run('move', { id: 'app', folderId: id })
  await run('move', { id: 'lightapp:abc', folderId: id, index: 0 })
  await run('rename_folder', { id, name: 'Renamed' })
  assert.deepEqual(store.getLaunchpadLayout().folders.at(-1), { id, name: 'Renamed', projectIds: ['lightapp:abc', 'app'] })
  await run('dissolve_folder', { id })
  assert.deepEqual(store.getLaunchpadLayout().topLevelOrder, ['project:other', 'project:lightapp:abc', 'project:app', 'folder:group'])
  await run('move', { id: 'group', folderId: null, index: 0 })
  assert.equal(store.getLaunchpadLayout().topLevelOrder[0], 'folder:group')
})

test('unsafe targets, unsupported mutations and cancelled discovery cannot write', async t => {
  const { run, store, publish, controller, rpc } = fixture(t)
  const original = structuredClone(store.read())
  for (const url of ['javascript:alert(1)', 'file:///tmp/test', 'http://127.0.0.1', 'http://foo.local', 'https://user:pw@public.test/', 'https://public.test/?token=value']) {
    assert.ok((await run('add_web', { url })).error)
    assert.ok((await run('edit_web', { id: 'web', url })).error)
  }
  for (const [action, args] of [
    ['list', { id: 'app' }], ['remove_web', { id: 'app' }], ['move', { id: 'app', folderId: 'bad' }],
    ['move', { id: 'group', folderId: 'group' }], ['move', { id: 'app', folderId: 'group', index: 99 }],
    ['launch_mode', { id: 'web', mode: 'embed' }], ['pin', { id: 'app', url: 'https://example.org/' }],
    ['pin', { id: 'web' }], ['pin', { id: 'lightapp:abc' }], ['__proto__', {}]
  ]) assert.ok((await run(action, args)).error)
  rpc.call = async () => { controller.abort(); return { projects: [{ id: 'app', name: 'App' }] } }
  assert.equal((await run('pin', { id: 'app' })).status, 'cancelled')
  assert.equal(publish.mock.callCount(), 0)
  assert.deepEqual(store.read(), original)
})
