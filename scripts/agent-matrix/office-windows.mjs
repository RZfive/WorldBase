// Read what the CLI actually returns, including any generic truncation.
// Every follow-up is a fresh read of identical bytes. The draft uses a
// position and text obtained from the tool instead of the reference map.
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { isDeepStrictEqual, parseArgs } from 'node:util'
import { finish, replay } from './offline-cli.mjs'

const sha = bytes => createHash('sha256').update(bytes).digest('hex')
const marker = 'Target-Pending'
const lookup = { find_text: 'target-pending' }

function oracle (...args) {
  const p = spawnSync('/usr/bin/python3', ['-B', join(import.meta.dirname, 'office_windows.py'), ...args],
    { encoding: 'utf8', timeout: 30000, maxBuffer: 4 * 1024 * 1024 })
  assert.equal(p.status, 0, p.stderr.slice(-300))
  return p.stdout.trim().split('\n').map(s => JSON.parse(s))
}

function* items (parsed) {
  if (parsed.view === 'paragraphs') yield* parsed.paragraphItems
  else if (parsed.kind === 'docx') {
    assert.equal(parsed.paragraphs.length, parsed.paragraphMetadata.length)
    for (const [i, text] of parsed.paragraphs.entries()) {
      yield { paragraphIndex: parsed.paragraphMetadata[i].docxParagraphIndex, text }
    }
  } else {
    for (const s of parsed.items) {
      for (const p of s.paragraphItems) yield { ...p, slide: s.number }
    }
  }
}

export function assemble (pages, kind) {
  const rows = []
  let partial = null
  let chunks = 0
  for (const [i, parsed] of pages.entries()) {
    assert.equal(parsed.kind, kind)
    assert.equal(parsed.next != null, i !== pages.length - 1)
    if (parsed.view === 'paragraphs') assert.equal(parsed.complete, parsed.next === null)
    for (const it of items(parsed)) {
      const pos = [kind === 'docx' ? 1 : it.slide, it.paragraphIndex]
      assert.ok(pos.every(Number.isSafeInteger) && pos[0] >= 1 && pos[1] >= 0)
      assert.equal(typeof it.text, 'string')
      if (it.partial) {
        chunks++
        partial ??= { pos, parts: [], n: 0, length: it.totalChars }
        assert.deepEqual(partial.pos, pos)
        assert.equal(it.charStart, partial.n)
        assert.equal(it.totalChars, partial.length)
        partial.n += [...it.text].length
        assert.ok(it.charEnd === partial.n && it.charStart < it.charEnd && it.charEnd <= partial.length)
        partial.parts.push(it.text)
        if (it.charEnd === partial.length) {
          rows.push([...pos, partial.parts.join('')])
          partial = null
        }
      } else {
        assert.equal(partial, null)
        rows.push([...pos, it.text])
      }
    }
  }
  assert.equal(partial, null)
  return { rows, chunks }
}

async function native (spec, src, options, draft) {
  const { name, kind } = spec
  const files = { [name]: readFileSync(src) }
  const hooks = []
  try {
    const run = await replay({ after: f => hooks.push(f) }, {
      id: name, nativeTool: 'doc_parse,doc_draft', files,
      prompt: 'Read the requested text. If you have an edit, save a draft and leave the original alone.',
    }, root => {
      const calls = [['doc_parse', { path: name, ...options }]]
      if (draft) calls.push(['doc_draft', { kind, file_path: join(root, name), ops: [draft] }])
      return [...calls, finish]
    })
    assert.ok(readFileSync(join(run.workspace, name)).equals(files[name]))
    const content = run.requests[1].messages.findLast(m => m.role === 'tool').content
    const supportsFind = run.requests[0].tools.some(t => t.function?.name === 'doc_parse' && !!t.function.parameters.properties.find_text)
    let page = null
    try { page = JSON.parse(content) } catch {}
    let verified = null
    if (draft) {
      const dir = join(run.workspace, '.worldbase', 'document-drafts')
      const output = existsSync(dir) ? readdirSync(dir).filter(s => s.endsWith('.' + kind)) : []
      verified = output.length === 1 && oracle('draft', src, join(dir, output[0]))[0]
    }
    return { page, supportsFind, verified, chars: [...content].length, marker: content.includes(marker) }
  } finally { for (const f of hooks) f() }
}

async function one (spec, src) {
  const { name, kind, rows, target, empty } = spec
  const original = await native(spec, src, {})
  const pages = []
  const lengths = [original.chars]
  const seen = new Set()
  let page = original.page
  while (page?.kind === kind) {
    pages.push(page)
    if (!page.next) break
    const key = JSON.stringify(page.next)
    assert.ok(!seen.has(key) && pages.length < 12)
    seen.add(key)
    const next = await native(spec, src, page.next)
    lengths.push(next.chars)
    page = next.page
  }
  const received = pages.length && pages.at(-1).next == null ? assemble(pages, kind) : { rows: [], chunks: 0 }
  const all = isDeepStrictEqual(received.rows, rows)
  const filtered = original.supportsFind ? await native(spec, src, lookup) : null
  const result = filtered ? assemble([filtered.page], kind).rows : received.rows.filter(([, , t]) => t.includes(marker))
  const found = result.length === 1 && result[0][2].includes(marker)
  let draft = null
  if (found) {
    const [slide, paragraphIndex, before] = result[0]
    const op = { op: kind + '_replace_text', ...kind === 'pptx' && { slide }, paragraphIndex,
      expectBefore: before, afterText: before.replace(marker, 'Approved') }
    draft = (await native(spec, src, filtered ? lookup : {}, op)).verified
  }
  return { name, source: sha(JSON.stringify(rows)), paragraphs: rows.length, empty, target,
    visible: original.marker, structured: original.page?.kind === kind, lengths, all, chunks: received.chunks,
    search: filtered?.chars ?? null, located: found && isDeepStrictEqual(rows[target], result[0]), draft }
}

export async function runWindows ({ sample = false, observe = () => {} } = {}) {
  assert.equal(process.platform, 'darwin')
  assert.ok(process.env.WORLDBASE_BENCH_BIN)
  const dir = mkdtempSync('/private/tmp/wb-office-pages-')
  try {
    const cases = oracle('generate', dir)
    assert.equal(cases.length, 10)
    const result = []
    for (const spec of cases) {
      if (sample && !['mixed.pptx', 'wide.docx'].includes(spec.name)) continue
      const row = await one(spec, join(dir, spec.name))
      result.push(row)
      observe(row)
    }
    return result
  } finally { rmSync(dir, { recursive: true, force: true }) }
}

if (process.argv[1] === import.meta.filename) {
  const { values } = parseArgs({ options: { sample: { type: 'boolean' } } })
  await runWindows({ ...values, observe: row => console.log(JSON.stringify(row)) })
}
