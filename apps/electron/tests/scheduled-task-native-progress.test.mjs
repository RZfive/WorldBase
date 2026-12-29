import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import './register-ts-hooks.mjs'
import { ScheduledTaskService } from '../src/main/scheduler/scheduled-task-service.ts'
import { ScheduledTaskStore } from '../src/main/settings/scheduled-task-store.ts'
import { buildScheduledTaskTrace, traceToolRun } from '../src/shared/scheduled-task-trace.ts'
import { getMainLocale, setMainLocaleResolved, t as translate } from '../src/main/i18n/main-i18n.ts'
import { describeRun } from '../src/renderer/components/chat/tool-presentation.ts'
import { reportTrace } from '../src/renderer/components/settings/scheduled-task-trace.ts'

test('native scheduler activity survives report reload and pairs parallel results by ID', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'native-progress-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const service = new ScheduledTaskService({ store: new ScheduledTaskStore(dir), aiEngine: {}, shouldNotifyReport: () => false })
  const emit = (stage, toolName, fields) => service.ingestRustProgress({ scheduleId: 'task', stage, toolName, ...fields })
  const read = 'read_workspace_file'
  emit('tool_start', read, { callId: 'a', target: '报告.md' })
  emit('tool_start', read, { callId: 'b', target: 'notes.txt' })
  emit('tool_end', read, { callId: 'b', metrics: { start_line: 2, end_line: 5, total_lines: 12, truncated: true, content: 'private' } })
  const running = buildScheduledTaskTrace(service.listAllReports()[0].progress, 'running').tools
  assert.equal(running[0].status, 'running')
  assert.equal(running[1].status, 'completed')
  assert.deepEqual(running[1].stats, { kind: 'lines', start: 2, end: 5, truncated: true })

  emit('tool_end', read, { callId: 'a', metrics: { start_line: 1, end_line: 8 } })
  emit('tool_start', 'web_search', { callId: 'search', target: 'https://private' })
  emit('tool_end', 'web_search', { callId: 'search', metrics: { itemCount: 0, hits: [{ data: 'private' }] } })
  emit('tool_start', 'run_shell_command', { callId: 'cmd', target: 'echo private' })
  emit('tool_error', 'run_shell_command', {
    callId: 'cmd', metrics: { status: 'failed', exitCode: 2, stderr: 'private', command: 'private', cwd: '/private' }
  })
  // A host running an older version can still submit name-only progress.
  emit('tool_start', 'legacy', {})
  emit('tool_end', 'legacy', {})
  service.ingestRustReport({ scheduleId: 'task', taskName: '检查', resultText: 'done' })
  const [report] = new ScheduledTaskStore(dir).getReports()
  const { tools } = buildScheduledTaskTrace(report.progress, report.status)
  assert.deepEqual(tools.map(tool => tool.status), ['completed', 'completed', 'completed', 'failed', 'completed'])
  assert.deepEqual(tools.slice(0, 2).map(tool => [tool.callId, tool.summary, tool.stats.end]),
    [['a', '报告.md', 8], ['b', 'notes.txt', 5]])
  assert.deepEqual(tools[1].output, [{ key: 'totalLines', value: 12 }])
  assert.deepEqual(tools[2].output, [{ key: 'items', value: 0 }])
  assert.deepEqual(tools[3].command, { exitCode: 2, state: 'failed', exitCodeOnly: true })
  assert.doesNotMatch(await readFile(join(dir, 'scheduled-tasks.json'), 'utf8'), /private/)
})

test('Git labels and fixed failure hints appear on report rows without retaining command data', async t => {
  const original = getMainLocale()
  t.after(() => setMainLocaleResolved(original))
  for (const locale of ['zh-CN', 'en-US']) {
    setMainLocaleResolved(locale)
    const dir = await mkdtemp(join(tmpdir(), 'native-labels-'))
    t.after(() => rm(dir, { recursive: true, force: true }))
    const service = new ScheduledTaskService({ store: new ScheduledTaskStore(dir), aiEngine: {}, shouldNotifyReport: () => false })
    const emit = (stage, callId, fields) => service.ingestRustProgress({
      scheduleId: 'report', stage, toolName: 'run_shell_command', callId, ...fields
    })
    emit('tool_start', 'a', { target: 'git log' })
    emit('tool_start', 'b', { target: 'git status' })
    emit('tool_error', 'b', { failureCode: 'notFound', error: '/private/file' })
    emit('tool_error', 'a', { failureCode: 'unsupportedQuery', command: 'git log --author=private' })
    emit('tool_start', 'c', { target: 'git show sk-private' })
    emit('tool_error', 'c', { failureCode: 'denied /private/path', metrics: { stderr: 'private' } })
    service.ingestRustReport({ scheduleId: 'report', taskName: 'Report', error: 'failed' })
    const [report] = new ScheduledTaskStore(dir).getReports()
    assert.deepEqual(report.progress.filter(item => item.toolFailed).map(item => item.failureCode),
      ['notFound', 'unsupportedQuery', undefined])
    const { tools } = buildScheduledTaskTrace(report.progress, report.status)
    const rows = tools.map(tool => describeRun(traceToolRun(tool), translate))
    assert.equal(rows[0].target, 'git log')
    assert.match(rows[0].hint, locale === 'zh-CN' ? /只读范围不支持/ : /read-only access/)
    assert.equal(rows[1].target, 'git status')
    assert.match(rows[1].hint, locale === 'zh-CN' ? /找不到文件或目录/ : /directory not found/)
    assert.equal(tools[2].summary, undefined)
    assert.equal(tools[2].steps.length, 0)
    setMainLocaleResolved(locale === 'zh-CN' ? 'en-US' : 'zh-CN')
    const translated = reportTrace(report, translate).items[0].run
    assert.match(describeRun(translated, translate).hint, locale === 'zh-CN' ? /read-only access/ : /只读范围不支持/)
    assert.doesNotMatch(await readFile(join(dir, 'scheduled-tasks.json'), 'utf8'), /private|--author/)
  }
})
