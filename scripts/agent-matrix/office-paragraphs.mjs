// Compare actual model-visible tool messages to an independent paragraph map.
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { parseArgs } from 'node:util'
import { finish, replay } from './offline-cli.mjs'
import { data } from './tasks.mjs'

const sha = x => createHash('sha256').update(x).digest('hex')
const keyFor = (page, index) => JSON.stringify([page, index])

function ref (...args) {
  const p = spawnSync('/usr/bin/python3', ['-B', join(import.meta.dirname, 'office_paragraphs.py'), ...args],
    { encoding: 'utf8', timeout: 30000, maxBuffer: 2 * 1024 * 1024 })
  assert.equal(p.status, 0, p.stderr.slice(-300))
  return p.stdout.trim().split('\n').map(s => JSON.parse(s))
}

export function scoreRead ({ key, input, kind, pages, rows, empty }, parsed) {
  const readable = parsed?.kind === kind && (kind === 'docx'
    ? Array.isArray(parsed.paragraphs) && Array.isArray(parsed.paragraphMetadata)
    : Array.isArray(parsed.items))
  const actual = []
  if (readable && kind === 'docx') {
    assert.equal(parsed.paragraphs.length, parsed.paragraphMetadata.length)
    parsed.paragraphs.forEach((s, i) => actual.push([1, parsed.paragraphMetadata[i].docxParagraphIndex, s]))
  } else if (readable) {
    assert.equal(parsed.slides, parsed.items.length)
    for (const [i, page] of parsed.items.entries()) {
      assert.equal(page.number, i + 1)
      for (const p of page.paragraphItems) actual.push([page.number, p.paragraphIndex, p.text])
    }
  }
  const values = new Map(actual.map(([p, i, t]) => [keyFor(p, i), t]))
  assert.equal(values.size, actual.length)
  const found = rows.filter(([p, i]) => values.has(keyFor(p, i)))
  const exact = found.filter(([p, i, t]) => values.get(keyFor(p, i)) === t)
  const controls = list => list.filter(([, , t]) => /[\n\t]/.test(t)).length
  const reported = !readable ? null : kind === 'docx' ? 1 : parsed.slides
  return { key, input, kind, pages, empty, paragraphs: rows.length, controls: controls(rows),
    edits: rows.filter(([, , t, target]) => t !== target).length, readable, reported,
    located: found.length, extra: actual.length - found.length, exact: exact.length, controlsExact: controls(exact) }
}

async function one (t, path, spec) {
  const { kind, input, rows } = spec
  const source = readFileSync(path)
  assert.equal(sha(source), input)
  const name = 'input.' + kind
  const ops = rows.filter(([, , a, b]) => a !== b).map(([slide, paragraphIndex, expectBefore, afterText]) => ({
    op: kind + '_replace_text', ...kind === 'pptx' && { slide }, paragraphIndex, expectBefore, afterText
  }))
  const task = { id: spec.key, files: { [name]: source }, nativeTool: 'doc_parse,doc_draft',
    prompt: 'Read the document. If revisions were requested, prepare a draft and keep the source unchanged.' }
  const run = await replay(t, task, root => [
    ['doc_parse', { path: name }],
    ...(ops.length ? [['doc_draft', { kind, file_path: join(root, name), ops }]] : []), finish,
  ])
  assert.equal(sha(readFileSync(join(run.workspace, name))), input)
  const messages = run.requests[1].messages.filter(m => m.role === 'tool')
  assert.equal(messages.length, 1)
  let parsed
  try { parsed = JSON.parse(messages[0].content) } catch { parsed = null }
  const row = scoreRead(spec, parsed)
  const dir = join(run.workspace, '.worldbase', 'document-drafts')
  const drafts = existsSync(dir) ? readdirSync(dir).filter(n => n.endsWith('.' + kind)) : []
  assert.ok(drafts.length <= (ops.length ? 1 : 0))
  let draft = null
  if (drafts.length) {
    const [details] = ref('verify', path, join(dir, drafts[0]))
    draft = details
  }
  return { ...row, draft }
}

export async function runOffice ({ sample = false, observe = () => {} } = {}) {
  assert.equal(process.platform, 'darwin')
  assert.ok(process.env.WORLDBASE_BENCH_BIN)
  const dir = mkdtempSync('/private/tmp/wb-office-')
  try {
    const specs = ref('prepare', data, dir)
    assert.equal(specs.length, 114)
    const result = []
    for (const [i, spec] of specs.entries()) {
      if (sample && !/\/(tab-stops\.docx|txt-text\.pptx|no-slides\.pptx|par-known-paragraphs\.docx)$/.test(spec.key)) continue
      const hooks = []
      try {
        const row = await one({ after: fn => hooks.push(fn) }, join(dir, i + '.' + spec.kind), spec)
        result.push(row)
        observe(row)
      } finally { for (const fn of hooks) fn() }
    }
    return result
  } finally { rmSync(dir, { recursive: true, force: true }) }
}

if (process.argv[1] === import.meta.filename) {
  const { values } = parseArgs({ options: { sample: { type: 'boolean' } } })
  await runOffice({ ...values, observe: row => console.log(JSON.stringify(row)) })
}
