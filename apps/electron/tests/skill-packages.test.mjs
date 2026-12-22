import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import JSZip from 'jszip'
import { remoteSkillInfo, SkillStore } from '../src/main/settings/skill-store.ts'
import { MAX_PREVIEW_BYTES, persistentSkillOptions, pinnedMcpSkillIds, skillLabel, skillSelectionId } from '../src/shared/skill-types.ts'

function fixture (t) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'worldbase-skill-packages-'))
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }))
  const data = path.join(tmp, 'data')
  const store = new SkillStore(data)
  function write (name, content) {
    const file = path.join(tmp, name)
    fs.mkdirSync(path.dirname(file), { recursive: true })
    fs.writeFileSync(file, content)
    return file
  }
  return { tmp, data, store, write, library: path.join(data, 'skills') }
}

const binary = Buffer.from([0, 255, 1, 128, 0, 42])

test('preview reads bounded UTF-8 files only within the installed skill', async t => {
  const { tmp, store, write } = fixture(t)
  write('pkg/SKILL.md', '# Guide')
  write('pkg/references/guide.md', '中文示例')
  write('pkg/large.txt', Buffer.alloc(MAX_PREVIEW_BYTES + 1, 97))
  write('pkg/invalid.txt', Buffer.from([0xff]))
  write('pkg/null.txt', 'a\0b')
  const { id } = await store.importFromFile(path.join(tmp, 'pkg'))
  assert.equal(await store.readFile(id, 'references/guide.md'), '中文示例')
  for (const file of ['../outside', 'references/../SKILL.md', 'large.txt', 'invalid.txt', 'null.txt']) {
    await assert.rejects(store.readFile(id, file))
  }
  if (process.platform !== 'win32') {
    const reference = path.join(store.getSkillFilesDir(id), 'references/guide.md')
    fs.unlinkSync(reference)
    fs.symlinkSync(write('outside', 'private'), reference)
    await assert.rejects(store.readFile(id, 'references/guide.md'))
  }
})

test('MCP options preserve provenance, hide disconnected entries and pin only static selections', () => {
  const uri = 'skill://team/review/SKILL.md'
  const revision = 'sha256:' + 'a'.repeat(64)
  const skill = { id: 'mcp-skill:61:' + uri, name: 'review', uri, dynamic: false, revision, files: [{ relativePath: 'SKILL.md', size: 100 }] }
  const dynamic = { ...skill, id: 'mcp-skill:61:skill://live/review/SKILL.md', uri: 'skill://live/review/SKILL.md', dynamic: true, revision: '', files: [] }
  const server = { id: 'a', name: 'Docs', enabled: true, status: 'connected', skills: [skill, dynamic] }
  const available = remoteSkillInfo({ servers: [server, { ...server, enabled: false }, { ...server, status: 'error' }] })
  assert.equal(available.length, 2)
  assert.ok(available.every(item => item.readOnly && item.files[0].relativePath === 'SKILL.md'))
  assert.equal(skillLabel(available[0]), 'team/review · MCP · Docs')
  assert.equal(skillSelectionId(available[1]), dynamic.id)
  const local = { id: 'local', name: 'review' }
  const pinned = skill.id + '#' + revision
  assert.deepEqual(persistentSkillOptions([local, ...available]).map(item => item.id), ['local', pinned])
  assert.deepEqual(pinnedMcpSkillIds(['local', pinned, skill.id, dynamic.id, dynamic.id + '#sha256:bad']), [pinned])
  assert.equal(available[0].id, skill.id)
})

test('a directory uses SKILL.md, preserves its entire resource tree and activates only its instructions', async t => {
  const { tmp, data, store, write } = fixture(t)
  const content = [
    '\uFEFF---', 'name: reports', 'description: >-', '  Compile weekly', '  reports.',
    'allowed-tools: Read Bash(git status:*) Write', '---', '# Workflow', 'Read references/中文/guide.md.'
  ].join('\r\n')
  write('repo/README.md', '# Repository')
  write('repo/skills/pkg/README.md', '# Wrong entry')
  write('repo/skills/pkg/SKILL.md', content)
  write('repo/skills/pkg/examples/demo/SKILL.md', '# Nested example')
  write('repo/skills/pkg/references/中文/guide.md', 'Reference body')
  write('repo/skills/pkg/assets/icons/logo.png', binary)
  write('repo/skills/pkg/agents/openai.yaml', 'interface: {}')
  const script = write('repo/skills/pkg/scripts/lib/start.sh', '#!/bin/sh\n')
  fs.chmodSync(script, 0o755)
  const installed = await store.importFromFile(path.join(tmp, 'repo'))
  const reloaded = new SkillStore(data)
  assert.deepEqual(reloaded.list(), [installed])
  assert.equal(installed.name, 'reports')
  assert.equal(installed.description, 'Compile weekly reports.')
  assert.deepEqual(installed.tools, ['Read', 'Bash(git status:*)', 'Write'])
  assert.deepEqual(installed.scripts, [{ relativePath: 'scripts/lib/start.sh', language: 'shell' }])
  assert.equal(installed.entryFile, 'SKILL.md')
  assert.deepEqual(installed.files.map(file => file.relativePath).sort(), [
    'README.md', 'SKILL.md', 'agents/openai.yaml', 'assets/icons/logo.png',
    'examples/demo/SKILL.md', 'references/中文/guide.md', 'scripts/lib/start.sh'
  ])
  const root = reloaded.getSkillFilesDir(installed.id)
  assert.equal(fs.readFileSync(reloaded.getEntryPath(installed.id), 'utf8'), content)
  assert.deepEqual(fs.readFileSync(path.join(root, 'assets/icons/logo.png')), binary)
  if (process.platform !== 'win32') assert.ok(fs.statSync(path.join(root, 'scripts/lib/start.sh')).mode & 0o100)
  const prompt = reloaded.getPromptContent(installed.id)
  assert.ok(prompt.includes(root))
  assert.ok(prompt.includes('Read references/中文/guide.md.'))
  assert.doesNotMatch(prompt, /allowed-tools|Reference body|Wrong entry|Nested example/)
  assert.ok(reloaded.delete(installed.id))
  assert.equal(fs.existsSync(root), false)
  assert.ok(fs.existsSync(script))
})

