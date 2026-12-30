// Run from apps/electron with pnpm exec electron scripts/browser-transfers-smoke.cjs.
// Only a hidden test window, synthetic HTTPS responses, a temporary native
// download directory and a disposable file. No network upload or user profile.
const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { pathToFileURL } = require('node:url')
const { app, BrowserWindow, session, webContents } = require('electron')
const { build } = require('esbuild')

const root = path.resolve(__dirname, '..')
const temp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'wb-browser-transfers-')))
const downloads = path.join(temp, 'downloads')
const userData = path.join(temp, 'profile')
fs.mkdirSync(downloads)
fs.mkdirSync(userData)
app.setPath('userData', userData)
app.setPath('sessionData', userData)
app.setPath('downloads', downloads)
app.dock?.hide()

let host
async function verify () {
  const options = { absWorkingDir: root, bundle: true, platform: 'node', format: 'cjs', target: 'node22', external: ['electron'] }
  const main = path.join(temp, 'host.cjs')
  await build({
    ...options, outfile: main, define: { 'import.meta.url': JSON.stringify(pathToFileURL(main).href) },
    stdin: { resolveDir: root, contents: [
      'export { attachMainWindowWebviewHandlers, requestPageAutomationFromRenderer, requestWorkspaceTabControlFromRenderer, runWithAiRequestWindow } from "./electron/main-process/windows.ts"',
      'export { pendingPageAutomationRequests, pendingWorkspaceTabControlRequests } from "./electron/main-process/state.ts"',
      'export { registerBrowserDialogs } from "./electron/main-process/browser-dialogs.ts"',
      'export * from "./electron/main-process/browser-transfers.ts"'
    ].join('\n') }
  })
  await build({ ...options, outdir: temp, minify: true, entryPoints: ['electron/preload.ts', 'electron/browser-dialog-preload.ts'] })
  const bridge = require(main)
  await app.whenReady()
  const browser = session.fromPartition('persist:browser-transfer-test')
  browser.protocol.handle('https', () => new Response(
    '<!doctype html><fieldset><input type="file" id="upload"></fieldset><a id="link" href="/child" target="_blank">Child</a>',
    { headers: { 'content-type': 'text/html' } }
  ))
  host = new BrowserWindow({ show: false, webPreferences: {
    webviewTag: true, sandbox: true, contextIsolation: true, preload: path.join(temp, 'preload.js')
  } })
  bridge.attachMainWindowWebviewHandlers(host)
  bridge.registerBrowserDialogs((event, guestId) => {
    assert.equal(event.sender, host.webContents)
    const guest = webContents.fromId(guestId)
    assert.equal(guest.hostWebContents, host.webContents)
    return guest
  })
  const run = code => host.webContents.executeJavaScript(code)
  await host.loadURL('data:text/html,<html><body>Browser test</body></html>')
  const id = await run(`new Promise(resolve => {
    window.events = { blocked: [], opened: [] }
    window.electronAPI.onBrowserDialogBlocked(data => events.blocked.push(data))
    window.electronAPI.onBrowserOpenUrlInDock(data => events.opened.push(data))
    window.electronAPI.onPageAutomationRequest(data => { events.started = data.requestId })
    window.electronAPI.onPageAutomationCancel(data => { events.cancelled = data.requestId })
    const view = document.createElement('webview')
    view.setAttribute('webpreferences', 'backgroundThrottling=no,disableDialogs=yes')
    view.setAttribute('allowpopups', '')
    view.setAttribute('partition', 'persist:browser-transfer-test')
    view.src = 'https://fixture.test/'
    view.addEventListener('dom-ready', () => resolve(view.getWebContentsId()))
    document.body.append(view)
  })`)
  const guest = webContents.fromId(id)
  assert.deepEqual(await guest.executeJavaScript(`
    window.open('https://fixture.test/new')
    document.querySelector('#link').click()
    window.open('about:blank')
    window.open('https://name:password@fixture.test/blocked')
    alert('hidden')
    alert('duplicate')
    ;[typeof window.electronAPI, confirm('hidden?'), prompt('hidden?')]
  `), ['undefined', false, null])
  const controller = new AbortController()
  const pending = bridge.runWithAiRequestWindow(host, () =>
    bridge.requestPageAutomationFromRenderer({ type: 'snapshot' }, 'tab-a', 'agent', controller.signal))
  controller.abort()
  await assert.rejects(pending)
  const events = await run('window.events')
  assert.ok(events.started && events.started === events.cancelled)
  assert.deepEqual(events.blocked, ['alert', 'confirm', 'prompt'].map(type => ({
    webContentsId: id, type, origin: 'https://fixture.test'
  })))
  assert.deepEqual(events.opened, ['/new', '/child'].map(url => ({ webContentsId: id, url: 'https://fixture.test' + url })))
  assert.equal(BrowserWindow.getAllWindows().length, 1)
  assert.equal(host.isVisible(), false)

  // The test window remains hidden. Simulate only the focus predicates for
  // a human takeover, and exercise the real isolated prompt round trip.
  const visible = host.isVisible
  const focused = host.isFocused
  const guestFocused = guest.isFocused
  try {
    host.isVisible = host.isFocused = guest.isFocused = () => true
    await run(`window.electronAPI.onBrowserSitePrompt(request => {
      if (request.cancelled) return
      if (request.origin !== 'https://fixture.test' || request.question !== 'City?' || request.defaultValue !== 'Paris') {
        window.electronAPI.answerBrowserSitePrompt(request.requestId, null)
      } else {
        window.electronAPI.answerBrowserSitePrompt(request.requestId, 'Shanghai')
      }
    }); window.electronAPI.setBrowserManualControl(${id}, true)`)
    assert.equal(await guest.executeJavaScript("prompt('City?', 'Paris')", true), 'Shanghai')
    await run(`window.electronAPI.setBrowserManualControl(${id}, false)`)
    assert.equal(await guest.executeJavaScript("prompt('City?', 'Paris')", true), null)
  } finally {
    host.isVisible = visible
    host.isFocused = focused
    guest.isFocused = guestFocused
  }

  const file = path.join(temp, 'upload.txt')
  fs.writeFileSync(file, 'synthetic text')
  const upload = async (requestId, allow) => {
    const request = { requestId, webContentsId: id, origin: 'https://fixture.test', selector: '#upload', files: [file] }
    bridge.registerBrowserUpload(requestId, host.webContents.id, {
      type: 'action', action: { type: 'upload', selector: request.selector, files: request.files }
    })
    return await bridge.uploadBrowserFiles(request, guest, host.webContents, {
      appData: userData, pick: () => assert.fail('Explicit paths should not open a picker'),
      confirm: async () => {
        // An unrelated embedded frame can navigate while the user is
        // deciding. Replacing the actual input must invalidate the decision.
        if (allow === 'replace') {
          await guest.executeJavaScript("const field = document.querySelector('#upload'); field.replaceWith(field.cloneNode()); true")
        } else if (allow === 'disable') {
          await guest.executeJavaScript("document.querySelector('fieldset').disabled = true")
        } else if (allow) {
          await guest.executeJavaScript(`new Promise(resolve => {
            const frame = document.createElement('iframe')
            frame.onload = () => resolve(true)
            frame.src = '/nested'
            document.body.append(frame)
          })`)
        }
        return Boolean(allow)
      },
      acquire: async () => {
        guest.debugger.attach('1.3')
        return { debugger: guest.debugger, release: () => guest.debugger.detach() }
      }
    })
  }
  assert.equal((await upload('denied', false)).ok, false)
  assert.equal((await upload('replaced', 'replace')).ok, false)
  assert.equal((await upload('disabled', 'disable')).ok, false)
  await guest.executeJavaScript("document.querySelector('fieldset').disabled = false")
  assert.equal(await guest.executeJavaScript("document.querySelector('#upload').files.length"), 0)
  assert.deepEqual(await upload('accepted', true), { ok: true, files: ['upload.txt'] })
  assert.equal(await guest.executeJavaScript("document.querySelector('#upload').files[0].name"), 'upload.txt')
  fs.writeFileSync(path.join(downloads, 'fixture.txt'), 'existing')
  await guest.executeJavaScript(`
    const link = document.createElement('a')
    link.download = 'fixture.txt'
    link.href = URL.createObjectURL(new Blob(['local data']))
    document.body.append(link)
    link.click()
  `)
  const deadline = Date.now() + 5000
  while (Date.now() < deadline && !bridge.getBrowserDownloads(guest).downloads[0]?.path) {
    await new Promise(resolve => setTimeout(resolve, 20))
  }
  const receipt = bridge.getBrowserDownloads(guest).downloads[0]
  assert.equal(receipt?.state, 'completed')
  assert.equal(receipt.receivedBytes, 10)
  assert.equal(receipt.path, path.join(downloads, 'fixture (1).txt'))
  assert.equal(fs.readFileSync(path.join(downloads, 'fixture.txt'), 'utf8'), 'existing')
  assert.equal(fs.readFileSync(receipt.path, 'utf8'), 'local data')

  const abandoned = Promise.all([
    assert.rejects(bridge.runWithAiRequestWindow(host, () =>
      bridge.requestPageAutomationFromRenderer({ type: 'downloads' }, 'tab-a', 'agent'))),
    assert.rejects(bridge.runWithAiRequestWindow(host, () =>
      bridge.requestWorkspaceTabControlFromRenderer({ action: 'list', conversationId: 'agent' })))
  ])
  assert.equal(bridge.pendingPageAutomationRequests.size, 1)
  assert.equal(bridge.pendingWorkspaceTabControlRequests.size, 1)
  await host.loadURL('data:text/html,<html><body>New host document</body></html>')
  await abandoned
  assert.equal(bridge.pendingPageAutomationRequests.size, 0)
  assert.equal(bridge.pendingWorkspaceTabControlRequests.size, 0)
  console.log('Passed hidden guest checks for popup routing, dialog refusal, manual prompts, cancellation, upload consent, duplicate downloads and host reload.')
}

function finish (code) {
  host?.destroy()
  fs.rmSync(temp, { recursive: true, force: true, maxRetries: 3 })
  app.exit(code)
}

setTimeout(() => { console.error('Browser smoke timed out'); finish(1) }, 30000).unref()
verify().then(() => finish(0), error => { console.error(error); finish(1) })
