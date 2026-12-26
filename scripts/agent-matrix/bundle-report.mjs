import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { bundleFiles, bundleTools, bundles } from './office-bundles.mjs'
import { checkMeter } from './hard-report.mjs'
import { measured, passed, policy } from './hard.mjs'
import { model } from './relay.mjs'

export const root = 'docs/evals/agent-bundles-2026-12-26/'
const base = new URL('../../' + root, import.meta.url)
const sha = bytes => createHash('sha256').update(bytes).digest('hex')
const sources = ['run-bundles.mjs', 'office-bundles.mjs', 'native_check.py', 'agents.mjs', 'relay.mjs', 'hard.mjs', 'summary.mjs']
const sum = (rows, key) => rows.reduce((n, row) => n + row[key], 0)
const n = value => value.toLocaleString('en-US')

export function bundleConfig () {
  return {
    model, ...policy, attempts: 1, files: bundleFiles, tasks: bundles.map(t => t.id), tools: bundleTools,
    sources: Object.fromEntries(sources.map(file => [file, sha(readFileSync(new URL(file, import.meta.url)))]))
  }
}

export function verifyBundles (rows) {
  const pending = new Set(bundles.flatMap(t => bundleTools.map(tool => t.id + '/' + tool)))
  for (const row of rows) {
    const { agent, domain, task, nativeTool, products, model: used, ...usage } = row
    assert.equal(agent, 'worldbase')
    assert.equal(domain, 'office')
    assert.equal(used, model)
    assert.ok(pending.delete(task + '/' + nativeTool))
    assert.ok(!Object.hasOwn(usage, 'feedback'))
    checkMeter(agent, usage, policy.budget, true)
    if (['scope', 'source_changed'].includes(row.grade)) assert.equal(products, undefined)
    else {
      assert.equal(products.length, bundleFiles.length)
      assert.ok(products.every((p, i) => ['pass', 'missing', 'value', 'invalid'].includes(p) || (p === 'layout' && i === 2)))
      assert.equal(row.grade, products.find(g => g !== 'pass') || 'pass')
    }
  }
  assert.equal(pending.size, 0)
}

export function bundleTable (rows) {
  verifyBundles(rows)
  return [...bundleTools, 'All'].map(tool => {
    const group = rows.filter(r => tool === 'All' || r.nativeTool === tool)
    const fileScores = bundleFiles.map((_, i) => group.filter(r => r.products?.[i] === 'pass').length)
    const metered = group.every(measured)
    const scores = [...fileScores, group.filter(passed).length].map(k => k + '/' + group.length)
    const input = sum(group, 'input')
    return '| ' + [tool, ...scores, sum(group, 'requests'), metered ? n(input + sum(group, 'output')) : '—',
      metered ? (100 * sum(group, 'cached') / input).toFixed(2) + '%' : '—'].join(' | ') + ' |'
  }).join('\n')
}

export function auditBundles (build) {
  assert.match(build, /^c\d+$/)
  const locked = JSON.parse(readFileSync(new URL('manifest.json', base)))
  assert.deepEqual(locked.config, bundleConfig())
  const history = JSON.parse(readFileSync(new URL('../agent-reliability-2026-12-26/manifest.json', base)))
  assert.match(locked.binaries[build], /^[a-f\d]{64}$/)
  assert.equal(locked.binaries[build], history.binaries[build.toUpperCase()])
  const bytes = readFileSync(new URL(build + '.jsonl', base))
  assert.equal(locked.records[build], sha(bytes))
  const rows = bytes.toString().trim().split(/\r?\n/).map(JSON.parse)
  verifyBundles(rows)
  return rows
}

if (process.argv[1] === import.meta.filename) console.log(bundleTable(auditBundles(process.argv[2] || 'c33')))
