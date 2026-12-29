import assert from 'node:assert/strict'
import test from 'node:test'
import './register-ts-hooks.mjs'
import { flush, loadSetupComponent, rendererFixture } from './helpers/renderer-fixture.mjs'
import {
  launchpadUrl, libraryCounts, libraryDetail, libraryKind, libraryMatches, lightAppEntry,
  loadProjectEntries, visibleGridItems
} from '../src/renderer/components/launchpad/library.ts'

const launchpad = await loadSetupComponent(new URL('../src/renderer/components/launchpad/Launchpad.vue', import.meta.url))
const picker = await loadSetupComponent(new URL('../src/renderer/components/workspace/WorkspaceAppPicker.vue', import.meta.url))
const light = {
  id: 'one', name: 'Billing', format: 'tsx', surfaces: ['workspace'],
  actions: [{ name: 'balance', description: 'Balance after expenses' }]
}
const service = { id: 'one', name: 'Assets', type: 'fullstack', framework: 'node', template: { id: 'node-api' }, features: ['hono'] }
const full = { id: 'two', name: 'Calendar', type: 'fullstack', framework: 'nextjs' }
const web = { id: 'web-app', name: 'References', kind: 'web', type: 'browser', url: 'https://example.test/a?b=c' }

test('library uses runtime metadata and preserves old Next, Node and web entries', () => {
  assert.equal(libraryKind({ type: 'backend', framework: 'Next.js' }), 'fullstack')
  assert.equal(libraryKind({ type: 'fullstack', template: 'node-api' }), 'service')
  assert.equal(libraryKind({ type: 'frontend', template: { id: 'node-api' } }), 'service')
  assert.equal(libraryKind({ type: 'backend' }), 'service')
  assert.equal(libraryKind({ type: 'frontend' }), 'fullstack')
  assert.equal(libraryKind({ framework: 'hono' }), 'service')
  assert.equal(libraryKind({ framework: ' Node ' }), 'service')
  assert.equal(libraryDetail({ ...service, features: [] }), 'Node.js')
  assert.equal(libraryDetail(service), 'Hono')
  assert.equal(libraryDetail(full), 'Next.js')
  assert.equal(libraryDetail(web), 'example.test')
  const a = lightAppEntry(light)
  assert.notEqual(a.id, service.id)
  assert.equal(a.lightApp.id, light.id)
  assert.deepEqual(libraryCounts([a, service, full, web]), { all: 4, light: 1, service: 1, fullstack: 1, web: 1 })
  const t = key => key.endsWith('.balance') ? '查询余额' : key
  assert.ok(libraryMatches(a, '查询余额', t))
  assert.ok(libraryMatches(a, 'EXPENSES', t))
  assert.ok(libraryMatches(service, '  HoNo ', t))
  assert.ok(libraryMatches(full, 'Next.js', t))
  assert.ok(!libraryMatches(full, 'Hono', t))
})

test('URL detection leaves app names and localized action searches alone', () => {
  for (const text of ['预算', '查询余额', 'Hono', '日历', 'My project', 'file:///tmp/file.html', 'javascript:alert(1)', 'a@example.org']) {
    assert.equal(launchpadUrl(text), null, text)
  }
  assert.equal(launchpadUrl('localhost:3030'), 'http://localhost:3030/')
  assert.equal(launchpadUrl('localhost.example.test:3030'), 'https://localhost.example.test:3030/')
  assert.equal(launchpadUrl('127.example.test'), 'https://127.example.test/')
  assert.equal(launchpadUrl('127.0.0.1:8901/path'), 'http://127.0.0.1:8901/path')
  assert.equal(launchpadUrl('[::1]:8080'), 'http://[::1]:8080/')
  assert.equal(launchpadUrl('example.test/home'), 'https://example.test/home')
  assert.equal(launchpadUrl('https://intranet'), 'https://intranet/')
})

test('mixed folders expose their contents when filtering without changing the manual order', () => {
  const app = lightAppEntry(light)
  const folder = { id: 'f', name: 'Studio', projectIds: [service.id, app.id] }
  const order = [{ kind: 'folder', data: folder }, { kind: 'project', data: full }]
  const entries = [full, app, service]
  assert.equal(visibleGridItems(order, entries, 'all', ''), order)
  assert.deepEqual(visibleGridItems(order, entries, 'service', '').map(x => x.data.id), [service.id])
  assert.deepEqual(visibleGridItems(order, [app], 'all', 'balance').map(x => x.data.id), [app.id])
  assert.deepEqual(visibleGridItems(order, [], 'all', 'studio').map(x => x.data.id), [folder.id])
  assert.deepEqual(folder.projectIds, [service.id, app.id])
})

