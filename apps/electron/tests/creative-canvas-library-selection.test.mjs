import assert from 'node:assert/strict'
import test from 'node:test'
import './register-ts-hooks.mjs'
import { canvasHostKey } from '@worldbase/creative-canvas/host-ui'

const { flush, loadSetupComponent, rendererFixture } = await import('./helpers/renderer-fixture.mjs')
const ImageLibraryPanel = await loadSetupComponent(new URL('../../../packages/creative-canvas/src/ui/ImageLibraryPanel.vue', import.meta.url))

function mountLibrary (t) {
  const deleted = []
  const downloaded = []
  const moved = []
  const panel = rendererFixture(t).mount(ImageLibraryPanel, {
    entries: [{ id: 'cat', prompt: 'sleeping cat' }, { id: 'dog', prompt: 'running dog' }],
    loading: false,
    picker: true,
    onDelete: ids => deleted.push(ids),
    onDownload: ids => downloaded.push(ids),
    onUpdateFolder: (ids, folder) => moved.push({ ids, folder })
  }, [app => app.provide(canvasHostKey, { ui: {}, services: {} })])
  return { ...panel, deleted, downloaded, moved }
}

test('batch actions after searching only target selected images still in the results', async t => {
  const { state, deleted, downloaded } = mountLibrary(t)
  state.selectAllVisible()
  state.searchQuery = 'cat'
  await flush()
  assert.deepEqual(state.visibleEntries.map(entry => entry.id), ['cat'])
  assert.equal(state.selectedCount, 1)
  state.downloadSelection()
  state.deleteImages(state.menuIds)
  assert.deepEqual(downloaded, [['cat']])
  assert.deepEqual(deleted, [['cat']])
})

test('empty results clear the selection even after the search is removed', async t => {
  const { state } = mountLibrary(t)
  state.selectAllVisible()
  state.searchQuery = 'no match'
  await flush()
  assert.equal(state.selectedCount, 0)
  state.searchQuery = ''
  await flush()
  assert.deepEqual(state.menuIds, [])
})

test('refresh keeps selected images by ID and drops those moved out of view', async t => {
  const { state, props, moved } = mountLibrary(t)
  state.selectAllVisible()
  state.onImageDragStart(props.entries[1], {})
  props.entries = props.entries.map(entry => ({ ...entry, folder: entry.id === 'cat' ? 'Pets' : undefined }))
  await flush()
  assert.deepEqual(state.menuIds, ['dog'])
  state.dropOnFolder('Favorites')
  assert.deepEqual(moved, [{ ids: ['dog'], folder: 'Favorites' }])
})

test('cut images can still be pasted after navigating to a different folder', async t => {
  const { state, moved } = mountLibrary(t)
  state.selectAllVisible()
  state.cutSelection(state.menuIds)
  state.openFolder('Pets')
  await flush()
  state.paste()
  assert.deepEqual(moved, [{ ids: ['cat', 'dog'], folder: 'Pets' }])
})
