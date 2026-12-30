const { app, BrowserWindow, ipcMain } = require('electron')
const { join } = require('node:path')
const assert = require('node:assert/strict')
const { canvasTool, registerCanvasBridge } = require('../../electron/main-process/ai/canvas-tool.ts')

app.setPath('userData', __dirname)
app.whenReady().then(async () => {
  const win = new BrowserWindow({
    show: false, width: 1200, height: 800,
    webPreferences: { sandbox: true, contextIsolation: true, preload: join(__dirname, 'preload.js'), backgroundThrottling: false },
  })
  const page = code => win.webContents.executeJavaScript(code)
  const bridge = registerCanvasBridge(ipcMain, () => win.webContents)
  const call = canvasTool(bridge, new AbortController().signal).handler
  const coldStart = async () => {
    await win.loadURL(process.env.CANVAS_TEST_URL)
    assert.equal(await page('document.body.dataset.ready'), 'yes')
    assert.equal(await page('!!document.querySelector(".studio")'), false)
  }
  const visible = async (id, title) => {
    assert.equal(await page('document.body.dataset.project'), id)
    assert.equal(await page('document.querySelector(".project-title strong")?.textContent'), title)
    assert.equal(await page(`new Promise(resolve => {
      const started = Date.now()
      const poll = () => {
        const canvas = document.querySelector('.canvas-stage .cc-viewport')
        if (canvas?.getBoundingClientRect().width > 0) resolve(true)
        else if (Date.now() - started > 12000) resolve(false)
        else setTimeout(poll, 60)
      }
      poll()
    })`), true)
  }
  const note = { kind: 'note', title: 'Title', text: 'Editable content' }
  await coldStart()
  const cancel = new AbortController()
  const request = canvasTool(bridge, cancel.signal).handler({ action: 'create', title: 'Cancelled' })
  cancel.abort()
  assert.ok((await request).error)
  assert.deepEqual((await call({ action: 'list' })).projects, [])
  const created = await call({ action: 'create', title: 'Project A', nodes: [note] })
  assert.equal(created.status, 'saved', JSON.stringify(created))
  const { projectId, revision } = created
  await visible(projectId, 'Project A')
  const other = await call({ action: 'create', title: 'Project B' })
  await visible(other.projectId, 'Project B')
  const submit = { action: 'submit', projectId, revision, nodes: [{ kind: 'image', title: 'Sunrise', text: 'Morning' }] }
  const receipt = await call(submit)
  assert.equal(receipt.status, 'saved')
  assert.equal(receipt.nodeCount, 2)
  assert.ok((await call(submit)).error)
  await visible(projectId, 'Project A')
  await coldStart()
  const saved = await call({ action: 'status', projectId })
  assert.equal(saved.revision, receipt.revision)
  assert.equal(saved.nodes[1].nodeId, receipt.createdNodeIds[0])
  assert.equal(saved.nodes[1].status, 'draft')
  assert.equal(await page('!!document.querySelector(".studio")'), false)
  assert.equal((await call({ action: 'open', projectId })).status, 'opened')
  await visible(projectId, 'Project A')
  assert.equal((await call({ action: 'status', projectId: other.projectId })).nodeCount, 0)
  console.log('Studio delivery passed through sandboxed preload, IPC, storage, reload and the visible canvas viewport.')
  app.exit(0)
}).catch(error => { console.error(error); app.exit(1) })