test('batch import isolates sibling packages and rolls back only the broken package', async t => {
  const { tmp, library, store, write } = fixture(t)
  write('repo/.agents/skills/a/SKILL.md', '# First')
  write('repo/.agents/skills/b/SKILL.md', '# Second')
  write('repo/.agents/skills/b/assets/second.txt', 'Private to B')
  write('repo/.agents/skills/bad/SKILL.md', '---\nname: [bad\n---\nBody')
  const repo = path.join(tmp, 'repo')
  await assert.rejects(store.importFromFile(repo))
  const { imported, errors } = await store.importPaths([repo])
  assert.deepEqual(imported.map(skill => skill.name).sort(), ['First', 'Second'])
  assert.equal(errors.length, 1)
  assert.match(errors[0].source, /bad/)
  assert.match(errors[0].message, /YAML/i)
  assert.deepEqual(fs.readdirSync(library).sort(), imported.map(skill => skill.id).sort())
  const first = store.list().find(skill => skill.name === 'First')
  assert.deepEqual(first.files.map(file => file.relativePath), ['SKILL.md'])
})

test('ZIP and .skill archives remove wrappers, skip metadata and symlinks, and retain executable bits', async t => {
  const { store, write } = fixture(t)
  const zip = new JSZip()
  zip.file('README.md', '# Wrapper')
  zip.file('__MACOSX/noise/SKILL.md', '# Junk')
  const pkg = zip.folder('export/main/skill')
  pkg.file('SKILL.md', '---\nname: zipped\nallowed-tools: [Read, Write]\n---\nDo it.')
  pkg.file('assets/dir/file.bin', binary)
  pkg.file('scripts/run.py', 'pass', { unixPermissions: 0o100755 })
  pkg.file('link', '/outside', { unixPermissions: 0o120777 })
  const archive = await zip.generateAsync({ type: 'nodebuffer', platform: 'UNIX', compression: 'DEFLATE' })
  for (const ext of ['zip', 'skill']) {
    const skill = await store.importFromFile(write('archive.' + ext, archive))
    const root = store.getSkillFilesDir(skill.id)
    assert.equal(skill.name, 'zipped')
    assert.deepEqual(skill.tools, ['Read', 'Write'])
    assert.deepEqual(skill.files.map(file => file.relativePath).sort(), ['SKILL.md', 'assets/dir/file.bin', 'scripts/run.py'])
    assert.deepEqual(fs.readFileSync(path.join(root, 'assets/dir/file.bin')), binary)
    if (process.platform !== 'win32') assert.ok(fs.statSync(path.join(root, 'scripts/run.py')).mode & 0o100)
  }
})

test('old Electron packages recover a nested SKILL.md instead of their cached README', t => {
  const { store, write } = fixture(t)
  const entry = write('data/skills/skill_old/files/wrapper/pkg/SKILL.md', '# Recovered\nRun the task.')
  write('data/skills/skill_old/meta.json', JSON.stringify({
    id: 'skill_old', name: 'Wrong', content: '# Wrong',
    files: [{ relativePath: 'README.md' }, { relativePath: 'wrapper/pkg/SKILL.md' }],
    scripts: [], tools: [], createdAt: '', updatedAt: ''
  }))
  assert.equal(store.get('skill_old').name, 'Recovered')
  assert.equal(store.getEntryPath('skill_old'), entry)
  assert.ok(store.getPromptContent('skill_old').includes(path.dirname(entry)))
  assert.doesNotMatch(store.getPromptContent('skill_old'), /Wrong/)
})

