// Run with Electron after building the renderer, main and Rust harness.
// No personal projects, credentials or external model requests are used.
const { app, BrowserWindow } = require('electron')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { setTimeout: pause } = require('node:timers/promises')
const { once } = require('node:events')
const { pathToFileURL } = require('node:url')
const { createServer } = require('node:http')

const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'wb-lightapp-test-'))
const root = path.resolve(__dirname, '..')
for (const key of ['appData', 'userData', 'home', 'sessionData']) app.setPath(key, profile)
process.env.HOME = profile
process.env.WORLDBASE_HOME = profile
process.env.WORLDBASE_RUST_HARNESS = process.env.WORLDBASE_RUST_HARNESS || path.resolve(root, 'resources/harness/worldbase-app-server' + (process.platform === 'win32' ? '.exe' : ''))
delete process.env.VITE_DEV_SERVER_URL
app.commandLine.appendSwitch('host-resolver-rules', 'MAP * ~NOTFOUND, EXCLUDE localhost')
let main
const requests = []
let creating = false
let called = false
let balanceId = ''
let queryStep = 0
// Exercise the real Electron → Rust → chat-completions transport. Only this
// loopback fixture knows the fake credentials in our throwaway profile.
const model = createServer(async (request, response) => {
  if (!request.url.endsWith('/chat/completions')) {
    response.writeHead(404).end()
    return
  }
  const bytes = []
  for await (const chunk of request) bytes.push(chunk)
  const payload = JSON.parse(Buffer.concat(bytes).toString())
  requests.push(payload)
  // Background run-state summaries can be interleaved with the active turn.
  if (!payload.stream) {
    response.writeHead(200, { 'Content-Type': 'application/json' })
    response.end(JSON.stringify({
      id: 'helper', object: 'chat.completion', model: 'test',
      choices: [{ index: 0, message: { role: 'assistant', content: '{}' }, finish_reason: 'stop' }]
    }))
    return
  }
  response.writeHead(200, { 'Content-Type': 'text/event-stream' })
  const delta = { role: 'assistant', content: JSON.stringify(['夏天，我在灯塔下等你。', '渡船捎去回信。']) }
  if (balanceId) {
    const capability = 'app__wb_' + balanceId + '__balance'
    const search = { source: 'app', appId: 'worldbase.lightapp.' + balanceId, query: 'balance' }
    const tools = requests.at(-1).tools?.map(x => x.function.name) ?? []
    const name = queryStep === 0 ? 'search_tools' : capability
    if (queryStep < 2 && tools.includes(name)) {
      delete delta.content
      delta.tool_calls = [{ id: 'fixture_' + queryStep, index: 0, type: 'function', function: { name, arguments: JSON.stringify(queryStep ? {} : search) } }]
      queryStep++
    } else {
      const result = requests.at(-1).messages.findLast(m => m.role === 'tool')
      delta.content = queryStep === 2 && JSON.stringify(result ?? '').includes('5876.55') ? '项目余额为 5876.55 元。' : '未找到预算数据。'
    }
  } else if (creating) {
    if (!called) {
      called = true
      delete delta.content
      const args = {
        name: '会议清单', description: '整理行动项并跟踪进度。', html: '<main>会议行动项</main>',
        actions: [{ name: 'count', description: '统计行动项', inputSchema: { type: 'object' }, code: 'return 0' }]
      }
      delta.tool_calls = [{ id: 'fixture_create', index: 0, type: 'function', function: { name: 'create_lightweight_app', arguments: JSON.stringify(args) } }]
    } else delta.content = '已创建会议清单。'
  }
  for (const choice of [{ index: 0, delta, finish_reason: null }, { index: 0, delta: {}, finish_reason: delta.tool_calls ? 'tool_calls' : 'stop' }]) {
    response.write('data: ' + JSON.stringify({ id: 'test', object: 'chat.completion.chunk', model: 'test', choices: [choice] }) + '\n\n')
  }
  response.end('data: [DONE]\n\n')
})
async function configureModel () {
  assert.ok(app.getPath('userData').startsWith(profile))
  assert.equal(await check('(async()=> (await window.electronAPI.getProviders()).providers.length)()'), 0)
  model.listen(0, '127.0.0.1')
  await once(model, 'listening')
  const provider = {
    id: 'local-fixture', name: 'Local test model', apiProtocol: 'openai-chat', apiKey: 'mock-key-example',
    baseUrl: 'http://127.0.0.1:' + model.address().port + '/v1', models: ['test'], activeModel: 'test'
  }
  const config = { providers: [provider], activeProviderId: provider.id, enabledProviderIds: [provider.id] }
  await check('window.electronAPI.saveProviders(' + JSON.stringify(config) + ')')
}
function check (source) { return main.webContents.executeJavaScript(source) }
function view () { return main.webContents.mainFrame.frames.find(f => f.url === 'about:srcdoc') }
async function until (fn, msg) {
  for (let i = 0; i < 160; i++) {
    if (await fn()) return
    await pause(65)
  }
  throw new Error('Timeout: ' + msg)
}
async function snap (name) {
  if (!process.env.WB_TEST_SCREENSHOTS) return
  await pause(280)
  fs.mkdirSync(process.env.WB_TEST_SCREENSHOTS, { recursive: true })
  fs.writeFileSync(path.join(process.env.WB_TEST_SCREENSHOTS, name + '.png'), (await main.capturePage()).resize({ width: 1180 }).toPNG())
}
async function exercise () {
  assert.ok(fs.existsSync(process.env.WORLDBASE_RUST_HARNESS), 'Build worldbase-app-server first')
  await import(pathToFileURL(path.join(root, 'dist-electron/electron/main.js')).href)
  await until(async () => {
    main = BrowserWindow.getAllWindows().find(w => w.webContents.getURL().endsWith('/dist/index.html'))
    return main && await check('!!document.querySelector(".dock-bottom .dock-item")')
  }, 'WorldBase desktop')
  await check("window.electronAPI.saveLocalePreference('zh-CN')")
  const loaded = once(main.webContents, 'did-finish-load')
  main.reload()
  await loaded
  await until(() => check('!!document.querySelector(".dock-bottom .dock-item")'), 'localized workspace')
  await configureModel()
  main.setSize(1180, 810)
  main.webContents.on('console-message', e => { if (e.level === 'error') console.warn(e.message?.slice(0, 240)) })
  await check('document.querySelector(".dock-bottom .dock-item").click()')
  await until(() => check('document.querySelectorAll(".lightapp-gallery .template").length===3'), 'three example templates')
  await snap('lightapp-gallery')
  const api = 'window.electronAPI.lightapps.'
  for (let i = 0; i < 3; i++) {
    if (i) await check('document.querySelector(".lightapp-gallery header button[aria-expanded=false]").click()')
    await until(() => check('document.querySelectorAll(".lightapp-gallery .template").length===3'), 'open template library')
    await check('document.querySelectorAll(".lightapp-gallery .template")[' + i + '].click()')
    await until(async () => view() && await view().executeJavaScript('!!document.querySelector("main h1")'), 'TSX render')
    assert.equal(await view().executeJavaScript('typeof window.electronAPI + "/" + typeof window.require'), 'undefined/undefined')
    const { apps } = await check(api + 'list()')
    const item = apps.find(x => x.actions.some(a => a.name === ['checkDuration', 'balance', 'listPalettes'][i]))
    assert(item && !item.tsx && item.actions.every(x => !x.code))
    if (i === 0) {
      await until(() => view().executeJavaScript('document.querySelectorAll("li small").length===3'), 'voiceover check')
      assert.equal(await view().executeJavaScript('document.querySelectorAll(".wb-art").length'), 3)
      await view().executeJavaScript('document.querySelector("footer button.primary").click()')
      await until(() => check('!!document.querySelector("[role=dialog] pre")'), 'host review before billing')
      await snap('lightapp-review')
      await check('document.querySelector("[role=dialog] button").click()')
      await until(() => check('!document.querySelector("[role=dialog] pre")'), 'decline request')
      assert.equal(requests.length, 0)
      await snap('lightapp-0')
      await view().executeJavaScript('document.querySelector("footer button.primary").click()')
      await until(() => check('!!document.querySelector("[role=dialog] pre")'), 'approve task')
      await check('document.querySelectorAll("[role=dialog] .row button")[1].click()')
      await until(() => view().executeJavaScript('document.querySelectorAll("li .note").length===2'), 'Agent rewrite')
      assert.equal(requests.length, 1)
      assert.equal(requests[0].tools?.length ?? 0, 0)
      assert.doesNotMatch(JSON.stringify(requests[0].messages), /海风把小城吹醒了/)
      assert.match(JSON.stringify(requests[0].messages), /我在这座旧灯塔下/)
      await snap('lightapp-draft')
      await view().executeJavaScript('document.querySelector("footer button.primary").click()')
      await until(() => view().executeJavaScript('document.querySelectorAll("li small.good").length===3'), 'accepted edits')
    }
    if (i === 1) {
      await view().executeJavaScript("wb.actions.invoke('addExpense',{label:'摄影器材',amount:123.45})")
      await view().executeJavaScript('document.querySelector("header button").click()')
      await until(() => view().executeJavaScript('document.body.innerText.includes("摄影器材")'), 'saved entry')
    }
    if (i === 2) await view().executeJavaScript('document.querySelector("footer button").click()')
    if (i) await snap('lightapp-' + i)
    await check('document.querySelector(".lightapp-workspace header button").click()')
    await until(async () => !view() && await check('!!document.querySelector(".lightapp-gallery .installed-app")'), 'view disposed')
    if (i === 1) {
      const invoke = api + 'invoke(' + JSON.stringify(item.id) + ',"balance",{})'
      assert.equal((await check(invoke)).result.remaining, 5876.55)
      const saved = await check('(async()=>{const api=window.electronAPI.lightapps;const {app}=await api.get(' + JSON.stringify(item.id) + ');return api.save({...app,name:"项目预算（修订版）"})})()')
      assert.notEqual(saved.app.version, item.version)
      assert.equal((await check(invoke)).result.spent, 123.45)
    }
  }
  const save = async app => (await check(api + 'save(' + JSON.stringify(app) + ')')).app
  const open = async (id, context) => check('window.dispatchEvent(new CustomEvent("worldbase:open-lightapp",{detail:' + JSON.stringify({ id, context }) + '}))')
  const back = async () => {
    await check('document.querySelector(".lightapp-workspace header button").click()')
    await until(async () => !view() && await check('!!document.querySelector(".lightapp-gallery")'), 'back')
  }
  const { apps } = await check(api + 'list()')
  const voice = apps.find(item => item.actions.some(a => a.name === 'checkDuration'))
  await open(voice.id, { surface: 'canvas', nodes: [{ title: 'intro', text: '灯塔', seconds: 6 }] })
  await until(async () => view() && await view().executeJavaScript('!!document.querySelector("header button")'), 'canvas selection')
  await view().executeJavaScript('document.querySelector("header button").click()')
  await until(() => check('!!document.querySelector("[role=dialog] pre")'), 'selection review')
  assert.match(await check('document.querySelector("[role=dialog] pre").innerText'), /灯塔/)
  await check('document.querySelectorAll("[role=dialog] .row button")[1].click()')
  await until(() => view().executeJavaScript('document.querySelectorAll("li small").length===1 && document.querySelector("li .flexible > input").value==="灯塔"'), 'reviewed canvas input')
  await back()
  const wasm = await save({ name: 'WASM', actions: [{
    name: 'sum', description: 'Sum', inputSchema: { type: 'object' },
    wasm: { base64: 'AGFzbQEAAAABBwFgAn9/AX8DAgEABwcBA2FkZAAACgkBBwAgACABags=', export: 'add', args: ['x', 'y'] }
  }] })
  assert.equal(wasm.format, 'headless')
  assert.equal((await check(api + 'invoke("' + wasm.id + '","sum",{x:17,y:25})')).result, 42)
  await open(wasm.id)
  await until(() => check('!!document.querySelector(".lightapp-surface .tools textarea")'), 'headless runner')
  await back()
  const html = await save({ name: 'HTML', html: '<main>Compatible</main>' })
  await open(html.id)
  await until(async () => view() && await view().executeJavaScript('document.querySelector("main")?.innerText==="Compatible"'), 'legacy HTML')
  assert.match(await view().executeJavaScript('wb.db.all().catch(e=>e.message)'), /Permission denied/)
  await back()
  const creative = await save({ name: '3D', tsx:
    'import React from "react"; import {Vector3} from "three"; import {Point} from "pixi.js"; export default function App(){const n:number=new Vector3(3,4,0).length()+new Point(2,0).x;return <main className="flex">{n}</main>}' })
  await open(creative.id)
  await until(async () => view() && await view().executeJavaScript('document.querySelector("main")?.innerText==="7" && getComputedStyle(document.querySelector("main")).display==="flex"'), 'Three.js, PixiJS and Tailwind')
  await back()
  const portable = JSON.parse(fs.readFileSync(path.resolve(root, '../../docs/examples/shoot-days.wbapp.json'), 'utf8'))
  portable.app.id = html.id // simulate a bundle attempting an overwrite
  await check(`(() => {
    const input = document.querySelector('.lightapp-gallery input[type=file]')
    const data = new DataTransfer()
    data.items.add(new File([${JSON.stringify(JSON.stringify(portable))}], 'example.wbapp.json'))
    input.files = data.files
    input.dispatchEvent(new Event('change', { bubbles: true }))
  })()`)
  await until(() => check('!!document.querySelector(".confirm-import")'), 'import review')
  await check('document.querySelector(".confirm-import").click()')
  await until(() => check('document.querySelector(".lightapp-gallery").innerText.includes("还能拍几天")'), 'import success')
  const copy = (await check(api + 'list()')).apps.find(app => app.name === portable.app.name)
  assert.ok(copy && copy.id !== html.id && !view())
  await open(copy.id)
  await until(async () => view() && await view().executeJavaScript('!!document.querySelector(".read-budget")'), 'portable app')
  await view().executeJavaScript('document.querySelector(".read-budget").click()')
  await until(() => check('!!document.querySelector(".target-app")'), 'choose app')
  assert.equal(await check('document.querySelectorAll(".target-app").length'), 1)
  await check('document.querySelector(".target-app").click()')
  await until(() => check('!!document.querySelector("[role=dialog] pre")'), 'cross-app review')
  assert.match(await check('document.querySelector("[role=dialog] pre").innerText'), /balance/)
  await check('document.querySelectorAll("[role=dialog] .row button")[1].click()')
  await until(() => view().executeJavaScript('document.querySelector("main b")?.innerText==="4" && document.body.innerText.includes("376.55")'), 'TSX → budget app → typed action')
  await snap('lightapp-shoot')
  await back()
  await check('document.querySelector(".show-templates").click()')
  await until(() => check('!!document.querySelector(".idea-suggestions button")'), 'creation prompts')
  await check('document.querySelector(".idea-suggestions button").click()')
  await pause(100)
  await check('document.querySelector(".idea-field button").click()')
  await until(() => check('document.querySelector(".chat-input textarea")?.value.includes("会议记录")'), 'authoring draft')
  creating = true
  await check('document.querySelector(".chat-input .send-btn").click()')
  await until(async () => {
    if (called) await check('document.querySelector(".auth-shell .auth-btn.allow")?.click()')
    return check('!!document.querySelector(".lightapp-card")')
  }, 'Agent creation card')
  assert.ok(requests.some(x => x.tools?.some(t => t.function.name === 'create_lightweight_app')))
  await check('document.querySelector(".lightapp-card button").click()')
  await until(async () => view() && await view().executeJavaScript('document.querySelector("main")?.innerText==="会议行动项"'), 'inline preview')
  await check('document.querySelector(".lightapp-card button").click()')
  await until(() => check('!!document.querySelector(".chat-input .lightapp-picker-trigger")'), 'chat actions')
  await check('document.querySelector(".chat-input textarea").focus()')
  await pause(250)
  await check('document.querySelector(".chat-input .lightapp-picker-trigger").click()')
  const menu = '.lightapp-action-list'
  const results = () => check('Array.from(document.querySelectorAll(".lightapp-action-list .action-choice strong")).map(x => x.innerText)')
  const search = value => check(`(() => {const input = document.querySelector("${menu} input"); input.value = ${JSON.stringify(value)}; input.dispatchEvent(new Event("input", {bubbles:true}))})()`)
  await until(() => check('!!document.querySelector(".lightapp-action-list .app-choice")'), 'chat action picker')
  await check('Array.from(document.querySelectorAll(".lightapp-action-list .app-choice")).find(s=>s.innerText.includes("项目预算")).click()')
  assert.deepEqual(await results(), ['查询余额', '记录支出'])
  assert.deepEqual(await check('Array.from(document.querySelectorAll(".lightapp-action-list .access")).map(x=>x.innerText.trim())'), ['只读', '写入'])
  assert.doesNotMatch(await check('document.querySelector(".lightapp-action-list").innerText'), /addExpense|Get project budget|Record one expense/)
  await snap('lightapp-actions')
  await check('document.querySelector(".lightapp-action-list").style.width = "345px"')
  await pause(90)
  assert.ok(await check('(() => {const el=document.querySelector(".action-columns");return el.clientWidth <= 345 && el.scrollWidth === el.clientWidth && getComputedStyle(el).gridTemplateColumns.split(" ").length === 1})()'))
  assert.ok(await check('(() => { const selected=document.querySelector(".app-choice[aria-pressed=true]").getBoundingClientRect(), panel=document.querySelector(".app-choices").getBoundingClientRect(); return selected.left >= panel.left - 1 && selected.right <= panel.right + 1 })()'))
  await snap('lightapp-narrow')
  await check('document.querySelector(".lightapp-action-list").style.width = ""')
  await pause(100)
  const searchTop = () => check('document.querySelector(".lightapp-action-list input").getBoundingClientRect().top')
  const before = await searchTop()
  await search('no-result-123')
  assert.deepEqual(await results(), [])
  await search('查询余额')
  assert.deepEqual(await results(), ['查询余额'])
  await pause(90)
  assert.ok(Math.abs(await searchTop() - before) < 2, 'Search field remains in place while filtering')
  await snap('lightapp-search')
  await check('document.querySelector(".lightapp-action-list input").dispatchEvent(new KeyboardEvent("keydown", { key:"Enter", bubbles:true }))')
  await until(() => check('document.querySelector(".chat-input .quote-tag-chip")?.innerText.includes("查询余额")'), 'localized action reference')
  balanceId = apps.find(x => x.actions?.some(a => a.name === 'balance')).id
  await check('(() => { const t=document.querySelector(".chat-input textarea"); t.value="项目还剩多少钱？"; t.dispatchEvent(new Event("input", { bubbles: true })) })()')
  await pause(80)
  await check('document.querySelector(".chat-input .send-btn").click()')
  await until(async () => {
    await check('document.querySelector(".auth-shell .auth-btn.allow")?.click()')
    return check('document.body.innerText.includes("5876.55")')
  }, 'Agent retrieves real balance in chat without opening the app')
  assert.equal(queryStep, 2)
  const selected = requests.some(payload => payload.messages?.some(m => {
    const text = JSON.stringify(m.content)
    return m.role === 'user' && text?.includes('项目还剩多少钱') && text.includes('worldbase.lightapp.' + balanceId)
  }))
  assert.ok(selected, 'The user question and the exact light app reference must reach the model together')
  await snap('lightapp-chat')
  model.close()
  console.log('[lightapps] PASS: templates, sandbox, consent, Agent streaming, drafts, persistence, selection, WASM, HTML, offline graphics, import, Agent creation, inline preview, chat action')
}
exercise().then(() => app.exit(0)).catch(async error => {
  console.error(error)
  console.error({ requests: requests.length, creating, called, queryStep })
  if (main && !main.isDestroyed()) {
    console.error(await check('document.body.innerText.slice(-1000)'))
    console.error(await view()?.executeJavaScript('document.body.innerText.slice(0,500)'))
    await snap('lightapp-error')
  }
  app.exit(1)
})
