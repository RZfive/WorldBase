import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import {
  botWorkspaceFolderName,
  botWorkspaceRoot,
  ensureBotWorkspace,
  importBotWorkspaceFiles,
  listBotWorkspace
} from '../src/main/long-term-goals/bot-workspace-fs.ts'

const posixOnly = { skip: process.platform === 'win32' && 'POSIX fixture' }

function tempDir (t, prefix = 'bot-workspace-test-') {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  return root
}

test('Bot workspace shows build deliverables without exposing dependency caches', async t => {
  const root = tempDir(t)
  const workspace = ensureBotWorkspace(root, 'demo')
  for (const dir of ['dist', 'build', 'node_modules']) {
    fs.mkdirSync(path.join(workspace, dir))
    fs.writeFileSync(path.join(workspace, dir, 'result.txt'), 'ok')
  }
  const info = await listBotWorkspace(root, 'demo')
  assert.deepEqual(info.entries.map(entry => entry.children[0].path).sort(), ['build/result.txt', 'dist/result.txt'])
})

test('Bot workspace paths stay inside a deterministic managed folder', t => {
  const root = tempDir(t)
  assert.equal(botWorkspaceFolderName('goal_abc-123'), 'goal_abc-123')
  assert.equal(botWorkspaceRoot(root, 'goal_abc-123'), path.join(root, 'bot-workspaces', 'goal_abc-123'))

  const unsafe = botWorkspaceFolderName('../escape')
  assert.match(unsafe, /^bot-[a-f0-9]{24}$/)
  assert.equal(botWorkspaceFolderName('../escape'), unsafe)
  assert.notEqual(botWorkspaceFolderName('../escape'), botWorkspaceFolderName('..\\escape'))
  const hashed = botWorkspaceRoot(root, '../../etc')
  assert.equal(path.dirname(hashed), path.join(root, 'bot-workspaces'))
  assert.ok(!path.relative(root, hashed).startsWith('..'))
  assert.equal(path.relative(path.join(root, 'bot-workspaces'), hashed).includes(path.sep), false)
  assert.throws(() => botWorkspaceFolderName(''), /Bot id is required/)

  // Prompt path computation must never create directories.
  assert.equal(fs.existsSync(path.join(root, 'bot-workspaces')), false)
})

test('ensureBotWorkspace creates the folder lazily and refuses redirected paths', t => {
  const root = tempDir(t)
  const created = ensureBotWorkspace(root, 'goal_one')
  assert.equal(created, path.join(root, 'bot-workspaces', 'goal_one'))
  assert.ok(fs.statSync(created).isDirectory())
  if (process.platform !== 'win32') assert.equal(fs.statSync(created).mode & 0o077, 0)
  assert.equal(ensureBotWorkspace(root, 'goal_one'), created)
})

test('ensureBotWorkspace rejects a symlinked workspace root or Bot folder', posixOnly, t => {
  const root = tempDir(t)
  const outside = tempDir(t, 'bot-workspace-outside-')
  fs.symlinkSync(outside, path.join(root, 'bot-workspaces'))
  assert.throws(() => ensureBotWorkspace(root, 'goal_one'), /resolves outside/)

  const root2 = tempDir(t)
  fs.mkdirSync(path.join(root2, 'bot-workspaces'))
  fs.symlinkSync(outside, path.join(root2, 'bot-workspaces', 'goal_one'))
  assert.throws(() => ensureBotWorkspace(root2, 'goal_one'), /resolves outside/)
})

test('listBotWorkspace lists nested files after creating the managed folder', async t => {
  const root = tempDir(t)
  const workspaceRoot = ensureBotWorkspace(root, 'goal_list')
  fs.writeFileSync(path.join(workspaceRoot, 'notes.md'), '# Notes')
  fs.mkdirSync(path.join(workspaceRoot, 'sub'))
  fs.writeFileSync(path.join(workspaceRoot, 'sub', 'data.txt'), 'hello')
  const info = await listBotWorkspace(root, 'goal_list')
  assert.equal(info.goalId, 'goal_list')
  assert.equal(info.rootPath, workspaceRoot)
  assert.equal(info.totalEntries, 3)
  assert.equal(info.truncated, false)
  const directory = info.entries.find(entry => entry.name === 'sub')
  assert.equal(directory?.type, 'directory')
  assert.equal(directory?.children?.[0]?.path, 'sub/data.txt')
  assert.equal(directory?.children?.[0]?.size, 5)
  assert.ok(info.entries.some(entry => entry.name === 'notes.md' && entry.type === 'file'))
})

test('importBotWorkspaceFiles copies without overwriting and skips files already inside', async t => {
  const root = tempDir(t)
  const sources = tempDir(t, 'bot-workspace-sources-')
  const workspaceRoot = ensureBotWorkspace(root, 'goal_import')
  fs.writeFileSync(path.join(workspaceRoot, 'notes.txt'), 'original')

  fs.mkdirSync(path.join(sources, 'a'))
  fs.mkdirSync(path.join(sources, 'b'))
  const first = path.join(sources, 'a', 'notes.txt')
  const second = path.join(sources, 'b', 'notes.txt')
  fs.writeFileSync(first, 'first copy')
  fs.writeFileSync(second, 'second copy')
  const unique = path.join(sources, 'report.txt')
  fs.writeFileSync(unique, 'report body')

  const result = await importBotWorkspaceFiles(root, 'goal_import', [first, second, unique, path.join(workspaceRoot, 'notes.txt')])
  assert.equal(result.canceled, false)
  assert.deepEqual(result.imported, ['notes (2).txt', 'notes (3).txt', 'report.txt'])
  assert.deepEqual(result.skipped, ['notes.txt'])
  assert.deepEqual(result.failed, [])
  assert.equal(fs.readFileSync(path.join(workspaceRoot, 'notes.txt'), 'utf8'), 'original')
  assert.equal(fs.readFileSync(path.join(workspaceRoot, 'notes (2).txt'), 'utf8'), 'first copy')
  assert.equal(fs.readFileSync(path.join(workspaceRoot, 'notes (3).txt'), 'utf8'), 'second copy')
  assert.equal(fs.readFileSync(path.join(workspaceRoot, 'report.txt'), 'utf8'), 'report body')
  assert.equal(result.info?.rootPath, workspaceRoot)
  assert.equal(result.info?.totalEntries, 4)
  assert.ok(result.info?.entries.some(entry => entry.name === 'report.txt'))

  const missing = path.join(sources, 'missing.txt')
  const failed = await importBotWorkspaceFiles(root, 'goal_import', [missing, sources])
  assert.deepEqual(failed.imported, [])
  assert.deepEqual(failed.skipped, [])
  assert.deepEqual(failed.failed.map(item => item.name), ['missing.txt', path.basename(sources)])
  assert.ok(failed.failed.every(item => item.error.length > 0))
})
