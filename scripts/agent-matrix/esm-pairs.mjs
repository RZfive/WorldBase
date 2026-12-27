// Replay a good and an intentionally inconsistent pair of saved modules.
// The real Node linker checks names only. Neither module is evaluated.
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { parseArgs } from 'node:util'
import vm from 'node:vm'
import { data } from './tasks.mjs'
import { finish, replay } from './offline-cli.mjs'

export const methods = ['provider-first', 'consumer-first', 'batch']

export function samples () {
  const p = spawnSync('python3', ['-B', join(import.meta.dirname, 'esm_pairs.py'), data], {
    encoding: 'utf8', maxBuffer: 4 * 1024 * 1024, timeout: 30000
  })
  assert.equal(p.status, 0, 'Pinned polyglot.tar.gz required')
  const all = JSON.parse(p.stdout)
  const omitted = all.filter(x => !/^export\b/m.test(x.provider))
  assert.deepEqual(omitted.map(x => x.name), ['parallel-letter-frequency', 'word-search'])
  assert.ok(omitted.every(x => /\bexports\b/.test(x.provider)))
  const selected = all.filter(x => !omitted.includes(x))
  assert.equal(selected.length, 46)
  return selected.map(({ name, suite, imports, provider }, i) => {
    assert.match(name, /^[a-z0-9-]+$/)
    assert.match(imports, /^\{\s*[\w$]+(?:,\s*[\w$]+)*\s*\}$/)
    const source = name + '.mjs'
    const consumer = name + '.spec.mjs'
    const original = suite.replace("'./" + name + "'", "'./" + source + "'")
    const local = imports.match(/[\w$]+/)[0]
    const kind = i % 2 ? 'named' : 'default'
    const mutation = imports.replace(local, (kind === 'named' ? 'missingBinding' : 'default') + ' as ' + local)
    const changed = original.replace('import ' + imports, 'import ' + mutation)
    assert.notEqual(original, changed)
    assert.ok(!provider.includes('missingBinding'))
    return { name, source, consumer, original, changed, provider, kind, order: methods[i % methods.length] }
  })
}

export async function link (sample, broken) {
  const { original, changed, provider, source, consumer, kind } = sample
  const context = vm.createContext(Object.create(null))
  const file = new vm.SourceTextModule(provider, { context, identifier: source })
  const suite = new vm.SourceTextModule(broken ? changed : original, { context, identifier: consumer })
  let requests = 0
  const result = suite.link(specifier => {
    requests++
    assert.equal(specifier, './' + source)
    return file
  })
  if (broken) {
    await assert.rejects(result, e => e.name === 'SyntaxError' &&
      e.message.includes("does not provide an export named '" + (kind === 'named' ? 'missingBinding' : 'default') + "'"))
  } else {
    await result
    assert.equal(suite.status, 'linked')
  }
  assert.equal(requests, 1)
  assert.notEqual(file.status, 'evaluated')
  assert.notEqual(suite.status, 'evaluated')
}

// Cached native tool receipts remain byte-identical. Count annotations
// delivered in THIS model turn as well, and only those tied to its call IDs.
export function reviews (messages) {
  const i = messages.findLastIndex(m => m.role === 'assistant')
  assert.ok(i >= 0)
  const ids = new Set(messages[i].tool_calls.map(c => c.id))
  const observed = new Set()
  const collect = (id, fields) => {
    if (ids.has(id) && typeof fields?.output_review === 'string' &&
        fields.output_review.startsWith('Check the import on line ')) observed.add(fields.output_review)
  }
  for (const m of messages.slice(i + 1)) {
    if (m.role === 'tool') collect(m.tool_call_id, JSON.parse(m.content))
    if (m.role !== 'user' || !m.content.startsWith('[WB_LOCAL_REQUEST_ANNOTATIONS]') || !m.content.includes('\n')) continue
    const notes = JSON.parse(m.content.slice(m.content.indexOf('\n') + 1))
    for (const n of notes.tool_result_annotations ?? []) collect(n.tool_use_id, n.fields)
  }
  return [...observed]
}

const save = (file, content) => ['write_workspace_file', { file_path: file, content }]

async function one (t, sample, broken) {
  const { name, original, changed, provider, source, consumer, order, kind } = sample
  const task = { id: 'esm-' + name, files: {}, prompt: 'Save the two supplied JavaScript modules in ' + source +
    ' and ' + consumer + '. Keep the supplied files unchanged. Do not run programs.' }
  const body = broken ? changed : original
  const a = save(source, provider)
  const b = save(consumer, body)
  const steps = order === 'batch' ? [{ batch: [a, b] }] : order === 'consumer-first' ? [b, a] : [a, b]
  const { requests, code, report, workspace } = await replay(t, task, () => [...steps, finish])
  assert.ok(report.done && code === 0)
  for (const [file, text] of [[source, provider], [consumer, body]]) {
    assert.equal(readFileSync(join(workspace, file), 'utf8'), text)
  }
  const notes = reviews(requests.at(-1).messages)
  assert.ok(notes.length <= 1)
  const noted = notes.some(note => note.includes('line 1 of ' + consumer) && note.includes('snapshot of ' + source))
  return { name, order, mutation: broken ? kind : null, linked: !broken, flagged: notes.length === 1, located: noted }
}

export async function run (options, observe) {
  const rows = []
  const cases = samples()
  for (const [i, s] of cases.entries()) {
    for (const broken of i % 2 ? [true, false] : [false, true]) {
      await link(s, broken)
      if (options.linkOnly) continue
      const hooks = []
      try {
        const row = await one({ after: f => hooks.push(f) }, s, broken)
        rows.push(row)
        observe(row)
      } finally { for (const hook of hooks) hook() }
    }
    if (options.sample) break
  }
  return rows
}

if (process.argv[1] === import.meta.filename) {
  const { values } = parseArgs({ options: { 'link-only': { type: 'boolean' }, sample: { type: 'boolean' } } })
  const linkOnly = !!values['link-only']
  assert.ok(linkOnly || (process.platform === 'darwin' && process.env.WORLDBASE_BENCH_BIN))
  assert.ok(vm.SourceTextModule, 'Use node --experimental-vm-modules')
  await run({ linkOnly, sample: values.sample }, row => console.log(JSON.stringify(row)))
  if (linkOnly) console.log('ES module pairs checked')
}
