import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import test from 'node:test'
import { compileScript, compileTemplate, parse } from 'vue/compiler-sfc'
import ts from 'typescript'
import { flush, loadSetupComponent, rendererFixture } from './helpers/renderer-fixture.mjs'

const blocks = new URL('../src/renderer/components/chat/blocks/', import.meta.url)
const url = new URL('DocumentWorkbookPreview.vue', blocks)
const Pager = await loadSetupComponent(url)
const Host = await loadSetupComponent(new URL('DocumentRenderHost.vue', blocks))
const sheets = [
  { name: 'Grand total', rowCount: 1_048_576, columnCount: 16_384 },
  { name: 'Run 2', rowCount: 3, columnCount: 2 }
]

// Compile the actual template to check the number of generated cells. The
// shared renderer fixture drives setup, watches, requests and teardown.
const { descriptor } = parse(await readFile(url, 'utf8'))
const { code, errors } = compileTemplate({
  filename: url.pathname, id: 'workbook',
  source: descriptor.template.content,
  compilerOptions: { isTS: true, bindingMetadata: compileScript(descriptor, { id: 'workbook' }).bindings }
})
assert.deepEqual(errors, [])
const template = ts.transpileModule(code, {
  compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 }
}).outputText.replace('from "vue"', 'from ' + JSON.stringify(import.meta.resolve('vue')))
const { render } = await import('data:text/javascript;base64,' + Buffer.from(template).toString('base64'))

function cells ({ props, state }) {
  const result = []
  function walk (node) {
    if (node.type === 'td') result.push(node)
    if (Array.isArray(node.children)) node.children.forEach(walk)
  }
  walk(render({}, [], props, state))
  return result
}

function mountPager (t) {
  const env = rendererFixture(t)
  const calls = []
  const readFile = t.mock.fn()
  env.window.electronAPI = {
    readFile, readFolderWorkspaceFile: readFile, getDocumentRenderData: readFile,
    loadWorkbookPage: (id, sheet, row, column) => new Promise((resolve, reject) => {
      calls.push({ args: [id, sheet, row, column], reject, finish: (rows, truncated = false) => resolve({ rows, rowStart: row, columnStart: column, truncated }) })
    })
  }
  return { ...env.mount(Pager, { artifactId: 'art', sheets }), calls, readFile }
}

test('paged workbook does not request a whole HTML or binary preview', async t => {
  const env = rendererFixture(t)
  let count = 0
  env.window.electronAPI = { getDocumentRenderData: () => { count++; return null } }
  const artifact = { id: 'art', render: { kind: 'workbook', status: 'ready', generatedAt: '1', sheets } }
  const { state } = env.mount(Host, { artifact, tabId: 'id', selections: [] })
  await flush()
  assert.equal(count, 0)
  assert.equal(state.renderLoading, false)
  assert.equal(state.renderAsset, null)
})

test('a million-row sheet only renders the visible page, including exact final row and column', async t => {
  const fixture = mountPager(t)
  const { state, calls } = fixture
  assert.deepEqual(calls[0].args, ['art', 0, 1, 1])
  calls[0].finish([['<b>literal</b>', '001'], ['-23', '0']])
  await flush()
  const first = cells(fixture)
  assert.equal(first.length, 100 * 24)
  assert.equal(first[0].children, '<b>literal</b>')
  state.address = '$b$2'
  state.jump()
  await flush()
  assert.equal(state.value, '0')
  assert.equal(state.address, 'B2')
  assert.equal(calls.length, 1)
  for (const bad of ['A0', 'XFE1', 'A1048577', '=A1', 'B2:Z5']) {
    state.address = bad
    state.jump()
    assert.equal(state.invalid, true)
    assert.equal(state.value, '0')
  }
  state.address = 'xfd1048576'
  state.jump()
  await flush()
  assert.equal(state.invalid, false)
  assert.deepEqual(calls[1].args, ['art', 0, 1048501, 16369])
  const rows = Array.from({ length: 76 }, () => Array(16).fill(''))
  rows[75][15] = 'last…'
  calls[1].finish(rows, true)
  await flush()
  assert.equal(state.page.truncated, true)
  assert.equal(state.value, 'last…')
  assert.equal(cells(fixture).length, 76 * 16)
  assert.equal(cells(fixture).at(-1).props.class, 'active')
})

test('out-of-order sheet and address responses cannot replace the chosen page', async t => {
  const fixture = mountPager(t)
  const { state, calls } = fixture
  state.goTo(101, 25)
  await flush()
  assert.deepEqual(calls[1].args, ['art', 0, 101, 25])
  state.changeSheet(1)
  await flush()
  assert.deepEqual(calls[2].args, ['art', 1, 1, 1])
  calls[2].finish([['new']])
  await flush()
  calls[1].reject(new Error('old page failed'))
  calls[0].finish([['old']])
  await flush()
  assert.equal(state.address, 'A1')
  assert.equal(state.error, '')
  assert.equal(state.value, 'new')
  assert.equal(cells(fixture).length, 6)
})

test('selecting an in-page value uses the already displayed cells without reading the file again', async t => {
  const { state, calls, readFile } = mountPager(t)
  calls[0].finish([['item', 'code'], ['A', '001\n002']])
  await flush()
  state.pick({ target: { closest: () => ({ cellIndex: 2, parentElement: { sectionRowIndex: 1 } }) } })
  await flush()
  assert.equal(state.address, 'B2')
  assert.equal(state.value, '001\n002')
  assert.equal(readFile.mock.callCount(), 0)
  assert.equal(calls.length, 1)
})

test('page errors are retryable and a closed tab discards pending results', async t => {
  const { app, state, calls } = mountPager(t)
  calls[0].reject(new Error('Failed to read sheet'))
  await flush()
  assert.match(state.error, /Failed to read sheet/)
  void state.loadPage()
  assert.equal(state.error, '')
  assert.deepEqual(calls[1].args, calls[0].args)
  app.unmount()
  calls[1].finish([['late']])
  await flush()
  assert.equal(state.page, undefined)
})
