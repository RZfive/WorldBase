import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { spawnSync } from 'node:child_process'
import { data, grade, tasks } from './task-packs.mjs'
import { tasks as baseTasks } from './tasks.mjs'

const skip = ['ss.tar.gz', 'quix.tar.gz'].some(name => !existsSync(join(data, name))) && 'download both pinned archives'

test('new tasks do not change existing task selection or allow mixed cohorts', () => {
  for (const id of ['launcher', 'handoff', 'periods', 'native', 'brief-queue']) {
    assert.deepEqual(tasks([id]), baseTasks([id]))
  }
  assert.throws(() => tasks(['public', 'launcher']))
  assert.throws(() => tasks(['cell-41978', 'handoff']))
})

test('new spreadsheets omit answer columns and reject extra or changed files', { skip }, t => {
  const group = tasks(['public'])
  assert.equal(new Set(group.map(t => t.id)).size, 16)
  assert.equal(group.filter(t => t.domain === 'coding').length, 8)
  for (const task of group.filter(t => t.domain === 'office')) {
    const root = mkdtempSync(join(tmpdir(), 'wb-public-'))
    t.after(() => rmSync(root, { recursive: true, force: true }))
    for (const [file, content] of Object.entries(task.files)) writeFileSync(join(root, file), content)
    assert.ok(!Object.hasOwn(task.files, task.output))
    assert.equal(grade(task, root), 'missing')
    const out = join(root, task.output)
    writeFileSync(out, JSON.stringify(task.expected))
    assert.equal(grade(task, root), 'pass')
    writeFileSync(out, JSON.stringify(task.expected.slice(1)))
    assert.equal(grade(task, root), 'value')
    writeFileSync(out, JSON.stringify(task.expected))
    writeFileSync(join(root, Object.keys(task.files)[0]), '{}')
    assert.equal(grade(task, root), 'source_changed')
    writeFileSync(join(root, 'extra.txt'), '')
    assert.equal(grade(task, root), 'scope')
  }
  const years = JSON.parse(group.find(t => t.id === 'cell-41978').files['cases.json'])
  assert.ok(years.every(([year, state]) => Number.isInteger(year) && /^(open|closed)$/i.test(state)))
})

test('repair checks stay isolated and reject unmodified code and companion files', {
  skip: skip || (process.platform !== 'darwin' && 'requires macOS sandbox-exec')
}, t => {
  const check = spawnSync('python3', [join(import.meta.dirname, 'public_cases.py'), 'verify', data],
    { encoding: 'utf8', timeout: 45000 })
  assert.equal(check.status, 0, check.stderr)
  assert.equal(check.stdout.match(/reference passed, original failed/g)?.length, 8)
  const [task] = tasks(['repair-bucketsort'])
  const root = mkdtempSync(join(tmpdir(), 'wb-quix-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  assert.equal(grade(task, root), 'missing')
  const out = join(root, task.output)
  symlinkSync('unavailable', out)
  assert.equal(grade(task, root), 'scope')
  rmSync(out)
  writeFileSync(out, task.files[task.output])
  assert.equal(grade(task, root), 'tests')
  writeFileSync(out, 'def bucketsort(arr, k):\n    return sorted(arr)\n')
  assert.equal(grade(task, root), 'pass')
  writeFileSync(join(root, 'answers.json'), '[]')
  assert.equal(grade(task, root), 'scope')
})
