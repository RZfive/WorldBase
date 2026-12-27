// Paired diagnostics for an exhausted draft attempt. A fresh workspace,
// identical task and exact same grader as the native workbook panel.
// Record only fixed event categories. No paths, model text, tool inputs,
// document data, keys or raw error messages enter the event file.
import assert from 'node:assert/strict'
import { appendFileSync, readFileSync, writeFileSync } from 'node:fs'
import { parseArgs } from 'node:util'
import { pair } from './run-formulas.mjs'
import { tasks } from './formulas.mjs'
import { digest } from './maintenance.mjs'
import { transport, confirmRevision, go, readKey } from './go-1214.mjs'
import { good } from './run-go-1214.mjs'

const commands = new Set(['doc_parse', 'doc_draft', 'finish_task'])
const kinds = new Set(['xlsx_set_cell', 'xlsx_set_range', 'xlsx_fill_formula'])
const errorClasses = [
  ['invalid_json', /malformed|invalid.*json|parse.*arguments|incorrect.*argument|JSON 格式/i],
  ['revision', /draftConflict|更新|过期|冲突|version/i],
  ['mixed', /不能同时提供|cannot.*together|不能同时指定|只能指定/i],
  ['unavailable', /unknown tool|not allowed|unauthorized|权限|拒绝|禁止/i],
  ['target', /missing.*path|not found|no such file|未找到|找不到|不存在|artifact_id|file_path/i],
  ['formula', /公式|formula|reference|\bA1\b|absolute reference/i],
  ['fields', /required|arguments|schema|invalid.*json|missing.*field|缺少|必填|参数|字段/i],
  ['range', /sheet|range|范围|工作表|单元格|区域|行号|列号/i]
]

export function observeTools (messages) {
  const i = messages.findLastIndex(m => m.role === 'assistant')
  if (i < 0) return []
  const receipts = messages.slice(i + 1).filter(m => m.role === 'tool')
  return (messages[i].tool_calls ?? []).map(call => {
    const raw = call.function?.name
    const tool = commands.has(raw) ? raw : 'other'
    const event = { tool }
    if (tool === 'doc_draft') {
      try {
        const input = JSON.parse(call.function.arguments)
        event.target = input.artifact_id || input.artifactId ? 'id' : input.file_path || input.filePath ? 'file' : 'none'
        event.hasKind = input.kind === 'xlsx'
        event.operations = Array.isArray(input.ops)
          ? [...new Set(input.ops.map(op => kinds.has(op.op) ? op.op : 'other'))].slice(0, 4)
          : ['no_ops']
      } catch { event.invalid = true }
    }
    const reply = receipts.find(m => m.tool_call_id === call.id)
    const text = typeof reply?.content === 'string' ? reply.content : ''
    let data
    try { data = JSON.parse(text) } catch {}
    if (!reply) event.outcome = 'no_receipt'
    else if (!text) event.outcome = 'empty'
    else if (data?.success === true || (tool === 'doc_parse' && (data?.sheets || data?.kind))) event.outcome = 'ok'
    else event.outcome = errorClasses.find(([, pattern]) => pattern.test(text))?.[0] ?? 'other'
    return event
  })
}

async function main () {
  const { values } = parseArgs({ options: { live: { type: 'boolean' }, 'opencode-auth': { type: 'boolean' },
    out: { type: 'string' }, build: { type: 'string' } } })
  const order = ['40510', '52233', '40510']
  if (!values.live) return console.log(go.title, order)
  assert.equal(process.platform, 'darwin')
  const build = values.build
  assert.match(build, /^c\d+$/)
  const binary = digest(readFileSync(process.env.WORLDBASE_BENCH_BIN))
  const release = JSON.parse(readFileSync(new URL('../../docs/evals/agent-reliability-2026-12-26/manifest.json', import.meta.url)))
  assert.equal(release.binaries[build.toUpperCase()], binary)
  const cases = tasks()
  const key = readKey(values['opencode-auth'])
  const revision = await confirmRevision()
  writeFileSync(values.out, '', { flag: 'wx', mode: 0o600 })
  for (const task of order) {
    const events = []
    const tx = transport(key)
    const send = (url, init) => {
      events.push(observeTools(JSON.parse(init.body).messages))
      return tx.send(url, init)
    }
    const [r] = await pair([{ task, agent: 'worldbase', mode: 'xlsx' }], cases.find(t => t.id === task), { ...tx, send })
    const row = { ...r, provider: go.provider, build, revision, trace: tx.trace }
    appendFileSync(values.out, JSON.stringify({ row, events }) + '\n')
    assert.ok(good('xlsx', row))
    console.log(task, row.status, row.grade, row.requests, events.flat().map(t => t.tool + '/' + t.outcome).join(' '))
  }
}
if (process.argv[1] === import.meta.filename) await main()
