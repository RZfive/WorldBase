// Continuations must refer to the same text. A fresh doc_parse must still
// work after a revision. Do not use file metadata or a shared CLI process.
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import { finish, replay } from './offline-cli.mjs'
import { assemble } from './office-windows.mjs'

function cases (root) {
  const data = execFileSync('/usr/bin/python3', ['-B', join(import.meta.dirname, 'office_versions.py'), root],
    { encoding: 'utf8', maxBuffer: 4 * 1024 * 1024, timeout: 45000 })
  const specs = data.trim().split('\n').map(s => JSON.parse(s))
  assert.equal(specs.length, 8)
  return specs
}

async function read (file, name, input) {
  const done = []
  const bytes = readFileSync(file)
  try {
    const run = await replay({ after: f => done.push(f) }, {
      id: name, nativeTool: 'doc_parse', files: { [name]: bytes },
      prompt: 'Continue reading this document. Do not change the source.',
    }, () => [['doc_parse', { path: name, ...input }], finish])
    const content = run.requests[1].messages.findLast(m => m.role === 'tool').content
    assert.ok([...content].length <= 30000)
    assert.ok(readFileSync(join(run.workspace, name)).equals(bytes))
    if (/Document paragraphs changed during pagination\./.test(content)) {
      assert.ok(!content.includes('paragraphItems') && /restart doc_parse/.test(content))
      return null
    }
    const page = JSON.parse(content)
    assert.equal(page.view, 'paragraphs')
    return page
  } finally { for (const f of done) f() }
}

async function finishSequence (root, variant, spec, pages, expected) {
  const { name, kind } = spec
  const seen = new Set()
  const fetch = input => read(join(root, variant, name), name, input)
  if (!pages.length) pages.push(await fetch({ paragraph_start: 0 }))
  while (pages.at(-1)?.next) {
    const { next } = pages.at(-1)
    const key = JSON.stringify(next)
    assert.ok(!seen.has(key) && pages.length < 12)
    seen.add(key)
    pages.push(await fetch(next))
  }
  return { count: pages.length, exact: pages.at(-1) !== null &&
    isDeepStrictEqual(assemble(pages, kind).rows, expected) }
}

export async function runVersions ({ sample = false, emit = () => {} } = {}) {
  assert.equal(process.platform, 'darwin')
  assert.ok(process.env.WORLDBASE_BENCH_BIN)
  const root = mkdtempSync('/private/tmp/wb-versions-')
  try {
    const rows = []
    for (const spec of cases(root)) {
      const { name, kind } = spec
      if (sample && !name.startsWith('wide.')) continue
      const source = createHash('sha256').update(JSON.stringify(spec.rows)).digest('hex')
      const first = await read(join(root, 'base', name), name, {})
      assert.ok(first.next)
      const same = await finishSequence(root, 'same', spec, [first], spec.rows)
      const blocked = [], resumed = []
      for (const variant of ['first', 'last']) {
        const result = await read(join(root, variant, name), name, first.next)
        blocked.push(result === null)
        const expected = structuredClone(spec.rows)
        const text = expected.at(variant === 'first' ? 0 : -1)
        text[2] = '改' + [...text[2]].slice(1).join('')
        resumed.push((await finishSequence(root, variant, spec, [], expected)).exact)
      }
      const row = { name, kind, source, paragraphs: spec.rows.length, pages: same.count,
        stable: same.exact, blocked, resumed }
      rows.push(row)
      emit(row)
    }
    return rows
  } finally { rmSync(root, { recursive: true, force: true }) }
}

if (process.argv[1] === import.meta.filename) {
  await runVersions({ sample: process.argv.includes('--sample'), emit: row => console.log(JSON.stringify(row)) })
}
