// Synthetic profiles only. Production main, preload, renderer and Rust host.
// The parent supplies a one-use local provider and reads replies from the UI.
const { app, BrowserWindow } = require('electron')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const { pathToFileURL } = require('node:url')
const { once } = require('node:events')
const { setTimeout: pause } = require('node:timers/promises')

const { WB_EVAL_ENDPOINT: baseUrl, WB_EVAL_TOKEN: apiKey, WB_EVAL_MODEL: model, HOME: home } = process.env
assert.equal(fs.realpathSync(home), process.cwd())
assert.match(path.basename(home), /^wb-memory-/)
assert.match(baseUrl, /^http:\/\/127\.0\.0\.1:\d+\/v1$/)
assert.ok(apiKey && model && process.env.WORLDBASE_RUST_HARNESS)
const data = path.resolve(home, 'Library/Application Support')
const profile = path.join(data, 'WorldBase')
const root = path.resolve(home, 'work')
assert.equal(fs.realpathSync(root), root)
assert.equal(fs.existsSync(profile), false)
fs.mkdirSync(data, { recursive: true })
for (const [name, dir] of Object.entries({ appData: data, home, userData: profile, sessionData: profile })) {
  app.setPath(name, dir)
}
app.commandLine.appendSwitch('host-resolver-rules', 'MAP * ~NOTFOUND, EXCLUDE localhost, EXCLUDE 127.0.0.1')
app.commandLine.appendSwitch('disable-background-timer-throttling')
let win
const check = js => win.webContents.executeJavaScript(js)
async function until (fn, label, seconds = 60) {
  const limit = Date.now() + 1000 * seconds
  while (Date.now() < limit) {
    if (await fn()) return
    await pause(100)
  }
  throw new Error('Timed out waiting for ' + label)
}
const api = (name, ...args) => check('window.electronAPI.' + name + '(...' + JSON.stringify(args) + ')')
function emit (file, value) {
  fs.writeFileSync(file + '.tmp', JSON.stringify(value))
  fs.renameSync(file + '.tmp', file)
}
async function open () {
  await import(pathToFileURL(path.join(process.env.WB_EVAL_BUNDLE, 'dist-electron/electron/main.js')).href)
  await until(async () => {
    win = BrowserWindow.getAllWindows().find(w => w.webContents.getURL().endsWith('/dist/index.html'))
    return win && check('!!document.querySelector(".header-workspace-toggle")')
  }, 'built renderer')
  assert.equal(app.getPath('userData'), profile)
  win.webContents.setBackgroundThrottling(false)
  win.hide()
  assert.equal((await api('getProviders')).providers.length, 0)
  await api('saveLocalePreference', 'zh-CN')
  const provider = { id: 'memory-eval', name: 'OpenCode Go', apiProtocol: 'openai-chat', baseUrl, apiKey,
    enableThinking: false, temperature: 0, models: [model], activeModel: model }
  await api('saveProviders', { providers: [provider], activeProviderId: provider.id, enabledProviderIds: [provider.id] })
  const project = await api('addCustomProject', root, 'MemoryLab')
  assert.equal(fs.realpathSync(project.rootPath), root)
  const defaults = await api('memoryPreferences', {})
  assert.ok(defaults.useMemory && defaults.updateMemory && defaults.learnWorkflows)
  assert.equal(defaults.cliHistory, false)
  assert.equal(defaults.portableStyle, false)
  const prefs = await api('memoryPreferences', { searchMode: 'lexical' })
  assert.ok(prefs.useMemory && prefs.updateMemory && prefs.searchMode === 'lexical')
  await check('localStorage.setItem("conversation-sidebar-grouping", JSON.stringify({mode:"project"}))')
  win.setSize(1220, 850)
  const loaded = once(win.webContents, 'did-finish-load')
  win.reload()
  await loaded
  await until(() => check('!!document.querySelector(".chat-input textarea")'), 'composer')
  await until(() => check('!!document.querySelector(".conv-group-add-btn")'), 'project in sidebar', 15)
  emit('ready.json', { profile, id: project.id })
}

