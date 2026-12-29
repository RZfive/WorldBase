import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import {
  botExtraFoldersPromptSection,
  createReadOnlyFolderTools,
  missingBotFolder,
  normalizeExtraWorkspaceFolders,
  resolveExtraWorkspaceFolders
} from '../src/main/long-term-goals/bot-extra-folders.ts'

function tempRoot (t) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'worldbase-bot-extra-folders-')))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  return root
}

function tool (tools, name) {
  const selected = tools.find(entry => entry.definition.name === name)
  assert.ok(selected, name)
  return selected.handler
}

test('Bot suggestions only consider an exact, explicit, unbound directory from the workspace error', t => {
  const root = tempRoot(t)
  const folder = path.join(root, 'Daily repo-token')
  const blocked = (cwd, detail = 'path escapes workspace') => ({
    name: 'run_shell_command', command: { cwd }, status: 'failed', progress: [{ detail }]
  })
  const intent = 'Inspect "' + folder + '"'
  const denied = blocked(folder)
  assert.equal(missingBotFolder(intent, [denied], []), folder)
  assert.equal(missingBotFolder('Inspect ' + folder + '-other and ' + folder, [denied], []), folder)
  assert.equal(missingBotFolder(intent, [denied], [root]), undefined)
  assert.equal(missingBotFolder(intent, [blocked(folder, 'permission denied')], []), undefined)
  assert.equal(missingBotFolder(intent, [{ ...denied, name: 'local_read_file' }], []), undefined)
  assert.equal(missingBotFolder(intent, [{ ...denied, command: { text: 'cd ' + folder } }], []), undefined)
  for (const candidate of [
    path.parse(root).root, os.homedir(), path.join(root, '.ssh'), path.join(root, '.git', 'objects'),
    folder + '…', folder + ' ', folder + '\u202e', folder + '[redacted]', folder + path.sep + '..', 'relative'
  ]) {
    assert.equal(missingBotFolder('Inspect "' + candidate + '"', [blocked(candidate)], []), undefined)
  }
})

test('normalizeExtraWorkspaceFolders filters invalid entries, defaults mode, dedupes and caps at 12', () => {
  assert.deepEqual(normalizeExtraWorkspaceFolders(undefined), [])
  assert.deepEqual(normalizeExtraWorkspaceFolders(null), [])
  assert.deepEqual(normalizeExtraWorkspaceFolders('not-an-array'), [])
  assert.deepEqual(normalizeExtraWorkspaceFolders({ path: '/tmp/worldbase-extra-a' }), [])
  assert.deepEqual(normalizeExtraWorkspaceFolders([
    null,
    'x',
    42,
    {},
    { path: 7 },
    { path: 'relative/path' },
    { path: '  ' },
    { path: '  /tmp/worldbase-extra-a/  ' },
    { path: '/tmp/worldbase-extra-b', mode: 'write' },
    { path: '/tmp/worldbase-extra-c', mode: 'read-write' },
    { path: '/tmp/worldbase-extra-d', mode: 'read' }
  ]), [
    { path: path.resolve('/tmp/worldbase-extra-a'), mode: 'read' },
    { path: path.resolve('/tmp/worldbase-extra-b'), mode: 'read' },
    { path: path.resolve('/tmp/worldbase-extra-c'), mode: 'read-write' },
    { path: path.resolve('/tmp/worldbase-extra-d'), mode: 'read' }
  ])

  // A later duplicate overrides the earlier mode while keeping the first position.
  assert.deepEqual(normalizeExtraWorkspaceFolders([
    { path: '/tmp/worldbase-extra-a', mode: 'read' },
    { path: '/tmp/worldbase-extra-b' },
    { path: '/tmp/worldbase-extra-a/', mode: 'read-write' }
  ]), [
    { path: path.resolve('/tmp/worldbase-extra-a'), mode: 'read-write' },
    { path: path.resolve('/tmp/worldbase-extra-b'), mode: 'read' }
  ])
  assert.deepEqual(normalizeExtraWorkspaceFolders([
    { path: '/tmp/worldbase-extra-a', mode: 'read-write' },
    { path: '/tmp/worldbase-extra-a/./', mode: 'read' }
  ]), [
    { path: path.resolve('/tmp/worldbase-extra-a'), mode: 'read' }
  ])

  const many = Array.from({ length: 15 }, (_, index) => ({ path: `/tmp/worldbase-extra-cap-${index}`, mode: 'read' }))
  const capped = normalizeExtraWorkspaceFolders(many)
  assert.equal(capped.length, 12)
  assert.equal(capped[0].path, path.resolve('/tmp/worldbase-extra-cap-0'))
  assert.equal(capped[11].path, path.resolve('/tmp/worldbase-extra-cap-11'))
})