test('Rust installs use the YAML registration with its companion files, preserving manually placed directories', t => {
  const { store, write } = fixture(t)
  const id = 'native_a1b2c3d4'
  const source = write('data/skills/' + id + '.yaml', 'name: Native\nallowedTools: [Read]\ninstructions: |\n  Use the template.\n')
  const entry = write('data/skills/' + id + '.files/pkg/SKILL.md', '# Original')
  write('data/skills/' + id + '.files/pkg/scripts/run.py', 'pass')
  const manual = write('data/skills/manual/SKILL.md', '# Manual')
  assert.deepEqual(store.list().map(skill => skill.id).sort(), ['manual', id])
  assert.equal(store.get(id).name, 'Native')
  assert.equal(store.get(id).scripts[0].language, 'python')
  assert.equal(store.getEntryPath(id), entry)
  const prompt = store.getPromptContent(id)
  assert.ok(prompt.includes(path.dirname(entry)))
  assert.match(prompt, /Use the template\./)
  assert.doesNotMatch(prompt, /instructions:|Original/)
  assert.ok(store.delete(id))
  assert.equal(fs.existsSync(source), false)
  assert.equal(fs.existsSync(entry), false)
  assert.equal(store.get('manual').readOnly, true)
  assert.equal(store.delete('manual'), false)
  assert.ok(fs.existsSync(manual))
})

test('single documents, inline content, legacy JSON and README-only packages still work', async t => {
  const { tmp, store, write } = fixture(t)
  const file = await store.importFromFile(write('notes.txt', 'Plain instructions'))
  assert.equal(file.name, 'notes')
  const yaml = await store.importFromFile(write('report.yml', 'name: Report\ninstructions: Summarize.'))
  assert.match(store.getPromptContent(yaml.id), /Summarize\./)
  assert.doesNotMatch(store.getPromptContent(yaml.id), /instructions:/)
  const inline = store.importFromContent('Custom', '---\nname: suggested\n---\nDo this.', 'Details')
  assert.equal(store.get(inline.id).name, 'Custom')
  assert.equal(store.get(inline.id).description, 'Details')
  write('fallback/README.md', '# Fallback')
  assert.equal((await store.importFromFile(path.join(tmp, 'fallback'))).name, 'Fallback')
  write('data/skills/legacy.json', JSON.stringify({ name: 'Legacy', content: 'Legacy instructions' }))
  assert.equal(store.getPromptContent('legacy'), 'Legacy instructions')
  assert.ok(store.delete('legacy'))
})

test('unsafe or ambiguous archives, missing entries and oversized packages leave no partial install', async t => {
  const { tmp, store, library, write } = fixture(t)
  const archive = new JSZip()
  archive.file('SKILL.md', '# Valid')
  archive.file('../outside.txt', 'must not escape')
  const unsafe = write('unsafe.zip', await archive.generateAsync({ type: 'nodebuffer' }))
  const ambiguous = new JSZip().file('SKILL.md', '# A').file('skill.md', '# B')
  const duplicate = write('duplicate.zip', await ambiguous.generateAsync({ type: 'nodebuffer' }))
  const crowded = new JSZip().file('SKILL.md', '# Full')
  for (let i = 0; i < 500; i++) crowded.file('assets/' + i, 'a')
  const tooMany = write('crowded.zip', await crowded.generateAsync({ type: 'nodebuffer' }))
  write('bad/scripts/run.py', 'pass')
  write('large/SKILL.md', '# Large')
  fs.truncateSync(write('large/assets/oversized.bin', ''), 21 * 1024 * 1024)
  const inputs = [
    unsafe, duplicate, tooMany, write('invalid.skill', 'not a zip'), write('empty.md', '---\nname: Empty\n---\n'),
    path.join(tmp, 'bad'), path.join(tmp, 'large')
  ]
  const { imported, errors } = await store.importPaths(inputs)
  assert.equal(errors.length, inputs.length)
  assert.deepEqual(imported, [])
  assert.deepEqual(fs.readdirSync(library), [])
})

test('imports ignore local symlinks and secrets, and ids cannot escape the library', async t => {
  const { tmp, store, write } = fixture(t)
  const outside = write('data/keep.json', JSON.stringify({ name: 'Outside', content: 'Do not read' }))
  write('source/SKILL.md', '# Safe')
  write('source/.env.local', 'secret')
  write('source/.git/config', 'sensitive')
  if (process.platform !== 'win32') fs.symlinkSync(outside, path.join(tmp, 'source/linked.json'))
  const skill = await store.importFromFile(path.join(tmp, 'source'))
  assert.deepEqual(skill.files.map(file => file.relativePath), ['SKILL.md'])
  for (const id of ['..', '../keep', '..\\keep', 'other/../' + skill.id]) {
    assert.equal(store.get(id), null)
    assert.equal(store.delete(id), false)
  }
  assert.ok(fs.existsSync(outside))
  assert.ok(store.get(skill.id))
})

test('a partial or corrupt installation cannot break the list or stop an existing chat', t => {
  const { store, write } = fixture(t)
  const good = store.importFromContent('Valid', 'Use this skill')
  write('data/skills/skill_partial/meta.json', JSON.stringify({ id: 'skill_partial', files: [], content: 'test' }))
  write('data/skills/skill_corrupt/meta.json', '{')
  write('data/skills/old.json', JSON.stringify({ name: 'Old', content: '---\nname: [broken\n---\nLegacy body' }))
  assert.deepEqual(store.list().map(skill => skill.id), [good.id, 'old'])
  assert.match(store.getPromptContent('old'), /Legacy body/)
})
