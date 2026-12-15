// From apps/electron, run pnpm exec electron scripts/bot-webview-smoke.cjs.
// This needs a real Electron guest, which the Chromium-only UI tests lack.
// The shell is hidden, profile is temporary and all guest pages are synthetic.
const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { app, BrowserWindow, session, webContents } = require('electron')

const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'wb-bot-view-'))
app.setPath('userData', profile)
app.setPath('sessionData', profile)
app.dock?.hide()

// In the UI fixture, model the IPC bridge only. App.vue owns actual tab
// routing, background webview creation, navigation and page automation.
async function installBridge () {
  const pending = new Map()
  const handlers = {}
  const now = new Date().toISOString()
  const goals = ['first', 'other'].map(id => ({
    id, title: 'Research ' + id, objective: 'Review the fixture', status: 'active',
    selectedSkillIds: [], selectedMcpServerIds: [], selectedLocalAgentIds: [], targetProjectIds: [],
    nextTasks: [], upcomingSchedule: [], openInterventions: [], createdAt: now, updatedAt: now,
    lastRunStatus: 'running', schedule: { kind: 'interval', everyMinutes: 30 }
  }))
  const listen = name => fn => {
    handlers[name] = fn
    return () => { delete handlers[name] }
  }
  const reply = data => {
    pending.get(data.requestId)?.(data)
    pending.delete(data.requestId)
  }
  Object.assign(window.electronAPI, {
    onWorkspaceOpenTab: listen('open'),
    onWorkspaceTabControl: listen('manage'),
    resolveWorkspaceTabControl: reply,
    onPageAutomationRequest: listen('page'),
    respondPageAutomationRequest: reply,
    onLongTermGoalsChanged: listen('goals'),
    getProjectStatus: async () => ({ status: 'running', port: Number(window.location.port) }),
    listLongTermGoals: async () => goals,
    getLongTermGoalSnapshot: async () => ({
      goals, activities: [], runs: [], reviews: [], memories: [], conversations: [], changeSets: []
    })
  })
  window.callBot = (id, kind, payload) => new Promise(resolve => {
    const conversationId = 'bot:' + id
    const requestId = crypto.randomUUID()
    pending.set(requestId, resolve)
    if (kind === 'manage') handlers.manage({ requestId, request: { conversationId, ...payload } })
    else handlers.page({ requestId, conversationId, request: payload })
  })
  const wait = () => new Promise(resolve => setTimeout(resolve, 50))
  while (!window.__mountChatShell) await wait()
  await window.__mountChatShell()
  while (!handlers.page) await wait()
  const { sharedChatPanelState: panel } = await import('/src/renderer/components/chat/panel/shared-state.ts')
  panel.longTermGoals.value = goals
  panel.longTermGoalSnapshot.value = await window.electronAPI.getLongTermGoalSnapshot()
  panel.selectedLongTermGoalId.value = 'first'
  window.switchBot = id => { panel.selectedLongTermGoalId.value = id }
  window.openBotProject = () => handlers.open({
    conversationId: 'bot:first', kind: 'project', payload: { projectId: 'fixture' }
  })
  window.triggerBotApproval = () => {
    panel.pendingAuthRequestsByConversation.set('bot:first', [{
      requestId: 'fixture-approval', conversationId: 'bot:first', title: 'Review fixture', detail: 'Check permission'
    }])
  }
  for (const [id, page] of [['first', 'first'], ['other', 'other'], ['first', 'next']]) {
    handlers.open({ conversationId: 'bot:' + id, kind: 'browser', payload: { url: 'https://fixture.test/' + page } })
  }
}

