// Run after pnpm build && pnpm build:preload. Exercise a real Electron window,
// tray and sandboxed panel against a deterministic, offline model and history.
import { spawn } from 'node:child_process'
import { access, copyFile, mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { build } from 'esbuild'

const require = createRequire(import.meta.url)
const root = fileURLToPath(new URL('..', import.meta.url))
const dist = path.join(root, 'dist')
const preload = path.join(root, 'dist-electron/electron/desktop-preload.js')
await Promise.all([access(path.join(dist, 'desktop-panel.html')), access(preload)])

// The services themselves run unmodified. Redirect just their external edges.
const stubs = new Map([
  ['./state.js', 'export const mainState = {}'],
  ['./ai/agent-context.js', 'export const resolveProviderConfig = () => ({ providerId: "mock", model: "offline" })'],
  ['./ai/selected-execution-engine.js', 'import { mainState } from "./state.js"; export const startSelectedRustHarness = () => mainState.rustHarnessEngine'],
  ['../../src/main/i18n/main-i18n.js', 'import { mainState } from "./state.js"; export const getMainLocale = () => mainState.locale || "en-US"; export const t = key => key'],
  ['../../src/main/notifications.js', `
    export { focusMainWindow } from "./src/main/notifications.ts"
    export function showAppNotification() { throw new Error("Unexpected OS notification") }
  `]
])

// Embedded by esbuild in the temporary Electron entry, never in the app.
async function exercise (DesktopService, installMainWindowCloseHandler, mainState) {
  const assert = require('node:assert/strict')
  const path = require('node:path')
  const { setTimeout: pause } = require('node:timers/promises')
  const { app, BrowserWindow, globalShortcut, ipcMain } = require('electron')
  app.setPath('userData', path.resolve(__dirname, '../../profile'))
  await app.whenReady()
  const main = mainState.mainWindow = new BrowserWindow({
    show: false, frame: false, width: 320, height: 200, title: 'WorldBase smoke test',
    webPreferences: { preload: path.join(__dirname, 'host.js'), sandbox: true }
  })
  installMainWindowCloseHandler(main)
  await main.loadURL('data:text/html,<title>WorldBase smoke test</title>')
  const settings = { desktopNotifications: { badge: false, tray: true } }
  mainState.settingsStore = {
    read: () => settings,
    write: patch => Object.assign(settings, patch),
    getAIExecutionPreferences: () => ({ notifyOnTaskComplete: false }),
    getThemePreference: () => 'system',
    getOnlineGroupMessageReminders: () => false
  }
  const saved = []
  const calls = []
  let finish
  const hold = new Promise(resolve => { finish = resolve })
  mainState.chatHistory = { save: async item => saved.push(structuredClone(item)), list: async () => [] }
  mainState.rustHarnessEngine = {
    async * chatStream (messages, _, options) {
      calls.push({ messages, options })
      if (calls.length === 1) {
        yield { type: 'token', content: 'First token' }
        await hold
      }
      yield { type: 'done', message: { role: 'assistant', content: calls.length === 1 ? 'First answer' : 'Follow-up answer' } }
    }
  }
  const service = new DesktopService(() => {})
  const native = service.native
  const activations = []
  let activeCount = 0
  const watchReopen = (_event, hasVisibleWindows) => {
    activations.push({ hasVisibleWindows, panelVisible: service.panelVisible, mainVisible: main.isVisible() })
  }
  const watchActive = () => { activeCount++ }
  let opened
  let receipt
  ipcMain.on('desktop:read', (event, id) => {
    receipt = { id, focus: native.panel?.isFocused(), contents: event.sender.isFocused() }
  })
  ipcMain.on('test:opened', (event, target) => {
    if (event.sender === main.webContents) opened = target
  })
  const check = (expression) => native.panel.webContents.executeJavaScript(expression)
  const eventually = async (label, checkCondition) => {
    for (let i = 0; i < 150; i++) {
      if (await checkCondition()) return
      await pause(40)
    }
    const page = native.panel && await check('({body: document.body?.innerText, focus: document.hasFocus(), visibility: document.visibilityState, active: document.activeElement?.tagName})')
    const status = { page, receipt, focused: native.panel?.isFocused(), shown: service.panelVisible }
    throw new Error('Timeout waiting for ' + label + '. ' + JSON.stringify(status))
  }
  const key = keyCode => {
    for (const type of ['keyDown', 'keyUp']) native.panel.webContents.sendInputEvent({ type, keyCode })
  }
  const submit = async text => {
    await eventually('composer focus', () => check('document.activeElement?.tagName === "TEXTAREA" && document.hasFocus()'))
    await native.panel.webContents.insertText(text)
    await eventually('send enabled', () => check('document.querySelector("button[aria-label=Send]")?.disabled === false'))
    key('Enter')
  }
  const openFromTray = async () => {
    const wasVisible = main.isVisible()
    const previous = activations.length
    native.tray.emit('click')
    await eventually('tray click to show panel', () => service.panelVisible)
    if (process.platform === 'darwin') {
      // Let AppKit dispatch any reopening event queued by NSPanel.show/focus.
      await pause(180)
      assert.deepEqual(activations.slice(previous), [], 'A tray click must not request Dock-style reopening')
    }
    assert.equal(main.isVisible(), wasVisible, 'Panel display preserves main window visibility')
  }
  try {
    service.start()
    const tray = native.tray
    assert.ok(tray && !tray.isDestroyed())
    const shortcut = 'Control+Alt+Shift+9'
    if (native.setShortcut(shortcut)) {
      assert.ok(globalShortcut.isRegistered(shortcut))
      assert.ok(native.setShortcut(''))
      assert.equal(globalShortcut.isRegistered(shortcut), false)
    } else {
      console.warn('Unable to reserve the smoke-test shortcut, continuing with keyboard input checks.')
    }

    if (process.platform === 'darwin') {
      // Observe real app signals after launch. Becoming active and requesting
      // a reopen (the Dock click handler) are separate events on macOS.
      await pause(150)
      app.on('activate', watchReopen)
      app.on('did-become-active', watchActive)
    }
    await openFromTray()
    assert.equal(await check('typeof window.desktopPanel?.send'), 'function')
    assert.equal(await check('typeof window.electronAPI'), 'undefined')
    assert.equal(await check('typeof window.require'), 'undefined')
    if (await check('!!document.querySelector(".mac-material")')) {
      const reduced = await check('matchMedia("(prefers-reduced-transparency: reduce)").matches')
      if (!reduced) await checkGlassReadability(service, check, eventually, mainState.settingsStore)
    }
    await submit('First question')
    await eventually('incremental assistant text', () => check('document.querySelector(".assistant")?.textContent === "First token"'))
    assert.equal(saved.length, 0)
    key('Escape')
    await eventually('Escape hides panel', () => !service.panelVisible)
    assert.equal(native.panel.isDestroyed(), false)
    finish()
    await eventually('background save', () => saved.length === 1)
    assert.deepEqual(saved[0].messages.map(m => m.content), ['First question', 'First answer'])
    assert.equal(calls[0].options.abortSignal.aborted, false)
    assert.deepEqual(calls[0].options.allowedToolNames, ['__quick_ask_no_tools__'])
    assert.equal(calls[0].options.computerUseEnabled, false)
    assert.equal(calls[0].options.targetProjectId, null)

    await openFromTray()
    await eventually('unread result in activity', () => check('document.querySelector(".activity strong")?.textContent === "First question"'))
    assert.equal(await check('window.desktopPanel.getState().then(state => state.badgeCount)'), 1)
    await check('document.querySelector(".activity").click()')
    await eventually('first reply shown', () => check('document.querySelector(".assistant")?.textContent === "First answer"'))
    await eventually('visible reply marked read', () => check('window.desktopPanel.getState().then(state => state.badgeCount === 0)'))
    if (process.platform === 'darwin') {
      console.log('macOS initial and repeated tray show', { activate: activations.length, didBecomeActive: activeCount })
    }
    await submit('Second question')
    await eventually('follow-up shown', () => check('document.querySelectorAll(".assistant")[1]?.textContent === "Follow-up answer"'))
    await eventually('follow-up saved', () => saved.length === 2)
    assert.equal(calls.length, 2)
    assert.equal(saved[1].id, saved[0].id)
    assert.deepEqual(calls[1].messages.map(m => m.content), ['First question', 'First answer', 'Second question'])
    assert.deepEqual(saved[1].messages.map(m => m.content), ['First question', 'First answer', 'Second question', 'Follow-up answer'])
    await check('document.querySelector(\'button[aria-label="Open in main window"]\').click()')
    await eventually('main-window handoff', () => opened && !service.panelVisible && main.isVisible())
    assert.deepEqual(opened, { kind: 'conversation', id: saved[1].id, refresh: true })
    const originalContents = main.webContents
    main.close()
    await eventually('close minimizes the main window', () => main.isMinimized())
    assert.equal(main.isDestroyed(), false)
    assert.equal(native.tray, tray)
    native.trayMenu.getMenuItemById('open-main').click()
    const restored = () => main.isVisible() && !main.isMinimized() && (process.platform !== 'darwin' || main.isFocused())
    await eventually('tray restores the main window', restored)
    assert.equal(main.webContents, originalContents)
    mainState.longTermGoalService = { shouldKeepAppOpen: () => true }
    main.close()
    await eventually('Bot mode backgrounds the main window', () => process.platform === 'linux' ? main.isMinimized() : !main.isVisible())
    native.trayMenu.getMenuItemById('open-main').click()
    await eventually('tray restores the Bot window', restored)
    mainState.longTermGoalService = null
    assert.equal(native.tray, tray)
    if (process.env.WORLDBASE_DESKTOP_GLASS_PREVIEW) {
      service.releaseChat(saved[1].id)
      mainState.locale = 'zh-CN'
      await captureGlassPreview(native, check, openFromTray, eventually)
    } else if (process.env.WORLDBASE_DESKTOP_PREVIEW) {
      // Let the native restore finish before clicking the icon again. A late
      // focus event on the main window would dismiss the preview panel.
      if (process.platform === 'darwin') await pause(300)
      service.releaseChat(saved[1].id)
      mainState.locale = 'zh-CN'
      const now = Date.now()
      service.publish([
        { target: { kind: 'bot', id: 'review' }, title: '剪辑助手', attention: 'auth' },
        { target: { kind: 'group', id: 'group' }, title: '短片拍摄组', mentioned: true, updatedAt: now - 60000 },
        { target: { kind: 'conversation', id: 'travel' }, title: '核对周末拍摄预算', unread: true, updatedAt: now - 180000 },
        { target: { kind: 'conversation', id: 'report' }, title: '整理外景拍摄清单', running: true, startedAt: now - 139000 }
      ], null)
      await openFromTray()
      await eventually('muted group excluded', () => check('document.querySelectorAll(".activity").length === 3'))
      mainState.settingsStore.getOnlineGroupMessageReminders = () => true
      service.refresh()
      await eventually('sample activities', () => check('document.querySelectorAll(".activity").length === 4'))
      await pause(250)
      const image = await native.panel.webContents.capturePage()
      const fs = require('node:fs/promises')
      await fs.writeFile(process.env.WORLDBASE_DESKTOP_PREVIEW, image.toPNG(), { flag: 'wx' })
      console.log('Panel preview', process.env.WORLDBASE_DESKTOP_PREVIEW)
    }
    const quit = new Promise(resolve => app.once('before-quit', event => {
      event.preventDefault()
      resolve()
    }))
    native.trayMenu.getMenuItemById('quit').click()
    await quit
    service.dispose()
    assert.equal(tray.isDestroyed(), true)
    assert.equal(native.panel, null)
    mainState.hasFinishedQuitCleanup = true
    main.close()
    await eventually('explicit quit releases the main window', () => main.isDestroyed())
    console.log('Desktop panel passed: isolated preload, native tray, keyboard, streaming, background completion, read receipt, conversation handoff, close, restore and quit.')
  } finally {
    app.removeListener('activate', watchReopen)
    app.removeListener('did-become-active', watchActive)
    finish()
    service.dispose()
    if (!main.isDestroyed()) main.destroy()
  }
}
async function captureGlassPreview (native, check, openFromTray, eventually) {
  const fs = require('node:fs/promises')
  const path = require('node:path')
  const { setTimeout: pause } = require('node:timers/promises')
  await pause(300)
  await openFromTray()
  await eventually('empty material panel', () => check('!!document.querySelector(".mac-material .empty strong")'))
  // capturePage omits AppKit. Approximate the outer glass over a split backdrop
  // and leave the composer outline to the production CSS.
  await native.panel.webContents.insertCSS(`
    body { background: linear-gradient(168deg, #e3c789, #d9c198 42%, #bdc9db 56%, #a9b8cb) !important; }
    html[data-theme='dark'] body { background: linear-gradient(168deg, #665335, #554937 42%, #303f53 56%, #202c3c) !important; }
    .native-glass { box-shadow: inset 0 0 0 1px #ffffff42; }
  `)
  const output = process.env.WORLDBASE_DESKTOP_GLASS_PREVIEW
  const ext = path.extname(output)
  const dark = output.slice(0, output.length - ext.length) + '-dark' + ext
  for (const [theme, file] of [['light', output], ['dark', dark]]) {
    await check(`document.documentElement.dataset.theme = '${theme}'; true`)
    await pause(120)
    const image = await native.panel.webContents.capturePage()
    await fs.writeFile(file, image.toPNG(), { flag: 'wx' })
    console.log('Renderer-only glass preview', file)
  }
}
// Exercise computed styles, not CSS source, so broken Vue scoping is caught.
async function checkGlassReadability (service, check, eventually, settingsStore) {
  const assert = require('node:assert/strict')
  const readStyles = () => {
    const panel = document.querySelector('.mac-material')
    const compose = panel.querySelector('.compose')
    const color = (selector, pseudo) => getComputedStyle(panel.querySelector(selector), pseudo).color
    const surface = element => {
      const style = getComputedStyle(element)
      return [style.backgroundColor, style.backgroundImage, style.boxShadow]
    }
    const style = getComputedStyle(compose)
    return {
      native: panel.classList.contains('native-glass'), surfaces: [surface(panel), surface(compose)],
      composerEdge: [style.borderTopWidth, style.borderTopStyle, style.borderTopColor, style.borderTopLeftRadius],
      overlays: [panel, compose].flatMap(element => ['::before', '::after'].map(pseudo => getComputedStyle(element, pseudo).content)),
      ink: {
        title: color('h1'), caption: color('.empty > span:last-child'),
        input: color('textarea'), placeholder: color('textarea', '::placeholder'),
        hint: color('.compose .toolbar span'), toolbar: color('header button'), send: color('.send:disabled')
      }
    }
  }
  const channels = color => color.match(/[\d.]+/g).map(Number)
  const luminance = rgb => rgb.reduce((sum, c, i) => {
    const s = c / 255
    return sum + [0.2126, 0.7152, 0.0722][i] * (s <= 0.04045 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4)
  }, 0)
  const contrast = (a, b) => (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05)
  const original = settingsStore.getThemePreference
  try {
    for (const [theme, reference] of [['light', 170], ['dark', 85]]) {
      settingsStore.getThemePreference = () => theme
      service.refresh()
      await eventually(`panel follows ${theme} theme`, () => check(`document.documentElement.dataset.theme === '${theme}' && !!document.querySelector('.mac-material .empty strong')`))
      const { native, surfaces, composerEdge, overlays, ink } = await check(`(${readStyles.toString()})()`)
      const bg = luminance([reference, reference, reference])
      assert.deepEqual(overlays, ['none', 'none', 'none', 'none'], 'No renderer overlays behind the glass text')
      if (native) {
        for (const surface of surfaces) {
          assert.deepEqual(surface, ['rgba(0, 0, 0, 0)', 'none', 'none'], 'AppKit owns the panel and composer fill')
        }
        const [width, line, color, radius] = composerEdge
        assert.deepEqual([width, line, radius], ['1px', 'solid', '19px'], 'The input has a fine outline aligned with the AppKit radius')
        const [r, g, b, alpha = 1] = channels(color)
        const edge = luminance([r, g, b].map(c => c * alpha + reference * (1 - alpha)))
        assert.ok(contrast(edge, bg) >= 2.5, `${theme} composer outline must stand out on the reference backdrop`)
      }
      let minimum = Infinity
      for (const [name, color] of Object.entries(ink)) {
        assert.match(color, /^rgb\(/, `${theme} ${name} uses opaque foreground ink`)
        const fg = luminance(channels(color))
        assert.ok(theme === 'light' ? fg < bg : fg > bg, `${theme} ${name} (${color}) must follow the panel theme`)
        const ratio = contrast(fg, bg)
        minimum = Math.min(minimum, ratio)
        assert.ok(ratio >= 4.5, `${theme} ${name} palette contrast: ${ratio.toFixed(2)}:1`)
      }
      // This checks the palette against a reference, not every possible wallpaper.
      console.log(`Glass foreground: ${theme} theme, ${minimum.toFixed(2)}:1 minimum against reference rgb(${reference}, ${reference}, ${reference})`)
    }
  } finally {
    settingsStore.getThemePreference = original
    service.refresh()
  }
}

const temp = await mkdtemp(path.join(tmpdir(), 'worldbase-desktop-smoke-'))
try {
  const output = path.join(temp, 'dist-electron/electron')
  const profile = path.join(temp, 'profile')
  const entry = path.join(output, 'test.cjs')
  await mkdir(output, { recursive: true })
  await mkdir(profile)
  await symlink(dist, path.join(temp, 'dist'), process.platform === 'win32' ? 'junction' : 'dir')
  await copyFile(preload, path.join(output, 'desktop-preload.js'))
  const glass = path.join(path.dirname(preload), 'desktop-glass.node')
  const hasGlassAddon = process.platform === 'darwin' && await access(glass).then(() => true, () => false)
  if (hasGlassAddon) await copyFile(glass, path.join(output, 'desktop-glass.node'))
  await writeFile(path.join(output, 'host.js'), `
    const { ipcRenderer } = require('electron')
    ipcRenderer.on('desktop:open', (_, target) => ipcRenderer.send('test:opened', target))
  `)
  await build({
    stdin: {
      resolveDir: root,
      contents: `
        import { DesktopService } from './electron/main-process/desktop-service.ts'
        import { installMainWindowCloseHandler } from './electron/main-process/desktop-native.ts'
        import { mainState } from './state.js'
        const { app } = require('electron')
        ${captureGlassPreview.toString()}
        ${checkGlassReadability.toString()}
        const timeout = setTimeout(() => { console.error('Desktop smoke timed out'); app.exit(1) }, 45000)
        ;(${exercise.toString()})(DesktopService, installMainWindowCloseHandler, mainState)
          .then(() => app.exit(0), error => { console.error(error); app.exit(1) })
      `
    },
    outfile: entry, platform: 'node', format: 'cjs', target: 'node22', bundle: true,
    external: ['electron'],
    banner: { js: 'const import_meta_url = require("node:url").pathToFileURL(__filename).href;' },
    define: { 'import.meta.url': 'import_meta_url' },
    plugins: [{
      name: 'offline-fixture',
      setup (plugin) {
        plugin.onResolve({ filter: /.*/ }, ({ path }) => stubs.has(path) ? { path, namespace: 'offline' } : undefined)
        plugin.onLoad({ filter: /.*/, namespace: 'offline' }, ({ path }) => ({ contents: stubs.get(path), resolveDir: root }))
      }
    }]
  })
  const env = { ...process.env }
  delete env.ELECTRON_RUN_AS_NODE
  delete env.VITE_DEV_SERVER_URL
  delete env.WORLDBASE_DESKTOP_PREVIEW
  if (process.argv.includes('--screenshot')) {
    const folder = await mkdtemp(path.join(tmpdir(), 'worldbase-panel-preview-'))
    env.WORLDBASE_DESKTOP_PREVIEW = path.join(folder, 'desktop-panel.png')
  }
  const child = spawn(require('electron'), [entry, '--disable-background-networking', '--user-data-dir=' + profile], { env, stdio: 'inherit' })
  const status = await new Promise((resolve, reject) => {
    child.once('error', reject)
    child.once('exit', resolve)
  })
  if (status !== 0) throw new Error('Desktop panel smoke test failed')
} finally {
  await rm(temp, { recursive: true, force: true })
}
