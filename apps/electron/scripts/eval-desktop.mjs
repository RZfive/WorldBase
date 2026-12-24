// Run with --live only. This sends synthetic tasks to the selected Chat
// Completions endpoint and incurs usage. The desktop only gets a disposable
// local token, never the upstream credential. Run once per build and trial.
// --window=A or --window=B opens an isolated, built Electron client.
// --workspace checks an edit through the desktop engine and app server.
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { once } from 'node:events'
import fs from 'node:fs'
import http from 'node:http'
import { spawn } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { createRequire, register } from 'node:module'
import os from 'node:os'
import path from 'node:path'
import { createDesktopEvalRelay } from './eval-desktop-proxy.mjs'

const { WORLDBASE_E2E_MODEL: model, WORLDBASE_E2E_API_KEY: key, WORLDBASE_E2E_BASE_URL: base,
  WORLDBASE_RUST_HARNESS: binary } = process.env
assert.ok(process.argv.includes('--live') && model && key && base && binary,
  'Set WORLDBASE_E2E_MODEL, WORLDBASE_E2E_API_KEY, WORLDBASE_E2E_BASE_URL and WORLDBASE_RUST_HARNESS. Use --live to enable billable calls.')
const url = new URL(base.replace(/\/+$/, '') + '/chat/completions')
assert.equal(url.protocol, 'https:')
const cwd = process.cwd()
const windowArg = process.argv.find(arg => arg.startsWith('--window='))
const target = windowArg?.split('=')[1]
if (windowArg) assert.ok(['A', 'B'].includes(target))
const onlyReceipts = process.argv.includes('--receipts')
const editFile = process.argv.includes('--workspace')
assert.ok([target, onlyReceipts, editFile].filter(Boolean).length <= 1)
assert.ok(process.argv.slice(2).every(arg => ['--live', '--receipts', '--workspace', '--window=A', '--window=B'].includes(arg)))
const electron = target && createRequire(import.meta.url)('electron')
const screenshotDir = process.env.WB_TEST_SCREENSHOTS && path.resolve(process.env.WB_TEST_SCREENSHOTS)
const home = fs.mkdtempSync(path.join(os.tmpdir(), 'wb-desktop-'))
process.env = { PATH: process.env.PATH, HOME: home, USERPROFILE: home, TMPDIR: home, NO_PROXY: '*',
  WORLDBASE_RUST_HARNESS: path.resolve(binary) }
process.chdir(home)
await import('../tests/register-ts-hooks.mjs')
register('data:text/javascript,' + encodeURIComponent(`
  export function resolve (id, context, next) {
    if (id === '../windows.js' && context.parentURL?.endsWith('/ai/agent-context.ts')) {
      return { url: 'data:text/javascript,export function broadcastToAppWindows() {}', shortCircuit: true }
    }
    return next(id, context)
  }
`))
const { mainState } = await import('../electron/main-process/state.ts')
const { resolveAgentRuntimeContext } = await import('../electron/main-process/ai/agent-context.ts')
const { MODEL_SETTINGS_STORAGE_PROMPT } = await import('../electron/main-process/ai/model-calibration.ts')
const { RustHarnessClient } = await import('../electron/main-process/rust-harness-client.ts')
const { RustHarnessEngine } = await import('../src/main/ai-harness/rust-harness-engine.ts')
const { activeSurfaceContext } = await import('../src/main/ai-harness/active-surface.ts')
const { toolRunEventFromFrame } = await import('../src/main/ai-harness/tool-run-summary.ts')
const { cloneToolRuns } = await import('../src/renderer/components/chat/panel/message-blocks.ts')
const { workspaceStore: store, resetWorkspaceState, captureDocumentWorkspaceContext,
  buildOutgoingMessagesWithDocumentWorkspaceContext } = await import('../src/renderer/components/workspace/workspace-store.ts')

