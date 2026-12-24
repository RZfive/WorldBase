import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { readFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import test from 'node:test'
import { setImmediate as flush } from 'node:timers/promises'
import { transform } from 'esbuild'
import * as layout from '../electron/main-process/desktop-native-layout.ts'

test('badge imagery caps the text, preserving the full accessible count', () => {
  assert.deepEqual(layout.desktopBadge(0), { total: 0, dock: '', overlay: null })
  assert.equal(layout.desktopBadge(-1).overlay, null)
  assert.equal(layout.desktopBadge(1).overlay.x, 0)
  assert.equal(layout.desktopBadge(9).overlay.x, 8 * 16)
  assert.equal(layout.desktopBadge(10).overlay.x, 9 * 16)
  assert.equal(layout.desktopBadge(99).dock, '99')
  assert.equal(layout.desktopBadge(100).dock, '99+')
  assert.equal(layout.desktopBadge(328).total, 328)
})

test('popup follows top, bottom and side taskbars on offset displays and fits small screens', () => {
  const area = { x: -1440, y: 24, width: 1440, height: 840 }
  const icon = { x: -50, y: 0, width: 20, height: 24 }
  assert.deepEqual(layout.desktopPanelBounds(area, icon, 900), { x: -376, y: 32, width: 368, height: 540 })
  assert.equal(layout.desktopPanelBounds(area, { ...icon, y: 864 }, 450).y, 406)
  assert.deepEqual(layout.desktopPanelBounds(area, { ...icon, x: -1460, y: 412 }, 200),
    { x: -1432, y: 316, width: 368, height: 216 })
  assert.deepEqual(layout.desktopPanelBounds({ x: 0, y: -200, width: 320, height: 200 }, undefined, NaN),
    { x: 8, y: -192, width: 304, height: 184 })
})

// Exercise the real lifecycle without registering shortcuts on the test runner.
const url = new URL('../electron/main-process/desktop-native.ts', import.meta.url)
const { code } = await transform(await readFile(url, 'utf8'), {
  loader: 'ts', format: 'cjs', target: 'node22', define: { 'import.meta.url': JSON.stringify(url.href) }
})
const require = createRequire(import.meta.url)

function fixture (t, platform = 'darwin') {
  const icons = new Set()
  const shortcuts = new Map()
  const visibility = []
  const powerMonitor = new EventEmitter()
  const display = { id: 1, workArea: { x: 0, y: 22, width: 1024, height: 700 } }
  const dock = { setMenu (menu) { this.menu = menu }, setBadge (count) { this.badge = count } }
  const mainState = {}
  const quit = t.mock.fn()
  class Window extends EventEmitter {
    constructor (options) {
      super()
      this.options = options
      this.shown = !options
      this.webContents = Object.assign(new EventEmitter(), {
        session: { setPermissionCheckHandler () {}, setPermissionRequestHandler () {} },
        setWindowOpenHandler (handler) { this.handler = handler }
      })
    }
    isVisible () { return this.shown }
    isDestroyed () { return Boolean(this.closed) }
    close () {
      let prevented = false
      this.emit('close', { preventDefault () { prevented = true } })
      if (!prevented) this.destroy()
    }
    destroy () { this.closed = true; this.emit('closed') }
    hide () { this.shown = false; this.emit('hide') }
    show () { this.shown = true; this.emit('show') }
    focus () { this.emit('focus') }
    isFullScreen () { return Boolean(this.fullScreen) }
    setFullScreen (value) { this.fullScreen = value }
    isMinimized () { return Boolean(this.minimized) }
    minimize () { this.minimized = true; this.emit('minimize') }
    restore () { this.minimized = false; this.emit('restore') }
    setOverlayIcon (image, label) { this.overlay = { image, label } }
    setMenu () {}
    setVibrancy (material) { this.material = material }
    setVisibleOnAllWorkspaces () {}
    setBounds (bounds) { this.bounds = bounds }
    async loadFile () {}
  }
  const main = new Window()
  const mocks = {
    ...layout, mainState, app: { dock, quit, setBadgeCount (value) { dock.badge = value } }, powerMonitor,
    desktopIcon: () => ({ crop: rect => rect }), trayIcon: value => value, releaseBotTray () {},
    focusMainWindow (win) {
      if (win.isMinimized()) win.restore()
      win.show()
    },
    Menu: { buildFromTemplate: items => items },
    BrowserWindow: Window,
    Tray: class extends EventEmitter {
      constructor () { super(); icons.add(this) }
      destroy () { icons.delete(this) }
      isDestroyed () { return !icons.has(this) }
      setContextMenu (menu) { this.menu = menu }
      popUpContextMenu (menu) { this.menu = menu }
      setToolTip (text) { this.tip = text }
      setImage () {}
      setIgnoreDoubleClickEvents () {}
      getBounds () { return { x: 890, y: 0, width: 22, height: 22 } }
    },
    screen: Object.assign(new EventEmitter(), {
      getPrimaryDisplay: () => display, getDisplayNearestPoint: () => display,
      getCursorScreenPoint: () => ({ x: 500, y: 350 }), getDisplayMatching: () => display
    }),
    globalShortcut: {
      register (key, callback) {
        if (key === 'Alt+T' || shortcuts.has(key)) return false
        shortcuts.set(key, callback)
        return true
      },
      unregister: key => shortcuts.delete(key)
    }
  }
  const mod = {}
  new Function('require', 'module', 'process', code)(id => id.startsWith('node:') ? require(id) : mocks, mod, { platform, env: {} })
  mod.exports.installMainWindowCloseHandler(main)
  const native = new mod.exports.DesktopNative({
    getMainWindow: () => main, onVisible: (...args) => visibility.push(args)
  })
  t.after(() => native.dispose())
  const update = preferences => native.update({
    locale: 'en-US', badgeCount: 127, attentionCount: 2, unreadCount: 125, runningCount: 1,
    preferences: { badge: true, tray: true, background: false, quietUntil: 0, ...preferences }
  })
  update()
  return { native, main, dock, powerMonitor, update, shortcuts, visibility, icons, mainState, quit, mocks }
}

for (const platform of ['darwin', 'win32', 'linux']) {
  test(platform + ' keeps the main window alive until an explicit quit finishes cleanup', t => {
    const { main, icons, quit, mainState, native } = fixture(t, platform)
    const [tray] = icons
    main.close()
    main.close()
    assert.equal(main.isMinimized(), true)
    assert.equal(main.isDestroyed(), false)
    assert.equal(quit.mock.callCount(), 0)
    if (platform === 'darwin') tray.emit('right-click')
    tray.menu.find(item => item.label === 'Open WorldBase').click()
    assert.equal(main.isMinimized(), false)
    assert.equal(main.isVisible(), true)
    main.close()
    assert.equal(icons.size, 1)
    tray.menu.find(item => item.label === 'Quit WorldBase').click()
    assert.equal(quit.mock.callCount(), 1)
    mainState.isQuitCleanupRunning = true
    native.dispose()
    main.close()
    assert.equal(main.isDestroyed(), false)
    mainState.isQuitCleanupRunning = false
    mainState.hasFinishedQuitCleanup = true
    main.close()
    assert.equal(main.isDestroyed(), true)
  })

  test(platform + ' keeps a quit option with the persistent icon disabled', t => {
    const { main, icons, update, dock } = fixture(t, platform)
    update({ tray: false })
    assert.equal(icons.size, 0)
    main.close()
    assert.equal(main.isMinimized(), true)
    if (platform === 'darwin') {
      assert.equal(icons.size, 0)
      assert.ok(dock.menu.length)
    } else {
      assert.equal(icons.size, 1)
      assert.ok([...icons][0].menu.some(item => item.label === 'Quit WorldBase'))
    }
    main.restore()
    assert.equal(icons.size, 0)
  })
}

test('macOS leaves full screen once before minimizing, even without the desktop service', t => {
  const { main, native } = fixture(t)
  native.dispose()
  main.fullScreen = true
  main.close()
  main.close()
  assert.equal(main.fullScreen, false)
  assert.equal(main.listenerCount('leave-full-screen'), 1)
  assert.equal(main.isMinimized(), false)
  main.emit('leave-full-screen')
  assert.equal(main.isMinimized(), true)
  assert.equal(main.isDestroyed(), false)
})

test('a failed tray never strands a hidden window or turns close into quit', t => {
  const { main, update, quit, mocks } = fixture(t, 'win32')
  update({ tray: false, background: true })
  t.mock.method(console, 'warn', () => {})
  mocks.Tray = class { constructor () { throw new Error('no tray') } }
  main.close()
  assert.equal(main.isMinimized(), true)
  assert.equal(main.isVisible(), true)
  assert.equal(quit.mock.callCount(), 0)
})

test('Bot background mode borrows a single tray and releases only temporary icons', t => {
  const { main, dock, mainState, update, native, icons } = fixture(t)
  assert.equal(dock.badge, '99+')
  mainState.longTermGoalService = { shouldKeepAppOpen: () => true }
  main.close()
  assert.equal(main.shown, false)
  assert.equal(main.isMinimized(), false)
  assert.equal(icons.size, 1)
  main.show()
  assert.equal(icons.size, 1)
  update({ tray: false, badge: false })
  assert.equal(icons.size, 0)
  assert.equal(dock.badge, '')
  main.close()
  assert.equal(icons.size, 1)
  main.show()
  assert.equal(icons.size, 0)
  mainState.longTermGoalService = null
  update({ background: true })
  main.close()
  assert.equal(main.shown, false)
  update({ tray: false, background: true })
  assert.equal(main.shown, true)
  assert.equal(icons.size, 0)
  native.dispose()
  assert.equal(dock.badge, '')
  assert.deepEqual(dock.menu, [])
})

test('conflicts preserve the old accelerator, lock and non-composing Escape hide the isolated panel', async t => {
  const { native, shortcuts, visibility, powerMonitor, icons } = fixture(t)
  assert.equal(native.setShortcut('Command+J'), true)
  assert.equal(native.setShortcut('Alt+T'), false)
  shortcuts.get('Command+J')()
  await flush()
  const panel = native.panel
  const { webPreferences } = panel.options
  assert.equal(webPreferences.partition, 'worldbase-desktop-panel')
  assert.equal(webPreferences.sandbox, true)
  assert.equal(webPreferences.nodeIntegration, false)
  assert.equal(panel.webContents.handler().action, 'deny')
  assert.deepEqual(visibility, [[true, 'chat']])
  const pressEscape = isComposing => panel.webContents.emit('before-input-event', { preventDefault () {} },
    { type: 'keyDown', key: 'Escape', isComposing })
  pressEscape(true)
  assert.ok(panel.shown)
  pressEscape(false)
  assert.equal(panel.shown, false)
  const [tray] = icons
  tray.emit('click')
  assert.deepEqual(visibility.at(-1), [true, 'tasks'])
  powerMonitor.emit('lock-screen')
  native.show('chat')
  assert.equal(panel.shown, false)
  powerMonitor.emit('unlock-screen')
  native.show('chat')
  assert.ok(panel.shown)
  native.dispose()
  assert.equal(shortcuts.size, 0)
  assert.equal(panel.closed, true)
  assert.equal(icons.size, 0)
  assert.deepEqual(powerMonitor.eventNames(), [])
})

test('Windows restores an accessible overlay, Linux retains a taskbar entry', t => {
  const win = fixture(t, 'win32')
  assert.equal(win.main.overlay.image.x, 144)
  assert.match(win.main.overlay.label, /127/)
  win.main.overlay = null
  win.main.show()
  assert.equal(win.main.overlay.image.x, 144)
  win.update({ badge: false })
  assert.equal(win.main.overlay.image, null)
  const linux = fixture(t, 'linux')
  linux.update({ background: true })
  linux.main.close()
  assert.equal(linux.main.minimized, true)
  assert.equal(linux.dock.badge, 127)
})