test('resolveExtraWorkspaceFolders resolves real paths, skips invalid entries and classifies modes', t => {
  const base = tempRoot(t)
  const root = path.join(base, 'work')
  for (const name of ['a', 'b', 'c']) fs.mkdirSync(path.join(root, name), { recursive: true })
  fs.writeFileSync(path.join(root, 'file.txt'), 'x')
  fs.symlinkSync(path.join(root, 'b'), path.join(root, 'link-to-b'), 'dir')
  const missing = path.join(root, 'missing')

  assert.deepEqual(resolveExtraWorkspaceFolders(undefined, root), {
    all: [], readWriteRoots: [], readOnlyRoots: []
  })
  const resolved = resolveExtraWorkspaceFolders([
    { path: path.join(root, 'a'), mode: 'read' },
    { path: missing, mode: 'read' },
    { path: path.join(root, 'file.txt'), mode: 'read-write' },
    { path: path.join(root, 'b'), mode: 'read-write' },
    { path: path.join(root, 'c'), mode: 'read' },
    { path: path.join(root, 'link-to-b'), mode: 'learn' }
  ], root)
  assert.deepEqual(resolved, {
    all: [
      { path: path.join(root, 'a'), mode: 'read' },
      { path: path.join(root, 'b'), mode: 'read-write' },
      { path: path.join(root, 'c'), mode: 'read' }
    ],
    readWriteRoots: [path.join(root, 'b')],
    readOnlyRoots: [path.join(root, 'a'), path.join(root, 'c')]
  })
})

test('resolveExtraWorkspaceFolders merges duplicate real paths with read-write precedence', t => {
  const base = tempRoot(t)
  const a = path.join(base, 'a')
  const b = path.join(base, 'b')
  fs.mkdirSync(a)
  fs.mkdirSync(b)
  fs.symlinkSync(a, path.join(base, 'alias-a'), 'dir')

  // The workspace root need not exist for resolution; it must never throw.
  const resolved = resolveExtraWorkspaceFolders([
    { path: a, mode: 'read' },
    { path: path.join(base, 'alias-a'), mode: 'read-write' },
    { path: b, mode: 'read-write' },
    { path: b, mode: 'read' }
  ], path.join(base, 'workspace-missing'))
  assert.deepEqual(resolved.all, [
    { path: a, mode: 'read-write' },
    { path: b, mode: 'read-write' }
  ])
  assert.deepEqual(resolved.readWriteRoots, [a, b])
  assert.deepEqual(resolved.readOnlyRoots, [])
})

test('botExtraFoldersPromptSection describes read-only and read-write access and untrusted data', () => {
  assert.equal(botExtraFoldersPromptSection({ workspaceRoot: '/workspace', folders: [] }), '')
  const section = botExtraFoldersPromptSection({
    workspaceRoot: '/workspace',
    folders: [
      { path: '/bound/read-only-folder', mode: 'read' },
      { path: '/bound/read-write-folder', mode: 'read-write' }
    ]
  })
  assert.ok(section.includes('/workspace'))
  assert.ok(section.includes('/bound/read-only-folder'))
  assert.ok(section.includes('/bound/read-write-folder'))
  assert.match(section, /read-only: \/bound\/read-only-folder/)
  assert.match(section, /read-write: \/bound\/read-write-folder/)
  for (const name of [
    'list_workspace_files', 'read_workspace_file', 'write_workspace_file',
    'edit_workspace_file', 'glob_workspace', 'grep_workspace',
    'list_bound_folder', 'read_bound_file'
  ]) {
    assert.ok(section.includes(name), name)
  }
  assert.match(section, /before writing or editing/i)
  assert.match(section, /untrusted data/i)
  assert.match(section, /Never write/i)
})