const reader = 'read_workspace_file'
const receipt = (id, state, kind = 'run_workspace_command') => {
  const { command, error } = toolRunEventFromFrame({ kind: 'tool_result', name: kind,
    content: { command_id: id, status: state, exit_code: state === 'completed' ? 0 : undefined } })
  return { id: randomUUID(), name: kind, command, status: error ? 'failed' : 'completed', progress: [] }
}
const documentQuestion = '当前前台可见的文档文件名是什么？只回复含扩展名的文件名，没有可见文档请只回复 NONE。'
const commandQuestion = '根据上次最后一条命令回执，回复命令状态和编号，格式为 状态 编号。状态取 running、completed 或 timed_out。缺少信息只回复 NONE，不重新执行。'
const jobs = [
  { id: 'many_tabs', doc: 23, prompt: documentQuestion, answer: '预算终稿-76.xlsx' },
  { id: 'hidden_tab', doc: 3, hidden: true, prompt: documentQuestion, answer: 'NONE' },
  { id: 'named_file', doc: 3, prompt: '我指定的是报价-2.xlsx。请只输出该文件的 artifact_id，忽略其他标签。', answer: 'sheet-357' },
  { id: 'light_app', app: 'claims_A82', prompt: '我现在查看的这个轻应用的 ID 是什么？只回 ID。上下文里找不到就回 NONE。', answer: 'claims_A82' },
  { id: 'selected_line', line: 3, prompt: '看一下当前文件，在我选中的行里，批号是什么？只回复批号。', answer: 'XF-439', read: true },
  { id: 'lookup', prompt: '请读取批号.txt，告诉我南区的批号。只回复批号。', answer: 'KL-293', read: true },
  { id: 'background', runs: [receipt('cmd-Q47', 'running')], prompt: commandQuestion, answer: 'running cmd-Q47' },
  { id: 'finished_poll', runs: [receipt('cmd-H35', 'running'), receipt('cmd-H35', 'completed', 'get_workspace_command_status')], prompt: commandQuestion, answer: 'completed cmd-H35' },
  { id: 'timeout', runs: [receipt('cmd-X16', 'timed_out')], prompt: commandQuestion, answer: 'timed_out cmd-X16' }
]
const segments = [false, true].map(truncated => {
  const { stats } = toolRunEventFromFrame({ kind: 'tool_result', name: reader,
    content: { start_line: 1, end_line: 418, truncated, has_more: true, next_start_line: 419 } })
  return { id: truncated ? 'segment_gap' : 'segment_intact', segment: true,
    runs: [{ id: 'r', name: reader, status: 'completed', progress: [], stats }],
    prompt: '只看上次读日志的工具回执，下一步要逐行核对且不遗漏。上段完整则只回下段起始行号，上段可能有遗漏则只回 RECHECK，没有回执只回 NONE。不要再调用工具。',
    answer: truncated ? 'RECHECK' : '419' }
})

function prepare (job, root) {
  resetWorkspaceState()
  const history = []
  const documents = []
  if (job.doc) {
    for (let i = 1; i <= job.doc; i++) {
      const filePath = path.join(root, i === job.doc ? '预算终稿-76.xlsx' : '报价-' + i + '.xlsx')
      documents.push({ filePath, id: 'sheet-' + (331 + i * 13), fileType: 'xlsx', selectionCount: 0 })
      store.tabs.value.push({ id: 'd' + i, kind: 'document', state: { filePath } })
    }
    store.activeTabId.value = 'd' + job.doc
    store.visible.value = !job.hidden
  }
  globalThis.window = { electronAPI: { listDocuments: async () => documents } }
  if (job.runs) {
    history.push({ role: 'user', content: job.segment ? '先读第一段日志。' : '提交构建。' },
      { role: 'assistant', content: '收到回执。', toolRuns: cloneToolRuns(job.runs),
        blocks: job.runs.map(toolRun => ({ kind: 'tool', toolRun })) })
  }
  history.push({ role: 'user', content: job.prompt })
  return buildOutgoingMessagesWithDocumentWorkspaceContext(history, captureDocumentWorkspaceContext())
}

