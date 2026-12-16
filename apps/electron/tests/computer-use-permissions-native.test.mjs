import assert from 'node:assert/strict'
import test from 'node:test'
import { createComputerUsePermissionService } from '../electron/main-process/permissions/computer-use.ts'
import { registerComputerUsePermissionIpc } from '../electron/main-process/permissions/computer-use-ipc.ts'

const app = '/Applications/WorldBase.app'
const rendererUrl = 'file:///Applications/WorldBase.app/Contents/Resources/app.asar/dist/index.html'
const fallback = { isEmpty: () => false }
const icon = { isEmpty: () => false }

function fixture (options = {}, ipcOptions = {}) {
  const calls = { screen: 0, accessibility: [], requests: 0, panes: [], icons: [], drags: [], reveals: [] }
  const os = { screen: 'denied', accessibility: false }
  const service = createComputerUsePermissionService({
    platform: 'darwin', isPackaged: true, executablePath: app + '/Contents/MacOS/WorldBase',
    getScreenStatus: () => { calls.screen++; return os.screen },
    isAccessibilityTrusted: prompt => { calls.accessibility.push(prompt); return os.accessibility },
    requestScreenAccess: async () => { calls.requests++ },
    openExternal: async url => { calls.panes.push(url) },
    warn: () => {},
    ...options
  })
  service.initialize()
  const handlers = {}
  const listen = (name, fn) => { handlers[name] = fn }
  const sender = {
    isDestroyed: () => false,
    mainFrame: { url: rendererUrl + '?projectWindow=demo#chat' },
    startDrag: item => calls.drags.push(item)
  }
  const event = { sender, senderFrame: sender.mainFrame }
  registerComputerUsePermissionIpc({ handle: listen, on: listen }, service, {
    rendererUrl,
    windows: () => [null, { isDestroyed: () => false, webContents: sender }],
    backendAccess: async () => null,
    fallbackIcon: () => fallback,
    getFileIcon: async file => { calls.icons.push(file); return icon },
    showItemInFolder: file => calls.reveals.push(file),
    ...ipcOptions
  })
  return { calls, os, event, invoke: (name, ...args) => handlers['permissions:' + name](event, ...args) }
}

test('only explicit refresh rechecks permissions and updates subsequent reads and requests', async () => {
  const { calls, os, invoke } = fixture()
  os.screen = 'granted'
  os.accessibility = true
  assert.equal(invoke('getComputerUse').granted, false)
  assert.equal((await invoke('refreshComputerUse')).granted, true)
  assert.equal(invoke('getComputerUse').granted, true)
  assert.deepEqual(await invoke('requestComputerUse'), { granted: true })
  os.accessibility = false
  assert.equal(invoke('refreshComputerUse').granted, false)
  assert.equal(invoke('getComputerUse').granted, false)
  assert.equal(calls.screen, 3)
  assert.deepEqual(calls.accessibility, [false, false, false])
  assert.equal(calls.requests, 0)
  assert.deepEqual(calls.panes, [])
  await invoke('requestComputerUse')
  assert.match(calls.panes[0], /Privacy_Accessibility$/)
  assert.equal(calls.requests, 0)
})

test('macOS grants must be effective in the running desktop backend before enabling', async () => {
  let probes = 0
  const backend = { screenGranted: false, accessibility: true }
  const { calls, os, invoke } = fixture({}, { backendAccess: async () => { probes++; return backend } })
  await invoke('refreshComputerUse')
  assert.equal(probes, 0)
  os.screen = 'granted'
  os.accessibility = true
  const pending = await invoke('refreshComputerUse')
  assert.equal(pending.granted, false)
  assert.deepEqual(pending.inactive, ['screen'])
  assert.equal(pending.screen, 'granted')
  backend.screenGranted = true
  assert.equal((await invoke('refreshComputerUse')).granted, true)
  assert.equal(probes, 2)
  assert.equal(calls.requests, 0)
  assert.deepEqual(calls.panes, [])
})

test('drag synchronously uses only the running bundle and a preloaded nonempty icon', async () => {
  const devApp = '/A folder/Electron.app'
  const { calls, invoke } = fixture({ isPackaged: false, executablePath: devApp + '/Contents/MacOS/Electron' })
  invoke('startComputerUseAppDrag', { file: '/tmp/unrelated', icon: 'arbitrary' })
  assert.deepEqual(calls.drags, [{ file: devApp, icon: fallback }])
  await Promise.resolve()
  invoke('startComputerUseAppDrag', '/tmp/unrelated')
  assert.deepEqual(calls.icons, [devApp])
  assert.deepEqual(calls.drags[1], { file: devApp, icon })
  assert.equal(invoke('revealComputerUseApp', '/tmp/unrelated'), true)
  assert.deepEqual(calls.reveals, [devApp])
})

test('Finder still works if neither icon can be loaded', async () => {
  const empty = { isEmpty: () => true }
  const { invoke, calls } = fixture({}, { fallbackIcon: () => empty, getFileIcon: async () => empty })
  await Promise.resolve()
  invoke('startComputerUseAppDrag')
  assert.deepEqual(calls.drags, [])
  assert.equal(invoke('revealComputerUseApp'), true)
  assert.deepEqual(calls.reveals, [app])
})

test('no app actions are available outside a running macOS app bundle', () => {
  for (const options of [
    { platform: 'win32' }, { platform: 'linux' }, { executablePath: '/usr/bin/app' },
    { executablePath: 'relative.app/Contents/MacOS/Example' }, { executablePath: '/bin/foo.app' }
  ]) {
    const { calls, invoke } = fixture(options)
    invoke('startComputerUseAppDrag')
    assert.equal(invoke('revealComputerUseApp'), false)
    assert.deepEqual(calls.icons, [])
    assert.deepEqual(calls.drags, [])
    assert.deepEqual(calls.reveals, [])
    if (options.platform) {
      assert.equal(invoke('refreshComputerUse').granted, true)
      assert.equal(calls.screen, 0)
      assert.deepEqual(calls.accessibility, [])
    }
  }
})

test('subframes, destroyed or foreign windows and navigated documents cannot invoke app actions', () => {
  for (const change of [
    event => { event.senderFrame = null },
    event => { event.senderFrame = { url: rendererUrl } },
    event => { event.sender = { ...event.sender } },
    event => { event.sender.isDestroyed = () => true },
    event => { event.sender.mainFrame.url = 'https://example.invalid/' }
  ]) {
    const { calls, event, invoke } = fixture()
    change(event)
    invoke('startComputerUseAppDrag')
    assert.equal(invoke('revealComputerUseApp'), false)
    assert.throws(() => invoke('refreshComputerUse'), /application window/)
    assert.throws(() => invoke('requestComputerUse', 'screen'), /application window/)
    assert.equal(calls.screen, 1)
    assert.deepEqual(calls.drags, [])
    assert.deepEqual(calls.reveals, [])
    assert.deepEqual(calls.panes, [])
  }
})
