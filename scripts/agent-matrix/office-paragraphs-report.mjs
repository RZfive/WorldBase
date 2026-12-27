// Same public inputs twice. Count repeated archive entries separately from
// unique Office bytes. Deliberately keep empty templates out of text scores.
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'

const dir = new URL('../../docs/evals/agent-paragraphs-2026-12-26/', import.meta.url)
const read = file => readFileSync(new URL(file, dir))
const sha = bytes => createHash('sha256').update(bytes).digest('hex')
const builds = ['c75', 'c76']
const sources = ['office-paragraphs.mjs', 'office_paragraphs.py', 'offline-cli.mjs',
  'tasks.mjs', 'agents.mjs', 'relay.mjs', 'project-tools.mjs', 'python-project-tools.mjs']
const fields = ['key', 'input', 'kind', 'pages', 'empty', 'paragraphs', 'controls', 'edits']
const numeric = x => Number.isSafeInteger(x) && x >= 0

function validate (r) {
  assert.deepEqual(Object.keys(r), [...fields, 'readable', 'reported', 'located', 'extra', 'exact', 'controlsExact', 'draft'])
  assert.match(r.input, /^[a-f0-9]{64}$/)
  assert.match(r.key, /^python-(?:docx-1\.2\.0|pptx-1\.0\.2)\//)
  assert.ok(['docx', 'pptx'].includes(r.kind) && r.key.endsWith('.' + r.kind))
  for (const k of [...fields.slice(3), 'located', 'extra', 'exact', 'controlsExact']) assert.ok(numeric(r[k]))
  if (r.kind === 'docx') assert.equal(r.pages, 1)
  if (!r.pages) assert.equal(r.paragraphs + r.empty, 0)
  assert.equal(typeof r.readable, 'boolean')
  assert.ok(r.readable ? numeric(r.reported) : r.reported === null && r.located + r.extra === 0)
  assert.ok(r.edits <= r.paragraphs && r.controls <= r.paragraphs)
  assert.ok(r.exact <= r.located && r.located <= r.paragraphs)
  assert.ok(r.controlsExact <= Math.min(r.controls, r.exact) && r.exact - r.controlsExact <= r.paragraphs - r.controls)
  if (r.draft !== null) {
    assert.deepEqual(Object.keys(r.draft), ['unchanged', 'delivered', 'matched'])
    assert.ok(r.edits > 0 && typeof r.draft.unchanged === 'boolean')
    assert.ok(numeric(r.draft.delivered) && numeric(r.draft.matched))
    assert.ok(r.draft.matched <= Math.min(r.paragraphs, r.draft.delivered))
  }
}

function count (rows) {
  const sum = k => rows.reduce((s, r) => s + r[k], 0)
  const n = fn => rows.filter(fn).length
  const exact = r => r.readable && r.reported === r.pages && r.exact === r.paragraphs && !r.extra
  const valid = r => r.draft?.unchanged && r.draft.delivered === r.paragraphs && r.draft.matched === r.paragraphs
  return { files: rows.length, known: n(exact), zero: n(r => !r.pages), zeroKnown: n(r => !r.pages && exact(r)),
    withText: n(r => r.paragraphs > 0), textKnown: n(r => r.paragraphs > 0 && exact(r)),
    paragraphs: sum('paragraphs'), exact: sum('exact'), controls: sum('controls'), controlsExact: sum('controlsExact'),
    edits: sum('edits'), requested: n(r => r.edits > 0), valid: n(valid) }
}

export function compare (a, b) {
  return [a, b].map(rows => {
    assert.equal(rows.length, 114)
    assert.equal(new Set(rows.map(r => r.key)).size, rows.length)
    assert.deepEqual(rows.map(r => r.key), rows.map(r => r.key).sort())
    const unique = new Map()
    for (const [i, r] of rows.entries()) {
      validate(r)
      for (const k of fields) assert.equal(r[k], a[i][k])
      if (unique.has(r.input)) assert.deepEqual({ ...unique.get(r.input), key: r.key }, r)
      else unique.set(r.input, r)
    }
    assert.equal(unique.size, 111)
    return { docx: count(rows.filter(r => r.kind === 'docx')), pptx: count(rows.filter(r => r.kind === 'pptx')),
      all: count(rows), unique: count([...unique.values()]) }
  })
}

export function audit (manifest = JSON.parse(read('manifest.json'))) {
  assert.equal(manifest.model, null)
  assert.deepEqual(Object.keys(manifest.sources), sources)
  const release = JSON.parse(read('../agent-reliability-2026-12-26/manifest.json')).binaries
  for (const s of sources) assert.equal(sha(readFileSync(new URL(s, import.meta.url))), manifest.sources[s])
  const reference = readFileSync(new URL('office_paragraphs.py', import.meta.url), 'utf8')
  assert.deepEqual(Object.keys(manifest.archives), ['python-docx-v1.2.0.tar.gz', 'python-pptx-v1.0.2.tar.gz'])
  for (const [key, record] of Object.entries(manifest.archives)) {
    assert.match(record.sha256, /^[a-f0-9]{64}$/)
    assert.ok(reference.includes("'" + key + "': '" + record.sha256 + "'"))
    assert.equal(record.url, 'https://codeload.github.com/' + (key.includes('docx')
      ? 'python-openxml/python-docx/tar.gz/refs/tags/v1.2.0' : 'scanny/python-pptx/tar.gz/refs/tags/v1.0.2'))
  }
  const rows = builds.map(b => {
    assert.equal(manifest.binaries[b], release[b.toUpperCase()])
    const bytes = read(b + '.jsonl')
    assert.equal(sha(bytes), manifest.records[b])
    return bytes.toString().trim().split('\n').map(s => JSON.parse(s))
  })
  return { rows, totals: compare(...rows) }
}

export function table () {
  const { totals } = audit()
  const records = [['docx', 'Word'], ['pptx', 'PowerPoint'], ['all', '合计'], ['unique', '按文件内容去重']]
  return ['| 范围 | 构建 | 文件数 | 含正文的文件整份一致 | 非空段落 | 含制表符或换行的段落 | 零页模板 | 草稿 |',
    '|---|---|---:|---:|---:|---:|---:|---:|',
    ...records.flatMap(([k, title]) => totals.map((result, i) => {
      const r = result[k]
      return '| ' + [title, builds[i].toUpperCase(), r.files, r.textKnown + '/' + r.withText, r.exact + '/' + r.paragraphs,
        r.controlsExact + '/' + r.controls, r.zero ? r.zeroKnown + '/' + r.zero : '—', r.valid + '/' + r.requested].join(' | ') + ' |'
    })),
  ].join('\n')
}

if (process.argv[1] === import.meta.filename) console.log(table())