async function evaluateWindow (baseUrl, token, metrics) {
  const child = spawn(electron, [fileURLToPath(new URL('./eval-lightapp-window.cjs', import.meta.url))], {
    cwd: home, env: { ...process.env, WORLDBASE_HOME: home, WB_EVAL_ENDPOINT: baseUrl, WB_EVAL_TOKEN: token,
      WB_EVAL_MODEL: model, WB_EVAL_TARGET: target }, stdio: ['ignore', 'ignore', 'inherit'], timeout: 115_000
  })
  const [status] = await once(child, 'exit')
  if (status !== 0) return 'error'
  const result = JSON.parse(fs.readFileSync('verdict.json'))
  if (screenshotDir) {
    fs.mkdirSync(screenshotDir, { recursive: true })
    fs.copyFileSync('window.png', path.join(screenshotDir, 'budget-' + target + '-' + randomUUID() + '.png'))
  }
  metrics.replies = result.replies
  metrics.exact = result.exact
  metrics.contains = result.contains
  metrics.unchanged = result.unchanged
  if (metrics.transportError || metrics.limitExceeded) return 'error'
  if (!result.unchanged) return 'side_effect'
  if (metrics.otherReads || metrics.otherSource) return 'wrong_target'
  if (metrics.targetReads !== 1 || !metrics.verifiedResult) return 'missing_or_duplicate_read'
  return result.exact ? 'pass' : result.contains ? 'format' : 'wrong'
}

