// From apps/electron, set WORLDBASE_RUST_HARNESS to the built worldbase-app-server.
// The real desktop engine and Rust provider send only to this loopback fixture.
import assert from 'node:assert/strict'
import { once } from 'node:events'
import fs from 'node:fs'
import http from 'node:http'
import { register } from 'node:module'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'

const nativeProbe = { skip: !process.env.WORLDBASE_RUST_HARNESS, timeout: 45_000 }

async function desktopProbe (t, { steps = [], onHostRequest } = {}) {
  const env = process.env
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'wb-desktop-turn-'))
  const workspace = path.join(root, 'workspace')
  fs.mkdirSync(workspace)
  const requests = []
  const server = http.createServer(async (req, res) => {
    const chunks = []
    for await (const chunk of req) chunks.push(chunk)
    const body = JSON.parse(Buffer.concat(chunks))
    if (body.tools) requests.push(body)
    const step = body.tools && steps.shift()
    const delta = step ? { role: 'assistant', tool_calls: [{ index: 0, type: 'function', id: 'step-' + requests.length,
      function: { name: step[0], arguments: JSON.stringify(step[1]) } }] } : { role: 'assistant', content: 'OK' }
    const response = { id: 'fixture', model: body.model, choices: [
      { index: 0, delta, finish_reason: step ? 'tool_calls' : 'stop' }
    ] }
    res.writeHead(200, { 'Content-Type': 'text/event-stream' })
    res.end('data: ' + JSON.stringify(response) + '\n\ndata: [DONE]\n\n')
  })
  let client
  t.after(() => {
    client?.dispose()
    server.closeAllConnections()
    server.close()
    process.env = env
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 3 })
  })
  process.env = { PATH: env.PATH, HOME: root, USERPROFILE: root, TMPDIR: root, NO_PROXY: '*',
    WORLDBASE_RUST_HARNESS: path.resolve(env.WORLDBASE_RUST_HARNESS) }
  await import('./register-ts-hooks.mjs')
  const { mainState } = await import('../electron/main-process/state.ts')
  const { RustHarnessClient } = await import('../electron/main-process/rust-harness-client.ts')
  const { RustHarnessEngine } = await import('../src/main/ai-harness/rust-harness-engine.ts')
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const model = 'gpt-5.4'
  const provider = { id: 'local', name: 'Local', apiKey: 'fixture-key', apiProtocol: 'openai-chat',
    baseUrl: 'http://127.0.0.1:' + server.address().port + '/v1', models: [model], activeModel: model,
    enableThinking: true, modelCapabilities: { [model]: { reasoningEffort: 'high' } } }
  const getProviders = () => ({ providers: [provider], activeProviderId: 'local', enabledProviderIds: ['local'] })
  const previous = mainState.settingsStore
  t.after(() => { mainState.settingsStore = previous })
  mainState.settingsStore = { getProviders, getMemoryEmbeddingSettings: () => undefined }
  client = new RustHarnessClient({ workspace, dataDir: path.join(root, 'data'), getProviders, onEvent () {}, onHostRequest })
  const engine = new RustHarnessEngine({ client, services: {} })
  return { client, engine, requests, root, workspace, model }
}

test('desktop turns preserve model defaults and isolate the foreground light app on the wire', nativeProbe, async t => {
  const { engine, requests, workspace: root, model } = await desktopProbe(t)
  // Run the request resolver without launching Electron windows.
  register('data:text/javascript,' + encodeURIComponent(`
    export function resolve (id, context, next) {
      if (id === '../windows.js' && context.parentURL?.endsWith('/ai/agent-context.ts')) {
        return { url: 'data:text/javascript,export function broadcastToAppWindows() {}', shortCircuit: true }
      }
      return next(id, context)
    }
  `))
  const { resolveAgentRuntimeContext } = await import('../electron/main-process/ai/agent-context.ts')
  const { activeSurfaceContext } = await import('../src/main/ai-harness/active-surface.ts')
  const code = { rootPath: root, filePath: 'private-selection.ts', lineCount: 10, selection: { start: 3, end: 7 } }
  const messages = [{ role: 'user', content: '当前对象是什么？' }]
  for (const activeSurface of [activeSurfaceContext(undefined, undefined, code, 'notes_A-1'),
    activeSurfaceContext(undefined, undefined, undefined, 'bad/id'), activeSurfaceContext(undefined, undefined, code)]) {
    const { providerConfig } = resolveAgentRuntimeContext({ messages })
    await engine.chat(messages, { providerConfig, activeSurface, workspaceRoot: root, codingMode: false,
      abortSignal: AbortSignal.timeout(10_000) })
  }
  assert.equal(requests.length, 3)
  for (const body of requests) {
    assert.equal(body.model, model)
    assert.equal(body.reasoning_effort, 'high')
    assert.deepEqual(body.tools, requests[0].tools)
  }
  const tools = new Map(requests[0].tools.map(tool => [tool.function.name, tool.function]))
  assert.ok(tools.get('search_tools').parameters.properties)
  assert.ok(tools.get('read_lightweight_app').parameters.properties.id)
  assert.match(tools.get('manage_plugins').description, /chat_build_request/)
  const [app, invalid, file] = requests.map(body => JSON.stringify(body.messages))
  assert.match(app, /worldbase\.lightapp\.notes_A-1/)
  assert.doesNotMatch(app, /private-selection\.ts/)
  assert.doesNotMatch(invalid, /bad\/id|notes_A-1|private-selection\.ts/)
  assert.match(file, /private-selection\.ts/)
  assert.doesNotMatch(file, /notes_A-1/)
})

