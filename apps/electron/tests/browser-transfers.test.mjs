import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { mkdtemp, mkdir, readFile, realpath, rm, symlink, writeFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { randomUUID } from 'node:crypto'
import test from 'node:test'
import { transform } from 'esbuild'
import * as browserTransfers from '../electron/main-process/browser-transfers.ts'
import * as windowState from '../electron/main-process/state.ts'
import * as constants from '../electron/main-process/constants.ts'
import * as security from '../src/shared/page-automation-security.ts'
import { onRendererGone } from '../src/main/renderer-lifetime.ts'
import {
  browserDownloadPath, cancelBrowserUpload, downloadInProgress, getBrowserDownloads,
  registerBrowserUpload, trackBrowserDownload, uploadBrowserFiles
} from '../electron/main-process/browser-transfers.ts'

function guest (id) {
  return Object.assign(new EventEmitter(), {
    id, getType: () => 'webview', isDestroyed: () => false, getURL: () => 'https://fixture.test/send'
  })
}

// Load the real webview handlers without creating Electron windows.
const windowsUrl = new URL('../electron/main-process/windows.ts', import.meta.url)
const { code } = await transform(await readFile(windowsUrl, 'utf8'), {
  loader: 'ts', format: 'cjs', target: 'node22', define: { 'import.meta.url': JSON.stringify(windowsUrl.href) }
})
const require = createRequire(import.meta.url)
const mod = {}
const stubs = { ...windowState, ...browserTransfers, ...constants, ...security, onRendererGone, t: key => key }
new Function('require', 'module', code)(id => id.startsWith('node:') ? require(id) : stubs, mod)

test('webview popups route only safe GET targets to their current owner and deny native windows', () => {
  const opened = []
  const host = Object.assign(guest(6), { send: (channel, data) => opened.push({ channel, data }) })
  const window = { webContents: host, isDestroyed: () => false }
  const session = new EventEmitter()
  const page = Object.assign(guest(9), {
    hostWebContents: host, session, setWindowOpenHandler (fn) { this.open = fn }
  })
  mod.exports.attachMainWindowWebviewHandlers(window)
  host.emit('did-attach-webview', {}, page)
  const popup = request => assert.deepEqual(page.open(request), { action: 'deny' })
  const url = 'https://fixture.test/child'
  popup({ url })
  popup({ url, postBody: { data: [] } })
  for (const target of ['file:///tmp/test', 'about:blank', 'not a URL', 'https://user:pass@fixture.test/']) popup({ url: target })
  page.hostWebContents = guest(10)
  popup({ url })
  assert.deepEqual(opened, [{ channel: 'browser:openUrlInDock', data: { webContentsId: 9, url } }])
})

test('page and workspace requests release shared listeners, pending entries and upload grants on host loss', async t => {
  const { runWithAiRequestWindow, requestPageAutomationFromRenderer, requestWorkspaceTabControlFromRenderer } = mod.exports
  for (const reason of ['did-navigate', 'render-process-gone', 'destroyed', 'send-failed', 'settled']) {
    const f = await fixture(t)
    const host = { webContents: f.sender, isDestroyed: () => false }
    const messages = new Map()
    f.sender.send = (key, payload) => {
      messages.set(key, payload.requestId)
      if (reason === 'send-failed') throw new Error('Lost renderer')
    }
    const page = runWithAiRequestWindow(host, () => requestPageAutomationFromRenderer({
      type: 'action', action: { type: 'upload', selector: f.request.selector, files: [f.file] }
    }))
    const tabs = runWithAiRequestWindow(host, () => requestWorkspaceTabControlFromRenderer({ action: 'list' }))
    f.request.requestId = messages.get('pageAutomation:request')
    const tabId = messages.get('workspace:tabControl')
    if (reason === 'settled') {
      windowState.pendingPageAutomationRequests.get(f.request.requestId).resolve({ ok: true })
      windowState.pendingWorkspaceTabControlRequests.get(tabId).resolve({ ok: true, action: 'list', tabs: [] })
      await Promise.all([page, tabs])
    } else {
      if (reason !== 'send-failed') {
        assert.equal(f.sender.listenerCount('did-navigate'), 1)
        f.sender.emit(reason)
      }
      await Promise.all([assert.rejects(page, /pageAutomationNoWindow/), assert.rejects(tabs, /closed or reloaded/)])
    }
    assert.equal(windowState.pendingPageAutomationRequests.size, 0)
    assert.equal(windowState.pendingWorkspaceTabControlRequests.size, 0)
    assert.deepEqual(f.sender.eventNames(), [])
    assert.equal((await f.send()).ok, false)
  }
})

test('download receipts are per guest, omit URL secrets and only include completed paths', () => {
  const page = guest(31)
  const item = Object.assign(new EventEmitter(), {
    getState: () => 'progressing', getReceivedBytes: () => 5, getTotalBytes: () => 100,
    getURL: () => 'https://test:password@fixture.test/file?token=private#fragment',
    getSavePath: () => 'report.txt'
  })
  trackBrowserDownload(page, item, 'report.txt')
  assert.equal(downloadInProgress('report.txt'), true)
  const first = getBrowserDownloads(page).downloads[0]
  assert.equal(first.path, undefined)
  assert.equal(first.url, 'https://fixture.test/file')
  assert.equal(getBrowserDownloads(guest(31)).downloads.length, 0)
  item.getReceivedBytes = () => 100
  item.emit('updated', {}, 'progressing')
  item.emit('done', {}, 'completed')
  assert.equal(item.listenerCount('updated'), 0)
  assert.equal(downloadInProgress('report.txt'), false)
  const finished = getBrowserDownloads(page).downloads[0]
  assert.equal(first.id, finished.id)
  assert.equal(finished.path, 'report.txt')
  assert.equal(finished.receivedBytes, 100)
  assert.equal(finished.state, 'completed')
  trackBrowserDownload(page, item, 'incomplete.txt')
  item.emit('done', {}, 'cancelled')
  const [cancelled] = getBrowserDownloads(page).downloads
  assert.equal(cancelled.state, 'cancelled')
  assert.equal(cancelled.path, undefined)
  assert.equal(downloadInProgress('incomplete.txt'), false)
})

test('download paths disambiguate concurrent names, links and long Unicode suggestions', async t => {
  const dir = await mkdtemp(path.join(tmpdir(), 'wb-download-'))
  t.after(() => rm(dir, { force: true, recursive: true }))
  const choose = name => browserDownloadPath(dir, name)
  const file = path.join(dir, 'report.csv')
  assert.equal(choose('../report.csv'), file)
  assert.equal(choose('C:\\elsewhere\\report.csv'), file)
  const item = new EventEmitter()
  trackBrowserDownload(undefined, item, file)
  assert.equal(choose('report.csv'), path.join(dir, 'report (1).csv'))
  if (process.platform !== 'linux') assert.equal(choose('REPORT.csv'), path.join(dir, 'REPORT (1).csv'))
  item.emit('done', {}, 'interrupted')
  assert.equal(choose('report.csv'), file)
  await writeFile(file, 'existing')
  if (process.platform !== 'win32') {
    await symlink(path.join(dir, 'missing'), path.join(dir, 'report (1).csv'))
    assert.equal(choose('report.csv'), path.join(dir, 'report (2).csv'))
  }
  for (const name of ['..', '.env', 'CON.txt', 'hidden\u202Etxt.exe', 'needs:?*cleaning. ', 'a.' + 'a'.repeat(300), '中文📄'.repeat(100) + '.xlsx']) {
    const candidate = choose(name)
    assert.equal(path.dirname(candidate), dir)
    const safe = path.basename(candidate)
    assert.doesNotMatch(safe, /^(?:\.|CON\.)|[\uFFFD\u202E:?*]|[. ]$/i)
    assert.ok(Buffer.byteLength(safe) <= 180)
    if (name.endsWith('.xlsx')) assert.ok(safe.endsWith('.xlsx'))
  }
})

async function fixture (t, manual = false) {
  const root = await realpath(await mkdtemp(path.join(tmpdir(), 'wb-transfer-')))
  const file = path.join(root, 'fixture.txt')
  await writeFile(file, 'fixture')
  const sender = guest(3)
  const target = Object.assign(guest(31), { hostWebContents: sender })
  const request = {
    requestId: randomUUID(), webContentsId: target.id, origin: 'https://fixture.test',
    selector: '#input', files: manual ? [] : [file]
  }
  const applied = []
  const input = { localName: 'input', backendNodeId: 7, attributes: ['type', 'file'] }
  const consent = {
    appData: path.join(root, 'userData'),
    pick: async () => [file],
    confirm: async () => true,
    acquire: async () => ({
      release () {},
      debugger: {
        async sendCommand (method, params) {
          if (method === 'DOM.getDocument') return { root: { nodeId: 1 } }
          if (method === 'DOM.querySelectorAll') return { nodeIds: [5] }
          if (method === 'DOM.describeNode') return { node: input }
          if (method === 'DOM.setFileInputFiles') applied.push(params)
          else throw new Error('Unexpected debugger command')
        }
      }
    })
  }
  const start = () => registerBrowserUpload(request.requestId, sender.id, {
    type: 'action', action: { type: 'upload', selector: request.selector, files: request.files },
    expectedOrigin: request.origin, expectedWebContentsId: target.id
  })
  const cancel = () => cancelBrowserUpload(request.requestId, sender.id)
  const send = () => uploadBrowserFiles(request, target, sender, consent)
  t.after(async () => {
    cancel()
    await rm(root, { force: true, recursive: true })
  })
  return { target, sender, root, file, input, consent, request, start, cancel, send, applied }
}

test('one matching request, one approved attachment, with a basename-only receipt', async t => {
  for (const manual of [false, true]) {
    const f = await fixture(t, manual)
    let confirmed = false
    f.consent.confirm = async (origin, files) => {
      assert.equal(origin, f.request.origin)
      assert.deepEqual(files, [f.file])
      confirmed = true
      return true
    }
    assert.equal((await f.send()).ok, false)
    f.start()
    assert.deepEqual(await f.send(), { ok: true, files: ['fixture.txt'] })
    assert.ok(confirmed)
    assert.equal((await f.send()).ok, false)
    assert.deepEqual(f.applied, [{ backendNodeId: 7, files: [f.file] }])
  }
})

test('an altered guest, selector, origin or path cannot spend an upload request', async t => {
  for (const tamper of [
    f => { f.target.hostWebContents = guest(8) },
    f => { f.request.selector = '#other' },
    f => { f.request.files = [] },
    f => { f.request.origin = 'https://elsewhere.test' },
    f => { f.request.webContentsId = 7 },
    f => { f.input.attributes.push('webkitdirectory', '') }
  ]) {
    const f = await fixture(t)
    f.start()
    tamper(f)
    let prompted = false
    f.consent.confirm = async () => { prompted = true; return true }
    assert.equal((await f.send()).ok, false)
    assert.equal(prompted, false)
    assert.deepEqual(f.applied, [])
  }
})

test('decline, timeout, navigation, replaced input, destroyed guest and late picker prevent uploads', async t => {
  for (const change of [
    () => false,
    f => { f.cancel(); return true },
    f => { f.target.emit('did-start-navigation'); return true },
    f => { f.target.emit('destroyed'); return true },
    f => { f.input.backendNodeId++; return true }
  ]) {
    const f = await fixture(t)
    f.consent.confirm = async () => change(f)
    f.start()
    assert.equal((await f.send()).ok, false)
    assert.deepEqual(f.applied, [])
  }
  const f = await fixture(t, true)
  f.consent.pick = async () => { f.cancel(); return new Promise(() => {}) }
  f.start()
  assert.equal((await f.send()).ok, false)
  assert.deepEqual(f.applied, [])
})

test('sensitive files, app data, folders and symlinks cannot be attached', async t => {
  const f = await fixture(t)
  await mkdir(f.consent.appData)
  await writeFile(path.join(f.consent.appData, 'settings.json'), '{}')
  await writeFile(path.join(f.root, '.env'), '')
  await writeFile(path.join(f.root, 'credentials.json'), '{}')
  const files = ['.env', 'credentials.json', 'userData/settings.json', '']
  if (process.platform !== 'win32') {
    await symlink(f.file, path.join(f.root, 'link'))
    files.push('link')
  }
  for (const relative of files) {
    f.request.files = [path.join(f.root, relative)]
    f.start()
    assert.equal((await f.send()).ok, false)
  }
  assert.deepEqual(f.applied, [])
})

test('unrelated subframes can load during consent, but a main-frame navigation still cancels', async t => {
  for (const navigate of [false, true]) {
    const f = await fixture(t)
    f.consent.confirm = async () => {
      f.target.emit('did-start-navigation', { isMainFrame: false })
      if (navigate) f.target.emit('did-start-navigation', { isMainFrame: true })
      return true
    }
    f.start()
    assert.equal((await f.send()).ok, !navigate)
    assert.equal(f.applied.length, navigate ? 0 : 1)
    assert.equal(f.target.eventNames().length, 0)
    assert.equal(f.sender.eventNames().length, 0)
  }
})

test('reloading or losing the host closes stalled consent and releases the debugger', { timeout: 2000 }, async t => {
  for (const reason of ['did-navigate', 'render-process-gone', 'destroyed']) {
    const f = await fixture(t)
    const lease = await f.consent.acquire()
    let released = 0
    f.consent.acquire = async () => ({ ...lease, release: () => { released++ } })
    let late
    f.consent.confirm = () => new Promise(resolve => {
      late = resolve
      f.sender.emit(reason)
    })
    f.start()
    assert.equal((await f.send()).ok, false)
    late(true)
    await Promise.resolve()
    assert.equal(released, 1)
    assert.deepEqual(f.applied, [])
    assert.deepEqual(f.target.eventNames(), [])
    assert.deepEqual(f.sender.eventNames(), [])
  }
})

test('multiple-file inputs apply the selection once and recheck multiple after consent', async t => {
  for (const removed of [false, true]) {
    const f = await fixture(t, true)
    const second = path.join(f.root, 'second.txt')
    await writeFile(second, 'second')
    f.input.attributes.push('multiple', '')
    f.consent.pick = async (origin, multiple) => {
      assert.ok(multiple)
      return [f.file, second]
    }
    f.consent.confirm = async () => {
      if (removed) f.input.attributes.splice(2)
      return true
    }
    f.start()
    assert.equal((await f.send()).ok, !removed)
    assert.deepEqual(f.applied, removed ? [] : [{ backendNodeId: 7, files: [f.file, second] }])
  }
})

test('a late debugger reply cannot continue an upload against a replacement document', { timeout: 2000 }, async t => {
  const f = await fixture(t)
  const calls = []
  let resume
  const detached = []
  f.consent.acquire = async () => ({
    release: () => detached.push(true),
    debugger: {
      sendCommand (method) {
        calls.push(method)
        return new Promise(resolve => {
          resume = resolve
          f.target.emit('did-start-navigation', { isMainFrame: true })
        })
      }
    }
  })
  f.start()
  assert.equal((await f.send()).ok, false)
  resume({ root: { nodeId: 3 } })
  await new Promise(resolve => setImmediate(resolve))
  assert.deepEqual(calls, ['DOM.getDocument'])
  assert.deepEqual(detached, [true])
})

test('an enclosing fieldset disabling the input during consent cancels the upload', async t => {
  const f = await fixture(t)
  let disabled = false
  const lease = await f.consent.acquire()
  const read = lease.debugger.sendCommand
  lease.debugger.sendCommand = async (method, params) =>
    disabled && params.selector === 'input[type="file"]:enabled' ? { nodeIds: [] } : read(method, params)
  f.consent.acquire = async () => lease
  f.consent.confirm = async () => { disabled = true; return true }
  f.start()
  assert.equal((await f.send()).ok, false)
  assert.ok(disabled)
  assert.deepEqual(f.applied, [])
})

test('guest preload throttles repeats but always reports a new kind of blocked dialog', async () => {
  const url = new URL('../electron/browser-dialog-preload.ts', import.meta.url)
  const { code } = await transform(await readFile(url, 'utf8'), { loader: 'ts', format: 'cjs', target: 'node22' })
  const events = []
  const ipcRenderer = { send: (...args) => events.push(args) }
  let ask
  let now = 0
  const contextBridge = {
    exposeInMainWorld: (_name, handler) => { ask = handler },
    executeInMainWorld () {}
  }
  new Function('require', 'process', 'navigator', 'Date', code)(
    () => ({ contextBridge, ipcRenderer }), { isMainFrame: true }, {}, { now: () => now }
  )
  assert.equal(ask('alert', 'first'), false)
  assert.equal(ask('confirm', 'second'), false)
  assert.equal(ask('prompt', 'third'), null)
  now = 999
  for (const type of ['alert', 'confirm', 'prompt', 'unknown']) ask(type, 'repeat')
  now = 1000
  ask('confirm', 'new')
  assert.deepEqual(events, ['alert', 'confirm', 'prompt', 'confirm'].map(type => ['browserSite:dialogBlocked', type]))
})

test('only an explicitly controlled visible, focused guest can ask a human to confirm', async t => {
  const { BrowserWindow, dialog, ipcMain } = await import('electron')
  const { registerBrowserDialogs } = await import('../electron/main-process/browser-dialogs.ts')
  const handlers = new Map()
  const target = guest(58)
  const notices = []
  const owner = { isVisible: () => true, isFocused: () => true }
  target.hostWebContents = Object.assign(new EventEmitter(), {
    mainFrame: {}, isDestroyed: () => false, send: (channel, data) => notices.push({ channel, data })
  })
  target.mainFrame = {}
  target.isFocused = () => true
  const handle = ipcMain.handle
  ipcMain.handle = ipcMain.on = (key, fn) => handlers.set(key, fn)
  BrowserWindow.fromWebContents = () => owner
  let shown = 0
  dialog.showMessageBox = async () => { shown++; return { response: 1 } }
  t.after(() => {
    ipcMain.handle = handle
    delete ipcMain.on
    delete BrowserWindow.fromWebContents
    delete dialog.showMessageBox
  })
  registerBrowserDialogs(() => target)
  const take = active => handlers.get('pageAutomation:manualControl')({}, target.id, active)
  const ask = (type, senderFrame = target.mainFrame) => new Promise(resolve => {
    handlers.get('browserSite:dialog')({
      sender: target, senderFrame, set returnValue (result) { resolve(result) }
    }, type, 'site text')
  })
  const report = handlers.get('browserSite:dialogBlocked')
  const event = { sender: target, senderFrame: target.mainFrame }
  report(event, 'alert')
  assert.equal(await ask('confirm'), false)
  assert.equal(await ask('prompt'), false)
  for (const type of ['alert', 'confirm', 'prompt']) report(event, type)
  assert.deepEqual(notices, ['alert', 'confirm', 'prompt'].map(type => ({
    channel: 'pageAutomation:dialogBlocked', data: { webContentsId: target.id, type, origin: 'https://fixture.test' }
  })))
  take(true)
  assert.equal(await ask('confirm', {}), false)
  owner.isVisible = () => false
  assert.equal(await ask('confirm'), false)
  owner.isVisible = () => true
  target.isFocused = () => false
  assert.equal(await ask('confirm'), false)
  target.isFocused = () => true
  assert.equal(shown, 0)
  assert.equal(await ask('confirm'), true)
  assert.equal(shown, 1)
  const late = ask('confirm')
  take(false)
  assert.equal(await late, false)
  assert.equal(shown, 2)

  take(true)
  const prompt = ask('prompt')
  const question = notices.at(-1)
  assert.equal(question.channel, 'browserSite:prompt')
  assert.equal(question.data.origin, 'https://fixture.test')
  assert.equal(question.data.question, 'site text')
  const host = target.hostWebContents
  const reply = (sender, frame, id, text) => handlers.get('browserSite:promptAnswer')({ sender, senderFrame: frame }, id, text)
  reply(host, {}, question.data.requestId, 'wrong frame')
  reply(target, target.mainFrame, question.data.requestId, 'wrong sender')
  reply(host, host.mainFrame, 'other-id', 'wrong ticket')
  reply(host, host.mainFrame, question.data.requestId, 'reply from user')
  assert.equal(await prompt, 'reply from user')
  assert.doesNotMatch(JSON.stringify(notices), /reply from user/)
  const abandoned = ask('prompt')
  take(false)
  assert.equal(await abandoned, null)
  assert.equal(notices.at(-1).data.cancelled, true)
  assert.equal(host.listenerCount('destroyed'), 0)
  assert.equal(host.listenerCount('render-process-gone'), 0)
  for (const [source, reason] of [[host, 'did-navigate'], [target, 'render-process-gone']]) {
    take(true)
    const question = ask('prompt')
    const { requestId } = notices.at(-1).data
    target.emit('did-start-navigation', { isMainFrame: false })
    assert.equal(notices.at(-1).data.cancelled, false)
    source.emit(reason)
    assert.equal(await question, null)
    assert.deepEqual(notices.at(-1).data, { requestId, cancelled: true })
    reply(host, host.mainFrame, requestId, 'old document')
    assert.equal(await ask('confirm'), false)
    assert.deepEqual(target.eventNames(), [])
    assert.deepEqual(host.eventNames(), [])
  }
})
