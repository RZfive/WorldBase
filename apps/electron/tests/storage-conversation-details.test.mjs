import assert from 'node:assert/strict'
import { build } from 'esbuild'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { ChatHistoryStore } from '../src/main/settings/chat-history.ts'

test('worker measures just the selected conversation without rewriting history or building a catalog', async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'wb-details-'))
  const dir = path.join(root, 'conversations')
  t.after(() => fs.rm(root, { recursive: true, force: true }))
  await fs.mkdir(dir)
  const worker = path.join(root, 'chat-history-worker.cjs')
  const entry = fileURLToPath(new URL('../src/main/settings/chat-history-worker.ts', import.meta.url))
  await build({ entryPoints: [entry], bundle: true, platform: 'node', format: 'cjs', outfile: worker })
  const store = new ChatHistoryStore(root, pathToFileURL(worker))
  try {
    const file = { id: 'f', kind: 'attachment', fileName: '文件.txt', fileSizeLabel: '2 GB', fileType: 'txt', previewText: '片段' }
    const image = { type: 'image_url', image_url: { url: 'data:image/png;base64,dGVzdA==' } }
    const text = { type: 'text', text: 'data:image/png;base64,ignored' }
    const remote = { type: 'image_url', image_url: { url: 'https://example.invalid/p.png' } }
    const raw = JSON.stringify({ id: 'chat', messages: [
      { role: 'user', content: [text, image, image, remote], blocks: [file, { kind: 'content', content: [image, image, remote] }] },
      { role: 'assistant', content: [image], blocks: [{ kind: 'file_preview', filePath: '/tmp/ignored' }] },
      { role: 'user', content: 'message', blocks: [{ kind: 'content', content: [image] }] },
      { role: 'user', content: [image] }
    ] })
    const selected = path.join(dir, 'chat.json')
    await fs.writeFile(selected, raw)
    await fs.writeFile(path.join(dir, 'corrupt.json'), 'invalid')
    assert.deepEqual(await store.storageDetails('chat'), {
      messageCount: 4, attachmentCount: 5,
      attachmentBytes: Buffer.byteLength(JSON.stringify(file)) + 4 * Buffer.byteLength(JSON.stringify(image))
    })
    assert.equal(await fs.readFile(selected, 'utf8'), raw)
    assert.equal(await store.storageDetails('corrupt'), null)
    assert.equal(await store.storageDetails('missing'), null)
    await assert.rejects(store.storageDetails('../chat'), /Invalid conversation id/)
    assert.deepEqual((await fs.readdir(dir)).sort(), ['chat.json', 'corrupt.json', 'metadata'])
  } finally { await store.dispose() }
})