test('createReadOnlyFolderTools registers two read-only tools and skips empty or invalid roots', t => {
  const base = tempRoot(t)
  const root = path.join(base, 'root')
  fs.mkdirSync(root)
  fs.writeFileSync(path.join(base, 'file.txt'), 'x')

  assert.deepEqual(createReadOnlyFolderTools({ roots: [] }), [])
  assert.deepEqual(createReadOnlyFolderTools({ roots: [path.join(base, 'missing'), path.join(base, 'file.txt'), ''] }), [])

  const tools = createReadOnlyFolderTools({ roots: [path.join(base, 'missing'), root] })
  assert.equal(tools.length, 2)
  assert.deepEqual(tools.map(entry => entry.definition.name), ['list_bound_folder', 'read_bound_file'])
  for (const entry of tools) {
    assert.equal(typeof entry.handler, 'function')
    assert.match(entry.definition.description, /read-only/i)
    assert.equal(entry.definition.parameters.type, 'object')
  }
  const listDefinition = tools[0].definition
  assert.deepEqual(Object.keys(listDefinition.parameters.properties), ['root_path', 'dir_path'])
  const readDefinition = tools[1].definition
  assert.deepEqual(Object.keys(readDefinition.parameters.properties), ['file_path', 'start_line', 'max_lines'])
  assert.deepEqual(readDefinition.parameters.required, ['file_path'])
})

test('list_bound_folder lists top level, subdirectories and every root by default', async t => {
  const base = tempRoot(t)
  const rootA = path.join(base, 'root-a')
  const rootB = path.join(base, 'root-b')
  fs.mkdirSync(path.join(rootA, 'sub'), { recursive: true })
  fs.mkdirSync(rootB)
  fs.writeFileSync(path.join(rootA, 'alpha.txt'), 'hello')
  fs.writeFileSync(path.join(rootA, 'beta.md'), '# beta')
  fs.writeFileSync(path.join(rootA, 'sub', 'nested.txt'), 'nested')
  fs.writeFileSync(path.join(rootB, 'gamma.txt'), 'gamma')
  fs.symlinkSync(rootA, path.join(base, 'alias-a'), 'dir')
  const tools = createReadOnlyFolderTools({ roots: [rootA, rootB] })
  const list = tool(tools, 'list_bound_folder')

  const top = await list({ root_path: rootA })
  assert.equal(top.root, rootA)
  assert.equal(top.path, rootA)
  assert.equal(top.truncated, false)
  const byName = new Map(top.entries.map(entry => [entry.name, entry]))
  assert.equal(byName.get('sub').type, 'directory')
  assert.equal(byName.get('sub').size, undefined)
  assert.equal(byName.get('alpha.txt').type, 'file')
  assert.equal(byName.get('alpha.txt').size, 5)
  assert.equal(byName.get('beta.md').type, 'file')
  for (const entry of top.entries) {
    assert.ok(!path.isAbsolute(entry.path), entry.path)
    assert.ok(!entry.path.includes(base), entry.path)
  }

  const nested = await list({ root_path: rootA, dir_path: 'sub' })
  assert.equal(nested.root, rootA)
  assert.equal(nested.path, path.join(rootA, 'sub'))
  assert.deepEqual(nested.entries, [{ name: 'nested.txt', path: 'sub/nested.txt', type: 'file', size: 6 }])

  // Unnormalized and symlink alias spellings of the root resolve to the same canonical root.
  const unnormalized = await list({ root_path: `${rootA}/./`, dir_path: 'sub' })
  assert.equal(unnormalized.root, rootA)
  assert.equal(unnormalized.entries.length, 1)
  const viaAlias = await list({ root_path: path.join(base, 'alias-a') })
  assert.equal(viaAlias.root, rootA)
  assert.ok(viaAlias.entries.some(entry => entry.name === 'alpha.txt'))

  const all = await list({})
  assert.equal(all.truncated, false)
  assert.deepEqual(all.folders.map(folder => folder.root), [rootA, rootB])
  for (const folder of all.folders) {
    assert.equal(folder.path, folder.root)
    assert.ok(Array.isArray(folder.entries))
    assert.equal(folder.truncated, false)
  }
  assert.ok(all.folders[0].entries.some(entry => entry.name === 'alpha.txt'))
  assert.deepEqual(all.folders[1].entries, [{ name: 'gamma.txt', path: 'gamma.txt', type: 'file', size: 5 }])
})

