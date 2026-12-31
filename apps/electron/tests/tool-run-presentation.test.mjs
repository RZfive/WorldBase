import assert from 'node:assert/strict'
import test from 'node:test'
import { createI18n } from 'vue-i18n'
import './register-ts-hooks.mjs'
import { messages } from '../src/locales/index.ts'
import { toolRunEventFromFrame } from '../src/main/ai-harness/tool-run-summary.ts'
import { applyToolDetails } from '../src/shared/tool-run-details.ts'
import { describeRun, openableFilePath, toolFacts, toolProgress } from '../src/renderer/components/chat/tool-presentation.ts'
import { translateAuthDetail } from '../src/renderer/components/chat/auth-i18n.ts'
import { toolRunStatus } from '../src/renderer/components/chat/tool-labels.ts'
import { summarizeWork } from '../src/renderer/components/chat/work-summary.ts'
import { describeWork, webHint } from '../src/renderer/components/chat/work-presentation.ts'

const zh = createI18n({ legacy: false, locale: 'zh-CN', messages }).global.t
const en = createI18n({ legacy: false, locale: 'en-US', messages }).global.t
function fromFrames (name, args, content) {
  const run = { name, status: 'completed', progress: [] }
  for (const frame of [{ kind: 'tool_call', args }, { kind: 'tool_result', content }]) {
    applyToolDetails(run, toolRunEventFromFrame({ ...frame, name, callId: 'call_02' }), [])
  }
  return JSON.parse(JSON.stringify(run))
}

test('a replayed row surfaces the search and number of hits, keeping lower priority fields in details', () => {
  const run = fromFrames('search_conversations', { query: '季度口径', limit: 20 }, { results: [{ text: 'private' }] })
  assert.equal(run.callId, 'call_02')
  assert.deepEqual(describeRun(run, zh), { action: '查找其他对话', category: 'search', target: '季度口径', hint: '1 个匹配' })
  assert.deepEqual(toolFacts(run, en).input, ['季度口径', 'Limit 20'])
  assert.equal(describeRun(run, en).hint, '1 match')
  assert.doesNotMatch(JSON.stringify(run), /private/)
})

test('document, page and agent actions use real targets and omit payloads', () => {
  const doc = fromFrames('doc_parse', { file_path: 'report.csv', sheet_name: 'Q1' },
    { header: ['name', 'cost'], rows: [['private', 42]] })
  assert.deepEqual(toolFacts(doc, zh).input, ['工作表 Q1'])
  assert.equal(describeRun(doc, zh).hint, '1 行 · 2 列')
  const page = fromFrames('interact_current_page', { action: 'input', selector: '#login', text: 'private' }, {})
  assert.equal(describeRun(page, zh).target, '输入 · #login')
  assert.equal(describeRun(fromFrames('read_current_page', {}, {}), en).target, 'Interactive elements')
  const handoff = fromFrames('handoff_room_task', { agentId: 'worker-a', task: 'private' }, { status: 'queued' })
  assert.equal(describeRun(handoff, zh).target, 'worker-a')
  assert.equal(describeRun(handoff, zh).hint, '已排队')
  assert.doesNotMatch(JSON.stringify({ doc, page, handoff }), /private/)
})

test('legacy diagnostics do not preview permission arguments or JSON receipts', () => {
  const detail = JSON.stringify({ args: { token: 'secret' }, error: { message: 'HTTP 403 password=hidden' } })
  assert.equal(toolProgress({ stage: 'error', detail }, zh).detail, 'HTTP 403 password=[redacted]')
  assert.equal(toolProgress({ stage: 'permission', detail }, zh).detail, '')
  assert.equal(toolProgress({ stage: 'done', detail: '{"doc":"private"}' }, zh).detail, '')
  assert.equal(toolProgress({ stage: 'error', detail: '-----BEGIN RSA PRIVATE KEY-----' }, zh).detail, '')
  assert.equal(openableFilePath({ name: 'read_workspace_file', summary: 'src/readme.md:15' }), 'src/readme.md')
  assert.equal(openableFilePath({ name: 'read_workspace_file', summary: 'src/readme…' }), '')
})

test('groups distinguish operation failure from checking a failed task and keep the live target', () => {
  const check = fromFrames('coding_verify', { project_id: 'alpha' }, { passed: false, outcomes: [{}] })
  const lookup = fromFrames('get_task_status', { task_id: 'task-a' }, { status: 'failed' })
  assert.equal(toolRunStatus(lookup), 'completed')
  assert.equal(toolRunStatus(check), 'failed')
  const read = fromFrames('read_workspace_file', { path: 'source.txt' }, {})
  const group = (...runs) => summarizeWork(runs.map((toolRun, blockIndex) => ({ block: { kind: 'tool', toolRun }, blockIndex })))
  const work = group(check, read)
  assert.equal(work.failures.length, 1)
  assert.match(describeWork(work, false, zh).hint, /失败.*alpha/)
  const current = { ...read, status: 'running', progress: [{ stage: 'reading', detail: '第 4 页' }] }
  assert.deepEqual(describeWork(group(check, current), true, zh), { detail: '读取 source.txt', hint: '第 4 页' })
  const thinking = { kind: 'thinking', text: 'draft' }
  assert.match(describeWork({ ...work, current: thinking }, true, zh).hint, /source.txt/)
})

test('search previews list distinct origins without queries or credentials', () => {
  const results = ['https://a.example/path?key=hidden', 'https://a.example/b', 'https://u:p@b.example/'].map(url => ({ url }))
  assert.equal(webHint({ kind: 'web_search', results }, zh), 'a.example · b.example')
})

test('approval details localize access to the machine and preserve command arguments', () => {
  const args = 'cwd="/workspace"\ncommand="git add -- file"'
  const detail = '本次命令将以当前用户身份运行，可访问项目外文件、本机登录环境和网络\n' + args
  assert.match(translateAuthDetail(detail, en), /outside the project, local credentials and the network/)
  assert.ok(translateAuthDetail(detail, en).endsWith(args))
  assert.match(translateAuthDetail('本次命令可修改工作区文件', en), /change files in the workspace/)
})

test('sandbox errors describe the blocked scope and never infer a rejection from process output', () => {
  const run = { name: 'run_shell_command', status: 'failed', command: { text: 'tool', error: 'working directory escapes sandbox' } }
  assert.match(describeRun(run, zh).hint, /工作目录未获授权/)
  assert.match(describeRun(run, en).hint, /Access to the working directory was not granted/)
  const denied = { stage: 'error', detail: '权限被拒绝：run_shell_command' }
  assert.match(toolProgress(denied, en, run.name).detail, /not approved/)
  assert.match(toolProgress({ stage: 'error', detail: 'subprocess isolation unavailable on this device' }, zh).detail, /无法启动本机命令/)
  assert.equal(toolProgress({ stage: 'error', detail: 'Permission denied: output' }, en, run.name).detail, 'Permission denied: output')
  run.command.stderr = 'permission denied: run_shell_command'
  assert.equal(describeRun(run, en).hint, run.command.stderr)
})