let server, win
async function verify () {
  await app.whenReady()
  const { createServer } = await import('vite')
  server = await createServer({
    root: path.resolve(__dirname, '..'), cacheDir: path.join(profile, 'vite'), logLevel: 'error',
    optimizeDeps: { entries: ['tests/ui/business.html'] },
    server: { host: '127.0.0.1', port: 0, hmr: false }
  })
  await server.listen()
  const guest = session.fromPartition('persist:the-world-browser')
  guest.protocol.handle('http', () => new Response('<html><body>Project preview</body></html>', {
    headers: { 'content-type': 'text/html' }
  }))
  guest.protocol.handle('https', request => {
    const page = new URL(request.url).pathname
    const html = `<html><body><article><h1>Review ${page}</h1>
      <button id="review" onclick="this.innerText='Confirmed'">Pending</button>
      <button id="handoff" onclick="this.innerText='User checked'">Verify</button>
      </article></body></html>`
    return new Response(html, { headers: { 'content-type': 'text/html' } })
  })
  win = new BrowserWindow({ show: false, width: 1150, height: 780, webPreferences: { webviewTag: true, backgroundThrottling: false } })
  const run = code => win.webContents.executeJavaScript(code)
  await win.loadURL(`http://127.0.0.1:${server.httpServer.address().port}/tests/ui/business.html`)
  await run(`(${installBridge})()`)
  // Exercise the real shell, including the persistent composer, before handing
  // control over to a guest. Switching panes must not submit or lose a draft.
  assert.equal(await run(`(async () => {
    const editor = document.querySelector('.bot-desk textarea')
    editor.value = 'Review these changes'
    editor.dispatchEvent(new InputEvent('input', { bubbles: true }))
    document.querySelector('[data-bot-chat]').click()
    await Promise.resolve()
    document.querySelector('[data-bot-activity]').click()
    await Promise.resolve()
    const main = document.querySelector('.bot-desk main')
    return document.querySelector('.bot-desk textarea').value === 'Review these changes' &&
      main.clientWidth >= main.scrollWidth && main.clientHeight >= main.scrollHeight
  })()`), true)
  const invoke = (...args) => run(`window.callBot(...${JSON.stringify(args)})`)
  const list = async id => (await invoke(id, 'manage', { action: 'list' })).result.tabs
  const read = async id => {
    const page = await invoke(id, 'page', { type: 'snapshot', mode: 'interactive' })
    assert.ok(page.ok, page.error)
    return JSON.stringify(page.result)
  }
  const first = await list('first')
  assert.equal(first.length, 2)
  assert.equal((await list('other')).length, 1)
  const tabId = first[0].id
  assert.ok((await invoke('first', 'manage', { action: 'activate', tabId })).ok)
  assert.match(await read('first'), /Review \/first/)
  const click = await invoke('first', 'page', { type: 'action', action: { type: 'click', selector: '#review' } })
  assert.ok(click.ok, click.error)
  assert.match(await read('first'), /Confirmed/)
  const initialGuest = await run("document.querySelector('.background-page-host webview').getWebContentsId()")
  const open = () => run("document.querySelector('[data-testid=bot-pages-open]').click()")
  const visible = "document.querySelector('dialog[open] .bot-page-visible webview')"
  await open()
  assert.equal(await run(visible + '.getWebContentsId()'), initialGuest)
  assert.equal(await run("document.querySelector('.bot-page-visible .browser-view-icon-wrap img')"), null)
  assert.equal(await run("document.querySelectorAll('.bot-page-tabs button').length"), 2)
  assert.equal(await run(`(() => {
    const view = ${visible}
    const rect = view.getBoundingClientRect()
    return document.elementFromPoint(rect.x + 20, rect.y + 20) === view
  })()`), true)
  // Send a real pointer event to the isolated fixture's foreground guest.
  const page = webContents.fromId(initialGuest)
  const position = await page.executeJavaScript(`(() => {
    const rect = document.getElementById('handoff').getBoundingClientRect()
    return { x: Math.floor(rect.x + rect.width / 2), y: Math.floor(rect.y + rect.height / 2) }
  })()`)
  for (const type of ['mouseDown', 'mouseUp']) {
    page.sendInputEvent({ type, ...position, button: 'left', clickCount: 1 })
  }
  assert.match(await read('first'), /User checked/)
  await run("document.querySelectorAll('.bot-page-tabs button')[1].click()")
  assert.match(await read('first'), /Confirmed/, 'viewing a second tab must not retarget the Bot')
  await run("document.querySelectorAll('.bot-page-tabs button')[0].click()")
  assert.equal(await run(visible + '.getWebContentsId()'), initialGuest)
  await run("document.querySelector('.bot-page-heading > button').click()")
  assert.equal(await run(visible), null)
  await open()
  await run("window.switchBot('other')")
  assert.equal(await run("document.querySelector('.bot-desk textarea').value"), '', 'a draft must not leak to another Bot')
  assert.equal(await run(visible), null)
  await run("window.switchBot('first')")
  await run('window.openBotProject()')
  assert.match(await read('first'), /Project preview/)
  await open()
  assert.match(await run(visible + '.getURL()'), /^http:\/\/127\.0\.0\.1:/)
  await run('window.triggerBotApproval()')
  assert.equal(await run(visible), null, 'an approval must be visible immediately')
  assert.ok(await run("document.querySelector('.bot-desk .chat-attention-zone')?.getBoundingClientRect().height > 0"))
  assert.ok((await invoke('first', 'manage', { action: 'close', kind: 'project' })).ok)
  assert.ok((await invoke('first', 'manage', { action: 'activate', tabId })).ok)
  assert.match(await read('first'), /Confirmed/)
  const other = await read('other')
  assert.match(other, /Review \/other/)
  assert.doesNotMatch(other, /Confirmed/)
  assert.ok((await invoke('first', 'manage', { action: 'close', tabId })).ok)
  assert.equal((await list('first')).length, 1)
  assert.equal((await list('other')).length, 1)
  assert.equal(await run("document.querySelectorAll('.background-page-host webview').length"), 2)
  console.log('Passed Electron WebView checks for isolation, clicks, live viewing, approvals and cleanup.')
}

const timeout = setTimeout(() => { console.error('Bot WebView timeout'); app.exit(1) }, 80_000)
verify().then(() => 0, error => {
  console.error(error)
  return 1
}).then(async code => {
  win?.destroy()
  await server?.close()
  clearTimeout(timeout)
  fs.rmSync(profile, { recursive: true, force: true, maxRetries: 3 })
  app.exit(code)
})
