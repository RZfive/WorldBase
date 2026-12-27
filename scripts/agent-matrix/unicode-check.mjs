// UCD 16.0.0 data only. All code in the sandbox is generated here. The oracle
// runs the same JS with Node directly, without the WorldBase agent or network.
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { basename, join } from 'node:path'
import { independent } from './compiled-cli.mjs'
import { deliver } from './delivery-cli.mjs'
import { data } from './tasks.mjs'

const lock = JSON.parse(readFileSync(new URL('unicode.lock.json', import.meta.url)))
const sha = bytes => createHash('sha256').update(bytes).digest('hex')
const title = 'Unicode 16.0.0'
const target = 'text.mjs'
const source = 'text.test.mjs'
const flags = ['--test', '--test-reporter=tap', source]

function string (codes) {
  assert.match(codes, /^[A-F0-9]{4,6}( [A-F0-9]{4,6})*$/)
  return String.fromCodePoint(...codes.split(' ').map(h => parseInt(h, 16)))
}

export function vectors (entry) {
  const bytes = readFileSync(join(data, 'unicode16', basename(entry.path)))
  assert.equal(sha(bytes), entry.sha256)
  const rows = []
  for (const [i, line] of bytes.toString('utf8').split(/\r?\n/).entries()) {
    const raw = line.split('#')[0].trim()
    if (!raw || raw.startsWith('@')) continue
    let values
    if (entry.name === 'normalize') {
      const columns = raw.split(';')
      assert.equal(columns.pop(), '')
      assert.equal(columns.length, 5)
      values = columns.map(s => string(s.trim()))
    } else {
      assert.ok(raw.startsWith('÷ ') && raw.endsWith(' ÷'))
      values = raw.slice(2, -2).split(' ÷ ').map(s => string(s.replaceAll(' × ', ' ')))
    }
    rows.push([title + ' ' + entry.name + ' line ' + (i + 1) + ' ' + raw, values])
  }
  assert.equal(rows.length, entry.rows)
  return rows
}

function fixture (name, rows, mode) {
  const norm = name === 'normalize'
  const input = norm ? rows[0][1][0] : rows[0][1].join('')
  const mutant = mode === 'broken' ? 'if (s === ' + JSON.stringify(input) + ') return null\n' : ''
  const content = norm
    ? 'export function project(s, form) {\n' + mutant + 'return s.normalize(form)\n}\n'
    : "const engine = new Intl.Segmenter('en', { granularity:" + JSON.stringify(name) + ' })\n' +
      'export function project(s) {\n' + mutant + 'return Array.from(engine.segment(s), t => t.segment)\n}\n'
  const check = norm
    ? [
        "  for (const [form, columns] of [['NFC',[1,1,1,3,3]], ['NFD',[2,2,2,4,4]],",
        "      ['NFKC',[3,3,3,3,3]], ['NFKD',[4,4,4,4,4]]]) {",
        '    values.forEach((s, i) => assert.equal(project(s, form), values[columns[i]]))',
        '  }'
      ] : ["  assert.deepEqual(project(values.join('')), values)"]
  const options = JSON.stringify({ skip: mode === 'skip', todo: mode === 'todo' })
  const code = [
    "import { test } from 'node:test'",
    "import assert from 'node:assert/strict'",
    "import { readFileSync } from 'node:fs'",
    "import { project } from './text.mjs'",
    "const rows = JSON.parse(readFileSync('vectors.json','utf8'))",
    mode === 'oversize' ? "console.log('x'.repeat(1048576))" : '',
    'function check(values) {', ...check, '}',
    'const opts = ' + options,
    'test(rows[0][0], opts, () => check(rows[0][1]))',
    'for (const [title, values] of rows.slice(1)) test(title, opts, () => check(values))', ''
  ].join('\n')
  return { target, content, files: { [source]: code, 'vectors.json': JSON.stringify(rows) } }
}

export async function observe (name, start, rows, mode) {
  const spec = fixture(name, rows, mode)
  const files = { ...spec.files, [target]: spec.content }
  const direct = await independent(files, {}, [process.execPath, ...flags])
  const count = key => {
    const values = [...direct.stdout.matchAll(new RegExp('^# ' + key + ' (\\d+)$', 'gm'))]
    assert.equal(values.length, 1, key + ' ' + direct.stderr.slice(-120))
    return Number(values[0][1])
  }
  const passed = count('pass'), skipped = count('skipped'), todo = count('todo'), failed = count('fail')
  assert.equal(count('tests'), rows.length)
  assert.equal(passed + skipped + todo + failed, rows.length)
  assert.equal(direct.status, failed ? 1 : 0)
  const over = Buffer.byteLength(direct.stdout) > 1024 * 1024
  assert.equal(over, mode === 'oversize')
  const { done, raw } = await deliver(spec)
  const receipt = JSON.parse(raw)
  assert.equal(receipt.outcomes.length, 1)
  const [test] = receipt.outcomes
  assert.equal(test.program, 'node')
  assert.deepEqual(test.args, flags)
  assert.equal(test.kind, 'test')
  assert.equal(test.exitCode, direct.status)
  assert.ok(!test.timedOut && !test.cancelled)
  assert.equal(receipt.passed, test.passed)
  return { name, start, rows: rows.length, mode, source: sha(JSON.stringify(files)),
    passed, skipped, todo, failed, over, accepted: receipt.passed, done,
    bounded: [...raw].length <= 30000, summary: ['tests ' + rows.length, 'pass ' + passed, 'fail ' + failed]
      .every(field => test.stdout.split(/\r?\n/).includes('# ' + field)) }
}

export async function runUnicode ({ sample = false, emit = () => {} } = {}) {
  assert.equal(process.versions.unicode, '16.0')
  const runs = []
  for (const entry of lock) {
    if (sample && entry.name !== 'grapheme') continue
    const rows = vectors(entry)
    const size = entry.name === 'normalize' ? 1000 : rows.length
    for (let i = 0; i < rows.length; i += size) {
      const batch = rows.slice(i, i + size)
      const modes = i === 0 ? ['runtime', 'broken', 'skip', 'todo', 'oversize'] : ['runtime']
      for (const mode of modes) {
        const row = await observe(entry.name, i, batch, mode)
        runs.push(row)
        emit(row)
      }
    }
  }
  return runs
}

if (process.argv[1] === import.meta.filename) {
  await runUnicode({ sample: process.argv.includes('--sample'), emit: r => console.log(JSON.stringify(r)) })
}
