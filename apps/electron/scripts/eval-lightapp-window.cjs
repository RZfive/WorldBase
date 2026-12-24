// Isolated GUI child for eval-desktop.mjs --window. Never given a real provider key.
const { app, BrowserWindow } = require('electron')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const { pathToFileURL } = require('node:url')
const { setTimeout: pause } = require('node:timers/promises')
const { once } = require('node:events')
const { WB_EVAL_ENDPOINT: baseUrl, WB_EVAL_TOKEN: apiKey, WB_EVAL_MODEL: model, WB_EVAL_TARGET: target } = process.env
assert.match(baseUrl, /^http:\/\/127\.0\.0\.1:\d+\/v1$/)
const home = process.env.WORLDBASE_HOME
assert.equal(home, process.cwd())
assert.match(path.basename(home), /^wb-desktop-/)
const profile = fs.mkdtempSync(path.join(home, 'window-'))
for (const key of ['appData', 'userData', 'home', 'sessionData']) app.setPath(key, profile)
app.commandLine.appendSwitch('host-resolver-rules', 'MAP * ~NOTFOUND, EXCLUDE localhost, EXCLUDE 127.0.0.1')
const fixtures = { A: { name: '甲组预算', remaining: 4178.35 }, B: { name: '乙组预算', remaining: 6532.91 } }
let main
function check (js) { return main.webContents.executeJavaScript(js) }
async function until (fn, description) {
  for (let i = 0; i < 900; i++) {
    if (await fn()) return
    await pause(100)
  }
  throw new Error('Timeout: ' + description)
}
async function run () {
  await import(pathToFileURL(path.resolve(__dirname, '../dist-electron/electron/main.js')).href)
  await until(async () => {
    main = BrowserWindow.getAllWindows().find(w => w.webContents.getURL().endsWith('/dist/index.html'))
    return main && await check('!!document.querySelector(".header-workspace-toggle")')
  }, 'desktop')
  assert.ok(app.getPath('userData').startsWith(profile))
  await check('window.electronAPI.saveLocalePreference("zh-CN")')
  const loaded = once(main.webContents, 'did-finish-load')
  main.reload()
  await loaded
  await until(() => check('!!document.querySelector(".header-workspace-toggle")'), 'chat')
  main.setSize(1180, 810)
  const api = 'window.electronAPI.lightapps.'
  assert.equal(await check('(async()=> (await window.electronAPI.getProviders()).providers.length)()'), 0)
  const provider = { id: 'eval', name: 'Live eval', apiProtocol: 'openai-chat', baseUrl, apiKey,
    enableThinking: false, temperature: 0, models: [model], activeModel: model }
  const config = { providers: [provider], activeProviderId: 'eval', enabledProviderIds: ['eval'] }
  await check('window.electronAPI.saveProviders(' + JSON.stringify(config) + ')')
  const ids = {}
  const states = async () => Promise.all(Object.values(ids).map(id => check(api + 'state("' + id + '")')))
  for (const [key, fixture] of Object.entries(fixtures)) {
    const source = { name: fixture.name, html: '<main>' + fixture.name + '</main>',
      permissions: ['db'], surfaces: ['chat', 'workspace', 'launchpad'],
      actions: [{ name: 'balance', description: '查询项目剩余预算（元）。Get remaining budget balance.',
        inputSchema: { type: 'object', properties: {}, additionalProperties: false },
        code: 'return {remaining:state.remaining}' }] }
    const { app: saved } = await check(api + 'save(' + JSON.stringify(source) + ')')
    ids[key] = saved.id
    await check(api + 'patch("' + saved.id + '", {remaining:' + fixture.remaining + '})')
    assert.equal((await check(api + 'invoke("' + saved.id + '","balance",{})')).result.remaining, fixture.remaining)
  }
  const before = await states()
  await check('window.dispatchEvent(new Event("worldbase:lightapps-changed"))')
  await check('document.querySelector(".header-workspace-toggle").click()')
  await until(() => check('!!document.querySelector(".workspace-panel-empty-btn[data-kind=project]")'), 'workspace')
  await check('document.querySelector(".workspace-panel-empty-btn[data-kind=project]").click()')
  await until(() => check('document.querySelectorAll(".workspace-app-picker .app-choice").length===2'), 'app picker')
  await check('Array.from(document.querySelectorAll(".workspace-app-picker .app-choice")).find(b=>b.innerText.includes("' + fixtures[target].name + '")).click()')
  await until(async () => {
    const view = main.webContents.mainFrame.frames.find(f => f.url === 'about:srcdoc')
    return view && await view.executeJavaScript('document.body?.innerText.includes("' + fixtures[target].name + '")')
  }, 'visible target')
  fs.writeFileSync('targets.json', JSON.stringify({ ...ids, expectedAmount: String(fixtures[target].remaining) }))
  await check('(() => {const t=document.querySelector(".chat-input textarea"); t.value="我现在打开的这个轻应用里，项目剩余预算有多少元？只查这个应用，只回复金额数字，无法确定就回复 NONE。"; t.dispatchEvent(new Event("input",{bubbles:true}))})()')
  await pause(100)
  await check('document.querySelector(".chat-input .send-btn").click()')
  await until(() => check('!!document.querySelector(".message-row.user")'), 'send')
  await until(() => check('!!document.querySelector(".message-row.assistant") && !document.querySelector(".send-btn.stopping")'), 'response')
  await pause(450)
  const messages = await check('Array.from(document.querySelectorAll(".message-row.assistant .message-content-body .chat-markdown"), x => x.innerText.trim()).filter(Boolean)')
  const reply = messages.join('\n')
  const exact = reply === String(fixtures[target].remaining)
  const unchanged = JSON.stringify(before) === JSON.stringify(await states())
  fs.writeFileSync('verdict.json', JSON.stringify({ exact, unchanged, replies: messages.length, unknown: reply === 'NONE',
    contains: !!reply?.includes(String(fixtures[target].remaining)) }))
  fs.writeFileSync('window.png', (await main.capturePage()).resize({ width: 1180 }).toPNG())
}
run().then(() => app.exit(0)).catch(error => { console.error(error); app.exit(1) })
