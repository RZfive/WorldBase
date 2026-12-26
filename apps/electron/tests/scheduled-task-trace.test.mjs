import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import test from 'node:test'

import './register-ts-hooks.mjs'
import { buildScheduledTaskTrace } from '../src/renderer/components/settings/scheduled-task-trace.ts'

const reportPanelUrl = new URL('../src/renderer/components/settings/ScheduledTaskReportPanel.vue', import.meta.url)

function cssRule (source, selector) {
  const start = source.indexOf(`\n${selector} {`)
  assert.notEqual(start, -1, `missing CSS rule ${selector}`)
  const bodyStart = source.indexOf('{', start)
  let depth = 0
  for (let index = bodyStart; index < source.length; index++) {
    if (source[index] === '{') depth++
    if (source[index] === '}') {
      depth--
      if (depth === 0) return source.slice(bodyStart + 1, index)
    }
  }
  throw new Error(`unterminated CSS rule ${selector}`)
}

test('the run report pane is a rounded surface matching the scheduled-task cards', async () => {
  const source = await readFile(reportPanelUrl, 'utf8')
  const panel = cssRule(source, '.task-report-panel')
  assert.match(panel, /border-radius:\s*var\(--ui-radius-card\)/)
  assert.match(panel, /border:\s*0/)
  assert.match(panel, /overflow:\s*hidden/)
})

function entry (kind, at, stage, extra = {}) {
  return { at, stage, kind, ...extra }
}

test('groups interleaved tool calls and keeps progress with the right run', () => {
  const trace = buildScheduledTaskTrace([
    entry('progress', '2026-11-25T10:00:00.000Z', '理解任务'),
    entry('tool_start', '2026-11-25T10:00:01.000Z', '开始执行工具', { toolName: 'grep_search' }),
    entry('progress', '2026-11-25T10:00:02.000Z', '搜索文件', { toolName: 'grep_search', detail: 'src/**/*.ts' }),
    entry('tool_start', '2026-11-25T10:00:03.000Z', '开始执行工具', { toolName: 'read_workspace_file' }),
    entry('progress', '2026-11-25T10:00:04.000Z', '读取文件', { toolName: 'read_workspace_file', detail: 'a.ts' }),
    entry('tool_end', '2026-11-25T10:00:05.000Z', '工具执行完成', { toolName: 'grep_search' }),
    entry('progress', '2026-11-25T10:00:06.000Z', '读取文件', { toolName: 'read_workspace_file', detail: 'b.ts' }),
    entry('tool_end', '2026-11-25T10:00:07.000Z', '工具执行完成', { toolName: 'read_workspace_file' })
  ], 'completed')

  assert.equal(trace.tools.length, 2)
  assert.equal(trace.stepCount, 4)
  assert.equal(trace.tools[0].name, 'grep_search')
  assert.equal(trace.tools[0].status, 'completed')
  assert.equal(trace.tools[0].steps.length, 1)
  assert.equal(trace.tools[0].steps[0].detail, 'src/**/*.ts')
  assert.equal(trace.tools[1].name, 'read_workspace_file')
  assert.equal(trace.tools[1].steps.length, 2)
  assert.equal(trace.tools[1].steps[1].detail, 'b.ts')
  assert.deepEqual(trace.items.map(item => item.kind), ['stage', 'tool', 'tool'])
})

test('finished reports settle unfinished calls and preserve failed status', () => {
  const trace = buildScheduledTaskTrace([
    entry('tool_start', '2026-11-25T10:00:00.000Z', '开始执行工具', { toolName: 'run_workspace_command' }),
    entry('progress', '2026-11-25T10:00:02.000Z', '执行命令', { detail: 'pnpm test' })
  ], 'failed')

  assert.equal(trace.tools[0].status, 'failed')
  assert.equal(trace.tools[0].endedAt, '2026-11-25T10:00:02.000Z')
  assert.equal(trace.items[0].kind, 'tool')
})

test('adds one reasoning row only when reasoning text exists', () => {
  const withoutThinking = buildScheduledTaskTrace([
    entry('thinking', '2026-11-25T10:00:00.000Z', '记录思考过程')
  ], 'completed', false)
  const withThinking = buildScheduledTaskTrace([
    entry('thinking', '2026-11-25T10:00:00.000Z', '记录思考过程')
  ], 'completed', true)

  assert.equal(withoutThinking.items.length, 0)
  assert.deepEqual(withThinking.items, [{ kind: 'thinking', at: '2026-11-25T10:00:00.000Z' }])
})

test('a failed call, parallel result and isolated receipt keep their own metadata and timing', () => {
  const name = 'read_workspace_file'
  const at = n => new Date(1_700_000_000_000 + n).toISOString()
  const log = (kind, n, callId, fields, more) => entry(kind, at(n), kind, {
    toolName: name, tool: { callId, ...fields }, ...more
  })
  const report = buildScheduledTaskTrace([
    log('tool_start', 0, 'A', { summary: 'alpha.ts' }),
    log('tool_start', 1, 'B', { summary: 'beta.ts' }),
    log('tool_end', 2, 'missing', {}, { toolFailed: true, detail: 'not found' }),
    log('tool_end', 20, 'B', { stats: { kind: 'lines', start: 1, end: 8 } }),
    log('tool_end', 30, 'A', {}, { toolFailed: true, detail: 'denied' })
  ])
  const [a, b, isolated] = report.tools
  assert.equal(a.status, 'failed')
  assert.equal(a.summary, 'alpha.ts')
  assert.equal(a.endedAt, at(30))
  assert.equal(a.steps[0].detail, 'denied')
  assert.equal(b.status, 'completed')
  assert.equal(b.summary, 'beta.ts')
  assert.equal(b.endedAt, at(20))
  assert.deepEqual(b.stats, { kind: 'lines', start: 1, end: 8 })
  assert.equal(isolated.status, 'failed')
  assert.equal(isolated.callId, 'missing')
  assert.equal(isolated.steps[0].detail, 'not found')
})

test('older scheduler errors remain failures even after the overall run recovered', () => {
  const toolName = 'grep_search'
  const trace = buildScheduledTaskTrace([
    entry('tool_start', '2026-11-25T10:00:01.000Z', 'start', { toolName }),
    entry('tool_end', '2026-11-25T10:00:02.000Z', 'failed', { toolName, detail: toolName, toolFailed: true })
  ], 'completed')
  assert.equal(trace.tools[0].status, 'failed')
  assert.equal(trace.tools[0].steps.length, 0)
})
