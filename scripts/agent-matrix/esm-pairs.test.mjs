import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import test from 'node:test'
import { data } from './tasks.mjs'
import { finish, replay } from './offline-cli.mjs'
import { replayVerification } from './verification-replay.mjs'
import { methods, reviews } from './esm-pairs.mjs'
import { config, digest } from './projects.mjs'

const cli = process.platform !== 'darwin' || !process.env.WORLDBASE_BENCH_BIN
const corpus = !existsSync(join(data, 'polyglot.tar.gz'))
const save = (file, content) => ['write_workspace_file', { file_path: file, content }]
const note = /Check the import on line \d+ of /
const last = (r, i) => r.requests[i].messages.at(-1).content

test('a broken import is advisory until the next verified pair, even with default or renamed exports', { skip: cli }, async t => {
  for (const kind of ['mjs', 'ts', 'js']) {
    const a = 'rates.' + kind
    const b = 'total.' + kind
    const task = { id: 'review-pair', files: {}, prompt: 'Implement the pricing API across ' + a + ' and ' + b + '. Do not run commands.' }
    const consumer = save(b, "// billing\nimport {\n price as fee\n} from './" + a + "';\nexport const total = x => x * fee\n")
    const wrong = save(a, 'export default 3\n')
    const fixed = save(a, 'const unit = 3; export { unit as price }\n')
    const r = await replay(t, task, () => [consumer, wrong, fixed, finish])
    assert.equal(r.report.done, true)
    assert.ok(last(r, 2).includes('Check the import on line 3 of ' + b + '.'))
    assert.doesNotMatch(last(r, 3), note)
    assert.equal(readFileSync(join(r.workspace, a), 'utf8'), fixed[1].content)
    const between = await replay(t, task, () => [wrong, ['read_workspace_file', { file_path: a }], consumer, finish])
    assert.doesNotMatch(JSON.stringify(between.requests), note)
  }
})

test('a native node:test load failure identifies the module or import before checking the repair', { skip: cli }, async t => {
  const spec = "import test from 'node:test'\nimport {fee} from './rates.mjs'\ntest('price',()=>{ if (fee !== 3) throw Error('bad price') })\n"
  for (const [source, filename, line, message] of [
    ['export const other = 3', 'cart.test.mjs', 2, /does not provide an export named 'fee'/],
    ['export const fee = ;', 'rates.mjs', 2, /SyntaxError: Unexpected token/],
    ["export const fee = 3\nthrow new TypeError('invalid')", 'rates.mjs', 3, /TypeError: invalid/]
  ]) {
    const task = { id: 'loader', files: { 'cart.test.mjs': spec }, projectChecks: true, requireVerification: true,
      prompt: 'Implement fee in rates.mjs. Check the supplied tests and repair any errors.' }
    const write = body => save('rates.mjs', '// rates\n' + body + '\n')
    const verify = ['coding_verify', {}]
    const r = await replayVerification(t, task, () => [write(source), verify, finish, write('export const fee = 3'), verify, finish])
    assert.equal(r.code, 0)
    assert.equal(r.report.done, true)
    const first = JSON.parse(last(r, 2))
    assert.equal(first.passed, false)
    assert.deepEqual(first.diagnostics.map(d => d.code), ['NODE_TEST_FAILURE'])
    const [d] = first.diagnostics
    assert.equal(d.file, join(r.workspace, filename))
    assert.equal(d.line, line)
    assert.ok(d.column > 1)
    assert.match(d.message, message)
    assert.equal(JSON.parse(last(r, 5)).passed, true)
    assert.equal(readFileSync(join(r.workspace, 'cart.test.mjs'), 'utf8'), spec)
  }
})

test('the Node linker independently accepts 46 original pairs and rejects all deliberate mismatches', { skip: corpus }, () => {
  const check = spawnSync(process.execPath, ['--experimental-vm-modules', '--no-warnings',
    join(import.meta.dirname, 'esm-pairs.mjs'), '--link-only'], { encoding: 'utf8', timeout: 60000 })
  assert.equal(check.status, 0)
  assert.equal(check.stdout.trim(), 'ES module pairs checked')
})

test('only active import warnings count, including fresh request annotations and excluding source text', () => {
  const fields = { output_review: 'Check the import on line 1 of a.mjs.' }
  const call = { role: 'assistant', tool_calls: [{ id: 'cur' }] }
  const note = id => ({ role: 'user', content: '[WB_LOCAL_REQUEST_ANNOTATIONS] Next call only.\n' +
    JSON.stringify({ tool_result_annotations: [{ tool_use_id: id, fields }] }) })
  const tool = data => ({ role: 'tool', tool_call_id: 'cur', content: JSON.stringify(data) })
  const cases = [note('cur'), call, tool({ after_content: fields.output_review }), note('old')]
  assert.deepEqual(reviews(cases), [])
  assert.deepEqual(reviews([call, tool(fields)]), [fields.output_review])
  assert.deepEqual(reviews([...cases, note('cur')]), [fields.output_review])
  assert.deepEqual(reviews([call, tool(fields), note('cur')]), [fields.output_review])
})

const root = new URL('../../docs/evals/agent-esm-2026-12-26/', import.meta.url)
const metadata = JSON.parse(readFileSync(new URL('manifest.json', root)))
const read = tag => readFileSync(new URL(tag + '.jsonl', root), 'utf8')
const rows = tag => read(tag).trim().split('\n').map(s => JSON.parse(s))

test('the ES module comparison includes all direct pairs and both saves under the same schedule', () => {
  const builds = JSON.parse(readFileSync(new URL('../agent-reliability-2026-12-26/manifest.json', root)))
  assert.equal(metadata.archive, config().archive)
  assert.equal(metadata.model, null)
  assert.equal(metadata.archivePairs, 49)
  assert.deepEqual(metadata.excluded, ['grep', 'parallel-letter-frequency', 'word-search'])
  assert.equal(metadata.pairs, 46)
  assert.deepEqual(Object.keys(metadata.sources), [
    'esm-pairs.mjs', 'esm_pairs.py', 'offline-cli.mjs', 'agents.mjs', 'relay.mjs',
    'tasks.mjs', 'public_cases.py', 'hard_code.py'
  ])
  for (const [file, hash] of Object.entries(metadata.sources)) {
    assert.equal(digest(readFileSync(new URL(file, import.meta.url))), hash)
  }
  const names = [...new Set(rows('c65').map(r => r.name))]
  assert.deepEqual(names, names.slice().sort())
  assert.equal(names.length, metadata.pairs)
  for (const tag of ['c65', 'c66']) {
    assert.equal(metadata.runs[tag].binary, builds.binaries[tag.toUpperCase()])
    assert.equal(digest(read(tag)), metadata.runs[tag].rows)
    const expected = names.flatMap((name, i) => (i % 2 ? [true, false] : [false, true]).map(broken => ({
      name, order: methods[i % 3], mutation: broken ? (i % 2 ? 'named' : 'default') : null,
      linked: !broken, flagged: tag === 'c66' && broken, located: tag === 'c66' && broken
    })))
    assert.deepEqual(rows(tag), expected)
  }
})

test('the current CLI reproduces the archived pairing from the pinned JavaScript modules', { skip: cli || corpus }, () => {
  const rerun = spawnSync(process.execPath, ['--experimental-vm-modules', '--no-warnings',
    join(import.meta.dirname, 'esm-pairs.mjs')], { encoding: 'utf8', timeout: 240000, killSignal: 'SIGKILL' })
  assert.equal(rerun.status, 0)
  assert.equal(rerun.stdout, read('c66'))
})
