// Measure the same five repositories under the original and a longer request limit.
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { checkMeter, totals } from './hard-report.mjs'
import { participants, passed } from './hard.mjs'
import { config as original, digest, eligible, folder, ids, prompt as brief, schedule, settings } from './maintenance.mjs'
import { model } from './relay.mjs'

export const base = new URL('../../' + folder, import.meta.url)
const sources = ['extended.mjs', 'run-extended.mjs', 'relay-long.mjs']
const names = ['WorldBase', 'Pi', 'OpenCode', 'ZCode CLI', 'Codex CLI', 'Gemini CLI', 'Kilo Code', 'Qwen Code', 'Kimi Code']
export const groups = ['paired', 'extended']
export const limits = group => {
  assert.ok(groups.includes(group))
  return { ...settings, requests: group === 'paired' ? settings.requests : 24 }
}
export const clients = group => group === 'paired' ? participants.slice(0, 2) : participants
export function order (group) {
  limits(group)
  return group === 'paired'
    ? ids.flatMap((task, i) => clients(group).map((_, j) => ({ task, agent: participants[(i + j) % 2] })))
    : schedule()
}

export function prompt (group, task, previous) {
  const text = brief(task, previous)
  const instruction = 'You have up to 10 model requests for this submission.'
  assert.ok(text.includes(instruction))
  return text.replace(instruction, 'You have up to ' + limits(group).requests + ' model requests for this submission.')
}

export function config (group) {
  return {
    original: original(), group, settings: limits(group), order: order(group),
    sources: Object.fromEntries(sources.map(file => [file, digest(readFileSync(new URL(file, import.meta.url)))]))
  }
}

export function check (rows, group, partial = false) {
  const rules = limits(group)
  const plan = order(group)
  if (!partial) assert.equal(rows.length, plan.length)
  for (const [n, row] of rows.entries()) {
    const { task, agent, domain, model: used, attempts, ...rest } = row
    assert.deepEqual({ task, agent }, plan[n])
    assert.equal(domain, 'coding')
    assert.equal(used, model)
    assert.deepEqual(rest, {})
    assert.ok(attempts.length > 0 && attempts.length <= rules.attempts)
    for (const [i, a] of attempts.entries()) {
      checkMeter(agent, a, null, false, rules)
      assert.ok(!Object.hasOwn(a, 'feedback'))
      if (a.over) assert.equal(a.requests, rules.requests)
      assert.ok(['scope', 'unchanged', 'pass', 'tests'].includes(a.grade))
      assert.equal(i + 1 < attempts.length, i + 1 < rules.attempts && eligible(a))
    }
  }
}

export function stats (rows, agent) {
  const sample = rows.filter(r => r.agent === agent)
  const firstFile = sample.filter(r => r.attempts[0].grade === 'pass').length
  const finalFile = sample.filter(r => r.attempts.at(-1).grade === 'pass').length
  const firstWrites = sample.map(r => {
    const index = r.attempts[0].steps.findIndex(step => step.write)
    return index === -1 ? null : index + 1
  })
  const reached = sample.filter(r => r.attempts.some(a => a.over)).length
  const late = sample.filter(r => passed(r.attempts.at(-1)) && r.attempts.at(-1).requests > 10).length
  return { ...totals(sample), firstFile, finalFile, firstWrites, reached, late }
}

export function table (rows, group) {
  check(rows, group)
  return clients(group).map((agent, index) => {
    const sample = rows.filter(r => r.agent === agent)
    const t = stats(rows, agent)
    const cells = ids.map(id => {
      const { attempts } = sample.find(r => r.task === id)
      const last = attempts.at(-1)
      if (passed(last)) return attempts.map(a => a.requests).join(' + ')
      const reason = last.status === 'ok' ? last.grade : last.status
      return '× ' + reason + (last.grade === 'pass' ? '*' : '')
    })
    return '| ' + [names[index], ...cells, t.first + '/5', t.final + '/5', t.finalFile + '/5', t.late, t.requests,
      t.tokens?.toLocaleString('en-US') ?? '—', t.hitRate === null ? '—' : (100 * t.hitRate).toFixed(2) + '%'
    ].join(' | ') + ' |'
  }).join('\n')
}

export function csv (rows, group) {
  check(rows, group)
  return ['agent,task,attempt,status,grade,passed,requests,input,cached,output,elapsed_ms',
    ...rows.flatMap(r => r.attempts.map((a, i) => [r.agent, r.task, i + 1, a.status, a.grade,
      Number(passed(a)), a.requests, a.input, a.cached, a.output, a.elapsedMs].join(',')))].join('\n') + '\n'
}

export function manifest (build, group) {
  assert.match(build, /^c[1-9]\d*$/)
  const releases = JSON.parse(readFileSync(new URL('../agent-reliability-2026-12-26/manifest.json', base)))
  const binary = releases.binaries[build.toUpperCase()]
  assert.match(binary, /^[a-f0-9]{64}$/)
  return { build, binary, config: config(group) }
}

export function audit (build, group) {
  const registered = manifest(build, group)
  const file = ext => readFileSync(new URL(group + '-' + build + '.' + ext, base))
  const { records, ...record } = JSON.parse(file('json'))
  assert.deepEqual(record, registered)
  const bytes = file('jsonl')
  assert.equal(digest(bytes), records)
  const rows = bytes.toString().trim().split('\n').map(JSON.parse)
  assert.equal(csv(rows, group), file('csv').toString())
  return rows
}

if (process.argv[1] === import.meta.filename) {
  for (const group of groups) console.log(table(audit(process.argv[2], group), group))
}
