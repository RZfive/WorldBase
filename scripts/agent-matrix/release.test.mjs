import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { existsSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { data, grade, releaseOffice, tasks } from './release.mjs'
import { tasks as previous } from './task-packs.mjs'

const archives = ['he.jsonl.gz', 'mbpp.json'].every(name => existsSync(join(data, name)))
const office = id => tasks(['release-' + id])[0]
const lines = s => s.trimEnd().split('\n')
const csv = s => lines(s).slice(1).map(line => line.split(','))
function example (t, task) {
  const dir = mkdtempSync(join(tmpdir(), 'wb-format-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  for (const [name, text] of Object.entries(task.files)) writeFileSync(join(dir, name), text)
  return { dir, save: text => writeFileSync(join(dir, task.output), text) }
}

test('public release block has fixed IDs, no overlap and no tests in the client workspace', {
  skip: !archives && 'requires pinned public datasets'
}, () => {
  const ids = ['he-90', 'he-91', 'he-92', 'he-93', 'mbpp-64', 'mbpp-65', 'mbpp-66', 'mbpp-67']
  const all = tasks(['release'])
  assert.equal(all.length, 14)
  assert.deepEqual(all.slice(0, 6), releaseOffice)
  assert.deepEqual(all.slice(6).map(r => r.id), ids)
  assert.deepEqual(tasks(ids), all.slice(6))
  for (const task of all.slice(6)) {
    assert.deepEqual(Object.keys(task.files), ['solution.py'])
    assert.ok(!task.files['solution.py'].includes('def check('))
    assert.throws(() => previous([task.id]), /Unknown task/)
  }
  assert.throws(() => tasks(['release', 'ledger']))
  assert.deepEqual(tasks(['ledger']), previous(['ledger']))
})

test('the same isolated grader accepts all eight reference implementations and rejects all starters', {
  skip: (!archives || process.platform !== 'darwin' || !process.env.WORLDBASE_BENCH_BIN) && 'requires macOS and local archives'
}, () => {
  const result = spawnSync('python3', [join(import.meta.dirname, 'release.py'), 'verify', data], { encoding: 'utf8', timeout: 60000 })
  assert.equal(result.status, 0, result.stderr + result.stdout)
  assert.equal(result.stdout.match(/reference 0 starter 1/g)?.length, 8)
})

test('office answers are recomputed from the inputs, including time zones and overlapping shifts', () => {
  const sla = office('sla')
  const rule = JSON.parse(sla.files['policy.json'])
  const deadlines = csv(sla.files['windows.csv']).map(([id, opened, priority]) =>
    [id, new Date(Date.parse(opened) + 60000 * rule[priority]).toISOString().slice(0, 16) + 'Z'])
  assert.deepEqual(deadlines.sort((a, b) => a[1].localeCompare(b[1])), sla.expected)

  const invoices = office('invoices')
  const latest = new Map()
  const sums = {}
  for (const row of Object.values(invoices.files).flatMap(csv)) {
    const [id, rev, currency] = row
    sums[currency] = 0
    if (Number(latest.get(id)?.[1]) === Number(rev)) assert.deepEqual(latest.get(id), row)
    if (!latest.has(id) || Number(latest.get(id)[1]) < Number(rev)) latest.set(id, row)
  }
  for (const [, , currency, amount, state] of latest.values()) if (state === 'posted') sums[currency] += Number(amount)
  assert.deepEqual(sums, invoices.expected)

  const routing = office('routing')
  const owners = new Map(lines(routing.files['routes.tsv']).slice(1).map(line => line.split('\t'))
    .filter(([, start, end]) => start <= '06-14' && '06-14' < end).map(([id, , , name]) => [id, name]))
  const cover = JSON.parse(routing.files['cover.json'])
  assert.deepEqual(JSON.parse(routing.files['queue.json']).map(id =>
    [id, cover[owners.get(id)] ?? owners.get(id) ?? null]), routing.expected)

  const events = office('events')
  const byId = new Map()
  for (const [seq, key, state] of lines(events.files['events.tsv']).slice(1).map(line => line.split('\t'))) {
    if (state !== '草稿' && (byId.get(key)?.[2] ?? 0) < Number(seq)) byId.set(key, [key, state === '启用', Number(seq)])
  }
  assert.deepEqual([...byId.values()].sort((a, b) => a[2] - b[2]), events.expected)

  const capacity = office('capacity')
  const busy = csv(capacity.files['busy.csv'])
  const free = {}
  for (const [id, [begin, end]] of Object.entries(JSON.parse(capacity.files['roster.json']))) {
    free[id] = 0
    for (let m = begin; m < end; m++) {
      if (!busy.some(([key, from, to]) => key === id && Number(from) <= m && m < Number(to))) free[id]++
    }
  }
  assert.deepEqual(free, capacity.expected)

  const brief = office('brief')
  const permitted = new Set(JSON.parse(brief.files['approved.json']))
  for (const id of lines(brief.files['embargo.txt'])) permitted.delete(id)
  const regions = new Map()
  for (const [id, area, qty] of csv(brief.files['notes.csv'])) {
    if (permitted.has(id)) regions.set(area, (regions.get(area) ?? 0) + Number(qty))
  }
  assert.deepEqual({ total: [...regions.values()].reduce((a, b) => a + b, 0),
    regions: [...regions].sort((a, b) => b[1] - a[1]) }, brief.expected)
})

test('new office grades enforce filenames, source integrity and actual JSON or JSON Lines', t => {
  for (const task of releaseOffice) {
    const { dir, save } = example(t, task)
    assert.equal(grade(task, dir), 'missing')
    const lines = task.output.endsWith('.jsonl')
    const solution = lines ? task.expected.map(row => JSON.stringify(row)).join('\n') : JSON.stringify(task.expected)
    save(solution)
    assert.equal(grade(task, dir), 'pass', task.id)
    save(lines ? JSON.stringify(task.expected) : '{}')
    assert.equal(grade(task, dir), 'value')
    save(solution.replaceAll('\n', '\r\n') + '\r\n')
    assert.equal(grade(task, dir), 'pass')
    writeFileSync(join(dir, Object.keys(task.files)[0]), 'mutated')
    assert.equal(grade(task, dir), 'source_changed')
    writeFileSync(join(dir, 'unexpected.txt'), '')
    assert.equal(grade(task, dir), 'scope')
  }
})

test('JSON Lines rejects blank lines, altered types, concatenated values, invalid bytes and links', t => {
  const task = office('events')
  const { dir, save } = example(t, task)
  const good = task.expected.map(row => JSON.stringify(row)).join('\n')
  for (const invalid of [good + '\n\n', good.replace('true', '"true"'), good.replace('\n', ''),
    good.replace('"007"', '7'), Buffer.concat([Buffer.from([0xff]), Buffer.from(good)])]) {
    save(invalid)
    assert.notEqual(grade(task, dir), 'pass')
  }
  const fresh = example(t, task)
  symlinkSync('events.tsv', join(fresh.dir, task.output))
  assert.equal(grade(task, fresh.dir), 'scope')
})
