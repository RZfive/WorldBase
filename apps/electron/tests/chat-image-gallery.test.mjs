import assert from 'node:assert/strict'
import { mkdir, mkdtemp, rm, symlink, truncate, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import test from 'node:test'
import './register-ts-hooks.mjs'
import { loadSetupComponent, rendererFixture } from './helpers/renderer-fixture.mjs'
import { toolRunEventFromFrame } from '../src/main/ai-harness/tool-run-summary.ts'
import { buildCatalogSyncMessage } from '../src/main/settings/conversation-harness-sync.ts'
import { readToolImagePreview } from '../src/main/settings/tool-image-preview.ts'
import { groupImageParts, toolPreviewImage } from '../src/renderer/components/chat/media/image-gallery.ts'
import { applyToolDetails, cloneToolRuns } from '../src/renderer/components/chat/panel/message-blocks.ts'
import { buildOutgoingChatMessages } from '../src/renderer/components/chat/panel/message-runtime.ts'
import { foldImageRetries, summarizeWork } from '../src/renderer/components/chat/work-summary.ts'

const previewId = 'e07fa7e2-d5c8-4f71-be79-34d6093360a8.png'
const base = 'studio-img://preview/' + previewId
const png = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg=='

test('attachment groups retain original part indices, captions, quotes and duplicates', () => {
  const image = { type: 'image_url', image_url: { url: 'a' } }
  const caption = { type: 'text', text: 'details' }
  const quote = { type: 'text', text: '', quotes: [{}] }
  const parts = groupImageParts([image, { type: 'text', text: '\n' }, image, caption, image, quote, image])
  assert.deepEqual(parts.map(part => part.images?.map(item => item.partIndex) ?? part.part), [[0, 2], caption, [4], quote, [6]])
})

test('the overflow tile expands the group and opening a thumbnail includes the whole collection', async t => {
  const Gallery = await loadSetupComponent(new URL('../src/renderer/components/chat/media/ImageGallery.vue', import.meta.url))
  const images = Array.from({ length: 7 }, (_, i) => ({ url: 'image-' + i }))
  const onOpen = t.mock.fn()
  const { state } = rendererFixture(t).mount(Gallery, { images, onOpen })
  assert.equal(state.visible.length, 4)
  state.select(1)
  assert.deepEqual(onOpen.mock.calls[0].arguments, [{ images, index: 1 }])
  state.select(3)
  assert.equal(state.visible.length, 7)
  assert.equal(onOpen.mock.callCount(), 1)
  state.select(3)
  assert.equal(onOpen.mock.calls[1].arguments[0].index, 3)
})

test('tool screenshots survive local history restoration without entering model context or transcript search', () => {
  for (const name of ['view_image', 'read_current_page']) {
    const run = { id: 'shot', name, status: 'completed', progress: [] }
    const args = name === 'view_image' ? { path: '/tmp/capture.png' } : { mode: 'screenshot' }
    const metadata = name === 'view_image' ? { previewId } : { preview_id: previewId }
    applyToolDetails(run, toolRunEventFromFrame({ kind: 'tool_call', name, args }), [])
    applyToolDetails(run, toolRunEventFromFrame({ kind: 'tool_result', name, ...metadata, content: { data: png } }), [])
    const [toolRun] = JSON.parse(JSON.stringify(cloneToolRuns([run])))
    assert.deepEqual(toolPreviewImage(toolRun, 'Page'), {
      title: name === 'view_image' ? 'capture.png' : 'Page', url: base + '/full', thumbnail: base + '/thumb'
    })
    const message = { role: 'assistant', content: 'OK', toolRuns: [toolRun], blocks: [{ kind: 'tool', toolRun }] }
    assert.ok(!JSON.stringify(message).includes(png))
    for (const data of [buildCatalogSyncMessage(message), buildOutgoingChatMessages([message, { role: 'user', content: 'next' }])]) {
      assert.ok(!JSON.stringify(data).includes(previewId))
    }
  }
})

test('repeated image source conflicts compact without merging distinct attempts or changing failure counts', () => {
  const entries = ['a', 'a', 'a', 'b', 'ok', 'b', 'b'].map((summary, blockIndex) => {
    const error = { stage: 'error', detail: 'Provide only one image source per call.' }
    const run = { name: 'view_image', status: summary === 'ok' ? 'completed' : 'failed', summary,
      progress: blockIndex === 6 ? [{ stage: 'permission' }, error] : [error] }
    return { blockIndex, block: { kind: 'tool', id: String(blockIndex), toolRun: run } }
  })
  const summary = summarizeWork(entries)
  assert.deepEqual(foldImageRetries(summary.failures).map(row => row.repeat ?? 1), [3, 1, 1, 1])
  assert.equal(summary.counts.failed, 6)
  assert.equal(summary.visible.length, 7)
  assert.equal(summary.failures[0].repeat, undefined)
})

test('only successful image tools with valid cache IDs expose previews', () => {
  for (const override of [{ isError: true }, { name: 'computer_observe' }, { name: 'run_shell_command' },
    { previewId: '../' + previewId }, { previewId: 'file:///tmp/test.png' }, { previewId: 'data:image/png;base64,' + png }]) {
    const frame = { kind: 'tool_result', name: 'view_image', previewId, ...override }
    assert.equal(toolRunEventFromFrame(frame).previewId, undefined)
    assert.equal(toolPreviewImage({ ...frame, status: frame.isError ? 'failed' : 'completed' }, 'Page'), undefined)
  }
})

test('preview protocol serves the original and a thumbnail, refusing missing, oversized or redirected files', async t => {
  const root = await mkdtemp(path.join(tmpdir(), 'wb-preview-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const dir = path.join(root, 'tool-results')
  await mkdir(dir)
  const file = path.join(dir, 'preview_' + previewId)
  const bytes = Buffer.from(png, 'base64')
  const read = suffix => readToolImagePreview(root, base + suffix)
  assert.equal(await read('/full'), null)
  await writeFile(file, bytes)
  assert.deepEqual(await read('/full'), { buffer: bytes, mimeType: 'image/png' })
  assert.match((await read('/thumb')).mimeType, /^image\/(webp|png)$/)
  for (const suffix of ['/full/extra', '/full?x=1', '/../../full', '/svg']) assert.equal(await read(suffix), null)
  await truncate(file, 10 * 1024 * 1024 + 1)
  assert.equal(await read('/full'), null)
  if (process.platform !== 'win32') {
    await rm(file)
    await writeFile(path.join(root, 'outside'), bytes)
    await symlink(path.join(root, 'outside'), file)
    assert.equal(await read('/full'), null)
  }
})