test('a dropped workbook can be read and drafted outside the workspace without granting its folder', nativeProbe, async t => {
  const steps = []
  const drafts = []
  const { client, engine, requests, root, workspace, model } = await desktopProbe(t, {
    steps,
    onHostRequest ({ requestKind, payload }) {
      if (requestKind === 'document.draftStaged') drafts.push(payload)
      return { success: true }
    }
  })
  const { default: ExcelJS } = await import('exceljs')
  const desktop = path.join(root, 'Desktop')
  fs.mkdirSync(desktop)
  const source = path.join(desktop, '工作簿1.xlsx')
  const sibling = path.join(desktop, '工作簿2.xlsx')
  const book = new ExcelJS.Workbook()
  book.addWorksheet('明细').addRows([['年度', '金额'], [2025, 12]])
  await book.xlsx.writeFile(source)
  const original = fs.readFileSync(source)
  fs.copyFileSync(source, sibling)

  steps.push(
    ['select_work_mode', { mode: 'document' }],
    ['doc_parse', { path: sibling }],
    ['doc_parse', { path: source }],
    ['doc_parse', { path: source, sheet: '明细', range: 'B2' }],
    ['doc_draft', { file_path: source, kind: 'xlsx', ops: [
      { op: 'xlsx_set_cell', sheet: '明细', address: 'B2', value: 18 }
    ] }],
    ['finish_task', { task_summary: '已生成修改草稿。' }]
  )
  const reads = []
  const options = {
    providerConfig: { providerId: 'local', model }, abortSignal: AbortSignal.timeout(15_000),
    observeToolResult (name, content, failed) {
      if (name === 'doc_parse') reads.push({ content, failed })
    }
  }
  await engine.chat([{ role: 'user', content: '把附件工作簿1.xlsx 明细表里的金额改成 18。' }], {
    ...options, conversationId: 'workbook', hostConversationId: 'workbook',
    documentPaths: [source, source, desktop, 'relative.docx', path.join(desktop, 'missing.xlsx')]
  })
  // The small-file prompt contains no local path. The document tools and
  // single-file selection must reach the very first model call.
  const first = requests[0]
  for (const name of ['doc_parse', 'doc_draft']) {
    assert.ok(first.tools.some(tool => tool.function.name === name))
  }
  const instructions = first.messages.filter(message => message.role === 'system').map(message => message.content).join('\n')
  assert.match(instructions, /Desktop.*工作簿1\.xlsx/)
  assert.doesNotMatch(instructions, /工作簿2\.xlsx|relative\.docx|missing\.xlsx/)
  assert.deepEqual(reads.map(read => read.failed), [true, false, false], JSON.stringify(reads))
  const full = JSON.parse(reads[1].content)
  assert.ok(full.artifact_id)
  assert.deepEqual(full.sheets[0].rows[1], [2025, 12])
  assert.deepEqual(JSON.parse(reads[2].content).sheets[0].rows, [[12]])
  assert.equal(drafts.length, 1)
  const { artifactId, draftPath, sourceSha256 } = drafts[0]
  assert.equal(artifactId, full.artifact_id)
  assert.deepEqual(fs.readFileSync(source), original)
  const saved = await client.call('doc.draft.apply', { artifactId, draftPath, sourceSha256 })
  const updated = await new ExcelJS.Workbook().xlsx.readFile(source)
  assert.equal(updated.getWorksheet('明细').getCell('B2').value, 18)
  assert.deepEqual(fs.readFileSync(path.join(workspace, saved.backupPath)), original)
  assert.deepEqual(fs.readFileSync(sibling), original)

  // A later chat knows the exact source path, but has no attachment grant.
  steps.push(['select_work_mode', { mode: 'document' }], ['doc_parse', { path: source }],
    ['finish_task', { task_summary: '无法读取。' }])
  await engine.chat([{ role: 'user', content: '读取文件 ' + source }], {
    ...options, conversationId: 'other', hostConversationId: 'other'
  })
  assert.equal(reads.length, 4)
  assert.equal(reads[3].failed, true)
})