test('project manifests cannot masquerade as a light app or web entry and catalog outages still allow opening', async t => {
  const view = rendererFixture(t)
  const api = view.window.electronAPI = {
    listProjects: async () => [{ ...service, lightApp: light, aiReady: true, kind: 'web', icon: {} }, { id: '' }],
    applications: { list: async () => { throw new Error('offline') } }
  }
  const rows = await loadProjectEntries()
  assert.equal(rows.length, 1)
  assert.equal(rows[0].icon, undefined)
  assert.equal(libraryKind(rows[0]), 'service')
  assert.equal(rows[0].aiReady, false)
  assert.equal(rows[0].aiUpgradeAvailable, false)
  api.applications.list = async () => ({ apps: [{ appId: 'worldbase.local.one', aiReady: true }] })
  assert.equal((await loadProjectEntries())[0].aiReady, true)
})

test('launchpad does not prune a saved folder on a partial response and routes results to the right opener', async t => {
  const view = rendererFixture(t)
  const saved = []
  const api = view.window.electronAPI = {
    getLaunchpadLayout: async () => ({
      folders: [{ id: 'f', name: 'Studio', projectIds: ['one', 'lightapp:one'] }],
      topLevelOrder: ['folder:f', 'project:two']
    }),
    saveLaunchpadLayout: async data => saved.push(data),
    listProjects: async () => [service, full],
    lightapps: { list: async () => { throw new Error('temporarily offline') } }
  }
  const launches = []
  view.window.addEventListener('worldbase:open-lightapp', event => launches.push(event.detail.id))
  const { state } = view.mount(launchpad, { onSelect: project => launches.push('project:' + project.id) })
  await flush()
  assert.equal(state.canReorder, false)
  assert.deepEqual(state.loadErrors, ['lightAppUi.loadError'])
  assert.deepEqual(saved, [])
  api.lightapps.list = async () => ({ apps: [light] })
  await state.loadProjects()
  assert.equal(state.canReorder, true)
  assert.deepEqual(state.folders[0].projectIds, ['one', 'lightapp:one'])
  state.searchQuery = '查询余额'
  assert.equal(state.searchUrlCandidate, null)
  assert.equal(state.canReorder, false)
  state.handleSearchEnter({ isComposing: true })
  assert.deepEqual(launches, [])
  state.handleSearchEnter({ preventDefault () {} })
  state.searchQuery = 'Next.js'
  assert.equal(state.searchUrlCandidate, null)
  state.handleSearchEnter({ preventDefault () {} })
  assert.deepEqual(launches, ['one', 'project:two'])
  state.searchQuery = 'https://example.test/'
  assert.equal(state.searchUrlCandidate, 'https://example.test/')
})

test('agent launcher edits reload both the open folder layout and website catalog without overwriting them', async t => {
  const view = rendererFixture(t)
  let refresh
  const cleanup = t.mock.fn()
  const write = t.mock.fn()
  const api = view.window.electronAPI = {
    onAppPreferencesChanged: fn => { refresh = fn; return cleanup },
    getLaunchpadLayout: async () => ({ folders: [], topLevelOrder: ['project:one'] }),
    listProjects: async () => [service],
    saveLaunchpadLayout: write
  }
  const { state, app } = view.mount(launchpad)
  await flush()
  api.getWebApps = async () => [web]
  api.getLaunchpadLayout = async () => ({
    folders: [{ id: 'folder', name: 'Docs', projectIds: [web.id, service.id] }],
    topLevelOrder: ['folder:folder']
  })
  await refresh('launcher')
  assert.deepEqual(state.folders[0].projectIds, ['web-app', 'one'])
  assert.equal(state.projects.find(row => row.id === web.id).name, web.name)
  assert.equal(write.mock.callCount(), 0)
  app.unmount()
  assert.equal(cleanup.mock.callCount(), 1)
})

test('a new folder takes the original target’s position after removing the dragged tile', async t => {
  const view = rendererFixture(t)
  view.window.electronAPI = {
    listProjects: async () => [service, full],
    lightapps: { list: async () => ({ apps: [light] }) }
  }
  const { state } = view.mount(launchpad)
  await flush()
  assert.deepEqual(state.topLevelOrder, ['project:lightapp:one', 'project:one', 'project:two'])
  state.createFolderWith('lightapp:one', 'one')
  assert.deepEqual(state.topLevelOrder, ['folder:' + state.openFolderId, 'project:two'])
  assert.deepEqual(state.openFolderData.projectIds, ['one', 'lightapp:one'])
  state.removeFromFolder('lightapp:one')
  assert.equal(state.openFolderData, null)
  assert.deepEqual(state.topLevelOrder, ['project:one', 'project:lightapp:one', 'project:two'])
})

