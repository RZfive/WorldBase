// Actual CLI, original Office archives, local scripted tool calls. A draft
// must survive two rejected attempts and preserve every unrelated paragraph.
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import test from 'node:test'
import { finish, replay } from './offline-cli.mjs'

const skip = process.platform !== 'darwin' || !process.env.WORLDBASE_BENCH_BIN ||
  !existsSync(new URL('../../.tmp/agent-matrix/office-python/docx/', import.meta.url))

function python (...args) {
  return execFileSync('/usr/bin/python3', ['-B', ...args], {
    cwd: import.meta.dirname, encoding: 'utf8', maxBuffer: 2 * 1024 * 1024, timeout: 30000
  })
}

const verify = String.raw`from office_paragraphs import parts, inspect
import sys
from pathlib import Path
source, draft = map(Path, sys.argv[1:])
word = source.suffix == '.docx'
raw, old = parts(source.read_bytes(), word)
other, updated = parts(draft.read_bytes(), word)
a, blanks = inspect(old, word)
b, now = inspect(updated, word)
assert raw == other and blanks == now and len(old) == len(updated)
assert sum(t.count('分隔符') for _, _, t, _ in a) == 1
assert [(s, i, t.replace('分隔符', '替换成功✅')) for s, i, t, _ in a] == [(s, i, t) for s, i, t, _ in b]
`

for (const kind of ['docx', 'pptx']) {
  test('CLI retries an ambiguous and a stale ' + kind + ' fragment beyond the first text page', { skip }, async t => {
    const dir = mkdtempSync('/private/tmp/wb-fragment-')
    t.after(() => rmSync(dir, { recursive: true, force: true }))
    python('office_windows.py', 'generate', dir)
    const path = 'wide.' + kind
    const src = join(dir, path)
    const original = readFileSync(src)
    const task = { id: 'fragment-' + kind, files: { [path]: original }, nativeTool: 'doc_parse,doc_draft',
      prompt: 'Find the requested fragment and make only that change. Keep the original.' }
    const search = find_text => ['doc_parse', { path, find_text }]
    const probe = await replay(t, task, () => [search('分隔符'), search('跨页'), finish])
    const tool = request => request.messages.findLast(m => m.role === 'tool').content
    const item = JSON.parse(tool(probe.requests[1])).paragraphItems[0]
    assert.equal(item.uniqueMatch, true)
    assert.equal(item.matchText, '分隔符')
    assert.ok(item.partial && item.matchChar >= item.charEnd)
    assert.equal(JSON.parse(tool(probe.requests[2])).paragraphItems[0].uniqueMatch, false)
    const op = (expectBefore, afterText) => ({ op: kind + '_replace_fragment', paragraphIndex: item.paragraphIndex,
      ...kind === 'pptx' && { slide: item.slide }, expectBefore, afterText })
    const run = await replay(t, task, root => {
      const edit = (...ops) => ['doc_draft', { kind, file_path: join(root, path), ops }]
      return [edit(op('跨页', 'bad')), edit(op(item.matchText, 'partial'), op('OUTDATED', 'bad')),
        edit(op(item.matchText, '替换成功✅')), finish]
    })
    const [ambiguous, stale, success] = run.requests.slice(1).map(tool)
    assert.match(ambiguous, /原文不唯一/)
    assert.match(stale, /找不到完整原文/)
    for (const msg of [ambiguous, stale]) {
      assert.match(msg, /paragraphIndex=/)
      if (kind === 'pptx') assert.match(msg, /slide=/)
      assert.doesNotMatch(msg, /OUTDATED|跨页✨|\/private\/tmp/)
      assert.ok(msg.length < 240)
    }
    const receipt = JSON.parse(success)
    assert.ok(receipt.success && receipt.changes.items[0].fragment)
    assert.equal(receipt.changes.items[0].before, item.matchText)
    assert.equal(receipt.changes.items[0].after, '替换成功✅')
    assert.ok(original.equals(readFileSync(join(run.workspace, path))))
    const out = join(run.workspace, '.worldbase', 'document-drafts')
    const entries = readdirSync(out).filter(f => f.endsWith('.' + kind))
    assert.equal(entries.length, 1)
    python('-c', verify, src, join(out, entries[0]))
  })
}
