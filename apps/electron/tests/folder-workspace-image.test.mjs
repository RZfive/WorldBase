import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import './register-ts-hooks.mjs'
import {
  classifyWorkspaceFile,
  listFolderWorkspaceFiles,
  readFolderWorkspaceFile,
  resolveAdditionalWorkspaceRoots
} from '../src/main/folder-workspace/folder-workspace-fs.ts'

const ONE_PIXEL_PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/p9sAAAAASUVORK5CYII=',
  'base64'
)

test('listing app bundles distinguishes native executables from extensionless scripts without probing the whole tree', async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'workspace-bundle-'))
  t.after(() => fs.rm(root, { recursive: true, force: true }))
  const bundle = 'SwitchWan/app/bin/switchwan.app/Contents/MacOS'
  const dir = path.join(root, bundle)
  await fs.mkdir(dir, { recursive: true })
  const binary = path.join(dir, 'switchwan')
  const script = path.join(dir, 'launcher')
  const text = '#!/bin/sh\necho hello\n'
  await fs.writeFile(binary, Buffer.from('cffaedfe00000100', 'hex'))
  await fs.truncate(binary, 9 * 1024 * 1024)
  await fs.writeFile(script, text, { mode: 0o755 })
  await fs.writeFile(path.join(dir, 'main.ts'), 'export const ok = true')
  await fs.writeFile(path.join(root, 'README'), 'hello')
  if (process.platform !== 'win32') {
    await fs.writeFile(path.join(root, 'native'), Buffer.from('\x7fELF'), { mode: 0o755 })
  }
  const opens = t.mock.method(fs, 'open')
  const tree = await listFolderWorkspaceFiles(root)
  let entries = tree.entries
  for (const name of bundle.split('/')) entries = entries.find(entry => entry.name === name).children
  assert.equal(entries.find(entry => entry.name === 'switchwan').kind, 'binary')
  assert.notEqual(entries.find(entry => entry.name === 'launcher').kind, 'binary')
  const expected = [binary, script]
  if (process.platform !== 'win32') {
    assert.equal(tree.entries.find(entry => entry.name === 'native').kind, 'binary')
    expected.push(path.join(root, 'native'))
  }
  assert.deepEqual(opens.mock.calls.map(call => call.arguments[0]).sort(), expected.sort())
  assert.equal((await readFolderWorkspaceFile(root, bundle + '/launcher')).content, text)
  await assert.rejects(readFolderWorkspaceFile(root, bundle + '/switchwan'), /Cannot preview binary file/)
})

test('only valid absolute additional directories are forwarded for an attached primary folder', async t => {
  const primary = await fs.mkdtemp(path.join(os.tmpdir(), 'workspace-folders-'))
  t.after(() => fs.rm(primary, { force: true, recursive: true }))
  const second = path.join(primary, 'api')
  const file = path.join(primary, 'index.ts')
  await fs.mkdir(second)
  await fs.writeFile(file, '')
  const roots = [primary, second, file, path.join(primary, 'missing'), second + '/.', '.', null]
  assert.deepEqual(await resolveAdditionalWorkspaceRoots(primary, roots), [second])
  assert.deepEqual(await resolveAdditionalWorkspaceRoots(null, roots), [])
})

test('classifies browser-renderable images as image files', () => {
  for (const filePath of [
    'logo.png',
    'photo.JPG',
    'portrait.jpeg',
    'animation.gif',
    'hero.webp',
    'favicon.ico',
    'diagram.bmp',
    'cover.avif'
  ]) {
    assert.equal(classifyWorkspaceFile(filePath).kind, 'image', filePath)
  }
  assert.equal(classifyWorkspaceFile('icon.svg').kind, 'svg')
  assert.equal(classifyWorkspaceFile('archive.zip').kind, 'binary')
})

test('reads png files as a self-contained image preview', async () => {
  const rootPath = await fs.mkdtemp(path.join(os.tmpdir(), 'worldbase-workspace-image-'))
  try {
    await fs.mkdir(path.join(rootPath, 'assets'))
    await fs.writeFile(path.join(rootPath, 'assets', 'logo.PNG'), ONE_PIXEL_PNG)

    const result = await readFolderWorkspaceFile(rootPath, 'assets/logo.PNG')

    assert.equal(result.kind, 'image')
    assert.equal(result.fileName, 'logo.PNG')
    assert.equal(result.mimeType, 'image/png')
    assert.equal(result.content, '')
    assert.equal(result.lineCount, 0)
    assert.equal(result.truncated, false)
    assert.match(result.imageDataUrl, /^data:image\/png;base64,/)
    assert.equal(
      Buffer.from(result.imageDataUrl.split(',')[1], 'base64').equals(ONE_PIXEL_PNG),
      true
    )
  } finally {
    await fs.rm(rootPath, { recursive: true, force: true })
  }
})

test('reads svg source and a previewable data url together', async () => {
  const rootPath = await fs.mkdtemp(path.join(os.tmpdir(), 'worldbase-workspace-svg-'))
  const source = '<svg xmlns="http://www.w3.org/2000/svg" width="10" height="10"><rect width="10" height="10" fill="red"/></svg>'
  try {
    await fs.writeFile(path.join(rootPath, 'icon.svg'), source)

    const result = await readFolderWorkspaceFile(rootPath, 'icon.svg')

    assert.equal(result.kind, 'svg')
    assert.equal(result.language, 'xml')
    assert.equal(result.content, source)
    assert.equal(result.mimeType, 'image/svg+xml')
    assert.match(result.imageDataUrl, /^data:image\/svg\+xml;base64,/)
    assert.equal(
      Buffer.from(result.imageDataUrl.split(',')[1], 'base64').toString('utf8'),
      source
    )
  } finally {
    await fs.rm(rootPath, { recursive: true, force: true })
  }
})

test('still rejects non-image binary previews', async () => {
  const rootPath = await fs.mkdtemp(path.join(os.tmpdir(), 'worldbase-workspace-binary-'))
  try {
    await fs.writeFile(path.join(rootPath, 'archive.zip'), Buffer.from([0x50, 0x4b, 0x03, 0x04]))

    await assert.rejects(
      readFolderWorkspaceFile(rootPath, 'archive.zip'),
      /Cannot preview binary file/
    )
  } finally {
    await fs.rm(rootPath, { recursive: true, force: true })
  }
})
