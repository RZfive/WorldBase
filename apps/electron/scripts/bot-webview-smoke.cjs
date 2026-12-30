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
    // Guest HTTP is intercepted below. Its origin must differ from the shell.
    getProjectStatus: async () => ({ status: 'running', port: window.location.port === '38123' ? 38124 : 38123 }),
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
  const page = webContents.fromId(initialGuest)
  const act = action => invoke('first', 'page', { type: 'action', action })
  const waited = await act({ type: 'wait', timeoutMs: 100 })
  assert.ok(waited.ok && waited.result.ok, 'The queue must allow the guest wait to finish.')
  // One request against a form with responsive duplicates, asynchronous fields
  // and a temporary overlay. Count effects in the real guest, not tool replies.
  await page.executeJavaScript(`(() => {
    document.body.insertAdjacentHTML('beforeend',
      '<label>Start here <input id="start"></label>' +
      '<input class="city" style="display:none"><select aria-label="Size"><option value="s">Small</option></select>' +
      '<button id="submit" disabled>Send   now</button><button>Send now later</button>' +
      '<button>Duplicate</button><button>Duplicate</button><input readonly id="locked" value="unchanged">')
    window.counts = { start: 0, city: 0, size: 0, clicks: 0, duplicate: 0 }
    window.typedKeys = []
    document.querySelector('#start').onkeydown = event => typedKeys.push(event.key)
    document.querySelector('#start').oninput = () => {
      counts.start++
      setTimeout(() => {
        const city = document.createElement('input')
        city.className = 'city'
        city.oninput = () => {
          counts.city++
          if (counts.city === 1) setTimeout(() => document.querySelector('select').add(new Option('Large', 'l')), 125)
        }
        document.body.append(city)
      }, 150)
    }
    const submit = document.querySelector('#submit')
    submit.onclick = () => counts.clicks++
    for (const button of document.querySelectorAll('button')) {
      if (button.innerText === 'Duplicate') button.onclick = () => counts.duplicate++
    }
    document.querySelector('select').onchange = () => {
      counts.size++
      const mask = document.createElement('div')
      mask.style.cssText = 'position:fixed;inset:0;z-index:100'
      document.body.append(mask)
      setTimeout(() => { submit.disabled = false }, 150)
      setTimeout(() => mask.remove(), 600)
    }
  })()`)
  const submit = { type: 'click', role: 'button', name: 'send now' }
  const dynamic = await act({ type: 'batch', actions: [
    { type: 'input', name: 'Start here', text: 'First' },
    { type: 'input', selector: '.city', text: 'Shanghai' },
    { type: 'select', role: 'combobox', name: 'Size', label: 'Large' },
    submit
  ] })
  assert.ok(dynamic.ok && dynamic.result.ok, JSON.stringify(dynamic))
  assert.equal(dynamic.result.completed, 4)
  assert.deepEqual(await page.executeJavaScript('window.counts'), { start: 1, city: 1, size: 1, clicks: 1, duplicate: 0 })
  const key = await act({ type: 'press_key', role: 'textbox', name: 'Start here', key: 'Enter' })
  assert.ok(key.ok && key.result.ok, JSON.stringify(key))
  assert.deepEqual(await page.executeJavaScript('window.typedKeys'), ['Enter'])
  const ambiguous = await act({ type: 'click', name: 'Duplicate' })
  assert.equal(ambiguous.ok, false)
  assert.match(ambiguous.error, /Multiple visible targets/)
  const partial = await act({ type: 'batch', actions: [
    { type: 'batch_input', fields: [
      { selector: '.city', text: '!', append: true },
      { name: 'Size', text: 'missing' },
      { selector: '#locked', text: 'ignored' }
    ] },
    submit
  ] })
  assert.ok(partial.ok && !partial.result.ok, JSON.stringify(partial))
  assert.equal(partial.result.completed, 0)
  assert.equal(partial.result.results[0].filled, 1)
  assert.equal(partial.result.results[0].skipped, 2)
  assert.match(partial.result.error, /2, 3/)
  assert.deepEqual(await page.executeJavaScript(`[
    document.querySelector('.city').value, document.querySelector('.city:last-of-type').value,
    document.querySelector('select').value, document.querySelector('#locked').value,
    counts.clicks, counts.duplicate
  ]`), ['', 'Shanghai!', 'l', 'unchanged', 1, 0])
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
  console.log('Passed Electron WebView checks for single-dispatch dynamic forms, isolation, clicks, live viewing, approvals and cleanup.')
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
