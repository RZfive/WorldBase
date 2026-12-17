import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import os from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { flush, loadSetupComponent, rendererFixture } from './helpers/renderer-fixture.mjs'
import { parseDocument } from '../src/main/document-workbench/document-parser.ts'

const DocumentTab = await loadSetupComponent(new URL('../src/renderer/components/workspace/tabs/DocumentFileTab.vue', import.meta.url))
const path = '/projects/personal/重跑记录 20261216/执行清单.md'
const artifact = {
  id: 'imported', filePath: path, fileName: '执行清单.md', fileType: 'md', fileSize: 15,
  importedAt: '2026-12-16T10:32:00Z', render: { kind: 'markdown', status: 'ready' }
}

function mountTab (t, api, state = { filePath: path }) {
  const view = rendererFixture(t)
  view.window.electronAPI = api
  return view.mount(DocumentTab, { tab: { id: 'doc', kind: 'document', state } })
}

test('the returned import opens even when the summary list is unavailable or the path was normalized', async t => {
  const dir = await fs.mkdtemp(join(os.tmpdir(), '重跑记录 20261216-'))
  t.after(() => fs.rm(dir, { recursive: true, force: true }))
  const filePath = join(dir, '执行清单.md')
  await fs.writeFile(filePath, '# 执行记录\n')
  const requests = []
  const { state } = mountTab(t, {
    listDocuments: async () => { throw new Error('list unavailable') },
    importDocument: async file => ({ artifact: await parseDocument(file) }),
    localFileAction: async (...args) => { requests.push(args) },
    getDocumentSelections: async id => [{ id: 'selection', artifactId: id }]
  }, { filePath: dir + '/./执行清单.md' })
  await state.resolveDocumentArtifact()
  assert.equal(state.previewArtifact.filePath, filePath)
  assert.match(state.previewArtifact.plainText, /执行记录/)
  assert.equal(state.activeSelections[0].artifactId, state.previewArtifact.id)
  assert.equal(state.loadFailure, null)
  await state.revealFile()
  assert.deepEqual(requests, [[filePath, 'reveal']])
})

test('reuse the newest available import, but read updated files and recover evicted artifacts', async t => {
  const newest = { ...artifact, id: 'newest' }
  let evicted = false
  const source = { kind: 'file', filePath: path, mtimeMs: Date.parse(artifact.importedAt), size: artifact.fileSize }
  let imports = 0
  const { state } = mountTab(t, {
    listDocuments: async () => [artifact, newest],
    resolveLocalFile: async () => source,
    getDocument: async id => evicted ? null : { ...artifact, id },
    importDocument: async () => ({ artifact: { ...artifact, id: 'fresh' + ++imports } })
  })
  await state.resolveDocumentArtifact()
  assert.equal(state.previewArtifact.id, newest.id)
  assert.equal(imports, 0)
  source.mtimeMs++
  await state.resolveDocumentArtifact()
  assert.equal(state.previewArtifact.id, 'fresh1')
  source.mtimeMs--
  evicted = true
  await state.resolveDocumentArtifact()
  assert.equal(state.previewArtifact.id, 'fresh2')
})

test('a missing path can be revealed and retried, while format and access errors keep local actions available', async t => {
  const actions = []
  let failure = 'ENOENT: no such file or directory'
  const { state } = mountTab(t, {
    importDocument: async () => {
      if (failure) throw new Error("Error invoking remote method 'document:import': Error: " + failure)
      return { artifact }
    },
    localFileAction: async (...args) => { actions.push(args) }
  })
  await state.resolveDocumentArtifact()
  assert.equal(state.loadFailure.missing, true)
  await state.revealFile()
  failure = '找不到工作表'
  await state.resolveDocumentArtifact()
  assert.deepEqual(state.loadFailure, { missing: false, message: failure })
  await state.openOriginalFile()
  assert.deepEqual(actions, [[path, 'reveal'], [path, 'open']])
  failure = 'EACCES: permission denied'
  await state.resolveDocumentArtifact()
  assert.equal(state.loadFailure.missing, false)
  assert.doesNotMatch(state.loadFailure.message, /EACCES|remote method/)
  failure = ''
  await state.resolveDocumentArtifact()
  assert.equal(state.loadFailure, null)
  assert.equal(state.previewArtifact.id, artifact.id)
})

test('ignore stale errors and do not replace an editor that became dirty during an import', async t => {
  const pending = []
  const { state } = mountTab(t, {
    importDocument: () => new Promise((resolve, reject) => pending.push({ resolve, reject }))
  })
  const first = state.resolveDocumentArtifact()
  await flush()
  const second = state.resolveDocumentArtifact()
  await flush()
  pending[1].resolve({ artifact })
  await second
  pending[0].reject(new Error('ENOENT'))
  await first
  assert.equal(state.previewArtifact.id, artifact.id)
  assert.equal(state.loadFailure, null)
  const third = state.resolveDocumentArtifact()
  await flush()
  state.editorDirty = true
  pending[2].resolve({ artifact: { ...artifact, id: 'changed' } })
  await third
  await state.resolveDocumentArtifact()
  assert.equal(state.previewArtifact.id, artifact.id)
  assert.equal(pending.length, 3)
})

test('in-memory tabs never fall back to a disk path or show missing-file actions', async t => {
  const calls = []
  const { state } = mountTab(t, {
    getDocument: async id => { calls.push(id); return null },
    importDocument: async () => { calls.push('disk') },
    localFileAction: async () => { calls.push('local') }
  }, { documentId: 'ephemeral', fileName: '执行清单.md' })
  await state.resolveDocumentArtifact()
  assert.equal(state.loadFailure.missing, false)
  await state.openOriginalFile()
  await state.revealFile()
  assert.deepEqual(calls, ['ephemeral'])
})

test('repeated opens share one file watch, released once after deactivation', async t => {
  const watches = []
  const { state, app } = mountTab(t, {
    importDocument: async () => ({ artifact }),
    watchDocumentFile: async file => { watches.push(file); return { watched: true } },
    unwatchDocumentFile: async file => { watches.push('-' + file) }
  })
  state.isActiveTab = true
  await state.resolveDocumentArtifact()
  await state.resolveDocumentArtifact()
  state.suspendDocument()
  app.unmount()
  await flush()
  assert.deepEqual(watches, [path, '-' + path])
})
