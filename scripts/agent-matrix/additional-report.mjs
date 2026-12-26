import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { binaries, clients, digest, versions } from './additional.mjs'
import { participants, passed } from './hard.mjs'
import { checkMeter } from './hard-report.mjs'
import { model } from './relay.mjs'
import { plan, progress } from './run-additional.mjs'
import { settings } from './unseen.mjs'
import { audit as original, config as sourceConfig, stats, verify as checkOriginal } from './unseen-report.mjs'

export const folder = 'docs/evals/agent-additional-2026-12-26/'
const root = new URL('../../' + folder, import.meta.url)
const names = ['WorldBase C35', 'Pi', 'OpenCode', 'ZCode CLI', 'Codex CLI', 'Gemini CLI', 'Kilo Code',
  'Qwen Code', 'Kimi Code', 'Goose', 'Cline CLI', 'Crush', 'Aider']
const extraSources = ['additional.mjs', 'run-additional.mjs', 'check-additional.mjs', 'aider.requirements.txt',
  'unseen-report.mjs', 'additional-report.mjs']
const number = n => n === null ? '—' : n.toLocaleString('en-US')

export function config () {
  return {
    versions, binaries, clients, plan: plan(), original: sourceConfig(),
    sources: Object.fromEntries(extraSources.map(file => [file, digest(readFileSync(new URL(file, import.meta.url)))]))
  }
}

export function verify (rows) {
  assert.equal(progress(rows), plan().length)
  assert.equal(rows.length, 48)
  for (const { task, agent, domain, files, model: used, ...r } of rows) {
    assert.equal(used, model)
    assert.equal(domain, task.startsWith('js-') ? 'coding' : 'office')
    assert.ok(!Object.hasOwn(r, 'feedback'))
    checkMeter(agent, r, settings.budget)
    if (domain === 'coding' || ['scope', 'source_changed'].includes(r.grade)) {
      assert.equal(files, undefined)
      assert.ok(['pass', 'tests', 'missing', 'scope', 'source_changed'].includes(r.grade))
    } else {
      assert.equal(files.length, 3)
      assert.ok(files.every(g => ['pass', 'value', 'invalid_json', 'missing'].includes(g)))
      assert.equal(r.grade, files.includes('missing') ? 'missing' : files.find(g => g !== 'pass') ?? 'pass')
    }
  }
}

export function combined (originalRows, extraRows) {
  checkOriginal(originalRows)
  verify(extraRows)
  const all = [...originalRows, ...extraRows]
  return [...participants, ...clients].map((agent, i) => {
    const s = stats(all, agent)
    const reduced = all.filter(r => r.agent === agent && r.task !== 'js-rest-api' && passed(r))
    return { name: names[i], agent, ...s, reduced: reduced.length }
  })
}

export function table (rows, originalRows = original()) {
  return combined(originalRows, rows).map(s =>
    '| ' + [s.name, s.coding + '/6', s.office + '/6', s.files + '/18', s.count + '/12', s.reduced + '/11',
      s.requests, number(s.tokens), s.hitRate === null ? '—' : (s.hitRate * 100).toFixed(2) + '%'].join(' | ') + ' |').join('\n')
}

export function csv (rows, originalRows = original()) {
  const header = 'agent,coding,office,book_files,passed,excluding_rest_api,requests,input,cached,output,tokens,misses'
  return [header, ...combined(originalRows, rows).map(s => [s.agent, s.coding, s.office, s.files, s.count,
    s.reduced, s.requests, s.input, s.cached, s.output, s.tokens, s.misses.join('|')].join(','))].join('\n') + '\n'
}

export function audit () {
  const manifest = JSON.parse(readFileSync(new URL('manifest.json', root)))
  assert.deepEqual(manifest.config, config())
  const originalManifest = JSON.parse(readFileSync(new URL('../agent-unseen-2026-12-26/manifest.json', root)))
  assert.equal(originalManifest.build, 'c35')
  assert.equal(originalManifest.records, manifest.originalRecords)
  const bytes = readFileSync(new URL('first.jsonl', root))
  assert.equal(digest(bytes), manifest.records)
  const rows = bytes.toString().trim().split('\n').map(JSON.parse)
  assert.equal(readFileSync(new URL('comparison.csv', root), 'utf8'), csv(rows))
  return rows
}

if (process.argv[1] === import.meta.filename) {
  const rows = audit()
  if (process.argv[2] === '--csv') process.stdout.write(csv(rows))
  else console.log(table(rows))
}