test('launchpad imports native project files once each and previews a standalone light app before installation', async t => {
  const view = rendererFixture(t)
  const imports = []
  const api = view.window.electronAPI = {
    listProjects: async () => imports.length ? [service] : [],
    getPathForFile: file => '/tmp/' + file.name,
    importProjectPackageFromFile: async path => imports.push(path)
  }
  const { state } = view.mount(launchpad)
  await flush()
  assert.equal(state.showCreation, true)
  const a = new File([], 'assets.twapp')
  const b = new File([], 'calendar.TWAPP')
  const app = new File([JSON.stringify({
    format: 'worldbase.lightapp', version: 1,
    app: { name: 'Example', html: '<p>Example</p>', id: 'old', state: { private: true } }
  })], 'demo.wbapp.json')
  await state.importFiles([a, app])
  assert.ok(state.error)
  assert.deepEqual(imports, [])
  await state.importFiles([a, a, b])
  assert.deepEqual(imports, ['/tmp/assets.twapp', '/tmp/calendar.TWAPP'])
  assert.equal(state.showCreation, false)
  assert.equal(state.projects.length, 1)
  await state.importFiles([app])
  assert.deepEqual(state.preview, { name: 'Example', html: '<p>Example</p>' })
  assert.equal(state.isPackageActionPending, false)
  api.getPathForFile = () => ''
  await state.importFiles([a])
  assert.ok(state.error)
  assert.equal(imports.length, 2)
})

test('workspace creation offers all types and sends only an explicitly chosen kind to the draft', async t => {
  const view = rendererFixture(t)
  view.window.electronAPI = { listProjects: async () => [full] }
  const views = []
  const drafts = []
  view.window.addEventListener('worldbase:open-launchpad', event => views.push(event.detail.create))
  view.window.addEventListener('worldbase:create-lightapp', event => drafts.push(event.detail.prompt))
  const { state } = view.mount(picker, { surface: 'workspace' })
  state.launchpad()
  state.create()
  assert.deepEqual(views, [false, true])
  assert.deepEqual(drafts, [])
  const opened = view.mount(launchpad, { startCreating: true })
  await flush()
  assert.equal(opened.state.emptyLibrary, false)
  assert.equal(opened.state.showCreation, true)
  for (const filter of ['service', 'fullstack', 'light']) {
    state.filter = filter
    state.create()
  }
  assert.match(drafts[0], /node-api/)
  assert.match(drafts[1], /Next\.js/)
  assert.match(drafts[2], /create_lightweight_app/)
})

test('workspace combines all three kinds, ranks reusable tabs first and ignores stale reloads', async t => {
  const view = rendererFixture(t)
  let finish
  const late = new Promise(resolve => { finish = resolve })
  const api = view.window.electronAPI = {
    listProjects: async () => [service, full],
    lightapps: { list: () => late }
  }
  const picked = []
  const { state, app } = view.mount(picker, {
    surface: 'workspace', tabs: [
      { kind: 'project', state: { projectId: 'two' } },
      { kind: 'lightapp', state: { appId: 'one', context: { text: 'private' } } }
    ],
    onProject: project => picked.push(project.id), onSelect: item => picked.push(item.name)
  })
  api.lightapps.list = async () => ({ apps: [light, { ...light, id: 'off', enabled: false }, { ...light, id: 'chat', surfaces: ['chat'] }] })
  await state.refresh()
  finish({ apps: [] })
  await flush()
  assert.deepEqual(state.results.map(x => x.id), ['two', 'lightapp:one', 'one'])
  assert.deepEqual([...state.openIds], ['two'])
  assert.deepEqual(state.counts, { all: 3, light: 1, service: 1, fullstack: 1, web: 0 })
  state.filter = 'service'
  state.choose(state.results[0])
  state.filter = 'all'
  state.query = '查询余额'
  assert.equal(state.results.length, 1)
  state.choose(state.results[0])
  assert.deepEqual(picked, ['one', 'Billing'])
  api.listProjects = async () => { throw new Error('offline') }
  await state.refresh()
  assert.equal(state.results.length, 1)
  assert.deepEqual(state.errors, ['appLibrary.loadProjectsError'])
  app.unmount()
  assert.equal(view.window.listenerCount(), 0)
})

test('file and source pickers query only the intended catalog', async t => {
  const view = rendererFixture(t)
  const calls = []
  view.window.electronAPI = {
    listProjects: async () => { calls.push('projects'); return [full] },
    lightapps: { list: async () => { calls.push('light'); return { apps: [light] } } }
  }
  const { state } = view.mount(picker, { surface: 'coding' })
  await flush()
  assert.deepEqual(calls, ['projects'])
  assert.deepEqual(state.results.map(x => x.id), ['two'])
  const files = view.mount(picker, { surface: 'files', context: { fileName: 'demo.md' } })
  await flush()
  assert.deepEqual(calls, ['projects', 'light'])
  assert.deepEqual(files.state.results, [])
})
