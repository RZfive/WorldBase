import assert from 'node:assert/strict'
import { appendFileSync, readFileSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join, resolve } from 'node:path'
import { parseArgs } from 'node:util'
import { tasks, digest } from './maintenance.mjs'
import { measured } from './hard.mjs'
import { runPair as standard } from './run-maintenance.mjs'
import { runPair as longer } from './run-extended.mjs'
import { builds, check, config, directory } from './navigation.mjs'

// Count only the latest response window. A previous reminder can be present
// in many requests due to prefix caching, but is only counted once.
export function signals (messages) {
  const flags = { plan: false, definition: false, clipped: false, changes: false }
  if (!Array.isArray(messages)) return flags
  const last = messages.findLastIndex(m => m.role === 'assistant')
  if (last < 0) return flags
  const review = fields => {
    if (Number.isInteger(fields?.inspection_review?.estimated_remaining_including_next)) flags.plan = true
  }
  for (const message of messages.slice(last + 1)) {
    const text = message.content
    if (typeof text !== 'string') continue
    try {
      if (message.role === 'tool' && text.startsWith('{')) {
        const v = JSON.parse(text)
        review(v)
        if (v?.output_mode === 'content') {
          if (v.outputTruncated === true) flags.clipped = true
          if (v.matches?.some(hit => Number.isInteger(hit.read_definition?.start_line)) ||
              v.files_with_context?.some(f => Object.keys(f.read_definition_by_line ?? {}).length)) flags.definition = true
        }
        if (Array.isArray(v?.change_review?.read_ranges)) flags.changes = true
      } else if (message.role === 'user' && text.startsWith('[WB_LOCAL_REQUEST_ANNOTATIONS]') && text.includes('\n')) {
        const state = JSON.parse(text.slice(text.indexOf('\n') + 1))
        for (const entry of state.tool_result_annotations ?? []) review(entry.fields)
      }
    } catch { /* Text tools and header + literal file bodies have no relevant JSON fields. */ }
  }
  return flags
}

async function main () {
  const { values } = parseArgs({ options: {
    live: { type: 'boolean' }, out: { type: 'string' }, resume: { type: 'boolean' }, 'opencode-auth': { type: 'boolean' }
  } })
  const plan = config()
  const { records, ...published } = JSON.parse(readFileSync(new URL('../../' + directory + 'manifest.json', import.meta.url)))
  assert.deepEqual(published, plan)
  if (!values.live) return console.log({ model: plan.model, jobs: plan.jobs.length, builds })
  if (process.platform !== 'darwin' || !values.out) throw new Error('Use --out FILE on macOS')
  const bins = {}
  const local = {}
  for (const b of builds) {
    const key = 'WORLDBASE_BIN_' + b.toUpperCase()
    if (!process.env[key]) throw new Error('Set ' + key)
    bins[b] = resolve(process.env[key])
    local[b] = digest(readFileSync(bins[b]))
    console.log(b, local[b], local[b] === plan.binaries[b] ? 'registered' : 'local build')
  }
  assert.notEqual(local[builds[0]], local[builds[1]])
  const identity = { ...plan, binaries: local }
  const apiKey = values['opencode-auth']
    ? JSON.parse(readFileSync(join(homedir(), '.local/share/opencode/auth.json')))['opencode-go']?.key
    : process.env.WORLDBASE_E2E_API_KEY
  if (!apiKey) throw new Error('Missing OpenCode Go credential')
  const cases = tasks()
  const out = resolve(values.out)
  if (!values.resume) {
    writeFileSync(out + '.signals', '', { flag: 'wx', mode: 0o600 })
    writeFileSync(out, '', { flag: 'wx', mode: 0o600 })
    writeFileSync(out + '.build.json', JSON.stringify(identity) + '\n', { flag: 'wx', mode: 0o600 })
  }
  assert.deepEqual(JSON.parse(readFileSync(out + '.build.json')), identity)
  const raw = readFileSync(out, 'utf8')
  if (raw && !raw.endsWith('\n')) throw new Error('Incomplete record')
  const rows = raw.split('\n').filter(Boolean).map(JSON.parse)
  const observed = readFileSync(out + '.signals', 'utf8').split('\n').filter(Boolean).map(JSON.parse)
  check(rows, observed, true)
  while (rows.length < plan.jobs.length) {
    const [a, b] = plan.jobs.slice(rows.length, rows.length + 2)
    assert.equal(a.build, b.build)
    assert.equal(a.task, b.task)
    process.env.WORLDBASE_BENCH_BIN = bins[a.build]
    assert.equal(digest(readFileSync(bins[a.build])), local[a.build])
    const task = cases.find(t => t.id === a.task)
    assert.equal(a.group, b.group)
    const runPair = a.group === 'paired' ? standard : longer
    const counts = { position: rows.length + Number(a.agent !== 'worldbase'), plan: 0, definition: 0, clipped: 0, changes: 0 }
    const send = (url, init) => {
      // Do not change the request. Never record a message, path, argument or header.
      if (init.headers['user-agent'] === 'WorldBase-Agent-Matrix/1.0 (worldbase)') {
        const flags = signals(JSON.parse(init.body).messages)
        for (const key of Object.keys(flags)) counts[key] += Number(flags[key])
      }
      return fetch(url, init)
    }
    const result = await runPair(task, [a.agent, b.agent], { out, apiKey, send })
    appendFileSync(out + '.signals', JSON.stringify(counts) + '\n')
    observed.push(counts)
    rows.push(...result)
    check(rows, observed, true)
    for (const r of result) console.log(rows.length, a.group, a.build, r.task, r.agent, r.attempts.map(t => t.status + '/' + t.grade).join(' -> '))
    if (result.some(r => r.attempts.some(t => !measured(t)))) {
      process.exitCode = 1
      return
    }
  }
  check(rows, observed)
}

if (process.argv[1] === import.meta.filename) await main()
