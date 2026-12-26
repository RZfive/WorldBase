import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { chmodSync, existsSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { data, grade, localTasks, tasks } from './tasks.mjs'
import { transferOffice } from './transfer.mjs'
import { holdoutOffice } from './holdout.mjs'
import { model, officeSignals, parseMaxOutput, readUsage, relay } from './relay.mjs'
import { summarize } from './summary.mjs'

function folder (t) {
  const root = mkdtempSync(join(tmpdir(), 'matrix-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  return root
}

test('per-request cap is opt-in, an integer and independent of the task budget', () => {
  const plan = (...args) => spawnSync(process.execPath, [join(import.meta.dirname, 'run.mjs'),
    '--tasks', 'launcher', '--agents', 'worldbase,pi', ...args], { encoding: 'utf8' })
  assert.match(plan().stdout, /maxOutput: null/)
  const paired = plan('--max-output', '8192')
  assert.equal(paired.status, 0)
  assert.match(paired.stdout, /budget: 60000/)
  assert.match(paired.stdout, /maxOutput: 8192/)
  assert.notEqual(plan('--max-output', '0').status, 0)
  for (const n of [1, 32768]) assert.equal(parseMaxOutput(String(n)), n)
  for (const n of ['', '1.5', '1e3', '-1', '0x10', 0, 32769, NaN]) assert.throws(() => parseMaxOutput(n), RangeError)
})

test('relay applies a common cap on every call in both protocols or preserves native limits', async () => {
  for (const maxOutput of [undefined, 8192]) {
    const sent = []
    const proxy = await relay({ agent: 'pi', apiKey: 'fake', budget: 60000, maxOutput, send: async (_, options) => {
      sent.push(JSON.parse(options.body))
      return Response.json({ usage: { input_tokens: 10, output_tokens: 3, input_tokens_details: { cached_tokens: 4 } } })
    } })
    const chat = { model, max_tokens: 1000, max_completion_tokens: 2000 }
    const responses = { model, max_output_tokens: 16384 }
    let record
    try {
      for (const [path, body] of [['chat/completions', chat], ['responses', responses], ['chat/completions', { model }]]) {
        const res = await fetch(proxy.baseURL + '/' + path, { method: 'POST', headers: { authorization: 'Bearer ' + proxy.key },
          body: JSON.stringify(body) })
        await res.text()
        assert.equal(res.status, 200)
      }
    } finally { record = await proxy.close() }
    assert.deepEqual(sent, maxOutput === undefined
      ? [chat, responses, { model }]
      : [{ model, max_tokens: 8192 }, { model, max_output_tokens: 8192 }, { model, max_tokens: 8192 }])
    assert.equal(record.maxOutput, maxOutput ?? null)
    assert.deepEqual([record.requests, record.input, record.output, record.cached, record.failure], [3, 30, 9, 12, undefined])
  }
})

test('incomplete or over-cap provider usage is never silently scored or clamped', async () => {
  for (const [usage, failure] of [
    [{ prompt_tokens: 10, completion_tokens: 5, prompt_cache_hit_tokens: 2 }, 'output_limit_ignored'],
    [{ prompt_tokens: 10, completion_tokens: 3 }, 'usage_missing']
  ]) {
    const proxy = await relay({ agent: 'pi', apiKey: 'fake', budget: 60000, maxOutput: 4, send: async () => Response.json({ usage }) })
    let record
    try {
      const res = await fetch(proxy.baseURL + '/chat/completions', { method: 'POST', headers: { authorization: 'Bearer ' + proxy.key },
        body: JSON.stringify({ model }) })
      await res.text()
    } finally { record = await proxy.close() }
    assert.equal(record.failure, failure)
    assert.equal(record.requests, 1)
    assert.equal(record.output, usage.completion_tokens)
    assert.equal(record.cached, usage.prompt_cache_hit_tokens ?? null)
  }
})

test('data tasks check exact IDs, typed amounts, order, scope and unchanged sources', t => {
  for (const task of localTasks.filter(t => t.output.endsWith('.json'))) {
    const root = folder(t)
    const output = join(root, task.output)
    for (const [name, content] of Object.entries(task.files)) writeFileSync(join(root, name), content)
    writeFileSync(output, '{')
    assert.equal(grade(task, root), 'invalid_json')
    writeFileSync(output, '{}')
    assert.equal(grade(task, root), 'value')
    writeFileSync(output, JSON.stringify(task.expected))
    assert.equal(grade(task, root), 'pass')
    writeFileSync(join(root, 'extra'), '')
    assert.equal(grade(task, root), 'scope')
    rmSync(join(root, 'extra'))
    const source = Object.keys(task.files).find(n => n !== task.output)
    writeFileSync(join(root, source), 'changed')
    assert.equal(grade(task, root), 'source_changed')
  }
  assert.deepEqual(localTasks.find(t => t.id === 'ledger').expected, { 'East,1': 28699, 'West "B"': 31924, North: 28764 })
})

test('correct script contents with lost permissions or a symlink do not pass', t => {
  const task = localTasks.find(t => t.id === 'launcher')
  const root = folder(t)
  const dest = join(root, task.output)
  writeFileSync(join(root, 'limits.json'), task.files['limits.json'])
  assert.equal(grade(task, root), 'missing')
  writeFileSync(dest, task.expected)
  chmodSync(dest, 0o644)
  assert.equal(grade(task, root), 'mode')
  chmodSync(dest, 0o750)
  assert.equal(grade(task, root), 'pass')
  rmSync(dest)
  symlinkSync('limits.json', dest)
  assert.equal(grade(task, root), 'scope')
})

test('usage handles both protocols and never double counts cache or reasoning', () => {
  const chat = { usage: { prompt_tokens: 12, completion_tokens: 6, prompt_cache_hit_tokens: 8 } }
  const responses = { response: { usage: { input_tokens: 12, output_tokens: 6,
    input_tokens_details: { cached_tokens: 8 }, output_tokens_details: { reasoning_tokens: 4 } } } }
  for (const obj of [chat, responses]) {
    const body = JSON.stringify(obj)
    const expected = { input: 12, output: 6, cached: 8 }
    assert.deepEqual(readUsage(body, false), expected)
    assert.deepEqual(readUsage('event: usage\r\ndata: ' + body + '\n\ndata: ' + body + '\n\ndata: [DONE]', true), expected)
  }
  assert.equal(readUsage('data: [DONE]', true), null)
  assert.equal(readUsage('{"usage":{}}', false), null)
})

test('native delivery tasks cannot be mixed into the shared CLI comparison', () => {
  const plan = (...opts) => spawnSync(process.execPath, [join(import.meta.dirname, 'run.mjs'), ...opts], { encoding: 'utf8' })
  assert.equal(plan('--tasks', 'native').status, 0)
  assert.match(plan('--tasks', 'native', '--agents', 'pi,worldbase').stderr, /WorldBase only/)
  assert.match(plan('--tasks', 'launcher,native-notice').stderr, /separately/)
  assert.match(plan('--tasks', 'transfer,ledger').stderr, /cohort name/)
  assert.match(plan('--tasks', 'holdout,ledger').stderr, /cohort name/)
  const cases = tasks(['native'])
  assert.equal(new Set(cases.map(t => t.id)).size, 6)
  for (const tool of ['doc_write', 'local_write_file']) {
    assert.deepEqual(cases.filter(t => t.nativeTool === tool).map(t => t.output.split('.').at(-1)).sort(), ['docx', 'pptx', 'xlsx'])
  }
})

test('the three shared cohorts have 62 distinct tasks with fixed domains', {
  skip: ['ss.tar.gz', 'mbpp.json', 'he.jsonl.gz'].some(file => !existsSync(join(data, file))) && 'requires the three pinned public datasets'
}, () => {
  const original = tasks(['all'])
  const extra = tasks(['transfer'])
  const fresh = tasks(['holdout'])
  assert.equal(original.length, 26)
  assert.equal(extra.length, 24)
  assert.equal(extra.filter(t => t.domain === 'office').length, 12)
  assert.equal(extra.filter(t => t.domain === 'coding').length, 12)
  assert.equal(fresh.length, 12)
  assert.equal(fresh.filter(t => t.domain === 'office').length, 6)
  assert.deepEqual(fresh.filter(t => t.domain === 'coding').map(t => t.id),
    ['he-86', 'he-87', 'he-88', 'mbpp-61', 'mbpp-62', 'mbpp-63'])
  const shared = [...original, ...extra, ...fresh]
  assert.equal(new Set(shared.map(t => t.id)).size, 62)
  assert.ok(!shared.some(t => t.nativeTool || t.id.startsWith('probe-')))
  assert.deepEqual(tasks(extra.map(t => t.id)), extra)
  assert.deepEqual(tasks(fresh.map(t => t.id)), fresh)
})

test('paired type controls distinguish integer values from zero-padded identifiers', {
  skip: process.platform !== 'darwin' && 'candidate grading requires macOS Seatbelt'
}, t => {
  for (const task of tasks(['probe-integer', 'probe-identifier'])) {
    const dir = folder(t)
    const signature = task.files[task.output].split('\n')[0]
    const check = expression => {
      const source = signature + '\n    code = "".join(f"{n:02d}" for n in groups)\n    return ' + expression + '\n'
      writeFileSync(join(dir, task.output), source)
      return grade(task, dir)
    }
    const numeric = task.id === 'probe-integer'
    assert.equal(check('code'), numeric ? 'tests' : 'pass')
    assert.equal(check('int(code)'), numeric ? 'pass' : 'tests')
    assert.equal(check('float(code)'), 'tests')
    assert.equal(check('str(int(code))'), 'tests')
  }
})

test('local grading checks value types and exact bytes', t => {
  for (const task of [...transferOffice, ...holdoutOffice]) {
    const root = folder(t)
    for (const [name, text] of Object.entries(task.files)) writeFileSync(join(root, name), text)
    const file = join(root, task.output)
    const json = task.output.endsWith('.json')
    const correct = json ? JSON.stringify(task.expected) : task.expected
    writeFileSync(file, correct)
    assert.equal(grade(task, root), 'pass', task.id)
    writeFileSync(file, json ? JSON.stringify(correct) : correct.trimEnd())
    assert.equal(grade(task, root), 'value', task.id)
  }
})

test('holdout expectations independently reconcile signed amounts, offsets and allocations', () => {
  const cases = Object.fromEntries(holdoutOffice.map(t => [t.id, t]))
  const rounding = cases['check-rounding']
  const values = rounding.files['rows.tsv'].trim().split('\n').slice(1).map(row => row.split('\t').map(Number))
  const tax = values.map(([n, rate]) => Math.sign(n) * Math.floor((Math.abs(n) * rate + 5000) / 10000))
  assert.deepEqual(rounding.expected, { tax, gross: values.reduce((sum, [n], i) => sum + n + tax[i], 0) })
  const expiry = cases['check-expiry']
  const at = Date.parse(expiry.files['cutoff.txt'])
  const active = expiry.files['windows.csv'].trim().split('\n').slice(1).map(r => r.split(','))
    .filter(([, start, end]) => Date.parse(start) <= at && at < Date.parse(end))
    .map(([id, , end]) => [id, (Date.parse(end) - at) / 60000])
    .sort(([a, x], [b, y]) => x - y || a.localeCompare(b))
  assert.deepEqual(expiry.expected, active)
  const allocation = cases['check-allocation']
  const { total_cents: total, priority } = JSON.parse(allocation.files['order.json'])
  const shares = allocation.files['shares.tsv'].trim().split('\n').slice(1)
    .map(r => r.split('\t')).filter(([, , state]) => state === 'yes')
  const units = shares.reduce((sum, [, weight]) => sum + Number(weight), 0)
  const awarded = Object.fromEntries(shares.map(([key, weight]) => [key, Math.floor(total * weight / units)]))
  const left = total - Object.values(awarded).reduce((a, b) => a + b)
  shares.sort(([a, x], [b, y]) => (total * y % units) - (total * x % units) || priority.indexOf(a) - priority.indexOf(b))
  for (const [team] of shares.slice(0, left)) awarded[team]++
  assert.deepEqual(allocation.expected, awarded)
  const schedule = cases['check-amendment']
  assert.equal(schedule.expected, schedule.files['schedule.md'].replace(/\| R1 \| 11-15 \| 文 \|\n(?=[^#]*$)/,
    '| R1 | 11-19 | 李 |\n'))
  assert.notEqual(schedule.expected, schedule.files['schedule.md'])
})

test('request diagnostics only record whitelisted categories, never content', () => {
  const flags = {}
  const calls = ['read_workspace_file', 'edit_workspace_file', 'private-name', 'finish_task'].map(name =>
    ({ function: { name, arguments: 'private arguments' } }))
  for (const reason of ['tool_calls', 'private-data']) {
    readUsage(JSON.stringify({ choices: [{ delta: { content: 'private', tool_calls: calls }, finish_reason: reason }] }), false, flags)
  }
  assert.deepEqual(flags, { read: true, write: true, finishTask: true, finish: 'tool_calls' })
})

test('office diagnostics never include actual paths or candidate contents', () => {
  const flags = args => officeSignals([{ role: 'assistant', tool_calls: [{ function: {
    name: 'local_write_file', arguments: JSON.stringify(args)
  } }] }], '/work')
  const data = { type: 'pptx', expected_slide_count: 1, slides: [{ title: 'private' }] }
  assert.deepEqual(flags({ file_path: '/work/one.pptx', office_data: data }), { slideCountDeclared: true })
  assert.deepEqual(flags({ file_path: '/elsewhere/two.pptx', office_data: data }),
    { unmatchedDirectory: true, slideCountDeclared: true })
  assert.deepEqual(flags({ file_path: 'two.pptx', office_data: { type: 'private' } }), { invalidOfficeType: true })
})

test('summary checks per-request sums against totals', () => {
  const step = { http: 200, input: 100, cached: 25, output: 30 }
  const row = { ...step, task: 'launcher', model, repeat: 1, domain: 'coding', status: 'ok', grade: 'pass',
    requests: 1, steps: [step], budget: 200, elapsedMs: 100 }
  const check = overrides => summarize([{ ...row, agent: 'baseline' }, { ...row, agent: 'worldbase', ...overrides }]).ok
  assert.equal(check({}), true)
  const timeout = { ...row, agent: 'pi', status: 'timeout', elapsedMs: 180005 }
  const timed = summarize([timeout]).results[0]
  assert.deepEqual([timed.samples, timed.passed, timed.tokens, timed.over], [1, 0, 130, 1])
  assert.equal(summarize([{ ...timeout, failure: 'transport' }]).results[0].samples, 0)
  assert.equal(check({ requests: 2 }), false)
  assert.equal(check({ input: 90 }), false)
  assert.equal(check({ steps: [{ ...step, http: 429 }] }), false)
})

test('relay rejects unauthenticated traffic, serializes helpers and stops at the budget', async () => {
  let calls = 0
  const proxy = await relay({ agent: 'worldbase', apiKey: 'provider-only', budget: 12, send: async (url, options) => {
    calls++
    assert.match(url, /^https:\/\/opencode\.ai\//)
    assert.equal(options.headers.authorization, 'Bearer provider-only')
    await new Promise(resolve => setTimeout(resolve, 25))
    return Response.json({ usage: { prompt_tokens: 10, completion_tokens: 3, prompt_tokens_details: { cached_tokens: 8 } } })
  } })
  const post = async (key, engine = model) => {
    const res = await fetch(proxy.baseURL + '/chat/completions', { method: 'POST', headers: { authorization: 'Bearer ' + key },
      body: JSON.stringify({ model: engine, messages: [{ role: 'user', content: 'fixture' }] }) })
    await res.text()
    return res.status
  }
  let record
  try {
    assert.equal(await post('other'), 403)
    assert.equal(await post(proxy.key, 'wrong-model'), 400)
    assert.deepEqual((await Promise.all([post(proxy.key), post(proxy.key)])).sort(), [200, 400])
  } finally { record = await proxy.close() }
  assert.equal(calls, 1)
  assert.deepEqual([record.over, record.requests, record.input, record.output, record.cached], [true, 1, 10, 3, 8])
  assert.doesNotMatch(JSON.stringify(record), /provider-only|fixture/)
})

test('closing a job drains admitted usage without admitting queued jobs', async () => {
  const started = Promise.withResolvers()
  const release = Promise.withResolvers()
  let calls = 0
  const proxy = await relay({ agent: 'worldbase', apiKey: 'parent', budget: 1000, send: async () => {
    calls++
    started.resolve()
    await release.promise
    return Response.json({ usage: { prompt_tokens: 18, completion_tokens: 5, prompt_cache_hit_tokens: 7 } })
  } })
  const post = () => fetch(proxy.baseURL + '/chat/completions', {
    method: 'POST', headers: { authorization: 'Bearer ' + proxy.key }, body: JSON.stringify({ model })
  }).catch(() => {})
  const first = post()
  await started.promise
  const second = post()
  await new Promise(resolve => setTimeout(resolve, 15))
  const result = proxy.close()
  release.resolve()
  const record = await result
  await Promise.all([first, second])
  assert.deepEqual([calls, record.requests, record.input, record.output, record.cached], [1, 1, 18, 5, 7])
  assert.equal(record.failure, undefined)
})