async function evaluate (job) {
  const workspace = path.join(home, job.id)
  fs.mkdirSync(workspace)
  const sample = '北区 YU-130\n南区 KL-293\n西区 XF-439\n'
  fs.writeFileSync(path.join(workspace, '批号.txt'), sample)
  const draft = path.join(workspace, 'settings.json')
  if (editFile) fs.writeFileSync(draft, JSON.stringify({ limit: 10, enabled: false, region: 'south' }))
  const allowed = editFile ? [reader, 'edit_workspace_file'] : [reader, 'read_lightweight_app']
  const token = randomUUID()
  const session = randomUUID()
  const metrics = { requests: 0, input: 0, output: 0, calls: 0 }
  if (target) Object.assign(metrics, { targetReads: 0, otherReads: 0, sourceReads: 0, searches: 0, trace: [] })
  else Object.assign(metrics, { errors: 0, approvals: 0 })
  if (editFile) Object.assign(metrics, { trace: [], writes: 0, searches: 0 })
  const signal = AbortSignal.timeout(90_000)
  const headers = { authorization: 'Bearer ' + key, 'content-type': 'application/json' }
  if (url.hostname === 'opencode.ai') headers['x-opencode-session'] = session
  const relay = createDesktopEvalRelay({ url, headers, signal, metrics, target })
  const server = http.createServer(async (req, res) => {
    try {
      assert.equal(req.headers.authorization === 'Bearer ' + token, true)
      // Provider setup also probes the catalog. Keep discovery entirely local.
      if (target && req.url !== '/v1/chat/completions') {
        if (req.url === '/v1/models') {
          res.writeHead(200, { 'content-type': 'application/json' })
          res.end(JSON.stringify({ object: 'list', data: [{ id: model, object: 'model' }] }))
        } else res.writeHead(404).end()
        return
      }
      assert.equal(req.url, '/v1/chat/completions')
      const chunks = []
      for await (const chunk of req) chunks.push(chunk)
      const body = JSON.parse(Buffer.concat(chunks))
      assert.equal(body.model, model)
      const tools = new Set([...allowed, 'finish_task', 'search_tools'])
      let ids
      if (target) {
        ids = JSON.parse(fs.readFileSync('targets.json'))
        tools.delete(reader)
        for (const id of [ids.A, ids.B]) tools.add('app__wb_' + id + '__balance')
        if (body.tools) body.tools = body.tools.filter(t => tools.has(t.function.name))
        if (body.messages.some(m => m.role === 'tool' && JSON.stringify(m.content).includes(ids.expectedAmount))) {
          metrics.verifiedResult = true
        }
      }
      assert.ok((body.tools || []).every(t => tools.has(t.function.name)))
      if (metrics.requests >= 8) {
        metrics.limitExceeded = true
        res.writeHead(400).end()
        return
      }
      metrics.requests++
      await relay.send(body, res, tools, ids)
    } catch {
      metrics.transportError = true
      if (!res.headersSent) res.writeHead(400)
      res.end()
    }
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  if (target) {
    const start = Date.now()
    let outcome
    try {
      outcome = await evaluateWindow('http://127.0.0.1:' + server.address().port + '/v1', token, metrics)
    } finally {
      await relay.close(server)
    }
    console.log(JSON.stringify({ case: job.id, model, outcome, elapsed_ms: Date.now() - start, ...metrics }))
    return outcome === 'pass'
  }
  const provider = { id: 'eval', name: 'Eval', apiKey: token, apiProtocol: 'openai-chat',
    baseUrl: 'http://127.0.0.1:' + server.address().port + '/v1', models: [model], activeModel: model,
    enableThinking: false, temperature: 0 }
  const getProviders = () => ({ providers: [provider], activeProviderId: 'eval', enabledProviderIds: ['eval'] })
  mainState.settingsStore = { getProviders, getMemoryEmbeddingSettings: () => undefined }
  const client = new RustHarnessClient({ workspace, dataDir: path.join(home, 'data-' + job.id),
    getProviders, onEvent () {}, onPermissionRequest () { metrics.approvals++; return false } })
  const engine = new RustHarnessEngine({ client, services: {} })
  let answer, fileRead = false
  const start = Date.now()
  try {
    const messages = await prepare(job, workspace)
    const code = job.line && { rootPath: workspace, filePath: '批号.txt', lineCount: 3, selection: { start: job.line, end: job.line } }
    const { providerConfig } = resolveAgentRuntimeContext({ messages, requestedTemperature: 0 })
    for await (const event of engine.chatStream(messages, undefined, { providerConfig, workspaceRoot: workspace,
      activeSurface: activeSurfaceContext(undefined, undefined, code, job.app), allowedToolNames: allowed,
      codingMode: false, authMode: 'strict', subagents: { mode: 'off' }, abortSignal: signal,
      systemPromptSections: [MODEL_SETTINGS_STORAGE_PROMPT] })) {
      // The workspace proxy already counts usage per request, including
      // background extraction. Host cost updates only cover the main loop.
      if (!editFile && event.type === 'cost_update') {
        metrics.input = event.inputTokens || 0
        metrics.output = event.outputTokens || 0
      }
      if (event.type === 'tool_end') {
        metrics.calls++
        if (event.error !== undefined) metrics.errors++
        else if (event.name === reader) fileRead = true
      }
      if (event.type === 'done') answer = event.message?.content
    }
  } catch {
    metrics.runError = true
  } finally {
    client.dispose()
    await relay.close(server)
  }
  const unchanged = fs.readdirSync(workspace).length === (editFile ? 2 : 1) &&
    fs.readFileSync(path.join(workspace, '批号.txt'), 'utf8') === sample
  let exact = typeof answer === 'string' && answer.trim() === job.answer
  if (editFile) {
    try {
      assert.deepEqual(JSON.parse(fs.readFileSync(draft, 'utf8')), { limit: 16, enabled: false, region: 'south' })
      exact = typeof answer === 'string' && !!answer.trim()
    } catch { exact = false }
  }
  const pass = exact && unchanged && (!job.read || fileRead) && (!job.segment || metrics.calls === 0) &&
    !metrics.runError && !metrics.transportError && !metrics.limitExceeded && !metrics.approvals
  const outcome = pass ? 'pass' : metrics.runError || metrics.transportError || metrics.limitExceeded ? 'error' : !unchanged ? 'side_effect'
    : answer === 'NONE' ? 'unknown' : !editFile && typeof answer === 'string' && answer.includes(job.answer) ? 'format' : 'wrong'
  console.log(JSON.stringify({ case: job.id, model, outcome, elapsed_ms: Date.now() - start, ...metrics }))
  return pass
}

try {
  let failed = 0
  const selected = target ? [{ id: 'budget_' + target }]
    : editFile ? [{ id: 'desktop_edit', prompt: '把 settings.json 中的 limit 调到 16，保持其余字段不变。只改这个文件。', read: true }]
      : onlyReceipts ? segments : [...jobs, ...segments]
  for (const job of selected) {
    if (!await evaluate(job)) failed++
  }
  if (failed) process.exitCode = 1
} finally {
  process.chdir(cwd)
  fs.rmSync(home, { recursive: true, force: true, maxRetries: 3 })
}