let active
async function ask (text, prior) {
  assert.equal(typeof text, 'string')
  const before = new Set((await api('listConversations')).map(c => c.id))
  const fresh = async () => (await api('listConversations')).filter(c => !before.has(c.id) && !c.id.startsWith('cli-'))
  if (prior) {
    assert.equal(active.id, prior)
    assert.ok(before.has(prior), 'missing conversation')
    assert.equal(await check('document.querySelectorAll(".message-row.user").length'), active.sent)
  } else {
    await check('document.querySelector(".conv-group-add-btn").click()')
    await until(() => check('!document.querySelector(".message-row") && !!document.querySelector(".chat-input textarea")'), 'new thread')
    await until(async () => (await fresh()).length > 0, 'new project conversation')
    const created = await fresh()
    assert.equal(created.length, 1, 'a single new project conversation')
    active = { id: created[0].id, sent: 0 }
    assert.equal((await api('getConversation', active.id)).messages.length, 0)
    await pause(300)
    assert.equal(await check('document.querySelectorAll(".message-row").length'), 0)
  }
  const { id } = active
  const total = ++active.sent
  const assistantRows = '.message-row.assistant .message-content-body .chat-markdown'
  const previous = await check('document.querySelectorAll(' + JSON.stringify(assistantRows) + ').length')
  console.info('[eval-turn]', id, total)
  await check('(() => {const t=document.querySelector(".chat-input textarea"); t.value=' +
    JSON.stringify(text) + ';t.dispatchEvent(new Event("input",{bubbles:true}))})()')
  await until(() => check('!!document.querySelector(".chat-input .send-btn:not(:disabled)")'), 'send enabled')
  assert.equal(await check('document.querySelector(".chat-input textarea").value'), text, 'exact submitted input')
  await check('document.querySelector(".chat-input .send-btn").click()')
  // Rendered line breaks and Markdown do not round-trip through textContent.
  // The driver also checks this conversation's original user row byte for byte.
  const currentUser = 'document.querySelectorAll(".message-row.user").length === ' + total +
    ' && !!Array.from(document.querySelectorAll(".message-row.user")).at(-1)?.innerText.trim()'
  await until(() => check(currentUser), 'sent input in current conversation', 12)
  // A blind memory probe must never click through a permission request.
  // Distinguish an intervention from a slow model or a broken transport.
  let pendingSince
  await until(async () => {
    const state = await check(`document.querySelector('.auth-request-actions, .auth-shell:not(.reviewing) .auth-btn.allow')
      ? 'approval'
      : document.querySelectorAll('${assistantRows}').length > ${previous} && !document.querySelector('.send-btn.stopping')
        ? 'answer' : 'streaming'`)
    if (state === 'approval') {
      pendingSince ??= Date.now()
      if (Date.now() - pendingSince > 3000) throw new Error('Manual approval requested in a memory-only trial')
    } else pendingSince = undefined
    return state === 'answer'
  }, 'answer', 880)
  await pause(500)
  assert.ok(await check(currentUser), 'unexpected user message after completion')
  const row = await api('getConversation', id)
  assert.equal(row.messages.filter(m => m.role === 'user').length, total, 'one newly saved user message')
  const replies = await check('Array.from(document.querySelectorAll(".message-row.assistant .message-content-body .chat-markdown"), x => x.innerText.trim()).filter(Boolean)')
  assert.equal(await check('document.querySelectorAll(".message-row.user").length'), total)
  assert.ok(replies.length > previous, 'empty desktop answer')
  const layout = await check(`(() => {
    const answer = Array.from(document.querySelectorAll('${assistantRows}')).at(-1)
    return { tables: answer.querySelectorAll('table').length, bullets: answer.querySelectorAll('li').length }
  })()`)
  console.info('[eval-complete]', id, total)
  return { text: replies.at(-1), id, layout }
}

// A dedicated loopback fixture can deliberately return colliding vectors.
// No API from the fixture accepts a credential, provider name or external URI.
let fixtureUrl
async function configureIndex ({ endpoint, allow, mode }) {
  assert.match(endpoint, /^http:\/\/127\.0\.0\.1:\d+\/v1$/)
  assert.notEqual(endpoint, baseUrl)
  assert.ok(mode === 'lexical' || mode === 'configured')
  assert.equal(typeof allow, 'boolean')
  const id = 'memory-index-fixture'
  const selected = 'fixture-vector'
  if (!fixtureUrl) {
    const current = await api('getProviders')
    assert.equal(current.providers.length, 1)
    const vector = { id, name: 'Index fixture', baseUrl: endpoint, apiKey: 'loopback-index-only',
      apiProtocol: 'openai-chat', models: [], activeModel: '',
      embeddingModels: [{ id: selected, dimensions: 4, distance: 'cosine', normalized: true,
        queryPrefix: 'search: ', documentPrefix: 'document: ' }] }
    await api('saveProviders', { ...current, providers: [...current.providers, vector] })
    fixtureUrl = endpoint
  }
  assert.equal(fixtureUrl, endpoint)
  const prefs = await api('memoryPreferences', { searchMode: mode })
  assert.equal(prefs.searchMode, mode)
  assert.equal(prefs.cliHistory, false)
  const selection = { enabled: true, providerId: id, modelId: selected, ...(allow ? { cliQueries: true } : {}) }
  const actual = await api('saveMemoryEmbeddingSettings', selection)
  assert.deepEqual(actual, selection)
  let status
  if (mode === 'configured') {
    await until(async () => {
      status = await api('getMemoryIndexStatus')
      if (status.state === 'failed') throw new Error('Embedding fixture index failed')
      return status.state === 'ready' && status.documents.indexed === 5
    }, 'collision fixture index', 45)
    assert.equal(status.providerId, id)
    assert.equal(status.modelId, selected)
    assert.equal(status.generation.status, 'active')
    assert.equal(status.vectorAvailable, true)
    assert.equal(status.documents.total, 5)
    assert.equal(status.documents.failed, 0)
  }
  return { allow, mode, indexed: status?.documents.indexed || 0, generation: status?.generation.id }
}