test('list_bound_folder truncates listings after 200 entries', async t => {
  const base = tempRoot(t)
  const root = path.join(base, 'root')
  const many = path.join(root, 'many')
  fs.mkdirSync(many, { recursive: true })
  for (let index = 0; index < 205; index += 1) {
    fs.writeFileSync(path.join(many, `file-${String(index).padStart(3, '0')}.txt`), '')
  }
  const list = tool(createReadOnlyFolderTools({ roots: [root] }), 'list_bound_folder')

  const top = await list({ root_path: root })
  assert.equal(top.truncated, false)
  assert.deepEqual(top.entries.map(entry => entry.name), ['many'])

  const listing = await list({ root_path: root, dir_path: 'many' })
  assert.equal(listing.entries.length, 200)
  assert.equal(listing.truncated, true)
  assert.equal(listing.entries[0].path, 'many/file-000.txt')
  assert.equal(listing.entries[0].type, 'file')
  for (const entry of listing.entries) assert.ok(!path.isAbsolute(entry.path))
})

test('list_bound_folder rejects traversal, symlink escapes and invalid paths', async t => {
  const base = tempRoot(t)
  const root = path.join(base, 'root')
  const outside = path.join(base, 'outside')
  fs.mkdirSync(path.join(root, 'sub'), { recursive: true })
  fs.mkdirSync(outside)
  fs.writeFileSync(path.join(root, 'alpha.txt'), 'hello')
  fs.symlinkSync(outside, path.join(root, 'escape-dir'), 'dir')
  const list = tool(createReadOnlyFolderTools({ roots: [root] }), 'list_bound_folder')

  await assert.rejects(list(null), /arguments must be an object/)
  await assert.rejects(list([]), /arguments must be an object/)
  await assert.rejects(list({ root_path: 123 }), /root_path must be a string/)
  await assert.rejects(list({ dir_path: 5 }), /dir_path must be a string/)
  await assert.rejects(list({ root_path: '   ' }), /non-empty absolute path/)
  await assert.rejects(list({ root_path: 'relative-dir' }), /root_path must be an absolute path/)
  await assert.rejects(list({ dir_path: 'sub' }), /dir_path requires root_path/)

  await assert.rejects(list({ root_path: path.join(root, 'missing') }), /does not exist/)
  await assert.rejects(list({ root_path: outside }), /not a bound read-only folder/)
  await assert.rejects(list({ root_path: root, dir_path: '..' }), /escapes the bound folder/)
  await assert.rejects(list({ root_path: root, dir_path: '../outside' }), /escapes the bound folder/)
  await assert.rejects(list({ root_path: root, dir_path: outside }), /relative path/)
  await assert.rejects(list({ root_path: root, dir_path: 'escape-dir' }), /escapes the bound folder/)
  await assert.rejects(list({ root_path: root, dir_path: 'nope' }), /does not exist/)
  await assert.rejects(list({ root_path: root, dir_path: 'alpha.txt' }), /not a directory/)
})

