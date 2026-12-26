// Retesting known cases is separate from the original held-out run.
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { checkMeter } from './hard-report.mjs'
import { passed } from './hard.mjs'
import { model } from './relay.mjs'
import { completedPrefix } from './run-unseen.mjs'
import { schedule, settings } from './unseen.mjs'
import { audit as original, config, folder, stats } from './unseen-report.mjs'

export const agents = ['worldbase', 'pi']
const root = new URL('../../' + folder, import.meta.url)
const read = name => readFileSync(new URL(name, root))
export const digest = bytes => createHash('sha256').update(bytes).digest('hex')

export function parameters (build) {
  assert.match(build, /^c[1-9][0-9]*$/)
  const history = JSON.parse(read('../agent-reliability-2026-12-26/manifest.json'))
  const binary = history.binaries[build.toUpperCase()]
  assert.match(binary, /^[a-f0-9]{64}$/)
  return { build, binary, agents, plan: schedule(agents), config: config() }
}

export function validate (rows) {
  assert.equal(completedPrefix(rows, schedule(agents)), 24)
  for (const { model: used, task, agent, files, domain, ...r } of rows) {
    assert.equal(domain, task.startsWith('js-') ? 'coding' : 'office')
    assert.equal(used, model)
    assert.ok(!Object.hasOwn(r, 'feedback'))
    checkMeter(agent, r, settings.budget)
    if (domain === 'coding' || ['scope', 'source_changed'].includes(r.grade)) {
      assert.ok(['pass', 'tests', 'missing', 'scope', 'source_changed'].includes(r.grade))
      assert.equal(files, undefined)
    } else {
      assert.equal(files.length, 3)
      assert.ok(files.every(g => ['pass', 'value', 'invalid_json', 'missing'].includes(g)))
      assert.equal(r.grade, files.includes('missing') ? 'missing' : files.find(g => g !== 'pass') ?? 'pass')
    }
  }
}

export function audit (build = 'c44') {
  const expected = parameters(build)
  const { records, ...pinned } = JSON.parse(read(build + '.json'))
  assert.deepEqual(expected, pinned)
  const bytes = read(build + '.jsonl')
  assert.equal(digest(bytes), records)
  const rows = bytes.toString().trim().split('\n').map(JSON.parse)
  validate(rows)
  return rows
}

export function changes (a, b, agent) {
  const successful = rows => new Set(rows.filter(r => r.agent === agent && passed(r)).map(r => r.task))
  const x = successful(a)
  const y = successful(b)
  return { gained: [...y].filter(t => !x.has(t)), lost: [...x].filter(t => !y.has(t)) }
}

export function table (build = 'c44') {
  const first = original()
  const rows = audit(build)
  const list = ids => ids.map(id => '`' + id + '`').join('、') || '—'
  return agents.map(agent => {
    const name = agent === 'worldbase' ? 'WorldBase ' + build.toUpperCase() : 'Pi'
    const { gained, lost } = changes(first, rows, agent)
    const s = stats(rows, agent)
    return '| ' + [name, stats(first, agent).count + '/12', s.coding + '/6', s.office + '/6', s.files + '/18',
      s.count + '/12', list(gained), list(lost), s.tokens === null ? '—' : s.tokens.toLocaleString('en-US'),
      s.hitRate === null ? '—' : (s.hitRate * 100).toFixed(2) + '%'].join(' | ') + ' |'
  }).join('\n')
}

if (process.argv[1] === import.meta.filename) console.log(table(process.argv[2]))
