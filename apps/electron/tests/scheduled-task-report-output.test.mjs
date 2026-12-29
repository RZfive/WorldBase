import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import './register-ts-hooks.mjs'
import { ScheduledTaskService } from '../src/main/scheduler/scheduled-task-service.ts'
import { ScheduledTaskStore } from '../src/main/settings/scheduled-task-store.ts'
import { flush, loadSetupComponent, rendererFixture } from './helpers/renderer-fixture.mjs'

async function createService (options = {}) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'scheduled-report-'))
  const store = new ScheduledTaskStore(dir)
  const service = new ScheduledTaskService({ store, aiEngine: {}, shouldNotifyReport: () => false, ...options })
  return { dir, service }
}

const catalog = {
  id: 'daily', title: 'Daily', prompt: 'Read recent changes', selectedSkillIds: [], selectedMcpServerIds: [],
  lastStatus: 'failed', lastRunAt: '2025-12-29T18:00:00Z', nextRunAt: '2099-12-30T18:00:00Z'
}

test('run now replaces an open failed report only with the new manual result and respects navigation', async t => {
  const Panel = await loadSetupComponent(new URL('../src/renderer/components/settings/ScheduledTasksPanel.vue', import.meta.url))
  const fixture = rendererFixture(t)
  const old = { taskId: catalog.id, id: 'old', status: 'failed', trigger: 'manual', startedAt: catalog.lastRunAt, summary: 'old' }
  const concurrent = { ...old, id: 'concurrent', status: 'running', trigger: 'schedule', startedAt: '2099-01-01T01:00:00Z' }
  let receive
  fixture.window.setTimeout = () => 1
  fixture.window.electronAPI = {
    listScheduledTasks: async () => [catalog, { ...catalog, id: 'other' }],
    listScheduledTaskReports: async () => [concurrent, old],
    runScheduledTaskNow: async () => ({ streamId: 'manual' }),
    onScheduledTaskReportsChanged: callback => { receive = callback }
  }
  const { state } = fixture.mount(Panel)
  await flush()
  state.openReport(old.id)
  await state.runSelectedTaskNow()
  assert.equal(state.activeReport, null)
  const fresh = { ...concurrent, id: 'fresh', trigger: 'manual' }
  receive([concurrent, fresh, old])
  assert.equal(state.activeReport.id, fresh.id)
  await state.runSelectedTaskNow()
  state.selectTask('other')
  receive([{ ...fresh, id: 'another' }, old])
  assert.equal(state.activeReport, null)
})

test('manual execution updates the badge and keeps the next scheduled occurrence across catalog refreshes', async t => {
  const states = []
  const { dir, service } = await createService({ onTasksChanged: tasks => states.push(tasks[0].lastStatus) })
  t.after(() => fs.rm(dir, { recursive: true, force: true }))
  const run = { scheduleId: catalog.id, conversationId: 'one', trigger: 'manual' }
  service.upsertRustTasks([catalog])
  service.ingestRustProgress({ ...run, stage: 'tool_start', toolName: 'read_file' })
  const [live] = service.listReports()
  assert.equal(live.trigger, 'manual')
  assert.equal(live.scheduledFor, null)
  service.upsertRustTasks([catalog])
  service.ingestRustReport({ ...run, taskName: catalog.title, resultText: 'completed' })
  service.upsertRustTasks([catalog])
  assert.deepEqual(states, ['failed', 'running', 'running', 'completed', 'completed'])
  const [task] = service.listTasks()
  assert.equal(task.lastReportId, live.id)
  assert.equal(task.nextRunAt, catalog.nextRunAt)
  assert.equal(task.lastRunAt, service.getReport(live.id).finishedAt)
  assert.equal(service.listReports().length, 1)
  assert.equal(new ScheduledTaskStore(dir).getReports()[0].trigger, 'manual')
})

test('newer persisted results override stale badges even when older hosts labeled them as scheduled', async t => {
  const { dir, service } = await createService()
  t.after(() => fs.rm(dir, { recursive: true, force: true }))
  service.upsertRustTasks([catalog])
  service.ingestRustReport({ scheduleId: catalog.id, taskName: catalog.title, resultText: 'done', trigger: 'schedule' })
  const fresh = new ScheduledTaskService({ store: new ScheduledTaskStore(dir), aiEngine: {} })
  fresh.start()
  fresh.upsertRustTasks([catalog])
  assert.equal(fresh.listTasks()[0].lastStatus, 'completed')
  fresh.upsertRustTasks([{ ...catalog, lastStatus: 'retrying', retryScheduledAt: '2099-01-01T01:00:00Z' }])
  assert.equal(fresh.listTasks()[0].lastStatus, 'retrying')
  fresh.upsertRustTasks([{ ...catalog, lastRunAt: '2099-01-01T01:00:00Z' }])
  assert.equal(fresh.listTasks()[0].lastStatus, 'failed')
})