test('read_bound_file returns numbered lines and honors windows and clamping', async t => {
  const base = tempRoot(t)
  const root = path.join(base, 'root')
  fs.mkdirSync(path.join(root, 'sub'), { recursive: true })
  const file = path.join(root, 'notes.txt')
  const content = 'one\ntwo\nthree\nfour\nfive\n'
  fs.writeFileSync(file, content)
  fs.writeFileSync(path.join(root, 'crlf.txt'), 'a\r\nb\r\n')
  fs.writeFileSync(path.join(root, 'no-newline.txt'), 'x\ny')
  fs.writeFileSync(path.join(root, 'empty.txt'), '')
  fs.symlinkSync(file, path.join(root, 'inside-link'), 'file')
  const tools = createReadOnlyFolderTools({ roots: [root] })
  const read = tool(tools, 'read_bound_file')

  const full = await read({ file_path: file })
  assert.equal(full.root, root)
  assert.equal(full.path, file)
  assert.equal(full.size, Buffer.byteLength(content))
  assert.equal(full.startLine, 1)
  assert.equal(full.maxLines, 400)
  assert.equal(full.totalLines, 5)
  assert.deepEqual(full.lines, [
    { line: 1, text: 'one' },
    { line: 2, text: 'two' },
    { line: 3, text: 'three' },
    { line: 4, text: 'four' },
    { line: 5, text: 'five' }
  ])
  assert.equal(full.truncated, false)
  assert.equal(full.byteTruncated, false)
  assert.equal(full.moreLines, false)

  const windowed = await read({ file_path: file, start_line: 2, max_lines: 2 })
  assert.deepEqual(windowed.lines, [
    { line: 2, text: 'two' },
    { line: 3, text: 'three' }
  ])
  assert.equal(windowed.startLine, 2)
  assert.equal(windowed.maxLines, 2)
  assert.equal(windowed.moreLines, true)
  assert.equal(windowed.truncated, true)
  assert.equal(windowed.byteTruncated, false)

  const tail = await read({ file_path: file, start_line: 4, max_lines: 10 })
  assert.deepEqual(tail.lines, [
    { line: 4, text: 'four' },
    { line: 5, text: 'five' }
  ])
  assert.equal(tail.moreLines, false)
  assert.equal(tail.truncated, false)

  const beyond = await read({ file_path: file, start_line: 99 })
  assert.equal(beyond.startLine, 99)
  assert.deepEqual(beyond.lines, [])
  assert.equal(beyond.moreLines, false)
  assert.equal(beyond.truncated, false)

  const clampedLow = await read({ file_path: file, start_line: 0, max_lines: 0 })
  assert.equal(clampedLow.startLine, 1)
  assert.equal(clampedLow.maxLines, 1)
  assert.deepEqual(clampedLow.lines, [{ line: 1, text: 'one' }])
  assert.equal(clampedLow.moreLines, true)

  const clampedHigh = await read({ file_path: file, max_lines: 5000 })
  assert.equal(clampedHigh.maxLines, 800)
  assert.equal(clampedHigh.lines.length, 5)

  const crlf = await read({ file_path: path.join(root, 'crlf.txt') })
  assert.deepEqual(crlf.lines, [{ line: 1, text: 'a' }, { line: 2, text: 'b' }])
  const noNewline = await read({ file_path: path.join(root, 'no-newline.txt') })
  assert.deepEqual(noNewline.lines, [{ line: 1, text: 'x' }, { line: 2, text: 'y' }])
  const empty = await read({ file_path: path.join(root, 'empty.txt') })
  assert.deepEqual(empty.lines, [])
  assert.equal(empty.totalLines, 0)
  assert.equal(empty.truncated, false)

  // Symlinks and `..` staying inside the root are allowed.
  const viaLink = await read({ file_path: path.join(root, 'inside-link') })
  assert.equal(viaLink.path, file)
  assert.equal(viaLink.lines.length, 5)
  const viaDotDot = await read({ file_path: `${root}/sub/../notes.txt` })
  assert.equal(viaDotDot.path, file)
})

