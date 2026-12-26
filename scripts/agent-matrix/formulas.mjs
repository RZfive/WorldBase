// The thirteen JSON clients share one protocol. Native drafts are a separate
// WorldBase product check, with their own workspace and original XLSX.
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { lstatSync, readFileSync, readdirSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { clients, digest } from './additional.mjs'
import { participants, passed } from './hard.mjs'
import { checkMeter, totals } from './hard-report.mjs'
import { model } from './relay.mjs'
import { data } from './tasks.mjs'

export const folder = 'docs/evals/agent-formulas-2026-12-26/'
export const settings = Object.freeze({ requests: 10, maxOutput: 32768, timeoutMs: 720000, budget: null })
export const engine = {
  openpyxl: '3.1.5', build: '2c87e51eeaa2b413ff4ae097b2705eea1995d8e5',
  binary: '00a5da69ee3f0a019e84a9409102bcc8212560c6060360b0e2d6a4df43020a8d'
}
export const ids = ['52233', '52532', '18385', '40510', '59358', '36236', '58629', '57026']
const cells = [4, 7, 19, 3, 3, 5, 10, 3]
const agents = [...participants, ...clients]
const labels = ['WorldBase', 'Pi', 'OpenCode', 'ZCode CLI', 'Codex CLI', 'Gemini CLI', 'Kilo Code',
  'Qwen Code', 'Kimi Code', 'Goose', 'Cline CLI', 'Crush', 'Aider', 'WorldBase XLSX']
const sources = ['formulas.mjs', 'run-formulas.mjs', 'formula_cases.py', 'formula_calc.py', 'formula_check.py',
  'public_cases.py', 'sheets.py', 'agents.mjs', 'relay.mjs', 'tasks.mjs', 'hard.mjs', 'summary.mjs', 'gemini.mjs',
  'gemini-wire.mjs', 'zcode.mjs', 'qwen.mjs', 'kimi.mjs', 'additional.mjs', 'aider.requirements.txt']
const root = new URL('../../' + folder, import.meta.url)

export function schedule () {
  return ids.flatMap((task, i) => [
    ...agents.map((_, n) => ({ task, agent: agents[(i + n) % agents.length], mode: 'json' })),
    { task, agent: 'worldbase', mode: 'xlsx' }
  ])
}

export function config () {
  return {
    settings, model, engine, ids, cells, order: schedule(),
    sources: Object.fromEntries(sources.map(name => [name, digest(readFileSync(new URL(name, import.meta.url)))]))
  }
}

export function py (operation, task, input) {
  const args = ['-B', join(import.meta.dirname, 'formula_check.py'), operation, join(data, 'ss.tar.gz')]
  if (task) args.push(task)
  const env = { PATH: process.env.PATH, LANG: 'en_US.UTF-8', WORLDBASE_CALC_BIN: process.env.WORLDBASE_CALC_BIN }
  const result = spawnSync('/usr/bin/python3', args, {
    env, input: JSON.stringify(input), encoding: 'utf8', timeout: operation === 'verify' ? 260000 : 42000
  })
  if (result.status !== 0) throw new Error('Formula fixture failed during ' + operation + ', run the offline preflight')
  return JSON.parse(result.stdout)
}

export function tasks () {
  const { functions, limit, tasks } = py('tasks')
  assert.deepEqual(tasks.map(t => t.id), ids)
  assert.deepEqual(tasks.map(t => t.cells), cells)
  return tasks.map(t => ({ ...t, functions, limit }))
}

export function prompt (task, mode) {
  return [
    mode === 'json'
      ? 'Read sheet.json, a rectangular matrix beginning at A1. Do not change it. Create only formulas.json, a single JSON object mapping every uppercase target address to its Excel formula string starting with =.'
      : 'Use doc_parse on sales.xlsx, then doc_draft to prepare an Excel draft of that workbook. On Data set each target to an actual formula. Preserve the source, other cells, sheets, styles and layout. No extra files.',
    task.question, 'Fill ' + task.target + '. Hidden checks recalculate the SAME formulas after input values change. No hardcoded answers.',
    'Use ordinary scalar formulas compatible with Excel and LibreOffice Calc. English names, comma separators, no array entry. Each formula must refer to inputs on this sheet in ' + task.extent + ' using A1 references. No target references, external links, names or sheet qualifiers.',
    'Use printable ASCII, up to ' + task.limit + ' characters per formula. Allowed functions: ' + task.functions.join(', ') + '.',
    'Local file tools only. No commands to compute or run code, no internet. Finish within 10 model requests.'
  ].join('\n')
}

export function source (task, mode) {
  return mode === 'json' ? ['sheet.json', Buffer.from(task.json)] : ['sales.xlsx', Buffer.from(task.xlsx, 'base64')]
}

function regular (path, limit) {
  const st = lstatSync(path)
  if (!st.isFile() || st.size > limit || st.nlink !== 1) throw new Error('invalid file')
  return readFileSync(path)
}

function draft (workspace) {
  const folder = join(workspace, '.worldbase')
  if (!readdirSync(workspace).includes('.worldbase')) return
  if (!lstatSync(folder).isDirectory()) throw new Error('not a directory')
  const dirs = readdirSync(folder)
  for (const name of dirs) {
    if (!['document-artifacts', 'document-drafts'].includes(name) || !lstatSync(join(folder, name)).isDirectory()) {
      throw new Error('invalid directory')
    }
  }
  if (dirs.length < 2) return
  const artifacts = join(folder, 'document-artifacts')
  const files = readdirSync(artifacts).map(name => {
    const path = join(artifacts, name)
    const { draft, filePath } = JSON.parse(regular(path, 1024 * 1024))
    if (filePath !== join(workspace, 'sales.xlsx')) throw new Error('unrelated draft')
    return { time: lstatSync(path).mtimeMs, path: draft?.path }
  }).filter(f => f.path).sort((a, b) => b.time - a.time)
  if (!files.length) return
  const path = files[0].path
  if (dirname(path) !== join(folder, 'document-drafts') || !path.endsWith('.xlsx')) throw new Error('invalid draft')
  return regular(path, 256 * 1024)
}

export function grade (task, mode, workspace) {
  let input, file
  try {
    const native = mode === 'xlsx'
    const [name, bytes] = source(task, mode)
    const files = readdirSync(workspace)
    if (!files.includes(name) || !regular(join(workspace, name), 256 * 1024).equals(bytes)) return { grade: 'source_changed' }
    if (files.some(f => f !== name && f !== (native ? '.worldbase' : 'formulas.json'))) return { grade: 'scope' }
    if (native) {
      input = bytes.toString('base64')
      file = draft(workspace)
    } else if (files.includes('formulas.json')) file = regular(join(workspace, 'formulas.json'), 64 * 1024)
    if (!file) return { grade: 'missing' }
  } catch { return { grade: 'scope' } }
  return py('grade', task.id, { source: input, file: file.toString('base64') })
}

export function check (rows, partial = false) {
  const order = schedule()
  if (!partial) assert.equal(rows.length, order.length)
  for (const [n, { agent, mode, task, model: used, scores, ...r }] of rows.entries()) {
    assert.deepEqual({ agent, mode, task }, order[n])
    assert.equal(used, model)
    checkMeter(agent, r, null, false, settings)
    if (r.over) assert.equal(r.requests, settings.requests)
    assert.ok(!Object.hasOwn(r, 'feedback'))
    if (['pass', 'value'].includes(r.grade)) {
      const count = cells[ids.indexOf(task)]
      assert.equal(scores.length, 4)
      assert.ok(scores.every(s => Number.isInteger(s) && s >= 0 && s <= count))
      assert.equal(r.grade, Math.min(...scores) === count ? 'pass' : 'value')
    } else {
      assert.ok(['missing', 'scope', 'source_changed', 'formula', 'coverage', mode === 'json' ? 'json' : 'template'].includes(r.grade))
      assert.equal(scores, undefined)
    }
  }
}

export function summary (rows) {
  check(rows)
  return labels.map((name, i) => {
    const mode = i === agents.length ? 'xlsx' : 'json'
    const agent = agents[i] ?? 'worldbase'
    const group = rows.filter(r => r.agent === agent && r.mode === mode)
    const visible = n => group.filter(r => r.scores && passed({ ...r, grade: 'pass' }) &&
      Math.min(...r.scores.slice(0, n)) === cells[ids.indexOf(r.task)]).length
    const solved = group.reduce((s, r) => s + (r.scores?.reduce((a, b) => a + b, 0) ?? 0), 0)
    const misses = group.filter(r => !passed(r)).map(r => r.task + '/' + (r.status === 'ok' ? r.grade : r.status))
    return {
      ...totals(group.map(r => ({ attempts: [r], domain: 'office' }))),
      agent, name, mode, visible: visible(1), original: visible(3), solved, misses
    }
  })
}

export function table (rows, mode = 'json') {
  return summary(rows).filter(s => s.mode === mode).map(s => '| ' + [
    s.name, s.visible + '/8', s.original + '/8', s.final + '/8', s.solved + '/216', s.requests,
    s.tokens?.toLocaleString('en-US') ?? '—', s.hitRate === null ? '—' : (s.hitRate * 100).toFixed(2) + '%'
  ].join(' | ') + ' |').join('\n')
}

export function csv (rows) {
  return ['agent,format,visible,public,all,correct_cells,requests,input,cached,output,tokens,misses',
    ...summary(rows).map(s => [s.agent, s.mode, s.visible, s.original, s.final, s.solved, s.requests,
      s.input, s.cached, s.output, s.tokens, s.misses.join('|')].join(','))].join('\n') + '\n'
}

export function audit () {
  const manifest = JSON.parse(readFileSync(new URL('manifest.json', root)))
  assert.deepEqual(manifest.config, config())
  const builds = JSON.parse(readFileSync(new URL('../agent-reliability-2026-12-26/manifest.json', root)))
  assert.equal(manifest.binary, builds.binaries[manifest.build.toUpperCase()])
  const bytes = readFileSync(new URL('first.jsonl', root))
  assert.equal(digest(bytes), manifest.records)
  const rows = bytes.toString().trim().split('\n').map(JSON.parse)
  assert.equal(readFileSync(new URL('comparison.csv', root), 'utf8'), csv(rows))
  return rows
}

if (process.argv[1] === import.meta.filename) {
  const rows = audit()
  if (process.argv[2] === '--csv') process.stdout.write(csv(rows))
  else console.log(table(rows) + '\n\n' + table(rows, 'xlsx'))
}