test('overlapping manual and scheduled runs retain separate progress and legacy progress gets the final trigger', async t => {
  const { dir, service } = await createService()
  t.after(() => fs.rm(dir, { recursive: true, force: true }))
  service.upsertRustTasks([catalog])
  const manual = { scheduleId: catalog.id, conversationId: 'one', trigger: 'manual' }
  const scheduled = { scheduleId: catalog.id, conversationId: 'two', trigger: 'schedule' }
  service.ingestRustProgress({ ...manual, stage: 'tool_start', toolName: 'read_file' })
  service.ingestRustProgress({ ...scheduled, stage: 'tool_start', toolName: 'list_dir' })
  service.ingestRustReport({ ...manual, taskName: catalog.title, resultText: 'done' })
  const reports = service.listReports()
  assert.equal(reports.length, 2)
  assert.equal(reports.find(report => report.status === 'completed').progress[0].toolName, 'read_file')
  assert.equal(service.listTasks()[0].lastStatus, 'running')
  service.ingestRustReport({ ...scheduled, taskName: catalog.title, error: 'failed' })
  service.ingestRustProgress({ scheduleId: catalog.id, stage: 'tool_start', toolName: 'legacy' })
  service.ingestRustReport({ ...manual, taskName: catalog.title, resultText: 'corrected' })
  const legacy = service.listReports().find(report => report.resultText === 'corrected')
  assert.equal(legacy.trigger, 'manual')
  assert.equal(legacy.scheduledFor, null)
  assert.equal(legacy.progress[0].toolName, 'legacy')
})

test('ingestRustReport persists the full assistant output alongside the finish summary', async () => {
  const { dir, service } = await createService()

  // A live running report is created by the progress bridge, then finalized
  // by the report — the same lifecycle as a Rust-scheduled execution.
  service.ingestRustProgress({ scheduleId: 'task-1', stage: 'tool_start', toolName: 'local_run_command' })
  service.ingestRustReport({
    scheduleId: 'task-1',
    taskName: '每日工作日报',
    resultText: '## 任务小结\n\n已完成。',
    outputText: '日报正文\n\n## 任务小结\n\n已完成。',
    trigger: 'schedule'
  })

  const [report] = service.listAllReports()
  assert.equal(report.status, 'completed')
  assert.equal(report.resultText, '## 任务小结\n\n已完成。')
  assert.equal(report.outputText, '日报正文\n\n## 任务小结\n\n已完成。')

  // The field survives a disk round-trip through the store's normalizer.
  const raw = JSON.parse(await fs.readFile(path.join(dir, 'scheduled-tasks.json'), 'utf8'))
  assert.equal(raw.reports[0].outputText, '日报正文\n\n## 任务小结\n\n已完成。')
  const reloaded = new ScheduledTaskStore(dir)
  assert.equal(reloaded.getReports()[0].outputText, '日报正文\n\n## 任务小结\n\n已完成。')

  await fs.rm(dir, { recursive: true, force: true })
})

test('unfinished Rust reports keep the work completed before a blocker and never show success', async t => {
  const { dir, service } = await createService()
  t.after(() => fs.rm(dir, { recursive: true, force: true }))
  service.ingestRustProgress({ scheduleId: 'draft', stage: 'tool_start', toolName: 'doc_write' })
  const outputText = '已完成第一份核对。第二份缺少源表。'
  const error = '本次任务受阻，已保留执行输出。'
  service.ingestRustReport({ scheduleId: 'draft', taskName: '核对', resultText: '', outputText, error })
  const reports = new ScheduledTaskStore(dir).getReports()
  assert.equal(reports.length, 1)
  assert.equal(reports[0].status, 'failed')
  assert.equal(reports[0].outputText, outputText)
  assert.equal(reports[0].error, error)
  assert.equal(reports[0].retryScheduledAt, null)
})

test('ingestRustReport keeps outputText optional for legacy payloads', async () => {
  const { service } = await createService()
  service.ingestRustReport({ scheduleId: 'task-2', taskName: 'legacy', resultText: 'ok', trigger: 'manual' })

  const [report] = service.listAllReports()
  assert.equal(report.status, 'completed')
  assert.equal(report.resultText, 'ok')
  assert.equal(report.outputText, undefined)
})