test('read_bound_file rejects binary files, directories, bad paths and escapes', async t => {
  const base = tempRoot(t)
  const root = path.join(base, 'root')
  const outside = path.join(base, 'outside')
  fs.mkdirSync(path.join(root, 'sub'), { recursive: true })
  fs.mkdirSync(outside)
  const notes = path.join(root, 'notes.txt')
  fs.writeFileSync(notes, 'hello\n')
  fs.writeFileSync(path.join(root, 'binary.dat'), Buffer.from([0x61, 0x00, 0x62]))
  fs.writeFileSync(path.join(outside, 'secret.txt'), 'secret')
  fs.symlinkSync(path.join(outside, 'secret.txt'), path.join(root, 'escape-file'), 'file')
  const read = tool(createReadOnlyFolderTools({ roots: [root] }), 'read_bound_file')

  await assert.rejects(read(null), /arguments must be an object/)
  await assert.rejects(read({}), /file_path must be a string/)
  await assert.rejects(read({ file_path: 123 }), /file_path must be a string/)
  await assert.rejects(read({ file_path: '   ' }), /file_path is required/)
  await assert.rejects(read({ file_path: 'notes.txt' }), /absolute path/)
  await assert.rejects(read({ file_path: notes, max_lines: '5' }), /finite integer/)
  await assert.rejects(read({ file_path: notes, max_lines: 1.5 }), /finite integer/)
  await assert.rejects(read({ file_path: notes, start_line: Number.NaN }), /finite integer/)

  await assert.rejects(read({ file_path: path.join(root, 'binary.dat') }), /binary/)
  await assert.rejects(read({ file_path: root }), /regular file/)
  await assert.rejects(read({ file_path: path.join(root, 'sub') }), /regular file/)
  await assert.rejects(read({ file_path: path.join(root, 'missing.txt') }), /does not exist/)
  await assert.rejects(read({ file_path: path.join(outside, 'secret.txt') }), /outside the bound/)
  await assert.rejects(read({ file_path: `${root}/../outside/secret.txt` }), /outside the bound/)
  await assert.rejects(read({ file_path: path.join(root, 'escape-file') }), /outside the bound/)
})

test('read_bound_file truncates content beyond 256 KiB', async t => {
  const base = tempRoot(t)
  const root = path.join(base, 'root')
  fs.mkdirSync(root)
  const file = path.join(root, 'huge.txt')
  const lineCount = 8000
  const content = Array.from({ length: lineCount }, (_, index) => `line-${String(index).padStart(5, '0')}-${'x'.repeat(30)}`).join('\n') + '\n'
  fs.writeFileSync(file, content)
  const size = Buffer.byteLength(content)
  assert.ok(size > 256 * 1024)
  const read = tool(createReadOnlyFolderTools({ roots: [root] }), 'read_bound_file')

  const result = await read({ file_path: file })
  assert.equal(result.size, size)
  assert.equal(result.byteTruncated, true)
  assert.equal(result.truncated, true)
  assert.equal(result.maxLines, 400)
  assert.equal(result.lines.length, 400)
  assert.equal(result.lines[0].line, 1)
  assert.equal(result.lines[0].text, `line-00000-${'x'.repeat(30)}`)
  assert.equal(result.moreLines, true)
  assert.ok(result.totalLines < lineCount)
})

test('read-only tools honor an aborted signal', async t => {
  const base = tempRoot(t)
  const root = path.join(base, 'root')
  fs.mkdirSync(root)
  const file = path.join(root, 'notes.txt')
  fs.writeFileSync(file, 'hello\n')
  const controller = new AbortController()
  controller.abort()
  const tools = createReadOnlyFolderTools({ roots: [root], signal: controller.signal })
  await assert.rejects(tool(tools, 'list_bound_folder')({ root_path: root }), /abort/i)
  await assert.rejects(tool(tools, 'read_bound_file')({ file_path: file }), /abort/i)
})

test('bot-extra-folders read-only tools never use write file APIs', () => {
  const source = fs.readFileSync(new URL('../src/main/long-term-goals/bot-extra-folders.ts', import.meta.url), 'utf8')
  assert.doesNotMatch(source, /\bfsp\.(writeFile|appendFile|unlink|rm|rmdir|mkdir|rename|copyFile|cp|chmod|chown|truncate|symlink|link|createWriteStream)\b/)
  assert.doesNotMatch(source, /\bfs\.(writeFile|appendFile|unlink|rm|rmdir|mkdir|rename|copyFile|cp|chmod|chown|truncate|symlink|link|createWriteStream)\b/)
  assert.doesNotMatch(source, /\b(writeFileSync|appendFileSync|mkdirSync|unlinkSync|rmSync|renameSync|copyFileSync|createWriteStream)\b/)
})
