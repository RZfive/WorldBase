import assert from 'node:assert/strict'
import test from 'node:test'
import { createI18n } from 'vue-i18n'
import './register-ts-hooks.mjs'
import { messages } from '../src/locales/index.ts'
import { describeResult, describeTool, getToolCategory, toolRunStatus } from '../src/renderer/components/chat/tool-labels.ts'
import { getToolRunDisplayName } from '../src/renderer/components/chat/message-utils.ts'
import { toolSearchFields } from '../src/renderer/components/chat/tool-presentation.ts'
import { buildToolRunSummary } from '../src/main/ai-harness/tool-run-summary.ts'

const zh = createI18n({ legacy: false, locale: 'zh-CN', messages }).global.t
const en = createI18n({ legacy: false, locale: 'en-US', messages }).global.t

test('transcript labels keep file anchors and localize host edit metadata', () => {
  const read = { name: 'read_project_file', summary: 'app/components/disk-controls.tsx:19' }
  assert.deepEqual(describeTool(read, zh), { action: '读取', target: read.summary, category: 'read' })
  const patch = { name: 'patch_project_file', summary: buildToolRunSummary('patch_project_file', {
    file_path: 'app/globals.css', patches: [{}]
  }) }
  assert.deepEqual(describeTool(patch, zh), { action: '编辑', target: 'app/globals.css · 1 处修改', category: 'edit' })
  assert.equal(describeTool(patch, en).target, 'app/globals.css · 1 patch')
  assert.equal(describeTool({ ...patch, summary: 'a.ts · 2 patches' }, en).target, 'a.ts · 2 patches')
  assert.equal(describeTool({ name: 'edit_workspace_file', summary: 'a.ts · replace_all' }, zh).target, 'a.ts · 全部替换')
  assert.equal(describeTool({ name: 'local_read_file', filePath: '/tmp/note' }, en).target, '/tmp/note')
  assert.equal(describeTool({ name: 'write_workspace_file', filePath: 'src/abc.ts', summary: 'src/a…' }, en).target, 'src/abc.ts')
})

test('tool families share categories while preserving commands and search targets verbatim', () => {
  const command = 'echo hello · replace_all'
  for (const name of ['run_shell_command', 'run_project_command', 'local_run_command', 'Bash', 'shell']) {
    assert.deepEqual(describeTool({ name, summary: command }, zh), { action: '执行命令', target: command, category: 'run' })
  }
  assert.equal(describeTool({ name: 'select_work_mode' }, zh).action, '选择工作模式')
  assert.equal(describeTool({ name: 'manage_todo_list' }, zh).action, '更新待办')
  assert.equal(describeTool({ name: 'web_fetch' }, en).category, 'web')
  assert.deepEqual(describeTool({ name: 'grep_workspace', summary: 'button_color · *.vue' }, en),
    { action: 'Search', target: 'button_color · *.vue', category: 'search' })
  for (const name of ['Bash', 'read_workspace_file', 'edit_project_file', 'web_search', 'grep', 'new_tool']) {
    assert.equal(getToolCategory(name), describeTool({ name }, zh).category)
  }
})

test('MCP strips only the session suffix and unknown tools keep meaningful labels', () => {
  assert.deepEqual(describeTool({ name: 'mcp__chrome_dev__evaluate_script__4tz2u5', summary: 'tab-1' }, en),
    { action: 'Evaluate script', target: 'Chrome dev · tab-1', category: 'other' })
  assert.equal(describeTool({ name: 'some_future_tool' }, zh).action, 'Some future tool')
  assert.equal(describeTool({ name: '生成图片 · my_asset' }, en).action, '生成图片 · my_asset')
  assert.equal(describeTool({ name: 'constructor' }, en).action, 'constructor')
})

test('status checks show the command instead of an opaque ID and distinguish stopped calls', () => {
  const run = { name: 'get_command_status', summary: 'cmd-1', status: 'completed', progress: [], command: { id: 'cmd-1', text: 'pnpm test' } }
  assert.deepEqual(describeTool(run, zh), { action: '查看命令状态', target: 'pnpm test', category: 'run' })
  assert.equal(toolRunStatus({ ...run, status: 'failed', command: { state: 'cancelled' } }), 'neutral')
  for (const stage of ['Stopped', '已停止']) assert.equal(toolRunStatus({ ...run, progress: [{ stage }] }), 'neutral')
  assert.equal(toolRunStatus({ ...run, command: { state: 'timed_out' } }), 'failed')
  assert.equal(describeResult({ kind: 'matches', count: 1 }, en), '1 match')
  assert.equal(describeResult({ kind: 'matches', count: 0 }, en), '0 matches')
  assert.equal(describeResult({ kind: 'lines', start: 0, end: 0 }, zh), '0 行')
})

test('computer actions keep a settled screenshot warning with the action summary', () => {
  const detail = zh('chatUi.computerTools.actionDispatched')
  const run = { name: 'computer_action', status: 'completed', summary: '点击 (10, 10)', progress: [{ stage: '完成', detail }] }
  assert.equal(describeTool(run, zh).action, zh('chatUi.botActions.computer_action'))
  assert.equal(describeTool(run, zh).target, `${run.summary} · ${detail}`)
  assert.equal(describeTool({ ...run, status: 'running' }, zh).target, run.summary)
})

test('light app operation summaries hide the internal app identifier', () => {
  const run = { name: 'app__wb_aabbcc123456789012__balance' }
  assert.equal(describeTool(run, zh).action, '轻应用 · 查询余额')
  assert.equal(describeTool(run, en).action, 'Light apps · Check balance')
  assert.equal(describeTool({ name: 'app__wb_budget_2__balance' }, zh).action, '轻应用 · 查询余额')
})

test('registered app tools use localized picker labels and retain the raw identifier in trace search', () => {
  for (const [name, label, english] of [
    ['app__worldbase_documents__doc_draft', '文档 · 起草文档', 'Documents · Draft a document'],
    ['app__worldbase_projects__project_list', '项目 · 查看项目列表', 'Projects · List projects'],
    ['app__worldbase_data__project_query', '项目数据 · 查询项目数据库', 'Project data · Query project database'],
    ['app__worldbase_host__host_open_external', '桌面系统 · 打开外部链接或文件', 'Desktop · Open an external link or file']
  ]) {
    const run = { name, summary: 'report.docx' }
    assert.deepEqual(describeTool(run, zh), { action: label, target: run.summary, category: 'run' })
    assert.equal(getToolRunDisplayName(name, en), english)
    assert.equal(getToolCategory(name), 'run')
    assert.ok(toolSearchFields(run, zh).includes(label))
    assert.ok(toolSearchFields(run, zh).includes(name))
    assert.equal(run.name, name)
  }
})

test('third-party app labels retain both the project and operation and avoid unrelated builtin names', () => {
  const name = 'app__worldbase_local_team_ledger__list_invoices'
  assert.equal(getToolRunDisplayName(name), 'Team ledger · List invoices')
  assert.equal(describeTool({ name }, zh).action, 'Team ledger · List invoices')
  assert.equal(describeTool({ name: 'app__org_ledger__doc_draft' }, zh).action, 'Org ledger · Doc draft')
  assert.equal(getToolRunDisplayName('app__bad'), 'app__bad')
})