// Exercise the production settings surface in this disposable, isolated
// profile only. Never allow arbitrary JS or a confirmation outside the
// trace panel through the test channel.
async function traces (action) {
  if (action === 'close') {
    const loaded = once(win.webContents, 'did-finish-load')
    win.reload()
    await loaded
    await until(() => check('!!document.querySelector(".conv-group-add-btn")'), 'return to project')
    return true
  }
  if (action === 'list') return (await api('listMemory', { limit: 512 })).map(e => e.id).sort()
  if (action === 'preview') return api('organizeMemoryTraces', { action })
  const has = selector => check('!!document.querySelector(' + JSON.stringify(selector) + ')')
  const click = async selector => {
    await until(() => has(selector), selector, 12)
    await check('document.querySelector(' + JSON.stringify(selector) + ').click()')
  }
  if (action === 'open') {
    if (!(await has('.thread-memory-trigger'))) await click('.conv-group-add-btn')
    await until(() => has('.thread-memory-trigger'), 'thread controls', 10)
    await click('.thread-memory-trigger')
    await click('[data-memory-manage]')
    await until(() => has('[data-memory-tab=traces]'), 'trace tab', 12)
    await check('document.querySelector("[data-memory-tab=traces]").dispatchEvent(new MouseEvent("mousedown",{bubbles:true,button:0}))')
  } else if (action === 'apply' || action === 'undo' || action === 'cancel') {
    const selector = '[data-trace=' + (action === 'undo' ? 'undo' : 'apply') + ']:not(:disabled)'
    await until(() => has(selector), selector, 12)
    assert.equal(await check('(() => { const ask = window.confirm; let asked = false; try {' +
      'window.confirm = () => { asked = true; return ' + (action !== 'cancel') + ' };' +
      'document.querySelector(' + JSON.stringify(selector) + ').click(); return asked' +
      '} finally { window.confirm = ask } })()'), true)
    if (action !== 'cancel') await until(() => has('.trace-organizer .done, .trace-organizer .issue'), action, 12)
  } else if (action === 'inspect') {
    await click('[data-trace=inspect]:not(:disabled)')
    await until(() => has('.trace-inspection .trace-group, .trace-organizer .issue'), action, 12)
  } else if (action === 'refresh') {
    await click('[data-trace=preview]:not(:disabled)')
  } else throw new Error('Unknown trace test action')
  await until(() => has('.trace-organizer[aria-busy=false] .trace-preview, .trace-organizer .issue'), 'trace report', 12)
  return check('({error: document.querySelector(".trace-organizer .issue")?.innerText || "", ' +
    'history: document.querySelectorAll(".trace-organizer .trace-batch").length, ' +
    'archive: document.querySelectorAll(".trace-inspection .trace-group").length, ' +
    'stats: [...document.querySelectorAll(".trace-preview dd")].map(el => Number(el.innerText))})')
}


async function run () {
  await open()
  for (let i = 0; ; i++) {
    const source = 'cmd-' + i + '.json'
    await until(() => fs.existsSync(source), 'next command', 1200)
    const message = JSON.parse(fs.readFileSync(source, 'utf8'))
    if (message.stop) break
    if (message.traces) {
      emit('reply-' + i + '.json', await traces(message.traces))
    } else if (message.vector) {
      emit('reply-' + i + '.json', await configureIndex(message.vector))
    } else if (message.preferences) {
      for (const [key, value] of Object.entries(message.preferences)) {
        assert.ok(['useMemory', 'updateMemory', 'cliHistory', 'learnWorkflows', 'portableStyle', 'clearReflections'].includes(key))
        assert.equal(typeof value, 'boolean')
      }
      emit('reply-' + i + '.json', await api('memoryPreferences', message.preferences))
    } else {
      emit('reply-' + i + '.json', await ask(message.text, message.prior))
    }
  }
}
run().then(() => app.exit(0)).catch(async error => {
  if (win && !win.isDestroyed()) {
    console.error(await check('document.body.innerText.slice(-800)').catch(() => ''))
  }
  console.error(error)
  app.exit(1)
})
