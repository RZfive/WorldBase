import assert from 'node:assert/strict'
import test from 'node:test'
import { reactive } from 'vue'
import { flush, loadSetupComponent, rendererFixture } from './helpers/renderer-fixture.mjs'

const Overview = await loadSetupComponent(new URL('../src/renderer/components/workspace/tabs/LocalFileOverview.vue', import.meta.url))
const zip = '/project/重跑记录 20261216/完整记录包.zip'
const archive = { count: 3, entries: [{ name: '记录/', size: 0 }, { name: '记录/执行清单.md', size: 4096 }] }

function mountOverview (t, resolveLocalFile) {
  const actions = []
  const view = rendererFixture(t)
  view.window.electronAPI = {
    resolveLocalFile,
    localFileAction: async (...args) => { actions.push(args) }
  }
  const tab = reactive({ id: 'zip', kind: 'document', state: { filePath: zip } })
  const { state } = view.mount(Overview, { tab })
  return { state, tab, actions }
}

test('ZIP details include the directory listing and use the resolved local path for actions', async t => {
  const requests = []
  const path = '/actual/完整记录包.zip'
  const { state, actions } = mountOverview(t, async request => {
    requests.push(request)
    return { filePath: path, size: 1024, kind: 'file', archive }
  })
  await flush()
  assert.deepEqual(requests, [{ path: zip, includeArchive: true }])
  assert.equal(state.name, '完整记录包.zip')
  assert.deepEqual(state.archive, archive)
  assert.equal(state.hint, '')
  assert.equal(state.retryable, false)
  await state.openOriginalFile()
  await state.revealFile()
  assert.deepEqual(actions, [[path, 'open'], [path, 'reveal']])
})

test('missing output can be retried, and an unreadable ZIP remains available locally', async t => {
  let result = { filePath: zip, kind: 'missing' }
  const { state, actions } = mountOverview(t, async () => result)
  await flush()
  assert.equal(state.retryable, true)
  assert.equal(state.openable, false)
  const missing = state.hint
  await state.openOriginalFile()
  await state.revealFile()
  result = { filePath: zip, kind: 'file', archive: null }
  await state.refresh()
  assert.equal(state.retryable, true)
  assert.equal(state.openable, true)
  assert.notEqual(state.hint, missing)
  await state.openOriginalFile()
  assert.deepEqual(actions, [[zip, 'reveal'], [zip, 'open']])
  result = { ...result, archive }
  await state.refresh()
  assert.equal(state.retryable, false)
})

test('an old ZIP cannot overwrite a later tab target, and executables can only be revealed', async t => {
  const pending = []
  const { state, tab, actions } = mountOverview(t, () => new Promise(resolve => pending.push(resolve)))
  const exe = '/project/run.exe'
  tab.state = { filePath: exe }
  await flush()
  pending[1]({ filePath: exe, kind: 'file', size: 123 })
  pending[0]({ filePath: zip, kind: 'file', archive })
  await flush()
  assert.equal(state.name, 'run.exe')
  assert.equal(state.archive, undefined)
  assert.equal(state.openable, false)
  await state.openOriginalFile()
  await state.revealFile()
  assert.deepEqual(actions, [[exe, 'reveal']])
})
