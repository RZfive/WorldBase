import assert from 'node:assert/strict'
import test from 'node:test'
import { latest, progression, counts } from './overview.mjs'

test('use the newest published complete cohort, never a single task or lexicographic order', () => {
  const run = /^paired-(c\d+)\.jsonl$/
  assert.equal(latest(['paired-c9.jsonl', 'paired-c11.jsonl', 'paired-c10.jsonl', 'c12.jsonl', 'pre-c21.json'], run), 'c11')
  assert.throws(() => latest(['partial-c19.jsonl'], run))
  assert.throws(() => latest(['paired-c012.jsonl'], run))
})

test('a late fix counts once, and all earlier submissions and failed tasks remain charged', () => {
  const pass = { status: 'ok', grade: 'pass', input: 10, cached: 8, output: 5, requests: 1 }
  const fail = { ...pass, grade: 'tests' }
  const task = (...attempts) => ({ attempts, agent: 'worldbase', domain: 'coding' })
  const rows = [task(pass), task(fail, fail, fail, pass), task(fail, fail, pass),
    task({ ...pass, status: 'timeout' }), task(fail, pass), task(fail, fail, fail, fail)]
  const t = counts(rows, 'worldbase')
  assert.deepEqual(t.byAttempt, [1, 2, 3, 4])
  assert.equal(t.size, 6)
  assert.equal(t.revised, 4)
  assert.equal(t.recovered, 3)
  assert.equal(t.repairs, 9)
  assert.equal(t.extraTokens, 135)
  assert.equal(t.tokens, 225)
  assert.equal(t.hitRate, 0.8)
  assert.throws(() => progression([task(pass, fail)]))
  assert.throws(() => progression([task(fail, fail, fail, fail, fail)]))
  const partial = counts([...rows, task({ ...pass, input: null, failure: 'transport' })], 'worldbase')
  assert.equal(partial.tokens, null)
  assert.equal(partial.hitRate, null)
  assert.deepEqual(partial.byAttempt, t.byAttempt)
  assert.equal(partial.size, 7)
})

test('rebuild the public one-shot and maintenance tables including failures and any missing meters', async () => {
  const { readFileSync } = await import('node:fs')
  for (const family of ['files', 'unseen', 'maintenance']) {
    const source = family === 'unseen' ? 'unseen-report' : family
    const { audit, table, misses } = await import('./' + source + '.mjs')
    const rows = audit()
    const doc = readFileSync(new URL('../../benchmarks/' + (family === 'files' ? 'datasets' : 'results') + '/agent-' + family + '.md', import.meta.url), 'utf8')
    const expected = { files: 99, unseen: 108, maintenance: 45 }
    assert.equal(rows.length, expected[family])
    assert.ok(doc.includes(table(rows)), family)
    if (misses) assert.ok(doc.includes(misses(rows)), family)
    for (const file of ['first.jsonl', 'comparison.csv', 'manifest.json']) {
      assert.ok(doc.includes('/agent-' + family + '-2026-12-26/' + file + ')'), file)
    }
  }
})

test('later multi-client repeats report exact launcher identities separately from the early runs', async () => {
  const { snapshot } = await import('./client-versions.mjs')
  const { readFileSync } = await import('node:fs')
  const { clients } = snapshot()
  assert.equal(clients.codex.version, '0.175.0')
  assert.equal(clients.opencode.sha256.length, 2)
  const explanation = readFileSync(new URL('../../benchmarks/METHODOLOGY.md', import.meta.url), 'utf8')
  assert.ok(explanation.includes('agent-clients-2026-12-26.json'))
  assert.ok(explanation.includes('0.180.0'))
})

test('the benchmark index and reproduction commands follow the latest complete published runs', async () => {
  const { overview } = await import('./overview.mjs')
  const { readFileSync } = await import('node:fs')
  const read = path => readFileSync(new URL('../../benchmarks/' + path, import.meta.url), 'utf8')
  const index = read('README.md').split('\n')
  const method = read('METHODOLOGY.md')
  const { versions, results } = overview()
  const wb = results.find(r => r.agent === 'worldbase')
  for (const [key, family, command] of [
    ['standard', 'reliability', 'reliability.mjs --clients 100'],
    ['challenge', 'challenge', 'hard-report.mjs'],
    ['depth', 'depth', 'depth-report.mjs']
  ]) {
    const name = versions[key]
    const rows = index.filter(s => s.startsWith('| [') && s.includes('](results/agent-' + family + '.md)'))
    assert.equal(rows.length, 1, family)
    const size = key === 'standard' ? 100 : wb[key].size
    const start = key === 'standard' ? wb[key].passed : wb[key].first
    const end = key === 'standard' ? '只计首次' : wb[key].final + '/' + size
    assert.ok(rows[0].includes('| ' + name.toUpperCase() + ' · ' + start + '/' + size + ' | ' + end + ' |'), family)
    assert.ok(rows[0].includes('/comparison-' + name + '.csv)'), family)
    assert.ok(method.includes('node scripts/agent-matrix/' + command + ' ' + name + '\n'), family)
  }
})
