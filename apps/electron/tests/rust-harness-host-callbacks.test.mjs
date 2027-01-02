import assert from 'node:assert/strict'
import { AsyncLocalStorage } from 'node:async_hooks'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import './register-ts-hooks.mjs'
import { RustHarnessEngine, codingEventsForGenericFileResult, codingEventsForToolResult, shouldActivateCodingMode, webToolResultEvents, fileWritePreviewEvents } from '../src/main/ai-harness/rust-harness-engine.ts'
import { toRendererStreamEvent } from '../electron/main-process/ai/stream-event-contract.ts'
import { codingStatusForCancelledRun } from '../src/shared/coding-status-types.ts'
import {
  CODING_STATE_STORAGE_PREFIX,
  MAX_CODING_DIFF_BYTES,
  clearCodingState,
  codingStateStorageKey,
  decodeCodingState,
  encodeCodingState,
  loadCodingState,
  saveCodingStateNow
} from '../src/renderer/components/chat/panel/coding-status-storage.ts'
import { ElectronToolRegistry } from '../src/main/ai-harness/electron-tool-registry.ts'
import { MCPService } from '../src/main/mcp/mcp-service.ts'
import { UsageStore, cacheHitRate, totalInputTokens } from '../src/main/settings/usage-store.ts'
import { RustHarnessClient } from '../electron/main-process/rust-harness-client.ts'
import { streamCanvasAgent } from '../electron/main-process/creative-canvas-agent.ts'
import { canvasWorkspaceId } from '@worldbase/creative-canvas/contracts/creative-canvas-agent'
import { normalizeRustAskUserQuestions, normalizeRustAskUserResponse } from '../electron/main-process/ai/rust-ask-user-contract.ts'
import {
  HOST_CAPABILITY_IDS,
  HOST_CAPABILITY_MAX_DEADLINE_MS,
  HOST_CAPABILITY_MAX_INPUT_BYTES,
  HOST_CAPABILITY_MAX_OUTPUT_BYTES,
  HOST_CAPABILITY_PROTOCOL_VERSION,
  normalizeHostCapabilityDeadline,
  parseHostCapabilityInvokeRequest
} from '../src/main/ai-harness/host-capability-contract.ts'
import { createHostCapabilityRegistry } from '../src/main/ai-harness/host-capability-registry.ts'

const SESSION_ID = 'rust-host-test-session'

test('privacy setting survives a native harness restart', {
  skip: !process.env.WORLDBASE_RUST_HARNESS,
  timeout: 30_000
}, async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'wb-privacy-'))
  const options = { workspace: root, dataDir: root, onEvent () {} }
  const client = new RustHarnessClient(options)
  const reopened = new RustHarnessClient(options)
  t.after(async () => {
    client.dispose()
    reopened.dispose()
    await fs.rm(root, { recursive: true, force: true })
  })
  const initial = await client.getPrivacyRedaction()
  assert.equal(initial.enabled, false)
  assert.deepEqual(initial.fields, ['apiKey', 'privateKey', 'token', 'password', 'email', 'phone', 'idCard', 'bankCard'])
  await client.savePrivacyRedaction(true)
  await client.call('settings.set', { key: 'provider', value: { kind: 'mock', model: 'echo' } })
  const prompt = 'me@example.org password=test-password'
  const send = async (active, stream, conversation) => {
    let reply = ''
    await new Promise((resolve, reject) => {
      active.chatStream(stream, conversation, prompt, {}, frame => {
        if (frame.kind === 'delta') reply += frame.text
        if (frame.kind === 'error') reject(new Error(frame.message))
        if (frame.kind === 'done') resolve()
      }).catch(reject)
    })
    assert.ok(reply.includes(prompt))
  }
  await send(client, 'privacy-stream', 'privacy-chat')
  const recent = await client.listPrivacyRedactions()
  assert.ok(!JSON.stringify(recent).includes('test-password'))
  const hit = recent.find(row => row.field === 'password')
  assert.ok(hit)
  assert.equal(await client.revealPrivacyRedaction(hit.id), 'test-password')
  client.dispose()
  assert.deepEqual(await reopened.getPrivacyRedaction(), { ...initial, enabled: true })
  assert.deepEqual(await reopened.listPrivacyRedactions(), [])
  await assert.rejects(reopened.revealPrivacyRedaction(hit.id))
  await send(reopened, 'privacy-next', 'privacy-chat')
  const passwordAlias = async () => {
    const row = (await reopened.listPrivacyRedactions()).find(item => item.field === 'password' && item.source === 'chat')
    assert.ok(row?.replacement.startsWith('[WB_password_'))
    return row.replacement
  }
  assert.equal(await passwordAlias(), hit.replacement)
  await reopened.clearPrivacyRedactions()
  await send(reopened, 'privacy-new', 'other-chat')
  assert.notEqual(await passwordAlias(), hit.replacement)
  await reopened.savePrivacyRedaction(false)
  assert.deepEqual(await reopened.getPrivacyRedaction(), initial)
})

test('privacy uses the Rust setting directly and rejects unconfirmed or legacy responses', async () => {
  const client = new RustHarnessClient({ workspace: process.cwd(), dataDir: os.tmpdir(), onEvent: () => {} })
  const key = 'privacy.redactionEnabled'
  let value = false
  client.call = async (method, params) => {
    if (method === 'settings.get') {
      assert.deepEqual(params, { key })
      return { key, value, fields: ['email', 'token'] }
    }
    assert.equal(method, 'settings.set')
    assert.deepEqual(params, { key, value: !value })
    value = params.value
    return { ok: true }
  }
  for (const enabled of [true, false]) {
    await client.savePrivacyRedaction(enabled)
    assert.deepEqual(await client.getPrivacyRedaction(), { enabled, fields: ['email', 'token'] })
  }
  await assert.rejects(client.savePrivacyRedaction('false'), TypeError)
  client.call = async () => ({ key, value: true })
  await assert.rejects(client.getPrivacyRedaction(), /redaction rules/)
  await assert.rejects(client.savePrivacyRedaction(true), /did not confirm/)
})

test('redaction history keeps originals out of the list and reveals only the requested ID', async () => {
  const client = new RustHarnessClient({ workspace: process.cwd(), dataDir: os.tmpdir(), onEvent: () => {} })
  const item = { id: 'r1', source: 'chat', field: 'email', preview: 'e•••@•••', replacement: '[masked]', count: 2, updatedAt: '2026-12-01T12:00:00Z' }
  const value = 'example@example.test'
  const calls = []
  client.call = async (method, params) => {
    calls.push([method, params])
    if (method === 'privacy.redactions.list') return { items: [{ ...item, value }] }
    if (method === 'privacy.redactions.reveal') return { value }
    return { ok: true }
  }
  assert.deepEqual(await client.listPrivacyRedactions(), [item])
  await assert.rejects(client.revealPrivacyRedaction(''), TypeError)
  assert.equal(await client.revealPrivacyRedaction('r1'), value)
  await client.clearPrivacyRedactions()
  assert.deepEqual(calls, [
    ['privacy.redactions.list', {}], ['privacy.redactions.reveal', { id: 'r1' }], ['privacy.redactions.clear', {}]
  ])
})

test('Rust ask_user host contract preserves one bundled 1-4 question request', () => {
  const questions = normalizeRustAskUserQuestions({
    questions: [
      { id: 'mode', question: 'Mode?', options: ['Fast', 'Careful'] },
      { id: 'format', question: 'Format?', options: ['JSON', 'Text'] },
      { id: 'third', question: 'Third?', options: ['A'] },
      { id: 'fourth', question: 'Fourth?', options: ['B'] },
      { id: 'ignored', question: 'Ignored?', options: ['C'] }
    ]
  }, 'request-batch')
  assert.equal(questions.length, 4)

  const response = normalizeRustAskUserResponse([
    { questionId: 'mode', selectedOption: 'Careful', customAnswer: null },
    { questionId: 'format', selectedOption: 'JSON', customAnswer: 'Markdown' }
  ], questions.slice(0, 2))
  assert.deepEqual(response, {
    answers: [
      { question: 'Mode?', answer: 'Careful' },
      { question: 'Format?', answer: 'Markdown' }
    ]
  })
})

test('Rust ask_user host contract retains legacy single payload and response aliases', () => {
  const questions = normalizeRustAskUserQuestions({
    question: 'Continue?',
    choices: ['Yes', 'No']
  }, 'request-legacy')
  assert.deepEqual(questions, [{
    id: 'request-legacy-question-1',
    question: 'Continue?',
    options: ['Yes', 'No']
  }])
  assert.deepEqual(normalizeRustAskUserResponse({ answer: 'Yes' }, questions), {
    answers: [{ question: 'Continue?', answer: 'Yes' }],
    answer: 'Yes'
  })
})

function createNativeToolClient (domainTools = []) {
  return {
    async start () {},
    getAvailableTools: () => domainTools.map(tool => typeof tool === 'string'
      ? { name: tool, description: `Rust ${tool}`, inputSchema: { type: 'object' } }
      : tool)
  }
}

function createServices (overrides = {}) {
  return {
    projectFS: {
      async readFile () { return '' },
      async writeFile () {},
      async listProjects () { return [] }
    },
    runtimeManager: {
      getStatus () { return { status: 'stopped' } }
    },
    builderService: {},
    apiClient: {},
    dataAccess: {},
    asyncTaskManager: {
      startTask () { return { task_id: 'task-1' } },
      getTask () { return null }
    },
    ...overrides
  }
}

function createHarnessEngine (services, domainToolNames = []) {
  return new RustHarnessEngine({
    client: createNativeToolClient(domainToolNames),
    services
  })
}

async function collectHostTools (engine, context = {}) {
  // collectCustomTools is intentionally private to the facade. Calling it in
  // this bridge test lets us inspect exactly the registrations that Rust sees
  // before it sends a tool.execute host request.
  return await engine.collectCustomTools(context)
}

function getTool (registrations, name) {
  const tool = registrations.find(candidate => candidate.definition.name === name)
  assert.ok(tool, `expected Rust registration for ${name}`)
  return tool
}

async function dispatchToolExecute (registrations, name, args, onProgress) {
  const client = new RustHarnessClient({
    workspace: process.cwd(),
    dataDir: path.join(os.tmpdir(), 'worldbase-rust-host-test'),
    onEvent: () => {}
  })
  const responses = []
  const progress = []
  client.sessionCustomTools.set(SESSION_ID, new Map(
    registrations.map(tool => [tool.definition.name, tool])
  ))
  client.handlers.set(SESSION_ID, frame => {
    progress.push(frame)
    onProgress?.(frame)
  })
  client.respondHost = async (requestId, result) => {
    responses.push({ requestId, result })
  }

  await client.handleHostRequest({
    requestId: `request-${name}`,
    requestKind: 'tool.execute',
    payload: { name, args },
    streamId: 'rust-host-test-stream'
  }, SESSION_ID)

  assert.equal(responses.length, 1, 'every Rust host request receives one response')
  return { result: responses[0].result, progress }
}

test('project file tools are Rust-native and register no Node override', async () => {
  // read/write/edit/patch/delete/list project files plus project glob/grep
  // search execute in Rust (`electron_native`), including the Office
  // direct-write guard and the SafeWriter-style backup.
  const services = createServices()
  const registrations = await collectHostTools(createHarnessEngine(services), { authMode: 'strict' })

  for (const name of [
    'read_project_file',
    'write_project_file',
    'edit_project_file',
    'patch_project_file',
    'delete_project_file',
    'list_project_files',
    'glob_search',
    'grep_search',
    'run_shell_command',
    'get_command_status',
    'query_project_database',
    'analyze_project_data',
    'create_project',
    'list_projects',
    'start_project_server',
    'restart_project_server',
    'get_project_status',
    'get_project_logs',
    'rebuild_project',
    'finalize_project',
    'clear_project_build_flag',
    'call_project_api',
    'create_agent',
    'create_agent_group',
    'list_agent_workspace_catalog',
    'run_skill',
    'list_skills',
    'install_skill',
    'manage_todo_list',
    'spawn_subagents',
    'web_search',
    'fetch_webpage',
    'mcp_call',
    'mcp_list_servers',
    'mcp_list_resources',
    'mcp_read_resource',
    'mcp_list_prompts',
    'mcp_get_prompt',
    'install_mcp_server',
    'local_read_file',
    'local_run_command',
    'local_write_file',
    'create_scheduled_task',
    'list_scheduled_tasks',
    'start_async_task',
    'get_task_status',
    'read_document',
    'list_documents'
  ]) {
    assert.equal(
      registrations.some(tool => tool.definition.name === name),
      false,
      `${name} must execute in Rust, not through a Node host override`
    )
  }
})

test('folder-workspace file tools are Rust-native and register no Node override', async () => {
  // list/read/write/edit/patch/delete/glob/grep workspace tools execute in
  // Rust (`electron_native`); the facade's onNativeToolResult hook broadcasts
  // folderWorkspace:changed from the Rust result shapes.
  const workspaceRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'worldbase-rust-workspace-'))
  try {
    const services = createServices()
    const registrations = await collectHostTools(createHarnessEngine(services), {
      authMode: 'strict',
      workspaceRoot
    })

    for (const name of [
      'list_workspace_files',
      'read_workspace_file',
      'write_workspace_file',
      'edit_workspace_file',
      'patch_workspace_file',
      'delete_workspace_file',
      'glob_workspace',
      'grep_workspace'
    ]) {
      assert.equal(
        registrations.some(tool => tool.definition.name === name),
        false,
        `${name} must execute in Rust, not through a Node host override`
      )
    }
  } finally {
    await fs.rm(workspaceRoot, { recursive: true, force: true })
  }
})

test('Rust-native image tools no longer register a Node Studio fallback', async () => {
  // generate_image / edit_image are Rust-native (`electron_native`): requests
  // land in the Rust `studio_pending_tasks` queue that the renderer drains.
  // A Node host override would write to a dead in-memory buffer, so the
  // facade must not register one even when Studio services are present.
  const services = createServices({
    settingsStore: {},
    imageLibraryStore: {},
    enqueueStudioImageTasks: () => {}
  })
  const registrations = await collectHostTools(createHarnessEngine(services), { authMode: 'strict' })

  for (const name of ['generate_image', 'edit_image']) {
    assert.equal(
      registrations.some(tool => tool.definition.name === name),
      false,
      `${name} must execute in Rust, not through a Node host override`
    )
  }
})

test('Rust-advertised Electron domain tools use Node overrides', async () => {
  const services = createServices({
    mcpService: {
      async executeServerTool () { return {} }
    },
    settingsStore: { getProviders: () => ({ providers: [], activeProviderId: '', enabledProviderIds: [] }) },
    imageLibraryStore: {},
    enqueueStudioImageTasks: () => {}
  })
  const nativeNames = [
    'write_project_file',
    'write_workspace_file',
    'generate_image',
    'mcp_call'
  ]
  const registrations = await collectHostTools(createHarnessEngine(services, nativeNames), {
    authMode: 'strict',
    workspaceRoot: process.cwd()
  })

  for (const name of ['write_project_file', 'write_workspace_file', 'generate_image', 'mcp_call']) {
    const registration = getTool(registrations, name)
    assert.equal(registration.domain, 'electron_host_override', `${name} must use the exact Electron handler`)
  }
})

test('canonical Node catalog excludes Rust-native image tools', () => {
  const registry = new ElectronToolRegistry({
    services: createServices(),
    getNativeToolDefinitions: () => []
  })
  const definitions = registry.getToolDefinitions()
  const registrations = registry.createRegistrations({})

  for (const name of ['generate_image', 'edit_image']) {
    assert.equal(definitions.some(tool => tool.name === name), false, `${name} must be owned by Rust, not the Node catalog`)
    assert.equal(registrations.some(tool => tool.definition.name === name), false, `${name} must not register a Node handler`)
  }
})

test('electronNative tools keep their Rust schema and cannot be shadowed by host registrations', async () => {
  const nativeTool = {
    name: 'write_project_file',
    description: 'Rust-native write implementation',
    inputSchema: {
      type: 'object',
      properties: {
        rust_only_value: { type: 'string' }
      },
      required: ['rust_only_value']
    },
    electronNative: true
  }
  const engine = createHarnessEngine(createServices(), [nativeTool])
  const visible = engine.getAvailableTools().find(tool => tool.name === nativeTool.name)

  assert.ok(visible)
  assert.equal(visible.description, nativeTool.description)
  assert.deepEqual(visible.parameters, nativeTool.inputSchema)
  assert.equal(visible.electronNative, true)

  const registrations = await collectHostTools(engine, {
    customTools: [{
      domain: 'electron_host_override',
      definition: {
        name: nativeTool.name,
        description: 'Caller override that must be ignored',
        parameters: { type: 'object' }
      },
      handler: async () => ({ source: 'node' })
    }]
  })
  assert.equal(
    registrations.some(tool => tool.definition.name === nativeTool.name),
    false,
    'an explicit Rust ownership declaration must suppress placeholders, legacy handlers, and custom overrides'
  )
})

test('new electronNative tools need no frozen Node registry entry', async () => {
  const nativeTool = {
    name: 'new_rust_native_feature',
    description: 'A feature implemented entirely in Rust',
    inputSchema: {
      type: 'object',
      properties: { query: { type: 'string' } },
      required: ['query']
    },
    electronNative: true
  }
  const engine = createHarnessEngine(createServices(), [nativeTool])

  assert.deepEqual(
    engine.getAvailableTools().find(tool => tool.name === nativeTool.name),
    {
      name: nativeTool.name,
      description: nativeTool.description,
      parameters: nativeTool.inputSchema,
      electronNative: true
    }
  )
  const registrations = await collectHostTools(engine)
  assert.equal(registrations.some(tool => tool.definition.name === nativeTool.name), false)
})

test('all canonical Electron tools have an explicit execution owner', async () => {
  const services = createServices({
    documentStore: {},
    skillStore: {},
    agentStore: {},
    agentGroupStore: {},
    settingsStore: {},
    readActivePage: async () => ({
      title: '',
      url: '',
      textPreview: '',
      fullTextAvailable: false,
      interactiveElements: [],
      formFields: []
    }),
    interactWithActivePage: async () => ({ ok: true, type: 'wait', timeoutMs: 0 }),
    mcpService: new MCPService(),
    scheduledTaskService: {}
  })
  const catalog = new ElectronToolRegistry({
    services,
    getNativeToolDefinitions: () => [],
    runSubagents: async () => []
  }).getToolDefinitions()
  const canonicalNames = catalog.map(tool => tool.name).sort()
  assert.equal(canonicalNames.length, 8)
  assert.equal(new Set(canonicalNames).size, 8)
  // Rust advertises and executes native tools without a Node handler.
  for (const name of [
    'generate_image',
    'edit_image',
    'list_workspace_files',
    'read_workspace_file',
    'write_workspace_file',
    'edit_workspace_file',
    'patch_workspace_file',
    'delete_workspace_file',
    'glob_workspace',
    'grep_workspace',
    'read_project_file',
    'write_project_file',
    'edit_project_file',
    'patch_project_file',
    'delete_project_file',
    'list_project_files',
    'glob_search',
    'grep_search',
    'run_shell_command',
    'get_command_status',
    'query_project_database',
    'analyze_project_data',
    'create_project',
    'list_projects',
    'start_project_server',
    'restart_project_server',
    'get_project_status',
    'get_project_logs',
    'rebuild_project',
    'finalize_project',
    'clear_project_build_flag',
    'call_project_api',
    'create_agent',
    'create_agent_group',
    'list_agent_workspace_catalog',
    'run_skill',
    'list_skills',
    'install_skill',
    'manage_todo_list',
    'spawn_subagents',
    'web_search',
    'fetch_webpage',
    'mcp_call',
    'mcp_list_servers',
    'mcp_list_resources',
    'mcp_read_resource',
    'mcp_list_prompts',
    'mcp_get_prompt',
    'install_mcp_server',
    'local_read_file',
    'local_run_command',
    'local_write_file',
    'create_scheduled_task',
    'list_scheduled_tasks',
    'start_async_task',
    'get_task_status',
    'read_document',
    'list_documents'
  ]) {
    assert.equal(canonicalNames.includes(name), false, `${name} must be Rust-owned and absent from the Node catalog`)
  }

  const registrations = await collectHostTools(
    createHarnessEngine(services, canonicalNames),
    { authMode: 'auto', workspaceRoot: process.cwd() }
  )
  const hostNames = registrations
    .filter(tool => tool.domain === 'electron_host_override')
    .map(tool => tool.definition.name)
    .sort()

  assert.deepEqual(hostNames, canonicalNames)
})

test('missing optional Electron services remain explicit host errors instead of Rust fallbacks', async () => {
  // This is intentionally the smallest service set.  Rust still advertises
  // the canonical Electron catalog, but a headless/partially initialized
  // Electron process must not accidentally execute a different Rust
  // implementation for a host-owned tool.
  const services = createServices()
  const contract = JSON.parse(await fs.readFile(
    path.resolve(process.cwd(), '../../harness-rs/crates/tools/electron-tool-contracts.json'),
    'utf8'
  ))
  const canonicalNames = contract.tools.map(tool => tool.name)
  const registrations = await collectHostTools(
    createHarnessEngine(services, canonicalNames),
    { authMode: 'auto' }
  )
  const hostNames = new Set(
    registrations
      .filter(tool => tool.domain === 'electron_host_override')
      .map(tool => tool.definition.name)
  )

  for (const name of canonicalNames) {
    assert.equal(hostNames.has(name), true, `${name} must retain an explicit Electron owner`)
  }

  for (const name of [
    'read_current_page'
  ]) {
    const { result } = await dispatchToolExecute(registrations, name, {})
    assert.deepEqual(result, {
      error: `Electron host service unavailable for ${name}`
    })
  }
})

test('MCP discovery/resource/prompt tools are Rust-native and register no Node override', async () => {
  const mcpService = new MCPService()
  const names = [
    'mcp_list_servers',
    'mcp_list_resources',
    'mcp_read_resource',
    'mcp_list_prompts',
    'mcp_get_prompt',
    'mcp_call',
    'install_mcp_server'
  ]
  const registrations = await collectHostTools(
    createHarnessEngine(createServices({ mcpService }), names.map(name => ({
      name, description: `Rust ${name}`, inputSchema: { type: 'object' }, electronNative: true
    }))),
    { authMode: 'strict' }
  )

  for (const name of names) {
    assert.equal(
      registrations.some(tool => tool.definition.name === name),
      false,
      `${name} must execute in Rust, not through a Node host override`
    )
  }
})

test('project command tools are Rust-native and register no Node override', async () => {
  // The merged run_shell_command / get_command_status pair executes in
  // Rust (`electron_native`) with the same output caps and
  // timeout-to-background semantics the Electron registry used to own.
  const services = createServices()
  const registrations = await collectHostTools(
    createHarnessEngine(services, [
      { name: 'run_project_command', description: 'Rust run_project_command', inputSchema: { type: 'object' }, electronNative: true },
      { name: 'get_project_command_status', description: 'Rust get_project_command_status', inputSchema: { type: 'object' }, electronNative: true }
    ]),
    { authMode: 'auto' }
  )

  for (const name of [
    'run_shell_command',
    'get_command_status'
  ]) {
    assert.equal(
      registrations.some(tool => tool.definition.name === name),
      false,
      `${name} must execute in Rust, not through a Node host override`
    )
  }
})

test('spawn_subagents is Rust-native and registers no Node override', async () => {
  // The harness's own subagent runtime owns child runs, nesting limits, and
  // parent cancellation; the facade must not register a Node shim.
  const client = createNativeToolClient([
    { name: 'spawn_subagents', description: 'Rust spawn_subagents', inputSchema: { type: 'object' }, electronNative: true }
  ])
  const engine = new RustHarnessEngine({ client, services: createServices() })
  const registrations = await collectHostTools(engine)

  assert.equal(
    registrations.some(tool => tool.definition.name === 'spawn_subagents'),
    false,
    'spawn_subagents must execute in Rust, not through a Node host override'
  )
})


test('Rust-advertised Electron document and page tools use host overrides', async () => {
  const services = createServices({
    documentStore: {
      listSummaries: () => [],
      getAllSelections: () => [],
      getArtifact: () => null,
      getArtifactChunks: () => null,
      buildSelectionRefs: () => []
    },
    getMainWindow: () => null,
    readActivePage: async () => ({ title: '', url: '', textPreview: '', fullTextAvailable: false, interactiveElements: [], formFields: [] }),
    interactWithActivePage: async () => ({ ok: true, type: 'wait', timeoutMs: 0 })
  })
  const names = [
    'ask_user',
    'read_current_page',
    'interact_current_page',
    'fill_current_page_form',
    'save_current_page_as_document',
    'list_documents',
    'read_document',
    'open_project_app'
  ]
  const registrations = await collectHostTools(createHarnessEngine(services, names), {
    authMode: 'strict',
    workspaceRoot: process.cwd()
  })
  for (const name of names) {
    const registration = getTool(registrations, name)
    assert.equal(registration.domain, 'electron_host_override', `${name} must use the Electron host implementation`)
  }
})

test('native Rust dynamic MCP results notify the Electron bridge', async () => {
  const nativeResults = []
  const client = createNativeToolClient(['mcp__docs__lookup__abc123'])
  const engine = new RustHarnessEngine({
    client,
    services: createServices(),
    onNativeToolResult: async (name, result) => nativeResults.push({ name, result })
  })

  await engine.handleNativeToolResult({
    kind: 'tool_result',
    name: 'mcp__docs__lookup__abc123',
    content: '{"ok":true,"content":[{"type":"text","text":"done"}]}'
  })

  assert.deepEqual(nativeResults, [
    { name: 'mcp__docs__lookup__abc123', result: { ok: true, content: [{ type: 'text', text: 'done' }] } }
  ])
})

test('Rust receives page state without reviving an obsolete tool restriction', async () => {
  const captured = []
  const client = {
    ...createNativeToolClient(),
    async start () {},
    async chatStream (_sessionId, _conversationId, _text, options, onFrame) {
      captured.push({ options })
      onFrame({ kind: 'assistant_message', content: '已给出计划' })
      onFrame({ kind: 'done' })
      return { streamId: 'plan-visible-stream' }
    }
  }
  const engine = new RustHarnessEngine({ client, services: createServices() })
  const activeSurface = { page: JSON.stringify({ title: 'Plan reference' }) }
  for await (const _event of engine.chatStream([
    { role: 'user', content: '先规划再建项目' }
  ], undefined, { activeSurface, planModeActive: true })) {}

  assert.equal(captured.length, 1)
  assert.deepEqual(captured[0].options.deniedToolNames, [])
  assert.equal(Object.hasOwn(captured[0].options, 'planModeActive'), false)
  assert.deepEqual(captured[0].options.systemPromptSections, [])
  assert.deepEqual(captured[0].options.activeSurface, activeSurface)
})

test('Rust Studio client replays image events published before its RPC response is mapped', async () => {
  const client = new RustHarnessClient({
    workspace: process.cwd(),
    dataDir: path.join(os.tmpdir(), 'worldbase-rust-studio-test'),
    onEvent: () => {}
  })
  client.start = async () => {}
  client.syncSettings = async () => {}
  client.request = async (method, params) => {
    assert.equal(method, 'studio.generate')
    assert.equal(params.size, '1536x1024')
    queueMicrotask(() => {
      client.handleEvent({
        streamId: 'studio-stream-1',
        seq: 1,
        ts: new Date().toISOString(),
        kind: 'image_ready',
        entry: { id: 'native-image', file: 'native-image.png' }
      })
      client.handleEvent({
        streamId: 'studio-stream-1',
        seq: 2,
        ts: new Date().toISOString(),
        kind: 'done'
      })
    })
    return { streamId: 'studio-stream-1' }
  }

  const result = await client.studioGenerate({ prompt: 'A native studio test', size: '1536x1024' })

  assert.deepEqual(result, {
    streamId: 'studio-stream-1',
    entries: [{ id: 'native-image', file: 'native-image.png' }]
  })
  assert.equal(client.hasSession('studio-stream-1'), false)
})

test('Rust client answers direct document host requests without a session mapping', async () => {
  const hostRequests = []
  const responses = []
  const client = new RustHarnessClient({
    workspace: process.cwd(),
    dataDir: path.join(os.tmpdir(), 'worldbase-rust-direct-document-host-test'),
    onEvent: () => {},
    onHostRequest: async request => {
      hostRequests.push(request)
      return { success: true, supported: true }
    }
  })
  client.start = async () => {}
  client.respondHost = async (requestId, result) => {
    responses.push({ requestId, result })
  }

  // Direct document/workbench RPCs do not have the chat session mapping that
  // tool.execute requests use. They must still be dispatched to the Electron
  // host callback immediately instead of being parked in the replay backlog.
  client.handleEvent({
    streamId: 'document-open-direct',
    seq: 0,
    ts: new Date().toISOString(),
    kind: 'host_request',
    requestId: 'document-open-direct-request',
    requestKind: 'document.openOriginal',
    payload: {
      artifactId: 'artifact-1',
      filePath: '/tmp/report.docx'
    }
  })
  await new Promise(resolve => setImmediate(resolve))

  assert.deepEqual(hostRequests, [{
    requestId: 'document-open-direct-request',
    requestKind: 'document.openOriginal',
    payload: {
      artifactId: 'artifact-1',
      filePath: '/tmp/report.docx'
    },
    streamId: 'document-open-direct'
  }])
  assert.deepEqual(responses, [{
    requestId: 'document-open-direct-request',
    result: { success: true, supported: true }
  }])
  assert.equal(client.backlog.has('document-open-direct'), false)
})

test('Rust queues session tools published before their chat response is mapped', async () => {
  const replies = []
  const client = new RustHarnessClient({ workspace: process.cwd(), dataDir: os.tmpdir(), onEvent: () => {} })
  client.start = async () => {}
  client.syncSettings = async () => {}
  client.ensureConversation = async () => {}
  client.respondHost = async (id, result) => { replies.push({ id, result }) }
  client.request = async () => {
    client.handleEvent({ streamId: 'early-stream', kind: 'host_request', requestId: 'early-request', requestKind: 'tool.execute',
      payload: { name: 'canvas_create_node', args: { title: 'Beat' } } })
    return { streamId: 'early-stream' }
  }
  await client.chatStream('canvas-session', 'canvas-conversation', 'Test', {
    customTools: [{ definition: { name: 'canvas_create_node', description: 'Create a node', parameters: {} }, handler: async args => ({ title: args.title }) }]
  })
  await new Promise(resolve => setImmediate(resolve))
  assert.deepEqual(replies, [{ id: 'early-request', result: { title: 'Beat' } }])
})

test('canvas run extends the standard Rust catalog, inherits skills and streams research activity and todos', async () => {
  const workspaceId = canvasWorkspaceId('research')
  const storageId = 'temporary-canvas-run'
  const items = [{ id: 1, title: 'Review references', status: 'completed' }]
  const nativeTools = ['list_skills', 'run_skill', 'manage_todo_list', 'mcp_call', 'web_search', 'web_fetch']
  const client = createNativeToolClient(nativeTools.map(name => ({
    name, description: name, inputSchema: {}, electronNative: true
  })))
  client.chatStream = async (_session, conversation, _text, options, frame) => {
    assert.equal(conversation, storageId)
    assert.equal(options.hostConversationId, workspaceId)
    assert.equal(options.authMode, 'strict')
    assert.deepEqual(options.allowedToolNames, [], 'Rust must be able to discover configured MCP tools dynamically')
    assert.equal(options.allowedMcpServerIds, undefined)
    assert.deepEqual(options.activeSkillContents, ['Use the installed style guide.'])
    assert.deepEqual(options.activeMcpSkillIds, ['mcp-skill:61:skill://team/review/SKILL.md'])
    assert.deepEqual(options.deniedToolNames, ['generate_image', 'edit_image', 'generate_video', 'generate_audio'])
    for (const name of ['open_workspace_tab', 'read_current_page', 'canvas_read_graph']) {
      assert.ok(options.customTools.some(tool => tool.definition.name === name), `${name} is available`)
    }
    frame({ kind: 'tool_call', name: 'canvas_read_graph', call_id: 'canvas-call', args: {} })
    frame({ kind: 'tool_result', name: 'canvas_read_graph', call_id: 'canvas-call', isError: true, content: '{"reported":true,"error":"Already shown"}' })
    frame({ kind: 'tool_call', name: 'mcp__docs__lookup', call_id: 'mcp-call', args: {} })
    frame({ kind: 'tool_result', name: 'mcp__docs__lookup', call_id: 'mcp-call', content: '{}' })
    frame({ kind: 'tool_result', name: 'manage_todo_list', call_id: 'todo-call', content: JSON.stringify({ items }) })
    frame({ kind: 'assistant_message', content: 'Research complete.' })
    frame({ kind: 'done', stopReason: 'stop' })
  }
  const engine = new RustHarnessEngine({ client, services: createServices({ runPageAutomation: async () => ({}) }) })
  engine.setActiveSkills(['Use the installed style guide.'], ['mcp-skill:61:skill://team/review/SKILL.md'])
  for (const name of nativeTools) assert.ok(engine.getAvailableTools().some(tool => tool.name === name))
  const events = []
  const answer = await streamCanvasAgent(engine, {
    projectId: 'research', conversationId: storageId, content: 'Investigate references.', providerConfig: {},
    workspaceRoot: null, systemPromptSections: ['Web access policy'],
  }, {
    tools: [{ definition: { name: 'canvas_read_graph', description: 'Read canvas', parameters: {} }, handler: async () => ({}) }],
    signal: new AbortController().signal,
    publish: event => events.push(event),
  })
  assert.equal(answer, 'Research complete.')
  assert.deepEqual(events.map(({ type, name, state }) => [type, name, state]), [
    ['activity', 'mcp__docs__lookup', 'running'],
    ['activity', 'mcp__docs__lookup', 'done'],
    ['todos', undefined, undefined],
    ['activity', 'manage_todo_list', 'done'],
  ])
  assert.deepEqual(events.find(event => event.type === 'todos').items, items)
})

test('early canvas clarification and MCP permissions use the originating workspace and can be cancelled', async () => {
  const windowScope = new AsyncLocalStorage()
  const workspaceId = canvasWorkspaceId('research')
  const controller = new AbortController()
  const callbacks = []
  const replies = []
  const client = new RustHarnessClient({
    workspace: process.cwd(), dataDir: os.tmpdir(), onEvent: () => {},
    onHostRequest: request => {
      callbacks.push({ request, origin: windowScope.getStore() })
      return { answers: [] }
    },
    onPermissionRequest: async request => {
      callbacks.push({ request, origin: windowScope.getStore() })
      if (request.requestId === 'cancel-mcp') {
        await new Promise(resolve => request.signal.addEventListener('abort', resolve, { once: true }))
      }
      return true
    },
  })
  client.start = async () => {}
  client.syncSettings = async () => {}
  client.ensureConversation = async () => {}
  client.respondHost = async (requestId, result) => { replies.push({ requestId, result }) }
  client.callRunning = async (_method, params) => { replies.push(params) }
  const streamId = 'canvas-stream'
  const permission = requestId => client.handleEvent({
    kind: 'permission_request', streamId, requestId, toolName: 'mcp__docs__lookup', argsSummary: 'Find notes'
  })
  client.request = async () => windowScope.run('different-window', () => {
    client.handleEvent({ kind: 'host_request', streamId, requestId: 'question', requestKind: 'ask_user', payload: {} })
    permission('allow-mcp')
    return { streamId }
  })
  await windowScope.run('canvas-window', () => client.chatStream('canvas-session', 'temporary-run', 'Research', {
    authMode: 'strict', hostConversationId: workspaceId, abortSignal: controller.signal
  }))
  windowScope.run('different-window', () => permission('cancel-mcp'))
  controller.abort()
  await new Promise(resolve => setImmediate(resolve))

  assert.equal(callbacks.length, 3)
  for (const { request, origin } of callbacks) {
    assert.equal(origin, 'canvas-window')
    assert.equal(request.conversationId, workspaceId)
    assert.equal(request.signal, controller.signal)
  }
  assert.deepEqual(replies.sort((left, right) => left.requestId.localeCompare(right.requestId)), [
    { requestId: 'allow-mcp', allow: true },
    { requestId: 'cancel-mcp', allow: false },
    { requestId: 'question', result: { answers: [] } },
  ])
  client.handleEvent({ kind: 'done', streamId })
  assert.equal(client.sessionHostContexts.size, 0)
})

test('Rust usage is persisted once for native room and regular chat frames', async context => {
  const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'worldbase-rust-usage-'))
  context.after(() => fs.rm(dataDir, { recursive: true, force: true }))
  const recordedAt = new Date(2026, 10, 21, 0, 21)
  context.mock.timers.enable({ apis: ['Date'], now: new Date(2026, 10, 22, 0, 1) })
  const store = new UsageStore(dataDir)
  const client = new RustHarnessClient({
    workspace: process.cwd(),
    dataDir,
    onEvent: () => {},
    onUsage: usage => store.record(usage)
  })
  const sendFrame = (streamId, seq, frame) => client.handleLine(JSON.stringify({
    method: 'event',
    params: { streamId, seq, ts: recordedAt.toISOString(), ...frame }
  }))
  const usage = {
    kind: 'usage',
    providerId: 'test-provider',
    providerName: 'Test Provider',
    model: 'test-model',
    inputTokens: 32,
    outputTokens: 5,
    cacheReadTokens: 7,
    cacheCreationTokens: 2,
    inputIncludesCacheRead: false,
    totalCost: 0.01,
    totalInputTokens: 80,
    totalOutputTokens: 10
  }
  client.start = async () => {}
  client.syncSettings = async () => {}
  client.ensureConversation = async () => {}
  client.syncConversationHistory = async () => {}
  client.request = async method => {
    if (method === 'group.message') {
      sendFrame('room-usage:member:reviewer:child', 0, usage)
      sendFrame('room-usage', 0, { kind: 'done', stopReason: 'group_complete' })
      return { streamId: 'room-usage' }
    }
    if (method === 'chat.send') {
      sendFrame('chat-usage', 0, { ...usage, inputTokens: 13, outputTokens: 3 })
      sendFrame('chat-usage', 1, { kind: 'assistant_message', content: 'Done' })
      sendFrame('chat-usage', 2, { kind: 'done', stopReason: 'stop' })
      return { streamId: 'chat-usage' }
    }
    assert.fail(`Unexpected method: ${method}`)
  }

  await client.startNativeGroupRound({ sessionId: 'room-session', groupId: 'room-usage', text: 'Review' })
  const engine = new RustHarnessEngine({ client, services: createServices() })
  const chatEvents = []
  for await (const event of engine.chatStream([{ role: 'user', content: 'Hello' }])) chatEvents.push(event)

  assert.deepEqual(chatEvents.filter(event => event.type === 'cost_update'), [{
    type: 'cost_update', totalCost: 0.01, inputTokens: 80, outputTokens: 10
  }])
  const persisted = new UsageStore(dataDir)
  assert.deepEqual(persisted.getDaily(), [{
    date: '2026-11-21',
    hourBucket: 0,
    providerId: 'test-provider',
    providerName: 'Test Provider',
    model: 'test-model',
    inputTokens: 45,
    outputTokens: 8,
    cacheReadTokens: 14,
    cacheCreationTokens: 4,
    inputIncludesCacheRead: false,
    knownUncachedInputTokens: 45,
    callCount: 2
  }])
})

test('cache rates aggregate OpenAI and Anthropic input conventions consistently', async context => {
  assert.equal(totalInputTokens(100, 40), 100)
  assert.equal(cacheHitRate(60, 40), 0.4)
  assert.equal(totalInputTokens(10, 40, 5), 55)
  assert.equal(cacheHitRate(10, 40, 5), 40 / 55)
  assert.equal(cacheHitRate(0, 0, 0), 0)

  const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'worldbase-cache-rate-'))
  context.after(() => fs.rm(dataDir, { recursive: true, force: true }))
  const store = new UsageStore(dataDir)
  const timestampMs = new Date(2026, 10, 21, 12).getTime()
  store.record({
    providerId: 'openai',
    providerName: 'OpenAI',
    model: 'gpt-test',
    timestampMs,
    usage: { input_tokens: 100, input_includes_cache_read: true, input_tokens_details: { cached_tokens: 40 } }
  })
  store.record({
    providerId: 'anthropic',
    providerName: 'Anthropic',
    model: 'claude-test',
    timestampMs,
    usage: { input_tokens: 10, input_includes_cache_read: false, cache_read_input_tokens: 40, cache_creation_input_tokens: 5 }
  })

  const summary = store.getSummary()
  assert.equal(summary.find(provider => provider.providerId === 'openai')?.cacheHitRate, 0.4)
  assert.equal(summary.find(provider => provider.providerId === 'anthropic')?.cacheHitRate, 40 / 55)
})

test('legacy usage records gain a stable uncached-input baseline on update', async context => {
  const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'worldbase-legacy-cache-'))
  context.after(() => fs.rm(dataDir, { recursive: true, force: true }))
  const timestampMs = new Date(2026, 10, 21, 12).getTime()
  await fs.writeFile(path.join(dataDir, 'usage-records.json'), JSON.stringify([{
    date: '2026-11-21',
    hourBucket: 12,
    providerId: 'anthropic',
    providerName: 'Anthropic',
    model: 'claude-test',
    inputTokens: 20,
    outputTokens: 0,
    cacheReadTokens: 5,
    cacheCreationTokens: 0,
    callCount: 1
  }]))
  const store = new UsageStore(dataDir)
  store.record({
    providerId: 'anthropic',
    providerName: 'Anthropic',
    model: 'claude-test',
    timestampMs,
    usage: { input_tokens: 10, input_includes_cache_read: false, cache_read_input_tokens: 5 }
  })

  const [record] = store.getDaily()
  assert.equal(record.knownUncachedInputTokens, 25)
  assert.equal(store.getSummary()[0].cacheHitRate, 10 / 35)
})

test('Rust native group keeps its Electron session through child completion and releases only at group completion', async () => {
  const calls = []
  const events = []
  const client = new RustHarnessClient({
    workspace: process.cwd(),
    dataDir: path.join(os.tmpdir(), 'worldbase-rust-native-group-test'),
    onEvent: () => {}
  })
  client.start = async () => {}
  client.syncSettings = async () => {}
  client.request = async (method, params) => {
    calls.push({ method, params })
    if (method === 'group.create') {
      return { id: 'native-group-1', topic: params.topic, board: {} }
    }
    if (method === 'group.message') {
      queueMicrotask(() => {
        client.handleEvent({
          streamId: 'native-group-1:member:reviewer:child-1',
          seq: 1,
          ts: new Date().toISOString(),
          kind: 'assistant_message',
          content: 'Member note'
        })
        client.handleEvent({
          streamId: 'native-group-1:member:reviewer:child-1',
          seq: 2,
          ts: new Date().toISOString(),
          kind: 'done',
          stopReason: 'stop'
        })
      })
      return { streamId: 'native-group-1', round: 1 }
    }
    if (method === 'group.inject') return { queued: 1 }
    throw new Error(`Unexpected method: ${method}`)
  }

  const group = await client.createNativeGroup({
    topic: 'Review the implementation',
    mode: 'discussion',
    coordinator: 'Coordinator',
    members: [
      { name: 'Coordinator', persona: 'Coordinate', agentId: 'coordinator' },
      { name: 'Reviewer', persona: 'Review', agentId: 'reviewer' }
    ]
  })
  assert.equal(group.id, 'native-group-1')

  await client.startNativeGroupRound({
    sessionId: 'electron-group-session',
    groupId: group.id,
    text: 'Review the implementation',
    memberIds: ['reviewer'],
    authMode: 'auto',
    onEvent: frame => events.push(frame)
  })
  await new Promise(resolve => setImmediate(resolve))

  assert.equal(client.hasSession('electron-group-session'), true, 'child done must not release the group mapping')
  assert.equal(client.getNativeGroupId('electron-group-session'), 'native-group-1')
  assert.equal(calls[1].params.context.crossConversationRecall, false)
  assert.equal(calls[1].params.context.inheritCrossConversationRecall, false)
  assert.equal(events[0].streamId, 'native-group-1', 'child frames are routed to the parent group stream')
  assert.equal(events[1].kind, 'done')

  await client.injectNativeGroup('electron-group-session', 'native-group-1', 'Prioritize security findings', ['reviewer'])
  assert.deepEqual(calls.at(-1), {
    method: 'group.inject',
    params: {
      id: 'native-group-1',
      content: 'Prioritize security findings',
      targetAgentIds: ['reviewer']
    }
  })

  client.handleEvent({
    streamId: 'native-group-1',
    seq: 3,
    ts: new Date().toISOString(),
    kind: 'group_message',
    member: 'Reviewer',
    round: 1,
    content: 'Member note'
  })
  client.handleEvent({
    streamId: 'native-group-1',
    seq: 4,
    ts: new Date().toISOString(),
    kind: 'done',
    stopReason: 'group_complete'
  })

  assert.equal(client.hasSession('electron-group-session'), false)
  assert.equal(client.getNativeGroupId('electron-group-session'), null)
  assert.deepEqual(calls.map(call => call.method), ['group.create', 'group.message', 'group.inject'])
})

test('Rust native group waits for failure cleanup before retrying the same group', async () => {
  const client = new RustHarnessClient({
    workspace: process.cwd(),
    dataDir: os.tmpdir(),
    onEvent: () => {}
  })
  const groupId = 'native-group-retry'
  let running = false
  let sequence = 0
  const sendFrame = frame => client.handleEvent({ streamId: groupId, seq: ++sequence, ts: new Date().toISOString(), ...frame })
  client.start = async () => {}
  client.syncSettings = async () => {}
  client.request = async (method, params) => {
    assert.equal(method, 'group.message')
    assert.equal(params.id, groupId)
    assert.equal(running, false, 'Rust must have released the previous round before the retry')
    running = true
    return { streamId: groupId, round: 1 }
  }

  const failedEvents = []
  await client.startNativeGroupRound({ sessionId: 'failed-turn', groupId, text: 'First mention', onEvent: frame => failedEvents.push(frame) })
  const failedTurn = client.waitForSessionEnd('failed-turn', 0)
  sendFrame({ kind: 'error', message: 'INSUFFICIENT_BALANCE' })

  assert.equal(client.hasSession('failed-turn'), true, 'the error must reach the caller without releasing the session')
  running = false
  sendFrame({ kind: 'done', stopReason: 'group_error' })
  await failedTurn
  assert.deepEqual(failedEvents.map(frame => frame.kind), ['error', 'done'])
  assert.equal(failedEvents[0].message, 'INSUFFICIENT_BALANCE')
  assert.equal(client.hasSession('failed-turn'), false)

  const retryEvents = []
  await client.startNativeGroupRound({ sessionId: 'retry-turn', groupId, text: 'Retry the mention', onEvent: frame => retryEvents.push(frame) })
  assert.equal(client.hasSession('retry-turn'), true)
  assert.deepEqual(retryEvents, [], 'the previous round’s terminal frame must not reach the retry')
  sendFrame({ kind: 'group_message', member: 'Reviewer', content: 'Reply from the retry', round: 1 })
  running = false
  sendFrame({ kind: 'done', stopReason: 'group_complete' })
  await client.waitForSessionEnd('retry-turn', 0)
  assert.deepEqual(retryEvents.map(frame => frame.kind), ['group_message', 'done'])
  assert.equal(client.hasSession('retry-turn'), false)
})

test('Rust native group routes stateful Electron tools by original member stream', async () => {
  const calls = []
  const responses = []
  const progress = []
  const factoryCalls = []
  const client = new RustHarnessClient({
    workspace: process.cwd(),
    dataDir: path.join(os.tmpdir(), 'worldbase-rust-native-group-tools-test'),
    onEvent: () => {}
  })
  client.start = async () => {}
  client.syncSettings = async () => {}
  client.request = async (method, params) => {
    calls.push({ method, params })
    assert.equal(method, 'group.message')
    return { streamId: 'native-group-tools', round: 1 }
  }
  client.respondHost = async (requestId, result) => {
    responses.push({ requestId, result })
  }

  const definition = {
    name: 'stateful_group_tool',
    description: 'Verify isolated member state',
    parameters: {
      type: 'object',
      properties: { value: { type: 'string' } },
      required: ['value'],
      additionalProperties: false
    }
  }
  const registrationFor = streamId => {
    let invocationCount = 0
    return {
      definition,
      domain: 'electron_host_override',
      permission: 'allow',
      async handler (args, onProgress) {
        invocationCount++
        onProgress?.('member-tool', `${streamId}:${invocationCount}`)
        return { streamId, invocationCount, value: args.value }
      }
    }
  }
  const customToolsForStream = streamId => {
    factoryCalls.push(streamId)
    return [registrationFor(streamId)]
  }

  await client.startNativeGroupRound({
    sessionId: 'electron-group-tools-session',
    groupId: 'native-group-tools',
    text: 'Exercise the host tool',
    context: {
      customTools: [registrationFor('catalog-only')],
      memoryScopes: [{ scopeType: 'group', scopeId: 'logical-group' }],
      memoryQuery: 'Exercise the host tool'
    },
    customToolsForStream,
    onEvent: frame => progress.push(frame)
  })

  assert.deepEqual(calls[0].params.context.customTools, [{
    name: definition.name,
    description: definition.description,
    inputSchema: definition.parameters,
    domain: 'electron_host_override',
    permission: 'allow'
  }])
  assert.deepEqual(calls[0].params.context.memoryScopes, [{ scopeType: 'group', scopeId: 'logical-group' }])
  assert.equal(calls[0].params.context.memoryQuery, 'Exercise the host tool')

  const childOne = 'native-group-tools:member:reviewer:child-1'
  const childTwo = 'native-group-tools:member:writer:child-2'
  const emitTool = (requestId, streamId, value) => client.handleEvent({
    streamId,
    seq: 1,
    ts: new Date().toISOString(),
    kind: 'host_request',
    requestId,
    requestKind: 'tool.execute',
    payload: { name: definition.name, args: { value } }
  })
  emitTool('child-one-first', childOne, 'a')
  emitTool('child-one-second', childOne, 'b')
  emitTool('child-two-first', childTwo, 'c')
  await new Promise(resolve => setImmediate(resolve))

  assert.deepEqual(factoryCalls, [childOne, childTwo])
  assert.deepEqual(responses.sort((left, right) => left.requestId.localeCompare(right.requestId)), [
    {
      requestId: 'child-one-first',
      result: { streamId: childOne, invocationCount: 1, value: 'a' }
    },
    {
      requestId: 'child-one-second',
      result: { streamId: childOne, invocationCount: 2, value: 'b' }
    },
    {
      requestId: 'child-two-first',
      result: { streamId: childTwo, invocationCount: 1, value: 'c' }
    }
  ])
  const toolProgress = progress.filter(frame => frame.kind === 'progress')
  assert.equal(toolProgress.length, 3)
  assert.ok(toolProgress.every(frame => frame.streamId === 'native-group-tools'))
  assert.deepEqual(toolProgress.map(frame => frame.groupMemberStreamId), [childOne, childOne, childTwo])

  client.handleEvent({
    streamId: childOne,
    seq: 2,
    ts: new Date().toISOString(),
    kind: 'done',
    stopReason: 'stop'
  })
  assert.equal(client.nativeGroupMemberTools.has(childOne), false)
  assert.equal(client.nativeGroupMemberTools.has(childTwo), true)

  client.handleEvent({
    streamId: 'native-group-tools',
    seq: 3,
    ts: new Date().toISOString(),
    kind: 'done',
    stopReason: 'group_complete'
  })
  assert.equal(client.nativeGroupToolFactories.has('electron-group-tools-session'), false)
  assert.equal(client.nativeGroupMemberTools.size, 0)
  assert.equal(client.nativeGroupMemberStreams.size, 0)
})

test('Rust MCP ownership enforces the per-run server allow-list natively', async () => {
  // mcp_call is Rust-native: ensure_server_allowed enforces the run's
  // allowedMcpServerIds narrowing before any network traffic, replacing the
  // Node PermissionEngine gate the shim used to provide.
  const mcpService = { async executeServerTool () { throw new Error('must not be called') } }
  const services = createServices({ mcpService })
  const context = { authMode: 'strict', allowedMcpServerIds: ['docs-server'] }
  const registrations = await collectHostTools(createHarnessEngine(services), context)

  assert.equal(
    registrations.some(tool => tool.definition.name === 'mcp_call'),
    false,
    'mcp_call must execute in Rust, not through a Node host override'
  )
})

test('Rust-native dynamic MCP permission requests are answered through the Electron client', async () => {
  const permissionRequests = []
  const responses = []
  const client = new RustHarnessClient({
    workspace: process.cwd(),
    dataDir: path.join(os.tmpdir(), 'worldbase-rust-native-mcp-permission-test'),
    onEvent: () => {},
    onPermissionRequest: async request => {
      permissionRequests.push(request)
      return false
    }
  })
  client.callRunning = async (method, params) => {
    responses.push({ method, params })
    return { delivered: true }
  }

  client.sessionAuthModes.set('strict-session', 'strict')
  await client.handlePermissionRequest({
    kind: 'permission_request',
    requestId: 'strict-mcp-request',
    toolName: 'mcp__docs__lookup__abc123',
    argsSummary: 'docs-server.lookup'
  }, 'strict-session')

  client.sessionAuthModes.set('auto-session', 'auto')
  await client.handlePermissionRequest({
    kind: 'permission_request',
    requestId: 'auto-mcp-request',
    toolName: 'mcp__docs__lookup__abc123',
    argsSummary: 'docs-server.lookup'
  }, 'auto-session')

  assert.deepEqual(permissionRequests, [{
    requestId: 'strict-mcp-request',
    toolName: 'mcp__docs__lookup__abc123',
    argsSummary: 'docs-server.lookup',
    sessionId: 'strict-session'
  }])
  assert.deepEqual(responses, [
    { method: 'chat.respond', params: { requestId: 'strict-mcp-request', allow: false } },
    { method: 'chat.respond', params: { requestId: 'auto-mcp-request', allow: true } }
  ])
})

function permissionClient (onPermissionRequest, onComputerPointer) {
  const client = new RustHarnessClient({ workspace: process.cwd(), dataDir: os.tmpdir(), onEvent: () => {}, onPermissionRequest, onComputerPointer })
  client.start = async () => {}
  client.syncSettings = async () => {}
  client.ensureConversation = async () => {}
  client.request = async (_method, { conversationId }) => ({ streamId: conversationId })
  return client
}

function pointerRequest (streamId, requestId, phase = 'move') {
  const payload = phase === 'move'
    ? { phase, id: 'action-1', kind: 'click', x: 45, y: 80, width: 640, height: 480, scope: 'primary_display' }
    : { phase, id: 'action-1', completed: true }
  return { streamId, kind: 'host_request', requestId, requestKind: 'computer_pointer', payload }
}

test('computer pointer waits for the host animation and keeps coordinates out of chat events', async () => {
  const animation = Promise.withResolvers()
  const moves = []
  const replies = []
  const events = []
  const client = permissionClient(undefined, async (streamId, payload) => {
    moves.push([streamId, payload])
    if (payload.phase === 'move') await animation.promise
    return { shown: true }
  })
  const move = pointerRequest('root', 'move')
  const finish = pointerRequest('root', 'finish', 'finish')
  client.respondHost = async (id, result) => replies.push([id, result])
  client.request = async (method, params) => {
    assert.equal(method, 'chat.send')
    assert.equal(params.computerUseEnabled, true)
    client.handleEvent(move) // The first frame can precede the chat.send reply.
    return { streamId: 'root' }
  }
  await client.chatStream('s', 'chat', 'click', { computerUseEnabled: true }, frame => events.push(frame))
  await new Promise(resolve => setImmediate(resolve))
  assert.deepEqual(moves, [['root', move.payload]])
  assert.deepEqual(replies, [])
  animation.resolve()
  await new Promise(resolve => setImmediate(resolve))
  assert.deepEqual(replies, [['move', { shown: true }]])
  client.handleEvent(finish)
  await new Promise(resolve => setImmediate(resolve))
  assert.deepEqual(moves, [['root', move.payload], ['root', finish.payload]])
  assert.deepEqual(replies, [['move', { shown: true }], ['finish', { shown: true }]])
  assert.deepEqual(events, [])
  client.dispose()
})

test('computer pointer only accepts requests from the opted-in active root stream', async () => {
  const moves = []
  const replies = []
  const client = permissionClient(undefined, async streamId => {
    moves.push(streamId)
    return { shown: true }
  })
  client.respondHost = async (id, result) => replies.push([id, result])
  await client.chatStream('s1', 'root', 'click', { computerUseEnabled: true })
  await client.chatStream('s2', 'other', 'hello', { computerUseEnabled: false })
  await client.chatStream('s3', 'default', 'hello', {})
  client.handleEvent(pointerRequest('other', 'disabled'))
  client.handleEvent(pointerRequest('default', 'unset'))
  client.handleEvent(pointerRequest('root:subagent:1:' + 'a'.repeat(32), 'child'))
  client.handleEvent(pointerRequest('unknown', 'unbound'))
  client.callRunning = async () => ({ aborted: 1 })
  await client.stopSession('s1')
  client.handleEvent(pointerRequest('root', 'stopped'))
  client.handleEvent({ streamId: 'root', kind: 'done' })
  client.handleEvent(pointerRequest('root', 'late'))
  await new Promise(resolve => setImmediate(resolve))
  assert.deepEqual(moves, [])
  assert.deepEqual(replies, ['disabled', 'unset', 'child', 'unbound', 'stopped', 'late'].map(id => [id, { shown: false }]))
  client.dispose()
})

test('computer pointer cancels in-flight movement on abort, stop, terminal frames and harness shutdown', async () => {
  for (const end of ['abort', 'stop', 'done', 'error', 'dispose', 'exit']) {
    const parent = new AbortController()
    const replies = []
    let lifetime
    const client = permissionClient(undefined, async (_stream, _payload, signal) => {
      lifetime = signal
      await new Promise(resolve => signal.addEventListener('abort', resolve, { once: true }))
      return { shown: false }
    })
    client.respondHost = async (id, result) => replies.push([id, result])
    client.callRunning = async () => ({ aborted: 1 })
    await client.chatStream('s', 'chat', 'click', {
      hostConversationId: 'chat', computerUseEnabled: true, abortSignal: parent.signal
    })
    client.handleEvent(pointerRequest('chat', 'move'))
    assert.equal(lifetime?.aborted, false, end)
    if (end === 'abort') parent.abort()
    else if (end === 'stop') await client.stopSession('s')
    else if (end === 'dispose') client.dispose()
    else if (end === 'exit') client.handleExit(new Error('exited'))
    else client.handleEvent({ streamId: 'chat', kind: end })
    assert.equal(lifetime.aborted, true, end)
    await new Promise(resolve => setImmediate(resolve))
    assert.deepEqual(replies, [['move', { shown: false }]], end)
    client.dispose()
  }
})

test('only negotiated local root calls move host prompts to the Rust approval chain', async () => {
  const calls = []
  const engine = createHarnessEngine(createServices({
    getMainWindow: () => null,
    runPageAutomation: async request => {
      calls.push(request.action.type)
      return { ok: true, type: request.action.type }
    }
  }))
  const mcp = {
    definition: { name: 'mcp__docs__lookup', description: 'Look up documents', parameters: { type: 'object' } },
    handler: async () => { calls.push('lookup'); return { ok: true } }
  }
  for (const [managed, overrides] of [
    [false, { legacy: true }], [false, { localChat: false }], [false, { sideChat: true }],
    [false, { hostConversationId: 'other' }], [false, { approvalIntent: undefined }],
    [true, { authMode: 'strict' }], [true, { authMode: 'review' }]
  ]) {
    const client = permissionClient()
    const { legacy, ...context } = {
      localChat: true, hostConversationId: 'chat', approvalIntent: 'Check the page', authMode: 'review', ...overrides
    }
    client.localExecutionV2 = !legacy
    const customTools = await collectHostTools(engine, { ...context, customTools: [mcp] })
    const args = { action: 'find', text: 'News', approved: true, authorizedByHarness: true, afterApproval: true }
    const page = 'interact_current_page'
    assert.match((await getTool(customTools, page).handler(args)).error, /Permission denied/)
    const replies = []
    client.respondHost = async (_, result) => replies.push(result)
    client.request = async (method, payload) => {
      assert.equal(method, 'chat.send')
      const getToolDescriptor = name => payload.customTools.find(t => t.name === name)
      for (const name of [page, 'fill_current_page_form', mcp.definition.name]) {
        const descriptor = getToolDescriptor(name)
        assert.equal(descriptor.permission, managed ? 'ask' : 'allow')
        assert.ok(!('afterApproval' in descriptor))
      }
      assert.equal(getToolDescriptor('read_current_page').permission, 'allow')
      assert.equal(getToolDescriptor('ask_user').permission, 'allow')
      return { streamId: 'root' }
    }
    await client.chatStream('session', 'chat', 'test', { ...context, customTools })
    const emit = async (requestId, name = page, streamId = 'root') => {
      await client.handleHostRequest({
        kind: 'host_request', requestKind: 'tool.execute', requestId, streamId,
        payload: { name, args: { ...args }, approved: true }
      }, 'session')
      return replies.at(-1)
    }
    calls.length = 0
    if (managed) {
      assert.match((await emit('foreign', page, 'other')).error, /Invalid or expired/)
      assert.equal((await emit('first')).ok, true)
      assert.match((await emit('first')).error, /Invalid or expired/)
      assert.equal((await emit('next', mcp.definition.name)).ok, true)
      client.stopRequested.add('session')
      assert.match((await emit('late')).error, /Invalid or expired/)
      assert.deepEqual(calls, ['find', 'lookup'])
    } else {
      assert.match((await emit('first')).error, /Permission denied/)
      assert.match((await emit('next', mcp.definition.name)).error, /Permission denied/)
      assert.deepEqual(calls, [])
    }
    client.handleEvent({ streamId: 'root', kind: 'done' })
    assert.match((await emit('expired')).error, /unavailable/)
  }
})

test('native desktop reviews a host tool once across rules, live mode changes and cancellation', {
  skip: !process.env.WORLDBASE_RUST_HARNESS, timeout: 25_000
}, async t => {
  const { createServer } = await import('node:http')
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'wb-host-review-'))
  const name = 'interact_current_page'
  const args = { action: 'find', text: 'News' }
  const intent = 'Find News on this page.'
  let active
  const client = new RustHarnessClient({
    workspace: dir, dataDir: dir, onEvent () {},
    async onPermissionRequest (request) {
      const run = active
      run.cards.push([request.toolName, request.managed, request.reviewStatus])
      run.presented.resolve()
      if (!request.managed || request.toolName !== name) return false
      const { promise, resolve } = Promise.withResolvers()
      request.onStatus(status => {
        if (status.approved !== undefined) resolve(status.approved)
        else if (status.reviewStatus !== 'reviewing') resolve(false)
      })
      if (run.next === 'review') await client.setSessionAuthMode(run.id, 'review')
      else if (request.reviewStatus !== 'reviewing') return run.accept ?? false
      return promise
    }
  })
  const engine = new RustHarnessEngine({ client, services: createServices({
    getMainWindow: () => { active.duplicate++; return null },
    runPageAutomation: async ({ action }) => {
      active.executed.push(action.type)
      return { ok: true }
    }
  }) })
  const server = createServer(async (req, res) => {
    let body = ''
    for await (const chunk of req) body += chunk
    const { messages, tools } = JSON.parse(body)
    const run = active
    const user = messages.find(m => m.role === 'user')?.content
    let delta
    if (tools?.length) {
      const first = run.turns++ === 0
      delta = { tool_calls: [{ index: 0, type: 'function', id: 'step-' + run.turns, function: {
        name: first ? name : 'finish_task', arguments: JSON.stringify(first ? args : { task_summary: 'Done.' })
      } }] }
    } else if (typeof user === 'string' && user.includes('userIntents')) {
      run.reviews.push(JSON.parse(user))
      if (run.next === 'strict' || run.cancel) await run.presented.promise
      if (run.next === 'strict') await client.setSessionAuthMode(run.id, 'strict')
      if (run.cancel) await client.stopSession(run.id)
      delta = { content: run.verdict ?? 'APPROVE' }
    } else {
      delta = { content: '{"facts":[],"deadEnd":null}' }
    }
    res.writeHead(200, { 'Content-Type': 'text/event-stream' })
    res.end('data: ' + JSON.stringify({ choices: [{ index: 0, delta, finish_reason: delta.tool_calls ? 'tool_calls' : 'stop' }] }) + '\n\ndata: [DONE]\n\n')
  })
  t.after(async () => {
    client.dispose()
    server.closeAllConnections()
    server.close()
    await fs.rm(dir, { recursive: true, force: true })
  })
  await new Promise((resolve, reject) => server.on('error', reject).listen(0, '127.0.0.1', resolve))
  await client.call('settings.set', { key: 'provider', value: {
    kind: 'openai', model: 'fixture', apiKey: 'local-test',
    baseUrl: 'http://127.0.0.1:' + server.address().port + '/v1/chat/completions'
  } })
  for (const step of [
    { id: 'default', executed: true },
    { id: 'ask', rule: 'ask', executed: true },
    { id: 'allow', rule: 'allow', executed: true, immediate: true },
    { id: 'deny', rule: 'deny', immediate: true },
    { id: 'strict', mode: 'strict', accept: true, executed: true },
    { id: 'enable', mode: 'strict', next: 'review', executed: true },
    { id: 'disable', next: 'strict' },
    { id: 'manual', verdict: 'MANUAL' },
    { id: 'stop', cancel: true }
  ]) {
    const { id, mode = 'review', rule, executed, immediate } = step
    active = { ...step, cards: [], reviews: [], turns: 0, duplicate: 0, executed: [], presented: Promise.withResolvers() }
    await client.call('settings.set', { key: 'permissionRules', value: rule ? [{ tool: name, decision: rule }] : [] })
    const send = async () => {
      for await (const event of engine.chatStream([{ role: 'user', content: intent }], undefined, {
        sessionId: id, conversationId: id, hostConversationId: id, localChat: true,
        authMode: mode, approvalIntent: intent, workspaceRoot: dir
      })) {
        if (event.type === 'error') assert.fail(event.error)
      }
    }
    if (step.cancel) await assert.rejects(send(), /AI generation stopped by user/)
    else await send()
    assert.deepEqual(active.cards, immediate ? [] : [[name, true, mode === 'review' ? 'reviewing' : undefined]], id)
    assert.equal(active.reviews.length, immediate || (mode === 'strict' && !step.next) ? 0 : 1, id)
    for (const review of active.reviews) {
      assert.equal(review.tool, name)
      assert.equal(review.arguments.hostTool, true)
      assert.deepEqual(review.arguments.parameters, args)
      assert.deepEqual(review.userIntents, [intent])
    }
    assert.equal(active.duplicate, 0, id)
    assert.deepEqual(active.executed, executed ? ['find'] : [], id)
    assert.equal(client.managedPermissions.size, 0, id)
  }
})

test('scheduler runs never fill the chat backlog, including during chat.send, but still reach the host', async () => {
  const requests = []
  const replies = []
  const events = []
  const usage = []
  const client = new RustHarnessClient({
    workspace: process.cwd(), dataDir: os.tmpdir(),
    onEvent: (_session, frame) => events.push(frame.kind),
    onHostRequest: request => { requests.push(request.requestKind); return { success: true } },
    onUsage: record => usage.push(record)
  })
  client.start = async () => {}
  client.syncSettings = async () => {
    client.handleEvent({ streamId: 'before-send', kind: 'delta' })
    assert.equal(client.backlog.size, 0)
  }
  client.ensureConversation = async () => {}
  client.respondHost = async (id, result) => { replies.push([id, result]) }
  client.request = async method => {
    assert.equal(method, 'chat.send')
    for (let i = 0; i < 1_000; i++) {
      const streamId = `schedule-task-${i}`
      for (const kind of ['delta', 'tool_result', 'assistant_message', 'done']) client.handleEvent({ streamId, kind })
    }
    client.handleLine(JSON.stringify({ method: 'event', params: { streamId: 'schedule-task-1', kind: 'usage', inputTokens: 5 } }))
    for (const [streamId, requestKind] of [['schedule-task-1', 'scheduler.progress'], ['worldbase-scheduler-task', 'scheduler.report']]) {
      client.handleEvent({ streamId, kind: 'host_request', requestId: requestKind, requestKind, payload: {} })
    }
    assert.deepEqual(requests, ['scheduler.progress', 'scheduler.report'])
    assert.equal(client.backlog.size, 0)
    client.handleEvent({ streamId: 'chat', kind: 'done' })
    return { streamId: 'chat' }
  }
  await client.chatStream('s', 'conversation', 'hello')
  assert.deepEqual(replies, requests.map(id => [id, { success: true }]))
  assert.equal(usage.length, 1)
  assert.deepEqual(events, ['done'])
  assert.equal(client.hasSession('s'), false)
})

function earlyTool (streamId, requestId) {
  return { streamId, kind: 'host_request', requestId, requestKind: 'tool.execute', payload: { name: 'echo', args: {} } }
}

test('a saturated queue of protected frames cannot leave a tool or a chat awaiting a lost terminal', async () => {
  const client = permissionClient()
  const events = []
  const replies = []
  client.respondHost = async (id, result) => { replies.push([id, result]) }
  client.request = async () => {
    for (let i = 0; i < 512; i++) client.handleEvent({ streamId: `other-${i}`, kind: 'done' })
    client.handleEvent(earlyTool('chat', 'full'))
    client.handleEvent({ streamId: 'chat', kind: 'done' })
    assert.equal(client.backlog.size, 512)
    return { streamId: 'chat' }
  }
  await client.chatStream('s', 'chat', 'hello', {}, frame => events.push(frame))
  assert.equal(replies.length, 1)
  assert.ok(replies[0][1].error)
  assert.equal(events.length, 1)
  assert.equal(events[0].kind, 'error')
  assert.match(events[0].message, /overflow/)
  assert.equal(client.hasSession('s'), false)
  assert.equal(client.backlog.size, 0)
  assert.equal(client.backlog.bytes, 0)
})

test('overlapping starts claim only their own early events and reject abandoned tools exactly once', async () => {
  const client = permissionClient()
  const replies = []
  const seen = []
  const first = Promise.withResolvers()
  const second = Promise.withResolvers()
  const sent = Promise.withResolvers()
  client.respondHost = async (id, result) => { replies.push([id, result]) }
  client.request = async (_method, { conversationId }) => {
    if (conversationId === 'a') {
      client.handleEvent(earlyTool('b', 'before-b'))
      client.handleEvent(earlyTool('a:subagent:1:' + 'c'.repeat(32), 'child'))
      sent.resolve()
      return first.promise
    }
    client.handleEvent({ streamId: 'b', kind: 'delta', text: 'hello' })
    client.handleEvent({ streamId: 'b', kind: 'error', message: 'early failure' })
    client.handleEvent(earlyTool('b', 'after-terminal'))
    client.handleEvent(earlyTool('unclaimed', 'orphan'))
    return second.promise
  }
  const failed = client.chatStream('one', 'a', 'first')
  await sent.promise
  const started = client.chatStream('two', 'b', 'second', {}, frame => seen.push(frame.kind))
  await new Promise(resolve => setImmediate(resolve))
  first.reject(new Error('send failed'))
  await assert.rejects(failed, /send failed/)
  assert.deepEqual(replies.map(([id]) => id), ['before-b', 'child'])
  second.resolve({ stream_id: 'b' })
  await started
  client.handleEvent({ streamId: 'b', kind: 'done' })
  client.handleEvent({ streamId: 'unknown', kind: 'delta' })
  client.handleEvent(earlyTool('b', 'late'))
  assert.deepEqual(seen, ['delta', 'error'])
  assert.deepEqual(replies.map(([id]) => id).sort(), ['after-terminal', 'before-b', 'child', 'late', 'orphan'])
  assert.ok(replies.every(([, result]) => result.error))
  assert.equal(client.hasSession('one'), false)
  assert.equal(client.hasSession('two'), false)
  assert.equal(client.backlog.size, 0)
})

test('Studio releases the startup window at binding, on invalid results and on early errors', async () => {
  const client = permissionClient()
  client.request = async () => {
    client.handleEvent({ streamId: 'old', kind: 'delta' })
    return {}
  }
  await assert.rejects(client.studioGenerate({}), /stream id/)
  assert.equal(client.backlog.size, 0)
  client.request = async () => {
    client.handleEvent({ streamId: 'studio', kind: 'error', message: 'generation failed' })
    return { streamId: 'studio' }
  }
  await assert.rejects(client.studioGenerate({}), /generation failed/)
  client.request = async () => ({ streamId: 'studio' })
  const result = client.studioGenerate({})
  await new Promise(resolve => setImmediate(resolve))
  client.handleEvent({ streamId: 'unknown', kind: 'assistant_message' })
  client.handleEvent({ streamId: 'studio', kind: 'done' })
  assert.equal(client.backlog.size, 0)
  assert.deepEqual(await result, { streamId: 'studio', entries: [] })
  assert.equal(client.handlers.size, 0)
})

test('global startup frame and UTF-8 byte limits protect early tools and terminal events', async () => {
  const client = permissionClient()
  const replies = []
  const events = []
  const text = '中'.repeat(400_000)
  client.respondHost = async (id, result) => { replies.push([id, result]) }
  client.request = async () => {
    for (const streamId of ['one', 'two']) {
      client.handleLine(JSON.stringify({ method: 'event', params: { streamId, kind: 'delta', text } }))
    }
    assert.equal(client.backlog.size, 1, 'two 1.2 MB frames must not both fit')
    for (let i = 0; i < 2_000; i++) client.handleEvent({ streamId: `noise-${i}`, kind: 'delta' })
    assert.equal(client.backlog.size, 512)
    client.handleEvent({ ...earlyTool('chat', 'oversized'), payload: { text: text + text } })
    client.handleEvent(earlyTool('chat', 'early'))
    client.handleEvent({ streamId: 'chat', kind: 'assistant_message', content: 'answer' })
    client.handleEvent({ streamId: 'chat', kind: 'done' })
    assert.ok(client.backlog.size <= 512)
    assert.ok(client.backlog.bytes <= 2 * 1024 * 1024)
    return { streamId: 'chat' }
  }
  await client.chatStream('s', 'chat', 'hello', {
    customTools: [{ definition: { name: 'echo', description: 'Echo', parameters: {} }, handler: async () => 'ok' }]
  }, frame => events.push(frame.kind))
  await new Promise(resolve => setImmediate(resolve))
  assert.deepEqual(events, ['host_request', 'assistant_message', 'done'])
  assert.deepEqual(replies.map(([id]) => id), ['oversized', 'early'])
  assert.ok(replies[0][1].error)
  assert.equal(replies[1][1], 'ok')
  assert.equal(client.hasSession('s'), false)
  assert.equal(client.backlog.size, 0)
  assert.equal(client.backlog.bytes, 0)
})

test('expired tools are refused and a lost terminal fails only its owner, not a concurrent chat', async t => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'] })
  const client = permissionClient()
  const replies = []
  const ended = []
  const live = []
  const gate = Promise.withResolvers()
  const permissions = []
  client.callRunning = async (method, params) => { permissions.push([method, params]) }
  client.respondHost = async (id, result) => { replies.push([id, result]) }
  client.request = async (_method, { conversationId }) => {
    await gate.promise
    return { streamId: conversationId }
  }
  const one = client.chatStream('one', 'expired', 'hello', {}, frame => ended.push(frame))
  const two = client.chatStream('two', 'live', 'hello', {}, frame => live.push(frame.kind))
  await new Promise(resolve => setImmediate(resolve))
  client.handleEvent(earlyTool('expired', 'tool'))
  client.handleEvent({ streamId: 'expired', kind: 'permission_request', managed: true, requestId: 'approval' })
  client.handleEvent({ streamId: 'expired', kind: 'done' })
  assert.equal(client.backlog.size, 3)
  t.mock.timers.tick(5_001)
  assert.equal(client.backlog.size, 0)
  assert.equal(replies.length, 1)
  const [[id, result]] = replies
  assert.equal(id, 'tool')
  assert.ok(result.error)
  assert.deepEqual(permissions, [['chat.respond', { requestId: 'approval', allow: false }]])
  gate.resolve()
  await Promise.all([one, two])
  assert.equal(ended.length, 1)
  assert.equal(ended[0].kind, 'error')
  assert.match(ended[0].message, /expired/)
  assert.equal(client.hasSession('one'), false)
  client.handleEvent({ streamId: 'live', kind: 'done' })
  assert.deepEqual(live, ['done'])
})

test('duplicate session and stream IDs cannot replace another live chat handler', async () => {
  const client = permissionClient()
  const seen = []
  const first = client.chatStream('session-a', 'a', 'hello', {}, frame => seen.push(frame.text))
  await assert.rejects(client.chatStream('session-a', 'b', 'wrong'), /duplicate chat session/)
  await first
  await assert.rejects(client.chatStream('session-a', 'b', 'wrong'), /duplicate chat session/)
  client.request = async () => ({ streamId: 'a' })
  await assert.rejects(client.chatStream('session-b', 'b', 'wrong'), /duplicate stream/)
  client.handleEvent({ streamId: 'a', kind: 'delta', text: 'first only' })
  assert.deepEqual(seen, ['first only'])
  assert.equal(client.hasSession('session-b'), false)
})

test('only direct chats pass the original intent to Rust and synchronize live modes in order', async () => {
  const client = permissionClient()
  const sent = []
  const updates = []
  const gate = Promise.withResolvers()
  client.request = async (method, params) => {
    assert.equal(method, 'chat.send')
    sent.push(params)
    if (params.conversationId === 'chat') await client.setSessionAuthMode('s', 'review')
    return { streamId: params.conversationId }
  }
  client.callRunning = async (method, params) => {
    assert.equal(method, 'chat.setAuthMode')
    updates.push(params)
    if (params.authMode === 'auto') await gate.promise
    return { updated: true }
  }
  const starting = client.chatStream('s', 'chat', 'injected context', {
    hostConversationId: 'chat', authMode: 'auto', approvalIntent: ''
  })
  await client.setSessionAuthMode('s', 'strict')
  await starting
  assert.equal(sent[0].authMode, 'strict')
  assert.equal(sent[0].approvalIntent, '')
  assert.deepEqual(updates, [{ streamId: 'chat', authMode: 'review' }])

  const first = client.setSessionAuthMode('s', 'auto')
  await new Promise(resolve => setImmediate(resolve))
  const second = client.setSessionAuthMode('s', 'strict')
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(updates.length, 2, 'the previous update is in flight')
  gate.resolve()
  await Promise.all([first, second])
  assert.deepEqual(updates.slice(1), [{ streamId: 'chat', authMode: 'auto' }, { streamId: 'chat', authMode: 'strict' }])

  await client.chatStream('canvas', 'canvas', 'test', { hostConversationId: 'canvas', authMode: 'auto' })
  await client.chatStream('nested', 'nested', 'test', { approvalIntent: 'text', authMode: 'review' })
  for (const params of sent.slice(1)) {
    assert.equal(Object.hasOwn(params, 'authMode'), false)
    assert.equal(Object.hasOwn(params, 'approvalIntent'), false)
    await client.setSessionAuthMode(params.conversationId, 'auto')
  }
  assert.equal(updates.length, 3)
})

test('native desktop service negotiates full access only for a marked local chat', {
  skip: !process.env.WORLDBASE_RUST_HARNESS, timeout: 15_000
}, async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'wb-local-auth-'))
  const client = new RustHarnessClient({ workspace: root, dataDir: root, onEvent () {} })
  t.after(async () => {
    client.dispose()
    await fs.rm(root, { recursive: true, force: true })
  })
  await client.call('settings.set', { key: 'provider', value: { kind: 'mock', model: 'echo' } })
  assert.equal(client.localExecutionV2, true)
  await client.ensureConversation('direct')
  const payload = { conversationId: 'direct', text: 'hello', authMode: 'full', approvalIntent: 'hello' }
  await assert.rejects(client.call('chat.send', payload), /full access requires a local chat/)
  const done = Promise.withResolvers()
  await client.chatStream('stream', 'direct', 'hello', {
    hostConversationId: 'direct', localChat: true, authMode: 'full', approvalIntent: 'hello'
  }, frame => {
    if (frame.kind === 'error') done.reject(new Error(frame.message))
    if (frame.kind === 'done') done.resolve()
  })
  await done.promise
  assert.equal(client.isSessionAutoApproved('stream'), false)
})

test('full access requires a negotiated server and a successful mode acknowledgement', async () => {
  const options = { localChat: true, hostConversationId: 'chat', approvalIntent: 'test', authMode: 'full' }
  const legacy = permissionClient()
  legacy.request = async () => assert.fail('must not send a full access request to a legacy server')
  await assert.rejects(legacy.chatStream('s', 'chat', 'test', options), /updated desktop service/)
  assert.equal(legacy.isSessionAutoApproved('s'), false)
  for (const startFull of [true, false]) {
    const client = permissionClient()
    client.localExecutionV2 = true
    const calls = []
    client.request = async (_, params) => {
      assert.equal(params.localChat, true)
      assert.equal(client.isSessionAutoApproved('s'), false)
      return { streamId: 'stream' }
    }
    await client.chatStream('s', 'chat', 'test', { ...options, authMode: startFull ? 'full' : 'review' })
    const lease = client.fullTerminalAccess('s', 'chat')
    assert.equal(!!lease, startFull)
    client.callRunning = async method => {
      calls.push(method)
      assert.equal(client.isSessionAutoApproved('s'), false)
      assert.equal(client.fullTerminalAccess('s', 'chat'), undefined)
      if (lease) assert.equal(lease.aborted, true)
      return { updated: false }
    }
    await assert.rejects(client.setSessionAuthMode('s', startFull ? 'strict' : 'full'), /did not apply/)
    assert.deepEqual(calls, ['chat.setAuthMode', 'chat.abort'])
    assert.equal(client.isSessionAutoApproved('s'), false)
  }
})

test('desktop full access is scoped to the local run and revoked from its terminals', async () => {
  const client = permissionClient()
  client.localExecutionV2 = true
  const sent = []
  client.request = async (_, params) => { sent.push(params); return { streamId: params.conversationId } }
  client.callRunning = async (_, params) => { sent.push(params); return { updated: true } }
  for (const [id, options] of [['remote', {}], ['side', { sideChat: true, localChat: true }]]) {
    await client.chatStream(id, id, 'test', { ...options, hostConversationId: id, approvalIntent: 'test', authMode: 'full' })
    assert.equal(sent.at(-1).authMode, 'strict')
    await client.setSessionAuthMode(id, 'full')
    assert.equal(sent.at(-1).authMode, 'strict')
    assert.equal(client.fullTerminalAccess(id, id), undefined)
  }
  await client.chatStream('local', 'chat', 'test', { localChat: true, hostConversationId: 'chat', approvalIntent: 'test', authMode: 'full' })
  assert.equal(sent.at(-1).authMode, 'full')
  assert.equal(client.isSessionAutoApproved('local'), true)
  assert.equal(client.fullTerminalAccess('local', 'other'), undefined)
  const lease = client.fullTerminalAccess('local', 'chat')
  assert.equal(lease.aborted, false)
  await client.setSessionAuthMode('local', 'review')
  assert.equal(lease.aborted, true)
  assert.equal(client.isSessionAutoApproved('local'), false)
  await client.setSessionAuthMode('local', 'full')
  assert.equal(sent.at(-1).authMode, 'full')
  const next = client.fullTerminalAccess('local', 'chat')
  assert.notEqual(next, lease)
  client.handleEvent({ streamId: 'chat', kind: 'done' })
  assert.equal(next.aborted, true)
  assert.equal(client.fullTerminalAccess('local', 'chat'), undefined)
})

test('mode sync tolerates a legacy harness but stops a managed run on transport failure', async () => {
  for (const legacy of [true, false]) {
    const client = permissionClient()
    const calls = []
    client.callRunning = async method => {
      calls.push(method)
      if (method === 'chat.setAuthMode') throw Object.assign(new Error('failed to update'), { code: legacy ? -32601 : -32603 })
    }
    await client.chatStream('s', 'chat', 'text', { hostConversationId: 'chat', approvalIntent: 'text', authMode: 'auto' })
    const pending = client.setSessionAuthMode('s', 'strict')
    if (legacy) {
      await pending
      await client.setSessionAuthMode('s', 'review')
      assert.equal(client.isSessionAutoApproved('s'), false)
      assert.deepEqual(calls, ['chat.setAuthMode'])
    } else {
      await assert.rejects(pending, /failed to update/)
      assert.deepEqual(calls, ['chat.setAuthMode', 'chat.abort'])
    }
  }
})

test('the Rust facade passes user intent separately from the expanded model message', async () => {
  const client = createNativeToolClient()
  client.chatStream = async (_session, _conversation, text, options, frame) => {
    assert.equal(text, 'original and document')
    assert.equal(options.approvalIntent, 'original')
    assert.equal(options.authMode, 'review')
    assert.equal(options.hostConversationId, 'personal')
    frame({ kind: 'done' })
    return { streamId: 'personal-stream' }
  }
  const engine = new RustHarnessEngine({ client, services: createServices() })
  for await (const _event of engine.chatStream([{ role: 'user', content: 'original and document' }], undefined, {
    hostConversationId: 'personal', approvalIntent: 'original', authMode: 'strict', getAuthMode: () => 'review'
  })) {}
})

test('managed requests reuse a single card and never echo a Rust resolution, even in auto mode', async () => {
  const requests = []
  const statuses = []
  const replies = []
  const client = permissionClient(async request => {
    requests.push(request)
    if (request.requestId === 'human') return false
    return await new Promise(resolve => request.onStatus(status => {
      statuses.push(status)
      if (status.approved !== undefined) resolve(status.approved)
    }))
  })
  const frame = { streamId: 'chat', kind: 'permission_request', managed: true, requestId: 'review', toolName: 'write_file' }
  client.request = async () => {
    client.handleEvent({ ...frame, reviewStatus: 'reviewing' })
    return { streamId: 'chat' }
  }
  client.callRunning = async (method, params) => { replies.push({ method, params }) }
  await client.chatStream('s', 'chat', 'write', { hostConversationId: 'chat', authMode: 'auto', approvalIntent: 'write' })
  client.handleEvent({ ...frame, reviewStatus: 'manual' })
  client.handleEvent({ ...frame, kind: 'permission_resolved', approved: true })
  client.handleEvent({ ...frame, requestId: 'human' })
  await new Promise(resolve => setImmediate(resolve))
  client.handleEvent({ ...frame, requestId: 'human', reviewStatus: 'manual' })
  client.handleEvent({ ...frame, requestId: 'human', kind: 'permission_resolved', approved: false })
  assert.equal(client.managedPermissions.size, 0)
  assert.deepEqual(requests.map(r => [r.requestId, r.managed, r.reviewStatus]), [
    ['review', true, 'reviewing'], ['human', true, undefined]
  ])
  assert.deepEqual(statuses, [{ reviewStatus: 'manual' }, { approved: true }])
  assert.deepEqual(replies, [{ method: 'chat.respond', params: { requestId: 'human', allow: false } }])
})

test('only known manual review reasons reach the host, including updates on the same request', async () => {
  const states = []
  const client = permissionClient(request => new Promise(resolve => {
    states.push([request.reviewStatus, request.reviewReason])
    request.onStatus(status => {
      if (status.approved !== undefined) resolve(status.approved)
      else states.push([status.reviewStatus, status.reviewReason])
    })
  }))
  const send = flags => client.handlePermissionRequest({
    kind: 'permission_request', requestId: 'same', toolName: 'run_shell_command',
    managed: true, reviewStatus: 'manual', ...flags
  }, 's')
  const pending = send({ reviewReason: 'missing_intent' })
  await send({ reviewStatus: 'reviewing', reviewReason: 'required' })
  await send({ reviewReason: 'timeout' })
  await send({ reviewReason: 'untrusted message' })
  await send({})
  client.updateManagedPermission('s', 'same', { approved: false })
  await pending
  assert.deepEqual(states, [
    ['manual', 'missing_intent'], ['reviewing', undefined], ['manual', 'timeout'],
    ['manual', undefined], ['manual', undefined]
  ])
  assert.equal(client.managedPermissions.size, 0)
})

test('automatic execution leaves managed decisions to Rust and approves legacy tool asks except OS elevation', async () => {
  const requests = []
  const replies = []
  const client = permissionClient(request => new Promise(resolve => requests.push({ request, resolve })))
  client.sessionAuthModes.set('s', 'auto')
  client.callRunning = async (method, params) => { replies.push({ method, params }) }
  const argsSummary = 'Start-Process msiexec -Verb RunAs\n' + 'a'.repeat(500)
  for (const [requestId, flags, allow] of [
    ['managed', { windowsElevation: true, managed: true, reviewStatus: 'manual' }, true],
    ['legacy', { windowsElevation: true }, false],
    ['manual', { reviewStatus: 'manual' }, true]
  ]) {
    const pending = client.handlePermissionRequest({
      kind: 'permission_request', requestId, toolName: 'run_shell_command', argsSummary, ...flags
    }, 's')
    if (flags.managed) {
      assert.deepEqual(replies, [])
      const { request, resolve } = requests.shift()
      assert.equal(request.reviewStatus, 'manual')
      assert.equal(request.windowsElevation, flags.windowsElevation)
      assert.equal(request.argsSummary, argsSummary)
      resolve(allow)
    } else {
      assert.deepEqual(requests, [])
    }
    await pending
    assert.deepEqual(replies.splice(0), [{ method: 'chat.respond', params: { requestId, allow } }])
  }
  client.dispose()
})

test('legacy and native group file approvals use the current mode for new, overwritten and edited files', async () => {
  for (const group of [false, true]) {
    const prompts = []
    const replies = []
    const client = permissionClient(request => { prompts.push(request.toolName); return false })
    const sessionId = group ? 'room-session' : 'legacy-session'
    const streamId = group ? 'room' : 'chat'
    if (group) {
      await client.startNativeGroupRound({ sessionId, groupId: streamId, text: 'Save', authMode: 'strict' })
    } else {
      await client.chatStream(sessionId, streamId, 'Save', { hostConversationId: streamId, authMode: 'strict' })
    }
    client.callRunning = async (method, params) => {
      assert.equal(method, 'chat.respond')
      replies.push(params)
    }
    await client.setSessionAuthMode(sessionId, 'auto')
    const files = ['doc_write', 'write_workspace_file', 'edit_workspace_file', 'patch_workspace_file', 'write_project_file']
    const send = (requestId, toolName) => client.handleEvent({
      streamId, kind: 'permission_request', requestId, toolName, reviewStatus: 'manual', argsSummary: 'report.md'
    })
    for (const name of files) send(name, name)
    await new Promise(resolve => setImmediate(resolve))
    assert.deepEqual(prompts, [])
    assert.deepEqual(replies.splice(0), files.map(requestId => ({ requestId, allow: true })))
    await client.setSessionAuthMode(sessionId, 'strict')
    send('strict', 'doc_write')
    await new Promise(resolve => setImmediate(resolve))
    assert.deepEqual(prompts, ['doc_write'])
    assert.deepEqual(replies, [{ requestId: 'strict', allow: false }])
    client.dispose()
  }
})

test('managed requests close on stop, terminal frames and harness exit without late replies', async () => {
  for (const end of ['stop', 'done', 'error', 'dispose', 'exit']) {
    const statuses = []
    const client = permissionClient(request => new Promise(resolve => request.onStatus(status => {
      statuses.push(status)
      resolve(true)
    })))
    const calls = []
    client.callRunning = async method => { calls.push(method) }
    await client.chatStream('s', 'chat', 'write', { hostConversationId: 'chat', approvalIntent: 'write' })
    client.handleEvent({ streamId: 'chat', kind: 'permission_request', managed: true, requestId: 'pending' })
    if (end === 'stop') await client.stopSession('s')
    else if (end === 'dispose') client.dispose()
    else if (end === 'exit') client.handleExit(new Error('exited'))
    else client.handleEvent({ streamId: 'chat', kind: end })
    client.handleEvent({ streamId: 'chat', kind: 'permission_resolved', requestId: 'pending', approved: true })
    await new Promise(resolve => setImmediate(resolve))
    assert.deepEqual(statuses, [{ approved: false }], end)
    assert.deepEqual(calls, end === 'stop' ? ['chat.abort'] : [], end)
    assert.equal(client.managedPermissions.size, 0, end)
    assert.equal(client.backlog.size, 0, end)
  }
})

test('late host and permission replies cannot restart an exited Rust harness', async () => {
  let releasePermission
  const client = new RustHarnessClient({
    workspace: process.cwd(),
    dataDir: path.join(os.tmpdir(), 'worldbase-rust-late-callback-test'),
    onEvent: () => {},
    onPermissionRequest: async () => await new Promise(resolve => {
      releasePermission = resolve
    })
  })
  let startCalls = 0
  let requestCalls = 0
  client.start = async () => { startCalls++ }
  client.request = async () => {
    requestCalls++
    return { delivered: true }
  }
  client.sessionAuthModes.set('late-session', 'strict')

  const permissionReply = client.handlePermissionRequest({
    kind: 'permission_request',
    requestId: 'late-permission-request',
    toolName: 'mcp_call',
    argsSummary: 'docs-server.lookup'
  }, 'late-session')
  client.handleExit(new Error('test harness exited'))
  releasePermission(true)
  await permissionReply

  await assert.rejects(
    client.respondHost('late-host-request', { ok: true }),
    /Rust harness is not running/
  )
  assert.equal(startCalls, 0)
  assert.equal(requestCalls, 0)
})

test('Rust MCP settings control plane stays on the Rust transport', async () => {
  const calls = []
  const client = new RustHarnessClient({
    workspace: process.cwd(),
    dataDir: path.join(os.tmpdir(), 'worldbase-rust-mcp-control-test'),
    getMcpServers: () => [{
      id: 'docs-server',
      name: 'Docs server',
      enabled: true,
      transport: 'streamable-http',
      command: '',
      args: [],
      cwd: '',
      env: {},
      url: 'https://mcp.example.test',
      headers: { Authorization: 'Bearer test' },
      timeoutMs: 20_000
    }],
    onEvent: () => {}
  })
  client.start = async () => {}
  client.request = async (method, params) => {
    calls.push({ method, params })
    if (method === 'mcp.status') {
      return { servers: [], updatedAt: '2026-08-30T00:00:00Z' }
    }
    if (method === 'mcp.refresh') {
      return { id: 'docs-server', status: 'connected' }
    }
    if (method === 'mcp.disconnect') {
      return { id: 'docs-server', status: 'disconnected' }
    }
    return { servers: ['docs-server'] }
  }

  await client.syncMcpServers()
  const state = await client.getMcpState()
  const refreshed = await client.refreshMcpServer('docs-server')
  const disconnected = await client.disconnectMcpServer('docs-server')

  assert.deepEqual(state, { servers: [], updatedAt: '2026-08-30T00:00:00Z' })
  assert.deepEqual(refreshed, { id: 'docs-server', status: 'connected' })
  assert.deepEqual(disconnected, { id: 'docs-server', status: 'disconnected' })
  assert.deepEqual(calls, [
    {
      method: 'mcp.reload',
      params: {
        servers: [{
          name: 'docs-server',
          displayName: 'Docs server',
          enabled: true,
          transport: 'streamable-http',
          target: 'https://mcp.example.test',
          args: [],
          cwd: null,
          env: {},
          headers: { Authorization: 'Bearer test' },
          timeoutMs: 20_000
        }]
      }
    },
    { method: 'mcp.status', params: {} },
    { method: 'mcp.refresh', params: { serverId: 'docs-server' } },
    { method: 'mcp.disconnect', params: { serverId: 'docs-server' } }
  ])
})

test('Rust JSON-RPC transport sanitizes lone UTF-16 surrogates at every depth', async () => {
  const client = new RustHarnessClient({
    workspace: process.cwd(),
    dataDir: path.join(os.tmpdir(), 'worldbase-rust-unicode-test'),
    onEvent: () => {}
  })
  const writes = []
  client.child = {
    stdin: {
      writable: true,
      write (message, callback) {
        writes.push(message)
        callback?.()
        const request = JSON.parse(message)
        queueMicrotask(() => client.handleLine(JSON.stringify({
          jsonrpc: '2.0',
          id: request.id,
          result: { ok: true }
        })))
      }
    }
  }

  const loneHigh = String.fromCharCode(0xD800)
  const loneLow = String.fromCharCode(0xDC00)
  const badKey = `key-${loneHigh}`
  await client.request('test.unicode', {
    text: `before${loneHigh}after`,
    nested: { [badKey]: [`low-${loneLow}`, 'valid-\uD83D\uDE00'] }
  })

  const request = JSON.parse(writes[0])
  assert.equal(request.params.text, 'before\uFFFDafter')
  assert.deepEqual(request.params.nested['key-\uFFFD'], ['low-\uFFFD', 'valid-\uD83D\uDE00'])
  assert.equal(writes[0].includes('\\ud800'), false)
  assert.equal(writes[0].includes('\\udc00'), false)
})

test('Rust JSON-RPC uncorrelated protocol errors reject pending requests immediately', async () => {
  const client = new RustHarnessClient({
    workspace: process.cwd(),
    dataDir: path.join(os.tmpdir(), 'worldbase-rust-rpc-error-test'),
    onEvent: () => {}
  })
  client.child = {
    stdin: {
      writable: true,
      write (_message, callback) {
        callback?.()
        queueMicrotask(() => client.handleLine(JSON.stringify({
          jsonrpc: '2.0',
          id: null,
          error: { code: -32700, message: 'invalid json' }
        })))
      }
    }
  }

  await assert.rejects(
    client.request('chat.send', { text: 'test' }),
    /uncorrelated JSON-RPC request \(-32700\): invalid json/
  )
  assert.equal(client.pending.size, 0)
})

test('Rust chat preserves provider thinking defaults and omits reasoning only when explicitly disabled', async () => {
  const captured = []
  const client = new RustHarnessClient({
    workspace: process.cwd(),
    dataDir: path.join(os.tmpdir(), 'worldbase-rust-reasoning-test'),
    onEvent: () => {}
  })
  client.start = async () => {}
  client.syncSettings = async () => {}
  client.ensureConversation = async () => {}
  client.request = async (method, params) => {
    assert.equal(method, 'chat.send')
    captured.push(params)
    return { streamId: `stream-${captured.length}` }
  }

  await client.chatStream('session-default', 'conversation-default', 'hello', {
    reasoningEffort: 'max'
  })
  await client.chatStream('session-off', 'conversation-off', 'hello', {
    enableThinking: false,
    reasoningEffort: 'max'
  })
  await client.chatStream('session-on', 'conversation-on', 'hello', {
    enableThinking: true,
    persistentReasoning: false,
    reasoningEffort: 'high'
  })

  assert.equal(Object.hasOwn(captured[0], 'enableThinking'), false)
  assert.equal(Object.hasOwn(captured[0], 'persistentReasoning'), false)
  assert.equal(captured[0].reasoningEffort, 'max')
  assert.equal(captured[1].enableThinking, false)
  assert.equal(Object.hasOwn(captured[1], 'reasoningEffort'), false)
  assert.equal(captured[2].enableThinking, true)
  assert.equal(captured[2].persistentReasoning, false)
  assert.equal(captured[2].reasoningEffort, 'high')
})

test('chat.send keeps catalog recall on the requesting turn and allows only opted-in Bots to delegate it', async () => {
  const client = new RustHarnessClient({ workspace: process.cwd(), dataDir: os.tmpdir(), onEvent () {} })
  client.start = client.syncSettings = client.ensureConversation = client.syncConversationHistory = async () => {}
  const requests = []
  client.request = async (method, params) => {
    assert.equal(method, 'chat.send')
    requests.push(params)
    const streamId = 'recall-' + requests.length
    setImmediate(() => {
      client.handleEvent({ streamId, kind: 'assistant_message', content: 'done', seq: 1 })
      client.handleEvent({ streamId, kind: 'done', seq: 2 })
    })
    return { streamId }
  }
  const engine = new RustHarnessEngine({ client, services: createServices() })
  const ask = options => engine.chat([{ role: 'user', content: 'Check previous messages' }], options)
  await ask({ hostConversationId: 'bot:research', crossConversationRecall: true })
  await ask({ hostConversationId: 'local-chat', conversationId: 'local-chat', crossConversationRecall: true })
  await ask({ hostConversationId: 'bot:research', crossConversationRecall: false })
  await ask({ hostConversationId: 'local-chat', conversationId: 'local-chat' })
  await ask()
  assert.deepEqual(requests.map(request => [request.crossConversationRecall, request.inheritCrossConversationRecall]), [
    [true, true], [true, false], [false, false], [false, false], [false, false]
  ])
})

test('chat.send binds workflow learning to an original local draft and a permitted project folder', async () => {
  const client = new RustHarnessClient({ workspace: process.cwd(), dataDir: os.tmpdir(), onEvent () {} })
  client.start = client.syncSettings = client.ensureConversation = client.syncConversationHistory = async () => {}
  const requests = []
  client.request = async (method, params) => {
    assert.equal(method, 'chat.send')
    requests.push([params.completeMemoryTurn, params.folderMemory])
    const streamId = 'work-' + requests.length
    setImmediate(() => {
      client.handleEvent({ streamId, kind: 'assistant_message', content: 'done', seq: 1 })
      client.handleEvent({ streamId, kind: 'done', seq: 2 })
    })
    return { streamId }
  }
  const engine = new RustHarnessEngine({ client, services: createServices() })
  const ask = options => engine.chat([{ role: 'user', content: 'Expanded content' }], {
    localChat: true, conversationId: 'direct', hostConversationId: 'direct', approvalIntent: 'Check my tests',
    completeMemoryTurn: true, folderMemory: true, workspaceRoot: process.cwd(),
    memoryScopes: [{ scopeType: 'user', scopeId: 'local-user' }], ...options
  })
  await ask({})
  await ask({ folderMemory: false })
  await ask({ workspaceRoot: undefined })
  const blocked = [
    { completeMemoryTurn: false }, { localChat: false }, { sideChat: true },
    { hostConversationId: 'nested' }, { hostConversationId: 'bot:research', conversationId: 'bot:research' },
    { approvalIntent: undefined }, { approvalIntent: ' ' }
  ]
  for (const options of blocked) await ask(options)
  assert.deepEqual(requests, [
    [true, true], [true, undefined], [true, undefined], ...blocked.map(() => [undefined, undefined])
  ])
})

test('Rust chat sends the selected directories only with the bound turn', async () => {
  const captured = []
  const client = new RustHarnessClient({
    workspace: process.cwd(), dataDir: os.tmpdir(), onEvent: () => {}
  })
  client.start = client.syncSettings = client.ensureConversation = async () => {}
  client.request = async (method, params) => {
    assert.equal(method, 'chat.send')
    captured.push(params)
    return { streamId: 'stream-' + captured.length }
  }
  await client.chatStream('one', 'a', 'compare', { workspaceRoot: '/web', additionalWorkspaceRoots: ['/api', '/shared', '/api'] })
  await client.chatStream('two', 'b', 'answer', { readOnlyWorkspaceRoots: ['/ignored'] })
  await client.chatStream('three', 'c', 'report', {
    hostConversationId: 'bot:reports', workspaceRoot: '/bot',
    additionalWorkspaceRoots: ['/writable'], readOnlyWorkspaceRoots: ['/logs', '/logs']
  })
  await client.chatStream('four', 'd', 'other bot', { hostConversationId: 'bot:other', readOnlyWorkspaceRoots: [] })
  assert.equal(captured[0].workspaceRoot, '/web')
  assert.deepEqual(captured[0].additionalWorkspaceRoots, ['/api', '/shared'])
  assert.deepEqual(captured[1].additionalWorkspaceRoots, [])
  assert.equal(captured[1].readOnlyWorkspaceRoots, undefined)
  assert.deepEqual(captured[2].additionalWorkspaceRoots, ['/writable'])
  assert.deepEqual(captured[2].readOnlyWorkspaceRoots, ['/logs'])
  assert.deepEqual(captured[3].readOnlyWorkspaceRoots, [])
})

test('Rust chat forwards the coding mode gate to chat.send', async () => {
  const captured = []
  const client = new RustHarnessClient({
    workspace: process.cwd(),
    dataDir: path.join(os.tmpdir(), 'worldbase-rust-coding-mode-test'),
    onEvent: () => {}
  })
  client.start = async () => {}
  client.syncSettings = async () => {}
  client.ensureConversation = async () => {}
  client.request = async (method, params) => {
    assert.equal(method, 'chat.send')
    captured.push(params)
    return { streamId: `coding-stream-${captured.length}` }
  }

  await client.chatStream('session-coding', 'conversation-coding', 'edit the app', {
    codingMode: true,
    targetProjectId: 'project-1'
  })
  await client.chatStream('session-coding-off', 'conversation-coding-off', 'answer a question', {
    codingMode: false,
    targetProjectId: 'project-1'
  })

  assert.equal(captured[0].codingMode, true)
  assert.equal(captured[1].codingMode, false)
})

test('Rust facade enables coding mode by default for project runs and supports opt-out', async () => {
  const captured = []
  const client = {
    ...createNativeToolClient(),
    async start () {},
    async chatStream (_sessionId, _conversationId, _text, options, onFrame) {
      captured.push(options)
      onFrame({ kind: 'assistant_message', content: 'ok' })
      onFrame({ kind: 'done' })
      return { streamId: `coding-engine-${captured.length}` }
    }
  }
  const engine = new RustHarnessEngine({ client, services: createServices() })
  engine.setTargetProjectId('project-1')

  for await (const _event of engine.chatStream([
    { role: 'user', content: 'edit the app' }
  ], undefined, {})) {}
  for await (const _event of engine.chatStream([
    { role: 'user', content: 'just answer' }
  ], undefined, { codingMode: false })) {}

  assert.equal(captured[0].codingMode, true)
  assert.equal(captured[0].targetProjectId, 'project-1')
  assert.equal(captured[1].codingMode, false)
})

test('Rust facade forwards scoped semantic-memory settings to chat.send', async () => {
  const captured = []
  const client = {
    ...createNativeToolClient(),
    async start () {},
    async chatStream (sessionId, conversationId, text, options, onFrame) {
      captured.push({ sessionId, conversationId, text, options })
      onFrame({ kind: 'assistant_message', content: '苹果' })
      onFrame({ kind: 'done' })
      return { streamId: 'memory-recall-stream' }
    }
  }
  const engine = new RustHarnessEngine({ client, services: createServices() })
  const memoryEmbedding = {
    providerId: 'provider-memory',
    baseUrl: 'https://embedding.example/v1',
    apiKey: 'test-key',
    modelId: 'embedding-model',
    dimensions: 1024,
    distance: 'cosine'
  }

  for await (const _event of engine.chatStream([
    { role: 'user', content: '我喜欢吃什么' }
  ], undefined, {
    memoryScopes: [{ scopeType: 'user', scopeId: 'local-user' }],
    memoryEmbedding
  })) {}

  assert.equal(captured.length, 1)
  assert.deepEqual(captured[0].options.memoryScopes, [{ scopeType: 'user', scopeId: 'local-user' }])
  assert.equal(captured[0].options.memoryQuery, '我喜欢吃什么')
  assert.deepEqual(captured[0].options.memoryEmbedding, memoryEmbedding)
})

test('Electron provider sync preserves saved temperature and thinking defaults', async () => {
  const calls = []
  const client = new RustHarnessClient({
    workspace: process.cwd(),
    dataDir: path.join(os.tmpdir(), 'worldbase-rust-provider-sync-test'),
    getProviders: () => ({
      providers: [
        {
          id: 'provider-1',
          name: 'Compatible provider',
          baseUrl: 'https://gateway.example/v1',
          apiKey: 'secret',
          apiProtocol: 'openai-chat',
          models: ['model-1'],
          activeModel: 'model-1',
          temperature: 0.65,
          enableThinking: true,
          modelCapabilities: {},
          modelContextWindows: { 'model-1': 65536 }
        },
        {
          id: 'provider-auto-detected',
          name: 'Auto with probe result',
          baseUrl: 'https://api.anthropic.com',
          apiKey: 'secret',
          apiProtocol: '',
          detectedApiProtocol: 'anthropic',
          models: ['claude'],
          activeModel: 'claude',
          modelCapabilities: {},
          modelContextWindows: {}
        },
        {
          id: 'provider-auto-unpinned',
          name: 'Auto without probe result',
          baseUrl: 'https://gateway.example/v1',
          apiKey: 'secret',
          apiProtocol: '',
          models: ['model-1'],
          activeModel: 'model-1',
          modelCapabilities: {},
          modelContextWindows: {}
        }
      ],
      activeProviderId: 'provider-1'
    }),
    onEvent: () => {}
  })
  client.request = async (method, params) => {
    calls.push({ method, params })
    if (method === 'provider.list') return { providers: { providers: [] } }
    return {}
  }

  await client.syncProviderSettings()

  const saved = calls.find(call => call.method === 'provider.save')
  assert.ok(saved)
  assert.equal(saved.params.provider.temperature, 0.65)
  assert.equal(saved.params.provider.enableThinking, true)
  assert.equal(saved.params.provider.models[0].contextWindowTokens, 65536)

  // The harness always receives a concrete wire protocol: explicit values
  // pass through, auto entries carry their probe result, and unpinned auto
  // entries fall back to chat/completions.
  const savedById = new Map(calls
    .filter(call => call.method === 'provider.save')
    .map(call => [call.params.provider.id, call.params.provider.apiProtocol]))
  assert.equal(savedById.get('provider-1'), 'openai-chat')
  assert.equal(savedById.get('provider-auto-detected'), 'anthropic')
  assert.equal(savedById.get('provider-auto-unpinned'), 'openai-chat')
})

test('Electron only syncs persistent reasoning for opted-in Responses models', async () => {
  const astra = 'gpt-6.3-astra'
  const older = 'gpt-6.2-astra'
  const base = {
    name: 'OpenAI', baseUrl: 'https://api.openai.com/v1', apiKey: 'secret',
    models: [astra, older], activeModel: older,
    modelCapabilities: { [astra]: { persistentReasoning: true }, [older]: { persistentReasoning: true } }
  }
  const client = new RustHarnessClient({
    workspace: process.cwd(),
    dataDir: path.join(os.tmpdir(), 'worldbase-rust-provider-sync-test'),
    getProviders: () => ({
      providers: [
        { ...base, id: 'responses', apiProtocol: '', detectedApiProtocol: 'openai-responses' },
        { ...base, id: 'chat', apiProtocol: 'openai-chat', detectedApiProtocol: 'openai-responses' },
        { ...base, id: 'off', apiProtocol: 'openai-responses', modelCapabilities: {} }
      ],
      activeProviderId: 'responses'
    }),
    onEvent: () => {}
  })
  const saved = new Map()
  client.request = async (method, params) => {
    if (method === 'provider.list') return { providers: { providers: [] } }
    if (method === 'provider.save') saved.set(params.provider.id, params.provider.models.map(model => model.persistentReasoning))
    return {}
  }
  await client.syncProviderSettings()
  assert.deepEqual(saved.get('responses'), [true, undefined])
  assert.deepEqual(saved.get('chat'), [undefined, undefined])
  assert.deepEqual(saved.get('off'), [undefined, undefined])
})

test('Rust facade promotes historical system and developer messages into run-scoped system sections', async () => {
  const runs = []
  const client = {
    ...createNativeToolClient(),
    async chatStream (sessionId, conversationId, text, options, onFrame) {
      runs.push({ sessionId, conversationId, text, options })
      onFrame({ kind: 'assistant_message', content: 'done' })
      onFrame({ kind: 'done' })
      return { streamId: 'system-history-stream' }
    },
    setModelPricing () {}
  }
  const engine = new RustHarnessEngine({ client, services: createServices() })

  for await (const _event of engine.chatStream([
    { role: 'system', content: 'System policy' },
    { role: 'developer', content: 'Developer policy' },
    { role: 'user', content: 'Earlier question' },
    { role: 'assistant', content: 'Earlier answer' },
    { role: 'user', content: 'Current question' }
  ])) {}

  assert.equal(runs.length, 1)
  assert.deepEqual(runs[0].options.systemPromptSections, ['System policy', 'Developer policy'])
  assert.deepEqual(runs[0].options.history, [
    { role: 'user', content: 'Earlier question' },
    { role: 'assistant', content: 'Earlier answer' }
  ])
})

test('incomplete responses preserve streamed text without reporting completion', async () => {
  for (const stopReason of ['length', 'max_tokens', 'content_filter', 'budget_exceeded', 'max_duration', 'reasoning_deadline_exceeded', 'partial', 'blocked']) {
    const client = {
      ...createNativeToolClient(),
      async chatStream (_sessionId, _conversationId, _text, _options, onFrame) {
        onFrame({ kind: 'delta', text: 'partial' })
        onFrame({ kind: 'done', stopReason })
        return { streamId: 'interrupted' }
      }
    }
    const engine = new RustHarnessEngine({ client, services: createServices() })
    const events = []
    await assert.rejects(async () => {
      for await (const event of engine.chatStream([{ role: 'user', content: 'report' }])) events.push(event)
    }, /未完成|incomplete/i)
    assert.ok(events.some(event => event.type === 'token' && event.content === 'partial'))
    assert.ok(!events.some(event => event.type === 'done'))
  }
})

test('Rust facade preserves assistant image parts in the completed message', async () => {
  const parts = [
    { type: 'text', text: 'generated' },
    { type: 'image_url', image_url: { url: 'data:image/png;base64,aGVsbG8=' } }
  ]
  const client = {
    ...createNativeToolClient(),
    async chatStream (_sessionId, _conversationId, _text, _options, onFrame) {
      onFrame({ kind: 'assistant_message', content: 'generated', parts })
      onFrame({ kind: 'done', stopReason: 'stop' })
      return { streamId: 'image-output-stream' }
    },
    setModelPricing () {}
  }
  const engine = new RustHarnessEngine({ client, services: createServices() })
  const events = []

  for await (const event of engine.chatStream([
    { role: 'user', content: 'draw an image' }
  ])) {
    events.push(event)
  }

  const done = events.find(event => event.type === 'done')
  assert.ok(done)
  assert.deepEqual(done.message.content, parts)
})

test('Rust reasoning fallback reaches Electron as progress without altering the answer', async () => {
  const client = {
    ...createNativeToolClient(),
    async chatStream (_sessionId, _conversationId, _text, _options, onFrame) {
      onFrame({ kind: 'reasoning_fallback' })
      onFrame({ kind: 'delta', text: 'OK' })
      onFrame({ kind: 'done' })
      return { streamId: 'fallback-stream' }
    }
  }
  const engine = new RustHarnessEngine({ client, services: createServices() })
  const events = []
  for await (const event of engine.chatStream([{ role: 'user', content: 'Reply OK' }])) {
    events.push(event)
  }
  assert.deepEqual(events[0], { type: 'progress', stage: 'reasoning_fallback' })
  assert.equal(events.at(-1).message.content, 'OK')
})

test('Rust tool introductions arrive once before each batch with or without streaming', async () => {
  const client = {
    ...createNativeToolClient(),
    async chatStream (id, _conversation, _text, _options, onFrame) {
      const call = callId => onFrame({ kind: 'tool_call', name: 'read_file', callId })
      onFrame({ kind: 'assistant_message', content: '先核对两个文件。' })
      call('first')
      call('parallel')
      onFrame({ kind: 'delta', text: '再查配置。' })
      onFrame({ kind: 'assistant_message', content: '再查配置。' })
      call('streamed')
      onFrame({ kind: 'delta', text: '最后' })
      onFrame({ kind: 'assistant_message', content: '最后核对结果。' })
      call('partial')
      onFrame({ kind: 'assistant_message', content: '核对完成。' })
      onFrame({ kind: 'done' })
      return { streamId: id }
    }
  }
  const engine = new RustHarnessEngine({ client, services: createServices() })
  const events = []
  for await (const event of engine.chatStream([{ role: 'user', content: '核对文件' }])) events.push(event)
  assert.deepEqual(events.map(event => event.content ?? event.callId ?? event.type), [
    '先核对两个文件。', 'first', 'parallel', '再查配置。', 'streamed', '最后', '核对结果。', 'partial', 'done'
  ])
  assert.equal(events.at(-1).message.content, '核对完成。')
})

test('Rust tool introductions cannot leak across retries, steering or into a delta-only answer', async () => {
  const client = {
    ...createNativeToolClient(),
    async chatStream (id, _conversation, _text, _options, onFrame) {
      for (const kind of ['reset', 'steered']) {
        onFrame({ kind: 'assistant_message', content: 'discarded' })
        onFrame({ kind, content: 'correction' })
        onFrame({ kind: 'tool_call', name: 'read_file', callId: kind })
      }
      onFrame({ kind: 'assistant_message', content: '先查文件。' })
      onFrame({ kind: 'tool_call', name: 'read_file', callId: 'read' })
      onFrame({ kind: 'reset' })
      onFrame({ kind: 'delta', text: '完成。' })
      onFrame({ kind: 'done' })
      return { streamId: id }
    }
  }
  const engine = new RustHarnessEngine({ client, services: createServices() })
  const events = []
  for await (const event of engine.chatStream([{ role: 'user', content: 'retry' }])) events.push(event)
  assert.deepEqual(events.filter(e => e.type === 'token').map(e => e.content), ['先查文件。', '完成。'])
  assert.equal(events.at(-1).message.content, '完成。')
})

test('Rust facade forwards reset frames as the Node stream reset event', async () => {
  const client = {
    ...createNativeToolClient(),
    async chatStream (_sessionId, _conversationId, _text, _options, onFrame) {
      onFrame({ kind: 'assistant_message', content: 'before' })
      onFrame({ kind: 'delta', text: 'partial' })
      onFrame({ kind: 'reset' })
      onFrame({ kind: 'delta', text: 'retry' })
      onFrame({ kind: 'done', stopReason: 'stop' })
      return { streamId: 'reset-stream' }
    },
    setModelPricing () {}
  }
  const engine = new RustHarnessEngine({ client, services: createServices() })
  const events = []

  for await (const event of engine.chatStream([{ role: 'user', content: 'retry this' }])) {
    events.push(event)
  }

  assert.deepEqual(events.map(event => event.type), ['token', 'reset', 'token', 'done'])
  assert.equal(events.at(-1).message.content, 'beforeretry')
})

test('Rust history sync keeps only exactly paired tool calls and does not duplicate result text', async () => {
  const calls = []
  const client = new RustHarnessClient({
    workspace: process.cwd(),
    dataDir: path.join(os.tmpdir(), 'worldbase-rust-history-test'),
    onEvent: () => {}
  })
  client.call = async (method, params) => {
    calls.push({ method, params })
    return {}
  }

  await client.syncConversationHistory('conversation-history', [
    { role: 'tool', tool_call_id: 'orphan', content: 'must be removed' },
    {
      role: 'assistant',
      content: 'Running the tool.',
      tool_calls: [{ id: 'call-1', type: 'function', function: { name: 'read_file', arguments: '{"path":"a.txt"}' } }]
    },
    { role: 'tool', tool_call_id: 'call-1', content: '{"text":"ok"}' },
    {
      role: 'assistant',
      content: 'Keep this explanation despite damaged metadata.',
      tool_calls: [{ id: 'call-bad', type: 'function', function: { name: 'read_file', arguments: '{not-json}' } }]
    },
    { role: 'tool', tool_call_id: 'call-bad', content: 'must be removed with damaged metadata' },
    {
      role: 'assistant',
      content: 'Incomplete tool batch.',
      tool_calls: [{ id: 'call-2', type: 'function', function: { name: 'read_file', arguments: '{}' } }]
    },
    { role: 'user', content: 'Continue.' }
  ])

  assert.equal(calls.length, 1)
  assert.equal(calls[0].method, 'conversation.sync')
  assert.equal(calls[0].params.authoritative, true)
  assert.deepEqual(calls[0].params.messages, [
    {
      role: 'assistant',
      content: 'Running the tool.',
      parts: [{ type: 'text', text: 'Running the tool.' }],
      toolCalls: [{ id: 'call-1', name: 'read_file', args: { path: 'a.txt' } }],
      toolResults: []
    },
    {
      role: 'user',
      content: '',
      parts: [],
      toolCalls: [],
      toolResults: [{ toolCallId: 'call-1', name: '', content: '{"text":"ok"}', isError: false }]
    },
    {
      role: 'assistant',
      content: 'Keep this explanation despite damaged metadata.',
      parts: [{ type: 'text', text: 'Keep this explanation despite damaged metadata.' }],
      toolCalls: [],
      toolResults: []
    },
    {
      role: 'user',
      content: 'Continue.',
      parts: [{ type: 'text', text: 'Continue.' }],
      toolCalls: [],
      toolResults: []
    }
  ])
})

test('side chats send history inline, isolate approvals and cancel only their own stream', async () => {
  const calls = []
  const callbacks = []
  const replies = []
  const client = new RustHarnessClient({
    workspace: process.cwd(), dataDir: os.tmpdir(), onEvent () {},
    onHostRequest: request => { callbacks.push(request); return { answers: [] } },
    onPermissionRequest: request => { callbacks.push(request); return false }
  })
  client.start = client.syncSettings = async () => {}
  client.ensureConversation = client.syncConversationHistory = async () => assert.fail('side chat was persisted')
  client.request = async (method, params) => {
    assert.equal(method, 'chat.send')
    calls.push(params)
    return { streamId: 'rust-' + params.conversationId }
  }
  client.respondHost = async (requestId, result) => replies.push({ requestId, result })
  client.callRunning = async (method, params) => replies.push({ method, params })
  const engine = new RustHarnessEngine({ client, services: createServices() })
  const controller = new AbortController()
  const first = engine.chat([
    { role: 'user', content: 'main question' },
    { role: 'assistant', content: 'main answer' },
    { role: 'user', content: 'side question' }
  ], {
    sessionId: 'session-a', sideChat: true, conversationId: 'side-chat-a', hostConversationId: 'side-chat-a',
    abortSignal: controller.signal, approvalIntent: 'side question', authMode: 'strict', workspaceRoot: '/project'
  })
  const second = engine.chat([{ role: 'user', content: 'unrelated question' }], {
    sessionId: 'session-b', sideChat: true, conversationId: 'side-chat-b', hostConversationId: 'side-chat-b'
  })
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(calls.length, 2)
  const a = calls.find(call => call.conversationId === 'side-chat-a')
  assert.equal(a.text, 'side question')
  assert.equal(a.workspaceRoot, '/project')
  assert.equal(a.approvalIntent, 'side question')
  assert.deepEqual(a.sideChatHistory.map(message => message.content), ['main question', 'main answer'])
  assert.deepEqual(calls.find(call => call.conversationId === 'side-chat-b').sideChatHistory, [])
  const streamId = 'rust-side-chat-a'
  client.handleEvent({ streamId, kind: 'host_request', requestId: 'ask', requestKind: 'ask_user', payload: {} })
  client.handleEvent({ streamId, kind: 'host_request', requestId: 'draft', requestKind: 'document.draftStaged', payload: {} })
  client.handleEvent({ streamId, kind: 'permission_request', requestId: 'auth', toolName: 'run_shell_command' })
  await new Promise(resolve => setImmediate(resolve))
  assert.deepEqual(callbacks.map(request => request.requestId), ['ask', 'auth'])
  assert.ok(callbacks.every(request => request.conversationId === 'side-chat-a' && request.signal === controller.signal))
  assert.equal(callbacks[1].sessionId, 'session-a')
  assert.deepEqual(replies.find(reply => reply.requestId === 'draft').result, { success: false })
  controller.abort(new Error('tab closed'))
  assert.deepEqual(replies.filter(reply => reply.method === 'chat.abort'), [{ method: 'chat.abort', params: { streamId } }])
  client.handleEvent({ streamId, kind: 'done', stopReason: 'aborted' })
  client.handleEvent({ streamId: 'rust-side-chat-b', kind: 'assistant_message', content: 'second answer' })
  client.handleEvent({ streamId: 'rust-side-chat-b', kind: 'done' })
  await assert.rejects(first, /tab closed/)
  assert.equal((await second).content, 'second answer')
  assert.equal(client.sessionHostContexts.size, 0)
})

test('Rust history sync sends an explicit authoritative empty reset', async () => {
  const calls = []
  const client = new RustHarnessClient({
    workspace: process.cwd(),
    dataDir: path.join(os.tmpdir(), 'worldbase-rust-history-reset-test'),
    onEvent: () => {}
  })
  client.call = async (method, params) => {
    calls.push({ method, params })
    return {}
  }

  await client.syncConversationHistory('conversation-reset', [])

  assert.deepEqual(calls, [{
    method: 'conversation.sync',
    params: {
      id: 'conversation-reset',
      authoritative: true,
      messages: []
    }
  }])
})

test('memory selection synchronizes once, propagates disable, and exposes real index status', async () => {
  const calls = []
  let config = { providerId: 'memory-p', modelId: 'embedding', baseUrl: 'https://example.invalid/v1', apiKey: 'test' }
  const client = new RustHarnessClient({ workspace: process.cwd(), dataDir: path.join(os.tmpdir(), 'memory-settings-test'), onEvent () {}, getMemoryEmbedding: () => config })
  client.start = async () => {}
  client.request = async (method, params) => {
    calls.push({ method, params })
    return method === 'memory.indexStatus' ? { state: 'waiting', documents: { total: 140, indexed: 0, queued: 140, failed: 0 } } : { configured: !!params.config }
  }
  await client.syncMemoryEmbeddingSettings()
  await client.syncMemoryEmbeddingSettings()
  assert.equal(calls.length, 1)
  assert.deepEqual(calls[0], { method: 'memory.configureEmbedding', params: { config } })
  const status = await client.getMemoryIndexStatus()
  assert.equal(status.state, 'waiting')
  assert.equal(status.documents.indexed, 0)
  config = undefined
  await client.syncMemoryEmbeddingSettings()
  assert.deepEqual(calls.at(-1), { method: 'memory.configureEmbedding', params: { config: null } })
})

test('memory embedding config survives both facade and actual chat.send serialization', async () => {
  const captured = []
  const client = new RustHarnessClient({ workspace: process.cwd(), dataDir: path.join(os.tmpdir(), 'memory-wire-test'), onEvent () {} })
  client.start = async () => {}
  client.syncSettings = async () => {}
  client.ensureConversation = async () => {}
  client.syncConversationHistory = async () => {}
  client.request = async (method, params) => {
    assert.equal(method, 'chat.send')
    captured.push(params)
    return { streamId: `memory-wire-${captured.length}` }
  }
  const send = client.chatStream.bind(client)
  client.chatStream = async (...args) => {
    const result = await send(...args)
    client.handleEvent({ streamId: result.streamId, kind: 'assistant_message', content: '苹果', seq: 1 })
    client.handleEvent({ streamId: result.streamId, kind: 'done', seq: 2 })
    return result
  }
  const engine = new RustHarnessEngine({ client, services: createServices() })
  const memoryEmbedding = { providerId: 'memory-p', modelId: 'embedding', baseUrl: 'https://example.invalid/v1', apiKey: 'test', queryPrefix: 'query: ', documentPrefix: '' }
  await engine.chat([{ role: 'user', content: '我喜欢吃什么？' }], { memoryScopes: [{ scopeType: 'user', scopeId: 'local-user' }], memoryEmbedding })
  assert.deepEqual(captured[0].memoryEmbedding, memoryEmbedding)
  assert.equal(captured[0].memoryQuery, '我喜欢吃什么？')
  assert.deepEqual(captured[0].memoryScopes, [{ scopeType: 'user', scopeId: 'local-user' }])
  await engine.chat([{ role: 'user', content: 'hi' }], {})
  assert.equal(Object.hasOwn(captured[1], 'memoryEmbedding'), false)
  const augmented = '我的偏好？\n\n附件：项目私密代号 AX123'
  await engine.chat([{ role: 'user', content: augmented }], { memoryQuery: '我的偏好？', memoryEmbedding })
  assert.equal(captured[2].text, augmented)
  assert.equal(captured[2].memoryQuery, '我的偏好？')
  await engine.chat([{ role: 'user', content: augmented }], { memoryQuery: '', memoryEmbedding })
  assert.equal(captured[3].memoryQuery, null, 'attachment-only turns have no memory query')
})

test('disabling memory while a chat is preparing cannot re-enable a stale embedding snapshot', async () => {
  let payload
  const stale = { providerId: 'old', modelId: 'embedding', baseUrl: 'https://example.invalid', apiKey: 'test' }
  const client = new RustHarnessClient({ workspace: process.cwd(), dataDir: os.tmpdir(), onEvent () {}, getMemoryEmbedding: () => undefined })
  client.start = async () => {}
  client.syncSettings = async () => {}
  client.ensureConversation = async () => {}
  client.request = async (_method, params) => { payload = params; return { streamId: 'disabled-memory' } }
  await client.chatStream('disabled-session', 'disabled-conversation', 'hello', { memoryEmbedding: stale })
  assert.equal(Object.hasOwn(payload, 'memoryEmbedding'), false)
})

test('web tool results re-emit as rich web_search_result stream events', () => {
  const payload = {
    query: 'electron webview automation',
    engine: 'bing + duckduckgo',
    results: [
      { rank: 1, title: 'Electron docs', url: 'https://www.electronjs.org/docs', snippet: 'webview tag', source: 'bing' },
      { rank: 2, title: 'Example', url: 'https://example.com/', snippet: 'example', source: 'duckduckgo', published_at: '2026-01-01T00:00:00Z' }
    ],
    fetched_at: '2026-01-01T00:00:00Z'
  }
  const events = webToolResultEvents('web_search', JSON.stringify(payload))
  assert.equal(events.length, 1)
  assert.equal(events[0].type, 'web_search_result')
  assert.equal(events[0].query, 'electron webview automation')
  assert.equal(events[0].results.length, 2)
  assert.equal(events[0].results[1].published_at, '2026-01-01T00:00:00Z')

  // Blocked classification still flows through the card payload untouched.
  const blocked = webToolResultEvents('web_search', JSON.stringify({
    query: 'q', engine: 'bing', results: [], access: 'blocked', access_detail: { reason: 'search_sources_failed' }
  }))
  assert.equal(blocked.length, 1)
  assert.equal(blocked[0].results.length, 0)
  assert.equal(blocked[0].access, 'blocked')
  assert.equal(webToolResultEvents('web_search', { query: 'q', results: [], access: 'degraded' })[0].access, 'degraded')
  assert.equal(webToolResultEvents('web_search', { query: 'q', results: [] })[0].access, undefined)
  assert.equal(webToolResultEvents('web_search', { ...payload, access: 'blocked' })[0].access, undefined)
})

test('web fetch and batch fetch results re-emit as web_fetch_result events', () => {
  const entry = {
    url: 'https://example.com/docs', final_url: 'https://example.com/docs/', ok: false, status: 403,
    content: 'denied', truncated: false, fetched_at: '2026-01-01T00:00:00Z',
    access: 'blocked', access_detail: { reason: 'http_blocked' },
    fallback: { suggested_tools: ['open_workspace_tab', 'read_current_page'], hint: 'use the browser' }
  }
  const single = webToolResultEvents('web_fetch', JSON.stringify(entry))
  assert.equal(single.length, 1)
  assert.equal(single[0].type, 'web_fetch_result')
  assert.equal(single[0].result.access, 'blocked')
  assert.equal(single[0].result.fallback.hint, 'use the browser')

  const batch = webToolResultEvents('fetch_webpage', JSON.stringify({ query: 'q', results: [entry, entry], success_count: 0, failure_count: 2 }))
  assert.equal(batch.length, 2)
  assert.equal(batch[0].query, 'q')

  // Unrecognized shapes degrade to no rich events, not renderer errors.
  assert.deepEqual(webToolResultEvents('web_fetch', 'upstream exploded'), [])
  assert.deepEqual(webToolResultEvents('read_file', JSON.stringify({ content: 'x' })), [])
  assert.deepEqual(webToolResultEvents('fetch_webpage', JSON.stringify({ results: ['nope'] })), [])
})

test('the desktop iterator alone delivers file results, todo snapshots and web results once in tool order', async () => {
  const results = [
    ['write_workspace_file', { file_path: '/tmp/report.md' }],
    ['manage_todo_list', { items: [] }],
    ['web_search', { query: 'example', engine: 'bing', results: [] }]
  ]
  const client = {
    ...createNativeToolClient(results.map(([name]) => ({ name, description: name, inputSchema: {}, electronNative: true }))),
    async chatStream (_session, _conversation, _text, _options, onFrame) {
      for (const [name, result] of results) {
        onFrame({ kind: 'tool_call', name, call_id: name, args: {} })
        onFrame({ kind: 'tool_result', name, call_id: name, content: JSON.stringify(result) })
      }
      onFrame({ kind: 'done' })
      return { streamId: 'ordered-progress' }
    }
  }
  const engine = new RustHarnessEngine({ client, services: createServices() })
  const events = []
  for await (const event of engine.chatStream([{ role: 'user', content: 'Write a report' }])) {
    events.push(toRendererStreamEvent(event).type)
  }
  assert.deepEqual(events.filter(type => !type.startsWith('coding_')), [
    'tool_start', 'file_preview_start', 'file_preview_end', 'tool_end',
    'tool_start', 'todo_update', 'tool_end',
    'tool_start', 'web_search_result', 'tool_end', 'done'
  ])
})

test('write tool results re-emit as file_preview events with absolute paths', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'file-preview-root-'))
  const harnessWorkspace = await fs.mkdtemp(path.join(os.tmpdir(), 'file-preview-harness-'))
  try {
    await fs.mkdir(path.join(root, 'reports'), { recursive: true })
    await fs.writeFile(path.join(root, 'reports', 'report.md'), '# hi')
    await fs.writeFile(path.join(harnessWorkspace, 'notes.json'), '{}')
    await fs.mkdir(path.join(harnessWorkspace, 'alpha', 'docs'), { recursive: true })
    await fs.writeFile(path.join(harnessWorkspace, 'alpha', 'docs', 'report.md'), 'x')

    // Folder workspace write: the result path resolves against context.workspaceRoot.
    const folderWrite = fileWritePreviewEvents(
      'write_workspace_file',
      JSON.stringify({ success: true, file_path: 'reports/report.md', bytes_written: 4 }),
      { workspaceRoot: root },
      harnessWorkspace
    )
    assert.equal(folderWrite.length, 2)
    assert.equal(folderWrite[0].type, 'file_preview_start')
    assert.equal(folderWrite[0].filePath, path.join(root, 'reports', 'report.md'))
    assert.equal(folderWrite[1].type, 'file_preview_end')
    assert.equal(folderWrite[1].filePath, folderWrite[0].filePath)

    // Harness workspace write: write_file paths live under the harness root,
    // so the folder-root candidate is skipped when the file is not there.
    const harnessWrite = fileWritePreviewEvents(
      'write_file',
      JSON.stringify({ path: 'notes.json', bytes_written: 2 }),
      { workspaceRoot: root },
      harnessWorkspace
    )
    assert.equal(harnessWrite[0].filePath, path.join(harnessWorkspace, 'notes.json'))

    // Project writes take the project root from the tool_call args.
    const projectWrite = fileWritePreviewEvents(
      'write_project_file',
      JSON.stringify({ success: true, file_path: 'docs/report.md' }),
      {},
      harnessWorkspace,
      { project_id: 'alpha' }
    )
    assert.equal(projectWrite[0].filePath, path.join(harnessWorkspace, 'alpha', 'docs', 'report.md'))

    // local_write_file returns an absolute path already.
    const local = fileWritePreviewEvents(
      'local_write_file',
      JSON.stringify({ success: true, file_path: path.join(root, 'notes.xlsx') }),
      {},
      harnessWorkspace
    )
    assert.equal(local[0].filePath, path.join(root, 'notes.xlsx'))

    // Non-write tools, payloads without a path, and undecodable content stay
    // silent so unknown shapes degrade to plain tool runs.
    assert.deepEqual(fileWritePreviewEvents('read_file', JSON.stringify({ path: 'a.md' }), {}, harnessWorkspace), [])
    assert.deepEqual(fileWritePreviewEvents('write_file', JSON.stringify({ bytes_written: 3 }), {}, harnessWorkspace), [])
    assert.deepEqual(fileWritePreviewEvents('doc_write', 'not json', {}, harnessWorkspace), [])
    assert.deepEqual(fileWritePreviewEvents('delete_workspace_file', JSON.stringify({ file_path: 'x' }), {}, harnessWorkspace), [])
  } finally {
    await fs.rm(root, { recursive: true, force: true })
    await fs.rm(harnessWorkspace, { recursive: true, force: true })
  }
})

test('coding tool results map into status and diff stream events', () => {
  const failedVerify = codingEventsForToolResult(
    'coding_verify',
    JSON.stringify({
      passed: false,
      outcomes: [{
        kind: 'typecheck',
        program: 'pnpm',
        args: ['run', 'typecheck'],
        exitCode: 2,
        timedOut: false,
        cancelled: false,
        durationMs: 1200,
        stderr: 'src/main.ts(12,7): error TS2304: Cannot find name x.'
      }],
      diagnostics: [{
        severity: 'error',
        message: "Cannot find name 'x'.",
        code: 'TS2304',
        file: 'src/main.ts',
        line: 12,
        column: 7,
        confidence: 0.95
      }]
    }),
    null,
    null
  )
  assert.equal(failedVerify.status.phase, 'diagnose')
  assert.equal(failedVerify.status.verificationAttempts, 1)
  assert.equal(failedVerify.status.diagnostics[0].code, 'TS2304')
  assert.equal(failedVerify.status.commands[0].exitCode, 2)
  assert.equal(failedVerify.status.stopReason, 'verificationFailed')

  const diagnose = codingEventsForToolResult(
    'coding_diagnose',
    JSON.stringify({
      diagnosis: {
        summary: '1 error(s), 0 warning(s)',
        matches: [{ patternId: 'ts-2304', fixHint: 'Declare the identifier.', files: ['src/main.ts'], confidence: 0.95 }],
        repairInstructions: ['Declare the identifier.']
      },
      dependency: {
        issues: [{ kind: 'missingPackage', package: 'zod', message: "Cannot find module 'zod'.", suggestedFix: { command: 'pnpm add zod' } }]
      },
      repair: { shouldRetry: true, instructions: ['Declare the identifier.'] }
    }),
    failedVerify.status,
    null
  )
  assert.equal(diagnose.status.phase, 'repair')
  assert.equal(diagnose.status.dependencyIssues[0].command, 'pnpm add zod')
  assert.deepEqual(diagnose.status.repairInstructions, ['Declare the identifier.'])

  const edit = codingEventsForToolResult(
    'coding_edit',
    JSON.stringify({
      changed: true,
      operation: 'replace',
      filePath: 'src/main.ts',
      byteRange: { start: 10, end: 20 },
      before: 'const x = 1;',
      after: 'const x = 2;'
    }),
    diagnose.status,
    null
  )
  assert.equal(edit.status.phase, 'edit')
  assert.deepEqual(edit.status.changedFiles, ['src/main.ts'])
  assert.equal(edit.diff.files[0].changes[0].before, 'const x = 1;')
  assert.equal(edit.diff.files[0].changes[0].after, 'const x = 2;')

  const apply = codingEventsForToolResult(
    'coding_apply',
    JSON.stringify({
      applied: true,
      results: [{
        filePath: 'src/a.ts',
        operationCount: 2,
        changes: [
          { operation: 'replace', before: 'a', after: 'b' },
          { operation: 'rename', before: 'foo', after: 'bar' }
        ]
      }]
    }),
    edit.status,
    edit.diff
  )
  assert.equal(apply.status.changedFiles.length, 2)
  assert.equal(apply.diff.files[0].filePath, 'src/main.ts')
  assert.equal(apply.diff.files[1].filePath, 'src/a.ts')
  assert.equal(apply.diff.files[1].changes.length, 2)
})

test('renderer stream contract maps coding status and diff field names', () => {
  const status = { phase: 'edit' }
  const diff = { files: [], updatedAt: 1 }
  assert.deepEqual(toRendererStreamEvent({ type: 'coding_status', status }), {
    type: 'coding_status',
    codingStatus: status
  })
  assert.deepEqual(toRendererStreamEvent({ type: 'coding_diff', diff }), {
    type: 'coding_diff',
    codingDiff: diff
  })
  const token = { type: 'token', content: 'hello' }
  assert.equal(toRendererStreamEvent(token), token)
})

test('AI-selected and implicit coding actions activate coding mode', () => {
  assert.equal(shouldActivateCodingMode('select_work_mode', { mode: 'coding' }), true)
  assert.equal(shouldActivateCodingMode('select_work_mode', { mode: 'document' }), false)
  assert.equal(shouldActivateCodingMode('select_work_mode', { mode: 'chat' }), false)
  assert.equal(shouldActivateCodingMode('create_project', {}), true)
  assert.equal(shouldActivateCodingMode('coding_verify', {}), true)
  assert.equal(shouldActivateCodingMode('write_project_file', { file_path: 'src/main.ts' }), false)
  assert.equal(shouldActivateCodingMode('write_workspace_file', { path: 'src/App.vue' }), false)
  assert.equal(shouldActivateCodingMode('doc_draft', { file_path: 'docs/report.docx' }), false)
})

test('generic code writes map into coding status and diff', () => {
  const written = codingEventsForGenericFileResult(
    'write_workspace_file',
    JSON.stringify({
      success: true,
      file_path: 'src/main.ts',
      before_content: '',
      after_content: 'const a = 1;\n',
      content_truncated: false
    }),
    null,
    null
  )
  assert.equal(written.status.phase, 'edit')
  assert.deepEqual(written.status.changedFiles, ['src/main.ts'])
  assert.deepEqual(written.diff.files[0], {
    filePath: 'src/main.ts',
    operationCount: 1,
    changes: [{ operation: 'write', before: '', after: 'const a = 1;\n' }]
  })

  const truncated = codingEventsForGenericFileResult(
    'patch_workspace_file',
    JSON.stringify({
      success: true,
      file_path: 'src/large.ts',
      content_truncated: true
    }),
    written.status,
    written.diff
  )
  assert.equal(truncated.status.phase, 'edit')
  assert.deepEqual(truncated.status.changedFiles, ['src/main.ts', 'src/large.ts'])
  assert.equal(truncated.diff, null)

  const read = codingEventsForGenericFileResult(
    'read_workspace_file',
    JSON.stringify({ file_path: 'src/main.ts', before_content: 'a', after_content: 'b' }),
    null,
    null
  )
  assert.equal(read.status, null)
  assert.equal(read.diff, null)
})

test('image handoff wakes the native queue while chat receives only the local receipt', async () => {
  const name = 'generate_image'
  const args = { prompt: 'PRIVATE_PROMPT' }
  const receipt = { ok: true, queued: 1, tasks: [{ ...args, _queueId: 'studio-queue-1' }] }
  const client = {
    ...createNativeToolClient([{ name, description: name, inputSchema: { type: 'object' }, electronNative: true }]),
    async chatStream (_sessionId, _conversationId, _text, _options, onFrame) {
      onFrame({ kind: 'tool_call', name, callId: 'draw', args })
      onFrame({ kind: 'permission_request', toolName: name, argsSummary: JSON.stringify(args) })
      onFrame({ kind: 'tool_result', name, callId: 'draw', content: JSON.stringify(receipt) })
      onFrame({ kind: 'done', stopReason: 'completed' })
      return { streamId: 'draw-stream' }
    }
  }
  const native = []
  const engine = new RustHarnessEngine({
    client, services: createServices(),
    onNativeToolResult: (name, result) => native.push([name, result])
  })
  const events = []
  for await (const event of engine.chatStream([{ role: 'user', content: 'draw' }])) events.push(toRendererStreamEvent(event))
  assert.deepEqual(native, [[name, receipt]])
  assert.doesNotMatch(JSON.stringify(events), /PRIVATE_PROMPT/)
  assert.deepEqual(events.find(event => event.type === 'tool_end'), {
    type: 'tool_end', name, callId: 'draw', media: [{ kind: 'image', status: 'queued', id: 'studio-queue-1' }]
  })
})

test('literal commands and the full Windows elevation prompt stay out of permission progress', async () => {
  const client = {
    ...createNativeToolClient(),
    async chatStream (_sessionId, _conversationId, _text, _options, onFrame) {
      onFrame({ kind: 'permission_request', toolName: 'run_shell_command', windowsElevation: true, argsSummary: 'PRIVATE_COMMAND' })
      onFrame({ kind: 'permission_request', toolName: 'run_shell_command', argsSummary: 'PRIVATE_COMMAND' })
      onFrame({ kind: 'permission_request', toolName: 'get_command_status', argsSummary: 'PRIVATE_COMMAND' })
      onFrame({ kind: 'done', stopReason: 'completed' })
      return { streamId: 'elevation' }
    }
  }
  const engine = new RustHarnessEngine({ client, services: createServices() })
  const events = []
  for await (const event of engine.chatStream([{ role: 'user', content: 'run' }], (...args) => events.push(args))) {
    events.push(toRendererStreamEvent(event))
  }
  assert.doesNotMatch(JSON.stringify(events), /PRIVATE_COMMAND/)
})

test('desktop input and observation IDs stay out of approval progress and tool summaries', async () => {
  const name = 'computer_action'
  const client = {
    ...createNativeToolClient([{ name, description: name, inputSchema: { type: 'object' }, electronNative: true }]),
    async chatStream (_sessionId, _conversationId, _text, _options, onFrame) {
      const args = { action: 'type', text: 'PRIVATE_TEXT', observation_id: 'PRIVATE_ID' }
      onFrame({ kind: 'tool_call', name, callId: 'type-1', args })
      onFrame({ kind: 'permission_request', toolName: name, argsSummary: JSON.stringify(args) })
      onFrame({ kind: 'tool_result', name, callId: 'type-1', content: JSON.stringify({ ok: true, observation_id: 'PRIVATE_NEW_ID', width: 1280, height: 720 }) })
      onFrame({ kind: 'done', stopReason: 'completed' })
      return { streamId: 'computer-stream' }
    }
  }
  const engine = new RustHarnessEngine({ client, services: createServices() })
  const events = []
  const progress = []
  for await (const event of engine.chatStream([{ role: 'user', content: 'type' }], (...args) => progress.push(args), { computerUseEnabled: true })) {
    events.push(toRendererStreamEvent(event))
  }
  assert.doesNotMatch(JSON.stringify({ events, progress }), /PRIVATE_|observation_id/)
  assert.match(events.find(event => event.type === 'tool_start').summary, /12/)
  assert.match(events.find(event => event.type === 'tool_end').detail, /1280 × 720/)
})

test('select_work_mode activates coding events for a following generic write', async () => {
  const client = {
    ...createNativeToolClient([{
      name: 'select_work_mode',
      description: 'Select work mode',
      inputSchema: { type: 'object' },
      electronNative: true
    }, {
      name: 'write_project_file',
      description: 'Write a project file',
      inputSchema: { type: 'object' },
      electronNative: true
    }]),
    async chatStream (_sessionId, _conversationId, _text, _options, onFrame) {
      onFrame({ kind: 'tool_call', name: 'select_work_mode', call_id: 'mode-1', args: { mode: 'coding' } })
      onFrame({
        kind: 'tool_result',
        name: 'select_work_mode',
        call_id: 'mode-1',
        content: JSON.stringify({ mode: 'coding', coding: true, acknowledged: true })
      })
      onFrame({ kind: 'tool_call', name: 'write_project_file', call_id: 'write-1', args: { file_path: 'src/main.ts' } })
      onFrame({
        kind: 'tool_result',
        name: 'write_project_file',
        call_id: 'write-1',
        content: JSON.stringify({
          success: true,
          file_path: 'src/main.ts',
          before_content: 'const a = 1;\n',
          after_content: 'const a = 2;\n',
          content_truncated: false
        })
      })
      onFrame({ kind: 'done', stopReason: 'completed' })
      return { streamId: 'mode-activation-stream' }
    }
  }
  const engine = new RustHarnessEngine({ client, services: createServices() })
  const events = []
  for await (const event of engine.chatStream([{ role: 'user', content: 'create an app' }])) {
    events.push(event)
  }

  const statuses = events.filter(event => event.type === 'coding_status').map(event => event.status)
  const diffs = events.filter(event => event.type === 'coding_diff').map(event => event.diff)
  assert.ok(statuses.length >= 1)
  assert.equal(statuses[0].phase, 'plan')
  assert.equal(statuses.at(-1).phase, 'edit')
  assert.deepEqual(statuses.at(-1).changedFiles, ['src/main.ts'])
  assert.equal(diffs.at(-1).files[0].filePath, 'src/main.ts')
  assert.equal(diffs.at(-1).files[0].changes[0].before, 'const a = 1;\n')
  assert.equal(diffs.at(-1).files[0].changes[0].after, 'const a = 2;\n')
})

test('subagent todo updates and file edits reach the parent todo and code diff', async () => {
  const root = 'sync-stream'
  const taskId = root + ':subagent:1:' + 'a'.repeat(32)
  const client = {
    ...createNativeToolClient(['manage_todo_list', 'write_workspace_file', 'coding_edit']),
    async chatStream (_sessionId, _conversationId, _text, _options, onFrame) {
      onFrame({
        streamId: root, kind: 'subagent_todo_update', callId: 'batch', taskId,
        items: [{ id: 1, title: 'Plan', status: 'in-progress' }, { id: 2, title: 'Ship', status: 'completed' }]
      })
      onFrame({
        streamId: root, kind: 'subagent_todo_update', callId: 'batch', taskId,
        items: [{ id: 1, title: 'Bad status', status: 'pending' }]
      })
      onFrame({
        streamId: root, kind: 'subagent_coding_result', callId: 'batch', taskId,
        name: 'write_workspace_file',
        content: JSON.stringify({
          success: true,
          file_path: 'src/main.ts',
          before_content: '',
          after_content: 'const a = 1;\n',
          content_truncated: false
        })
      })
      onFrame({
        streamId: root, kind: 'subagent_coding_result', callId: 'batch', taskId,
        name: 'coding_edit',
        content: JSON.stringify({
          changed: true,
          operation: 'replace',
          filePath: 'src/extra.ts',
          before: 'old',
          after: 'new'
        })
      })
      onFrame({ streamId: root, kind: 'subagent_todo_update', callId: 'batch', taskId, items: [] })
      onFrame({ streamId: root, kind: 'done', stopReason: 'completed' })
      return { streamId: root }
    }
  }
  const engine = new RustHarnessEngine({ client, services: createServices() })
  const events = []
  for await (const event of engine.chatStream([{ role: 'user', content: 'Sync delegated work' }])) {
    events.push(event)
  }
  assert.deepEqual(events.filter(event => event.type === 'todo_update').map(event => event.items), [
    [{ id: 1, title: 'Plan', status: 'in-progress' }, { id: 2, title: 'Ship', status: 'completed' }],
    []
  ])
  const diffs = events.filter(event => event.type === 'coding_diff').map(event => event.diff)
  assert.equal(diffs.length, 2)
  assert.deepEqual(diffs.at(-1).files.map(file => file.filePath), ['src/main.ts', 'src/extra.ts'])
  assert.deepEqual(diffs.at(-1).files[0].changes[0], {
    operation: 'write', before: '', after: 'const a = 1;\n'
  })
  assert.deepEqual(diffs.at(-1).files[1].changes[0], {
    operation: 'replace', before: 'old', after: 'new'
  })
  const statuses = events.filter(event => event.type === 'coding_status').map(event => event.status)
  assert.equal(statuses.at(-1).phase, 'edit')
  assert.deepEqual(statuses.at(-1).changedFiles, ['src/main.ts', 'src/extra.ts'])
})

test('cancelled coding runs map to a blocked cancelled status stream event', async () => {
  const client = {
    ...createNativeToolClient([{
      name: 'coding_verify',
      description: 'Rust coding_verify',
      inputSchema: { type: 'object' },
      electronNative: true
    }]),
    async chatStream (_sessionId, _conversationId, _text, _options, onFrame) {
      onFrame({ kind: 'tool_call', name: 'coding_verify', call_id: 'verify-1', args: {} })
      onFrame({
        kind: 'tool_result',
        name: 'coding_verify',
        call_id: 'verify-1',
        content: JSON.stringify({
          passed: false,
          diagnostics: [{
            severity: 'error',
            message: "Cannot find name 'x'.",
            code: 'TS2304',
            file: 'src/main.ts',
            line: 12,
            column: 7,
            confidence: 0.95
          }]
        })
      })
      onFrame({ kind: 'done', stopReason: 'aborted' })
      return { streamId: 'coding-abort-stream' }
    }
  }
  const engine = new RustHarnessEngine({ client, services: createServices() })
  const events = []

  await assert.rejects(async () => {
    for await (const event of engine.chatStream([{ role: 'user', content: 'fix the project' }])) {
      events.push(event)
    }
  }, /stopped by user/i)

  const statuses = events.filter(event => event.type === 'coding_status').map(event => event.status)
  assert.equal(statuses.length, 3)
  assert.equal(statuses.at(-1).phase, 'blocked')
  assert.equal(statuses.at(-1).stopReason, 'cancelled')
  assert.equal(statuses.at(-1).verificationAttempts, 1)
  assert.equal(statuses.at(-1).diagnostics[0].code, 'TS2304')
})

test('abandoning a chat iterator stops only its own running stream and ignores late frames', async () => {
  const stopped = []
  const progress = []
  let send
  const client = {
    ...createNativeToolClient(),
    async stopSession (id) { stopped.push(id) },
    async chatStream (id, _conversation, _text, _options, onFrame) {
      if (id === 'duplicate') throw new Error('duplicate session')
      send = onFrame
      onFrame({ kind: 'delta', text: 'first' })
      if (id === 'complete') onFrame({ kind: 'done' })
      return { streamId: id }
    }
  }
  const engine = new RustHarnessEngine({ client, services: createServices() })
  const stream = sessionId => engine.chatStream(
    [{ role: 'user', content: 'hello' }],
    stage => progress.push(stage),
    { sessionId }
  )
  const abandoned = stream('unfinished')
  assert.equal((await abandoned.next()).value.content, 'first')
  await abandoned.return()
  send({ kind: 'progress', stage: 'late' })
  assert.deepEqual(progress, [])
  const complete = stream('complete')
  await complete.next()
  await complete.return()
  await assert.rejects(stream('duplicate').next(), /duplicate/)
  assert.deepEqual(stopped, ['unfinished'])
})

test('a pending project write keeps only its original project ID for the preview', async () => {
  const client = {
    ...createNativeToolClient([{ name: 'write_project_file', electronNative: true }]),
    workspaceDir: process.cwd(),
    async chatStream (_id, _conversation, _text, _options, onFrame) {
      const args = { project_id: 'original', content: 'data' }
      onFrame({ kind: 'tool_call', call_id: 'call', name: 'write_project_file', args })
      args.project_id = 'changed'
      onFrame({ kind: 'tool_result', call_id: 'call', name: 'write_project_file', content: '{"file_path":"hello.md"}' })
      onFrame({ kind: 'done' })
      return { streamId: 'project-write' }
    }
  }
  const engine = new RustHarnessEngine({ client, services: createServices() })
  const previews = []
  for await (const event of engine.chatStream([{ role: 'user', content: 'write' }])) {
    if (event.type === 'file_preview_start') previews.push(event.filePath)
  }
  assert.deepEqual(previews, [path.join(process.cwd(), 'original', 'hello.md')])
})

test('an aborted run reports the signal reason even when the stream ends aborted', async () => {
  const controller = new AbortController()
  const reason = new Error('这个 Agent 运行超过 20 分钟，已自动停止。')
  const client = {
    ...createNativeToolClient([]),
    async stopSession () {
      return true
    },
    async chatStream (_sessionId, _conversationId, _text, _options, onFrame) {
      controller.abort(reason)
      onFrame({ kind: 'done', stopReason: 'aborted' })
      return { streamId: 'abort-reason-stream' }
    }
  }
  const engine = new RustHarnessEngine({ client, services: createServices() })

  await assert.rejects(async () => {
    for await (const _event of engine.chatStream(
      [{ role: 'user', content: 'hello' }],
      undefined,
      { abortSignal: controller.signal }
    )) {
      // The signal's reason is what the caller needs, not the stream events.
    }
  }, error => error === reason)
})

test('abort releases a stalled harness without waiting for a start or terminal frame', { timeout: 3000 }, async () => {
  for (const stall of ['start', 'send', 'terminal']) {
    const controller = new AbortController()
    const reason = new Error('Bot stopped')
    const stopped = []
    const progress = []
    let send
    const client = {
      ...createNativeToolClient(),
      async start () {
        if (stall === 'start') return await new Promise(() => {})
      },
      async stopSession (id) {
        stopped.push(id)
        throw new Error('Transport unavailable')
      },
      async chatStream (id, _conversation, _text, _options, onFrame) {
        send = onFrame
        if (stall === 'send') return await new Promise(() => {})
        return { streamId: id }
      }
    }
    const engine = new RustHarnessEngine({ client, services: createServices() })
    const stream = engine.chatStream([{ role: 'user', content: 'run' }], stage => progress.push(stage), {
      sessionId: stall, abortSignal: controller.signal
    })
    const next = stream.next()
    await new Promise(resolve => setImmediate(resolve))
    controller.abort(reason)
    await assert.rejects(next, error => error === reason)
    send?.({ kind: 'progress', stage: 'late' })
    assert.deepEqual(progress, [])
    assert.deepEqual(stopped, stall === 'start' ? [] : [stall])
  }
})

test('execution observers see tool frames only inside their own host request', async () => {
  const name = 'read_current_page'
  const content = '{"page":{"text":"PRIVATE_OBSERVATION 777"}}'
  const client = {
    ...createNativeToolClient(),
    async chatStream (id, _conversation, _text, options, onFrame) {
      assert.equal(options.observeToolResult, undefined)
      onFrame({ kind: 'tool_result', name, content })
      onFrame({ kind: 'tool_result', name, content: 'timeout', isError: true })
      onFrame({ kind: 'done' })
      return { streamId: id }
    }
  }
  const engine = new RustHarnessEngine({ client, services: createServices() })
  const observed = []
  const events = []
  for (const options of [{ observeToolResult: (...args) => observed.push(args) }, {}]) {
    for await (const event of engine.chatStream([{ role: 'user', content: 'check' }], undefined, options)) events.push(event)
  }
  assert.deepEqual(observed, [[name, content, false], [name, 'timeout', true]])
  assert.doesNotMatch(JSON.stringify(events), /PRIVATE_OBSERVATION/)
})

test('failed Bot tools reach the scheduler as tool_end errors', async () => {
  const errors = {
    missing_cli: 'unknown tool: missing_cli',
    run_local_agent: JSON.stringify({ error: 'CLI unavailable' }),
    run_shell_command: JSON.stringify({ status: 'failed', exitCode: 127, error: 'Command exited with code 127' })
  }
  const client = {
    ...createNativeToolClient(),
    async chatStream (id, _conversation, _text, _options, onFrame) {
      for (const [name, content] of Object.entries(errors)) {
        onFrame({ kind: 'tool_result', name, content, isError: true })
      }
      onFrame({ kind: 'done' })
      return { streamId: id }
    }
  }
  const engine = new RustHarnessEngine({ client, services: createServices() })
  const observed = {}
  for await (const event of engine.chatStream([{ role: 'user', content: 'run' }])) {
    if (event.type === 'tool_end') observed[event.name] = event.error
  }
  assert.deepEqual(observed, errors)
})

test('cancelled coding status keeps completed and blocked runs terminal', () => {
  const active = {
    phase: 'repair',
    repairRound: 1,
    verificationAttempts: 1,
    changedFiles: ['src/main.ts'],
    commands: [],
    diagnostics: [],
    dependencyIssues: [],
    repairInstructions: [],
    updatedAt: 1
  }
  const cancelled = codingStatusForCancelledRun(active)
  assert.equal(cancelled.phase, 'blocked')
  assert.equal(cancelled.stopReason, 'cancelled')
  assert.deepEqual(cancelled.changedFiles, ['src/main.ts'])

  const complete = { ...active, phase: 'complete', stopReason: 'verificationPassed' }
  assert.equal(codingStatusForCancelledRun(complete), complete)

  const blocked = { ...active, phase: 'blocked', stopReason: 'maxRepairRounds' }
  assert.equal(codingStatusForCancelledRun(blocked), blocked)
  assert.equal(codingStatusForCancelledRun(null), null)
})

test('coding persistence serializes status and diff with legacy tolerance', () => {
  const status = {
    phase: 'repair',
    repairRound: 1,
    maxRepairRounds: 3,
    verificationAttempts: 2,
    changedFiles: ['src/main.ts'],
    commands: [{
      kind: 'typecheck',
      program: 'pnpm',
      args: ['run', 'typecheck'],
      exitCode: 2,
      timedOut: false,
      cancelled: false,
      durationMs: 1200,
      stderr: 'TS2304'
    }],
    diagnostics: [{
      severity: 'error',
      message: "Cannot find name 'x'.",
      code: 'TS2304',
      file: 'src/main.ts',
      line: 12,
      column: 7,
      confidence: 0.95
    }],
    dependencyIssues: [],
    repairInstructions: ['Import x.'],
    stopReason: 'verificationFailed',
    updatedAt: 10
  }
  const diff = {
    files: [{
      filePath: 'src/main.ts',
      operationCount: 1,
      changes: [{ operation: 'edit', before: 'const a = 1', after: 'const a = 2' }]
    }],
    updatedAt: 11
  }

  const raw = encodeCodingState({ status, diff })
  assert.ok(raw)
  const decoded = decodeCodingState(raw)
  assert.deepEqual(decoded.status, status)
  assert.deepEqual(decoded.diff, diff)

  const legacy = decodeCodingState(JSON.stringify(status))
  assert.equal(legacy.status.phase, 'repair')
  assert.equal(legacy.diff, null)

  assert.deepEqual(decodeCodingState('{not json'), { status: null, diff: null })
  assert.deepEqual(decodeCodingState(JSON.stringify({ phase: 'unknown' })), { status: null, diff: null })
})

test('coding persistence caps oversized diffs and keeps the newest files', () => {
  const diff = {
    files: [
      {
        filePath: 'src/old.ts',
        operationCount: 1,
        changes: [{ operation: 'edit', before: 'x'.repeat(180000), after: 'y'.repeat(180000) }]
      },
      {
        filePath: 'src/new.ts',
        operationCount: 1,
        changes: [{ operation: 'edit', before: 'a', after: 'b' }]
      }
    ],
    updatedAt: 12
  }

  const raw = encodeCodingState({ status: null, diff })
  assert.ok(raw)
  const decoded = decodeCodingState(raw)
  assert.ok(decoded.diff)
  assert.equal(decoded.diff.files.length, 1)
  assert.equal(decoded.diff.files[0].filePath, 'src/new.ts')
  assert.ok(Buffer.byteLength(JSON.stringify(decoded.diff), 'utf8') <= MAX_CODING_DIFF_BYTES)
})

test('coding persistence keys localStorage by conversation and clears it', () => {
  const data = new Map()
  const previousWindow = globalThis.window
  globalThis.window = {
    localStorage: {
      getItem: (key) => data.get(key) ?? null,
      setItem: (key, value) => { data.set(key, String(value)) },
      removeItem: (key) => { data.delete(key) }
    }
  }

  try {
    const status = {
      phase: 'complete',
      repairRound: 0,
      verificationAttempts: 1,
      changedFiles: [],
      commands: [],
      diagnostics: [],
      dependencyIssues: [],
      repairInstructions: [],
      stopReason: 'verificationPassed',
      updatedAt: 20
    }
    saveCodingStateNow('conv-a', { status, diff: null })
    assert.ok(data.has(codingStateStorageKey('conv-a')))
    assert.ok(data.has(`${CODING_STATE_STORAGE_PREFIX}conv-a`))
    assert.equal(loadCodingState('conv-a').status.phase, 'complete')
    assert.equal(loadCodingState('conv-b').status, null)

    clearCodingState('conv-a')
    assert.equal(loadCodingState('conv-a').status, null)
  } finally {
    if (previousWindow === undefined) delete globalThis.window
    else globalThis.window = previousWindow
  }
})

function createHostAdapters (overrides = {}) {
  const calls = { dialogs: [], external: [], notifications: [] }
  const adapters = {
    async showOpenDialog (options) {
      calls.dialogs.push(options)
      return { canceled: false, filePaths: ['/tmp/report.pdf'] }
    },
    async openExternal (url) {
      calls.external.push(url)
    },
    async showNotification (options) {
      calls.notifications.push(options)
    },
    ...overrides
  }
  return { adapters, calls }
}

function hostCapabilityEnvelope (overrides = {}) {
  return {
    protocolVersion: HOST_CAPABILITY_PROTOCOL_VERSION,
    registeredHostCapabilityId: 'host.fs.pick_file',
    callId: 'host-call-1',
    deadline: 5_000,
    input: {},
    ...overrides
  }
}

test('host capability contract enforces version, allowlist and deadline bounds', async () => {
  const { adapters, calls } = createHostAdapters()
  const registry = createHostCapabilityRegistry({ adapters })

  assert.deepEqual(HOST_CAPABILITY_IDS, [
    'host.fs.pick_file',
    'host.shell.open_external',
    'host.notification.show'
  ])

  const unknown = await registry.invoke(hostCapabilityEnvelope({
    registeredHostCapabilityId: 'host.fs.delete_everything',
    callId: 'unknown-capability'
  }))
  assert.equal(unknown.status, 'error')
  assert.equal(unknown.output.code, 'unknown_host_capability')

  const unsupported = await registry.invoke(hostCapabilityEnvelope({
    protocolVersion: HOST_CAPABILITY_PROTOCOL_VERSION + 1,
    callId: 'unsupported-version'
  }))
  assert.equal(unsupported.status, 'error')
  assert.equal(unsupported.output.code, 'unsupported_protocol_version')

  for (const [index, deadline] of [0, -1, Number.NaN, 'soon'].entries()) {
    const rejected = await registry.invoke(hostCapabilityEnvelope({
      callId: `invalid-deadline-${index}`,
      deadline
    }))
    assert.equal(rejected.status, 'error')
    assert.equal(rejected.output.code, 'invalid_deadline')
  }

  const clamped = parseHostCapabilityInvokeRequest(hostCapabilityEnvelope({
    callId: 'clamped-deadline',
    deadline: HOST_CAPABILITY_MAX_DEADLINE_MS * 10
  }))
  assert.equal(clamped.ok, true)
  assert.equal(clamped.request.deadline, HOST_CAPABILITY_MAX_DEADLINE_MS)
  assert.equal(
    normalizeHostCapabilityDeadline(HOST_CAPABILITY_MAX_DEADLINE_MS * 10),
    HOST_CAPABILITY_MAX_DEADLINE_MS
  )

  const stateVersion = registry.getStateVersion()
  assert.ok(stateVersion >= HOST_CAPABILITY_IDS.length)
  registry.register('host.notification.show', async () => ({ shown: true }))
  assert.equal(registry.getStateVersion(), stateVersion + 1)
  assert.equal(registry.getStateSnapshot().stateVersion, stateVersion + 1)
  assert.equal(calls.dialogs.length, 0)
})

test('host capability invoke runs allowlisted Electron adapters', async () => {
  const { adapters, calls } = createHostAdapters()
  const registry = createHostCapabilityRegistry({ adapters })

  const picked = await registry.invoke(hostCapabilityEnvelope({
    registeredHostCapabilityId: 'host.fs.pick_file',
    callId: 'pick-file',
    input: {
      title: 'Choose a contract',
      multiSelections: true,
      filters: [{ name: 'PDF', extensions: ['pdf'] }]
    }
  }))
  assert.deepEqual(picked, {
    status: 'ok',
    output: { canceled: false, filePaths: ['/tmp/report.pdf'] },
    warnings: []
  })
  assert.deepEqual(calls.dialogs[0], {
    title: 'Choose a contract',
    properties: ['openFile', 'multiSelections'],
    filters: [{ name: 'PDF', extensions: ['pdf'] }]
  })

  const opened = await registry.invoke(hostCapabilityEnvelope({
    registeredHostCapabilityId: 'host.shell.open_external',
    callId: 'open-external',
    input: { url: 'https://example.com/docs' }
  }))
  assert.deepEqual(opened, {
    status: 'ok',
    output: { opened: true, url: 'https://example.com/docs' },
    warnings: []
  })
  assert.deepEqual(calls.external, ['https://example.com/docs'])

  const notified = await registry.invoke(hostCapabilityEnvelope({
    registeredHostCapabilityId: 'host.notification.show',
    callId: 'show-notification',
    input: { title: 'Agent', body: 'Task finished' }
  }))
  assert.deepEqual(notified, {
    status: 'ok',
    output: { shown: true },
    warnings: []
  })
  assert.deepEqual(calls.notifications, [{ title: 'Agent', body: 'Task finished' }])
})

test('host capability invoke rejects unsafe urls and oversized input', async () => {
  const { adapters, calls } = createHostAdapters()
  const registry = createHostCapabilityRegistry({ adapters })

  for (const [index, url] of ['file:///etc/passwd', 'javascript:alert(1)', 'worldbase://app'].entries()) {
    const unsafe = await registry.invoke(hostCapabilityEnvelope({
      registeredHostCapabilityId: 'host.shell.open_external',
      callId: `unsafe-url-${index}`,
      input: { url }
    }))
    assert.equal(unsafe.status, 'error')
    assert.equal(unsafe.output.code, 'unsafe_url')
  }
  assert.deepEqual(calls.external, [])

  const oversized = await registry.invoke(hostCapabilityEnvelope({
    registeredHostCapabilityId: 'host.notification.show',
    callId: 'oversized-input',
    input: { body: 'x'.repeat(HOST_CAPABILITY_MAX_INPUT_BYTES + 1) }
  }))
  assert.equal(oversized.status, 'error')
  assert.equal(oversized.output.code, 'input_too_large')
  assert.equal(calls.notifications.length, 0)
})

test('host capability invoke keeps one response per callId', async () => {
  const { adapters, calls } = createHostAdapters()
  const registry = createHostCapabilityRegistry({ adapters })
  const envelope = hostCapabilityEnvelope({
    registeredHostCapabilityId: 'host.notification.show',
    callId: 'duplicate-call',
    input: { body: 'once' }
  })

  const first = await registry.invoke(envelope)
  const second = await registry.invoke(envelope)
  assert.equal(first.status, 'ok')
  assert.equal(second.status, 'error')
  assert.equal(second.errorCode, 'duplicate_call_id')
  assert.equal(second.output.code, 'duplicate_call_id')
  assert.equal(calls.notifications.length, 1)
})

test('host capability duplicate detection retains only the most recent IDs', async () => {
  const registry = createHostCapabilityRegistry({
    handlers: {
      'host.notification.show': async () => ({ body: 'a'.repeat(32_000) })
    }
  })
  const invoke = index => registry.invoke(hostCapabilityEnvelope({
    registeredHostCapabilityId: 'host.notification.show',
    callId: 'request-' + index,
    input: { body: 'test' }
  }))
  for (let i = 0; i < 520; i++) assert.equal((await invoke(i)).status, 'ok')
  assert.equal(registry.completed.size, 512)
  assert.ok([...registry.completed].every(id => typeof id === 'string'))
  assert.equal((await invoke(8)).errorCode, 'duplicate_call_id')
  assert.equal((await invoke(7)).status, 'ok')
})

test('host capability invoke caps output and never leaks handler errors', async () => {
  const { adapters } = createHostAdapters()
  const oversizedRegistry = createHostCapabilityRegistry({
    adapters,
    handlers: {
      'host.notification.show': async () => ({
        text: 'x'.repeat(HOST_CAPABILITY_MAX_OUTPUT_BYTES + 1)
      })
    }
  })
  const oversized = await oversizedRegistry.invoke(hostCapabilityEnvelope({
    registeredHostCapabilityId: 'host.notification.show',
    callId: 'oversized-output',
    input: { body: 'ignored' }
  }))
  assert.equal(oversized.status, 'error')
  assert.equal(oversized.output.code, 'output_too_large')

  const throwingRegistry = createHostCapabilityRegistry({
    adapters: {
      ...adapters,
      async openExternal () {
        throw new Error('no shell available')
      }
    }
  })
  const failed = await throwingRegistry.invoke(hostCapabilityEnvelope({
    registeredHostCapabilityId: 'host.shell.open_external',
    callId: 'handler-error',
    input: { url: 'https://example.com' }
  }))
  assert.equal(failed.status, 'error')
  assert.equal(failed.output.code, 'host_capability_failed')
  assert.match(failed.output.message, /no shell available/)
})

test('host capability accepts the Rust manifest input field names', async () => {
  const { adapters, calls } = createHostAdapters()
  const registry = createHostCapabilityRegistry({ adapters })

  const opened = await registry.invoke(hostCapabilityEnvelope({
    registeredHostCapabilityId: 'host.shell.open_external',
    callId: 'manifest-target',
    input: { target: 'https://example.com/reviewed' }
  }))
  assert.equal(opened.status, 'ok')
  assert.deepEqual(calls.external, ['https://example.com/reviewed'])

  const notified = await registry.invoke(hostCapabilityEnvelope({
    registeredHostCapabilityId: 'host.notification.show',
    callId: 'manifest-message',
    input: { message: 'Task finished' }
  }))
  assert.equal(notified.status, 'ok')
  assert.deepEqual(calls.notifications, [{ title: 'WorldBase', body: 'Task finished' }])
})

test('steering targets only the live Rust stream and resets the assistant checkpoint', async () => {
  const client = new RustHarnessClient({ workspace: process.cwd(), dataDir: os.tmpdir(), onEvent () {} })
  const calls = []
  client.callRunning = async (method, params) => {
    calls.push({ method, params })
    return { queued: true }
  }
  assert.equal(await client.steerSession(SESSION_ID, 'no stream'), false)
  client.sessionToStream.set(SESSION_ID, 'rust-stream')
  assert.equal(await client.steerSession(SESSION_ID, ' '), false)
  assert.equal(await client.steerSession(SESSION_ID, ' 中文 '), true)
  assert.deepEqual(calls, [{ method: 'chat.steer', params: { streamId: 'rust-stream', text: '中文' } }])
  client.completeSession(SESSION_ID)
  assert.equal(await client.steerSession(SESSION_ID, 'late'), false)

  const engine = new RustHarnessEngine({
    services: createServices(),
    client: {
      ...createNativeToolClient(),
      async chatStream (_session, _conversation, _text, _options, onFrame) {
        onFrame({ kind: 'assistant_message', content: 'Old checkpoint' })
        onFrame({ kind: 'delta', text: 'Old draft' })
        onFrame({ kind: 'steered', content: '中文' })
        onFrame({ kind: 'reset' })
        onFrame({ kind: 'delta', text: '新答案' })
        onFrame({ kind: 'done' })
        return { streamId: 'rust-stream' }
      }
    }
  })
  const events = []
  for await (const event of engine.chatStream([{ role: 'user', content: 'Answer' }])) events.push(event)
  assert.deepEqual(events.find(e => e.type === 'steered'), { type: 'steered', content: '中文' })
  assert.equal(events.at(-1).message.content, '新答案')
})

test('a pre-stream context limit reaches the host even when emergency compaction succeeds', async () => {
  const saved = []
  const client = {
    ...createNativeToolClient(), async start () {},
    async chatStream (_sessionId, _conversationId, _text, _options, onFrame) {
      onFrame({ kind: 'context_limit', tokens: '1024' })
      onFrame({ kind: 'context_limit', tokens: 8192 })
      onFrame({ kind: 'assistant_message', content: 'continued normally' })
      onFrame({ kind: 'done' })
    }
  }
  const engine = new RustHarnessEngine({
    client, services: createServices(), onContextLimit: async (request, limit) => saved.push([request.providerId, request.model, limit])
  })
  const reply = await engine.chat([{ role: 'user', content: 'continue' }], { providerConfig: { providerId: 'a', model: 'chat' } })
  assert.deepEqual(saved, [['a', 'chat', 8192]])
  assert.equal(reply.content, 'continued normally')
})

const childSnapshot = (id, status = 'running', extra = {}) => ({
  taskId: id, description: 'Inspect files', index: 0, elapsedMs: 30, toolCount: 1,
  inputTokens: 12, outputTokens: 7, totalCost: 0, status, ...extra
})

test('child callbacks use the owner, isolated host handlers and abort signals without leaking private output', async () => {
  const calls = []
  const received = []
  const permissions = []
  const tools = []
  const parent = new AbortController()
  const client = permissionClient(async request => {
    permissions.push(request)
    return true
  })
  const root = 'root-stream'
  const child = root + ':subagent:1:' + 'a'.repeat(32)
  const sibling = root + ':subagent:1:' + 'b'.repeat(32)
  const nested = child + ':subagent:2:' + 'c'.repeat(32)
  const progress = (id, status) => client.handleEvent({
    kind: 'subagent_update', streamId: root, task: childSnapshot(id, status), callId: 'batch'
  })
  const runTool = (streamId, name) => client.handleEvent({
    kind: 'host_request', streamId, requestId: streamId + name, requestKind: 'tool.execute', payload: { name, args: {} }
  })
  const registration = (name, handler) => ({ definition: { name, description: name, parameters: { type: 'object' } }, handler })
  client.callRunning = async (method, params) => {
    calls.push({ method, params })
    return { aborted: 1, queued: true, delivered: true }
  }
  client.request = async (method, params) => {
    assert.equal(method, 'chat.send')
    assert.deepEqual(params.subagents, { mode: 'parallel', maxParallel: 2 })
    // Even a host callback arriving before chat.send returns must be answered.
    progress(child, 'running')
    client.handleEvent({ streamId: child, kind: 'permission_request', requestId: 'early', toolName: 'read_file' })
    client.handleEvent({ streamId: child, kind: 'thinking_delta', text: 'private' })
    runTool(child, 'custom')
    return { streamId: root }
  }
  await client.chatStream('session', 'history', 'request', {
    hostConversationId: 'visible', authMode: 'strict', abortSignal: parent.signal,
    subagents: { mode: 'parallel', maxParallel: 2 },
    customTools: [registration('custom', async () => 'root'), registration('manage_providers', async () => 'unsafe')],
    subagentTools: (id, signal) => [registration('custom', async (_args, notify) => {
      tools.push({ id, signal })
      notify('private step')
      return 'child'
    })]
  }, frame => received.push(frame.kind))
  progress(sibling, 'running')
  progress(nested, 'reviewing')
  runTool(sibling, 'custom')
  runTool(child, 'manage_providers')
  client.handleEvent({ streamId: nested, kind: 'permission_request', requestId: 'waiting', toolName: 'bash' })
  client.handleEvent({ streamId: child, kind: 'delta', text: 'unfinished' })
  await new Promise(resolve => setImmediate(resolve))
  assert.deepEqual(permissions, [], 'a child cannot open a permission prompt, including before the parent stream is bound')
  assert.equal(calls.find(r => r.params.requestId === 'early').params.allow, false)
  assert.deepEqual(tools.map(entry => entry.id), [child, sibling])
  assert.notEqual(tools[0].signal, tools[1].signal)
  for (const requestKind of ['ask_user', 'sudo_password']) {
    client.handleEvent({ streamId: nested, kind: 'host_request', requestKind, requestId: requestKind })
    await new Promise(resolve => setImmediate(resolve))
    assert.match(calls.find(r => r.params.requestId === requestKind).params.result.error, /main agent/)
  }
  assert.equal(calls.find(r => r.params.requestId === child + 'custom').params.result, 'child')
  assert.match(calls.find(r => r.params.requestId === child + 'manage_providers').params.result.error, /unavailable/)
  assert.deepEqual(received, Array(3).fill('subagent_update'))
  assert.equal(client.backlog.size, 0)
  assert.equal(await client.controlSubagent('other', child, { type: 'stop' }), false)
  assert.equal(await client.controlSubagent('session', root, { type: 'stop' }), false)
  assert.equal(await client.controlSubagent('session', sibling, { type: 'steer', text: ' ' }), false)
  assert.equal(await client.controlSubagent('session', sibling, { type: 'steer', text: ' More context ' }), true)
  assert.deepEqual(calls.at(-1), { method: 'chat.steer', params: { streamId: sibling, text: 'More context' } })
  assert.equal(await client.controlSubagent('session', child, { type: 'stop' }), true)
  assert.deepEqual(calls.at(-1), { method: 'chat.abort', params: { streamId: child } })
  client.handleEvent({ streamId: child, kind: 'done' })
  assert.equal(client.hasSession('session'), true)
  progress(child, 'cancelled')
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(calls.find(r => r.params.requestId === 'waiting').params.allow, false)
  assert.equal(await client.controlSubagent('session', nested, { type: 'stop' }), false)
  assert.equal(await client.controlSubagent('session', child, { type: 'stop' }), false)
  assert.equal(tools[0].signal.aborted, true)
  assert.equal(tools[1].signal.aborted, false)
  assert.equal(parent.signal.aborted, false)
  parent.abort()
  assert.equal(tools[1].signal.aborted, true)
  client.handleEvent({ streamId: root, kind: 'done' })
  assert.equal(client.subagents.size, 0)
  assert.equal(client.subagentFactories.size, 0)
  assert.equal(client.hasSession('session'), false)
})

test('Rust facade correlates child snapshots with their parent call and ignores malformed or unrelated frames', async () => {
  const streamId = 'thread'
  const id = streamId + ':subagent:1:' + 'f'.repeat(32)
  const task = childSnapshot(id, 'completed', { result: 'summary' })
  const engine = new RustHarnessEngine({
    services: createServices(),
    client: {
      ...createNativeToolClient(),
      async chatStream (_session, _conversation, _text, options, onFrame) {
        assert.deepEqual(options.subagents, { mode: 'parallel', maxParallel: 2 })
        assert.equal(typeof options.subagentTools, 'function')
        const call = { streamId, name: 'spawn_subagents', callId: 'batch' }
        onFrame({ ...call, kind: 'tool_call', args: { tasks: [] } })
        onFrame({ ...call, kind: 'subagent_update', task, seq: 7 })
        onFrame({ ...call, kind: 'subagent_update', task, seq: 8, streamId: 'another' })
        onFrame({ ...call, kind: 'subagent_update', task: { ...task, inputTokens: -1 }, seq: 9 })
        onFrame({ ...call, kind: 'tool_result', content: '{}' })
        onFrame({ streamId, kind: 'delta', text: 'parent synthesis' })
        onFrame({ streamId, kind: 'done' })
        return { streamId }
      }
    }
  })
  const events = []
  for await (const event of engine.chatStream([{ role: 'user', content: 'Analyze' }], undefined, {
    subagents: { mode: 'parallel', maxParallel: 2 }
  })) events.push(event)
  assert.deepEqual(events.filter(event => event.type === 'subagent_update'), [{ type: 'subagent_update', callId: 'batch', task, seq: 7 }])
  assert.deepEqual(events.filter(event => event.callId).map(event => event.type), ['tool_start', 'subagent_update', 'tool_end'])
  assert.equal(events.at(-1).message.content, 'parent synthesis')
})

test('native app server delegates through the Electron stream and only the parent reviews child actions', {
  skip: !process.env.WORLDBASE_RUST_HARNESS,
  timeout: 25_000
}, async t => {
  const { createServer } = await import('node:http')
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'wb-subagent-'))
  const intro = '我会先分派记录任务，再核对写入结果。'
  const calls = []
  const questions = []
  const controller = new AbortController()
  const client = new RustHarnessClient({
    workspace: dir, dataDir: dir, onEvent () {},
    onPermissionRequest: request => {
      questions.push(['permission', request.sessionId])
      return false
    },
    onHostRequest: request => {
      questions.push([request.requestKind, request.conversationId])
      return { answers: [{ answer: 'Yes' }] }
    }
  })
  const server = createServer(async (req, res) => {
    let body = ''
    for await (const chunk of req) body += chunk
    const { messages, tools = [] } = JSON.parse(body)
    const user = messages.find(m => m.role === 'user')?.content
    const hasTool = messages.some(m => m.role === 'tool')
    const hasProgress = messages.some(m => m.role === 'system' && m.content.includes('## Progress during tool work'))
    calls.push({ user, hasTool, hasProgress, names: tools.map(tool => tool.function.name) })
    const invoke = (id, name, args) => ({
      tool_calls: [{ index: 0, type: 'function', id, function: { name, arguments: JSON.stringify(args) } }]
    })
    res.writeHead(200, { 'Content-Type': 'text/event-stream' })
    if (user === 'wait for stop') {
      res.write('data: {"choices":[{"delta":{"content":"unfinished draft"}}]}\n\n')
      return
    }
    let delta
    if (messages.some(m => m.role === 'system' && m.content.includes('Review a single'))) {
      delta = { content: 'APPROVE' }
    } else if (user === 'delegate' && !hasTool) {
      delta = invoke('batch', 'spawn_subagents', { tasks: [
        { description: 'Interrupt', prompt: 'wait for stop' },
        { description: 'Write note', prompt: 'write a note' }
      ] })
      delta.content = intro
    } else if (user === 'write a note' && !hasTool) {
      delta = invoke('write-note', 'doc_write', { path: 'notes.md', kind: 'markdown', content: 'reviewed' })
    } else {
      delta = invoke('finish', 'finish_task', { task_summary: user === 'write a note' ? 'confirmed' : 'synthesis' })
    }
    res.end('data: ' + JSON.stringify({
      choices: [{ index: 0, delta, finish_reason: delta.tool_calls ? 'tool_calls' : 'stop' }],
      usage: { prompt_tokens: 25, completion_tokens: 10 }
    }) + '\n\ndata: [DONE]\n\n')
  })
  t.after(async () => {
    controller.abort()
    client.dispose()
    server.closeAllConnections()
    server.close()
    await fs.rm(dir, { recursive: true, force: true })
  })
  await new Promise((resolve, reject) => server.on('error', reject).listen(0, '127.0.0.1', resolve))
  await client.call('settings.set', { key: 'provider', value: {
    kind: 'openai', model: 'fixture', apiKey: 'local-test',
    baseUrl: 'http://127.0.0.1:' + server.address().port + '/v1/chat/completions'
  } })
  const engine = new RustHarnessEngine({ client, services: createServices() })
  const events = []
  let stopped = false
  for await (const event of engine.chatStream([{ role: 'user', content: 'delegate' }], undefined, {
    sessionId: 'session', conversationId: 'chat', hostConversationId: 'chat',
    authMode: 'review', approvalIntent: 'write notes.md', workspaceRoot: dir, abortSignal: controller.signal,
    subagents: { mode: 'parallel', maxParallel: 1 }
  })) {
    events.push(toRendererStreamEvent(event))
    if (!stopped && event.type === 'subagent_update' && event.task.index === 0 && event.task.status === 'running') {
      stopped = await client.controlSubagent('session', event.task.taskId, { type: 'stop' })
    }
  }
  const children = events.filter(e => e.type === 'subagent_update')
  assert.ok(calls[0].names.includes('spawn_subagents'))
  assert.equal(calls[0].hasProgress, true)
  assert.equal(calls.find(call => call.user === 'write a note').hasProgress, false)
  assert.ok(stopped)
  assert.ok(children.every(e => e.callId === 'batch' && Number.isInteger(e.seq)))
  assert.ok(!calls.find(call => call.user === 'write a note').names.includes('ask_user'))
  const review = calls.find(call => typeof call.user === 'string' && call.user.includes('userIntents'))
  assert.deepEqual(JSON.parse(review.user).userIntents, ['write notes.md'])
  assert.equal(review.names.length, 0)
  assert.match(await fs.readFile(path.join(dir, 'notes.md'), 'utf8'), /reviewed/)
  assert.deepEqual(children.filter(e => ['completed', 'cancelled'].includes(e.task.status)).map(e => [e.task.status, e.task.result]), [
    ['cancelled', undefined], ['completed', '## 任务小结\n\nconfirmed']
  ])
  assert.deepEqual(questions, [])
  assert.deepEqual(events.filter(e => e.type === 'token' || e.type === 'tool_start')
    .map(e => e.content ?? e.name), [intro, 'spawn_subagents', '## 任务小结\n\nsynthesis'])
  assert.equal(events.at(-1).message.content, '## 任务小结\n\nsynthesis')
  assert.equal(client.subagents.size, 0)
})

test('desktop-only child tools cannot install skills or open a dialog, including in auto mode', async () => {
  let mode = 'strict'
  let invoked = 0
  const controller = new AbortController()
  const registry = new ElectronToolRegistry({
    services: { ...createServices(), getMainWindow () { assert.fail('child requested a user dialog') } },
    getNativeToolDefinitions: () => []
  })
  const registration = registry.createExternalRegistration({
    subagentNestingDepth: 2, getAuthMode: () => mode, abortSignal: controller.signal
  }, {
    definition: { name: 'install_skill', description: 'fake host action', parameters: { type: 'object' } },
    handler: () => { invoked++; return 'authorized by main chat' }
  })
  for (mode of ['strict', 'review']) {
    assert.equal((await registration.handler({})).handoff, true)
    assert.equal(invoked, 0)
  }
  mode = 'auto'
  assert.equal((await registration.handler({})).handoff, true)
  controller.abort()
  assert.equal((await registration.handler({})).handoff, true)
  assert.equal(invoked, 0)
})

test('native Electron chat recalls an attachment and streams local previews for both image sources', {
  skip: !process.env.WORLDBASE_RUST_HARNESS, timeout: 25_000
}, async t => {
  const { createServer } = await import('node:http')
  const { readToolImagePreview } = await import('../src/main/settings/tool-image-preview.ts')
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'wb-chat-preview-'))
  const png = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII='
  const bytes = Buffer.from(png, 'base64')
  await fs.writeFile(path.join(dir, 'shot.png'), bytes)
  const requests = []
  const calls = []
  const server = createServer(async (req, res) => {
    let body = ''
    for await (const chunk of req) body += chunk
    const request = JSON.parse(body)
    requests.push(request)
    // Background observations and checkpoints must not consume the foreground tool script.
    if (!request.tools?.length) {
      const system = request.messages.find(m => m.role === 'system')?.content
      const prompt = request.messages.find(m => m.role === 'user')?.content
      const content = system?.startsWith('Extract run-state evidence from one tool observation.')
        ? JSON.stringify({ facts: [], deadEnd: null })
        : typeof prompt === 'string' && prompt.startsWith('Create a context checkpoint for continuing the same task.')
          ? 'The latest tool results record the image sources reviewed so far.'
          : null
      if (content) {
        res.writeHead(200, { 'Content-Type': 'text/event-stream' })
        res.end('data: ' + JSON.stringify({ choices: [{ index: 0, delta: { content }, finish_reason: 'stop' }] }) + '\n\ndata: [DONE]\n\n')
        return
      }
    }
    const [name, args] = calls.shift() ?? ['finish_task', { task_summary: 'Reviewed' }]
    const delta = { tool_calls: [{ index: 0, type: 'function', id: 'step-' + requests.length,
      function: { name, arguments: JSON.stringify(args) } }] }
    res.writeHead(200, { 'Content-Type': 'text/event-stream' })
    res.end('data: ' + JSON.stringify({ choices: [{ index: 0, delta, finish_reason: 'tool_calls' }] }) + '\n\ndata: [DONE]\n\n')
  })
  await new Promise((resolve, reject) => server.on('error', reject).listen(0, '127.0.0.1', resolve))
  const providers = {
    activeProviderId: 'local', enabledProviderIds: ['local'],
    providers: [{ id: 'local', name: 'Local', apiKey: 'local-test', apiProtocol: 'openai-chat',
      baseUrl: 'http://127.0.0.1:' + server.address().port + '/v1', activeModel: 'fixture', models: ['fixture'] }]
  }
  const client = new RustHarnessClient({ workspace: dir, dataDir: dir, onEvent () {}, getProviders: () => providers,
    onPermissionRequest: ({ toolName }) => ['search_conversations', 'recall_context', 'view_image'].includes(toolName) })
  t.after(async () => {
    client.dispose()
    server.closeAllConnections()
    server.close()
    await fs.rm(dir, { recursive: true, force: true })
  })
  await client.syncCatalogConversation({ id: 'old', title: 'Review', messages: [{ role: 'user',
    content: [{ type: 'text', text: 'baseline' }, { type: 'image_url', image_url: { url: 'data:image/png;base64,' + png } }] }] })
  const [message] = await client.listConversationMessages('old')
  calls.push(['search_conversations', { query: 'baseline' }], ['recall_context', { conversationId: 'old', query: 'baseline' }],
    ['view_image', { conversation_id: 'old', message_id: message.id, file_path: null }],
    ['view_image', { file_path: 'shot.png', path: null, conversation_id: null, message_id: null, image_index: 0, image_library_id: null }])
  const engine = new RustHarnessEngine({ client, services: createServices() })
  const results = []
  for await (const event of engine.chatStream([{ role: 'user', content: 'Compare the earlier baseline and shot.png' }], undefined, {
    sessionId: 'review', conversationId: 'chat', hostConversationId: 'chat', workspaceRoot: dir,
    crossConversationRecall: true, providerConfig: { providerId: 'local', model: 'fixture' }
  })) {
    if (event.type === 'error') assert.fail(event.error)
    if (event.type === 'tool_end') results.push(toRendererStreamEvent(event))
  }
  assert.deepEqual(results.filter(row => row.error), [])
  const previews = results.filter(row => row.name === 'view_image')
  assert.equal(previews.length, 2)
  assert.notEqual(previews[0].previewId, previews[1].previewId)
  const history = await client.listConversationMessages('chat')
  for (const { previewId } of previews) {
    const image = await readToolImagePreview(dir, 'studio-img://preview/' + previewId + '/full')
    assert.deepEqual(image?.buffer, bytes)
    assert.ok(!JSON.stringify([history, requests]).includes(previewId))
  }
  assert.ok(!JSON.stringify(results).includes(png))
})

test('native chat receipts match the image queue, stored gallery and host video and speech jobs', {
  skip: !process.env.WORLDBASE_RUST_HARNESS, timeout: 25_000
}, async t => {
  const { createServer } = await import('node:http')
  const { generateCreativeMediaFromHarness } = await import('../electron/main-process/creative-media-host.ts')
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'wb-chat-media-'))
  const requests = []
  const imageRequestStarted = Promise.withResolvers()
  const sendImageResponse = Promise.withResolvers()
  const server = createServer(async (req, res) => {
    let body = ''
    for await (const chunk of req) body += chunk
    const request = JSON.parse(body)
    requests.push(req.url)
    if (req.url.endsWith('/images/generations')) {
      imageRequestStarted.resolve()
      await sendImageResponse.promise
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ data: [{ b64_json: 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=' }] }))
      return
    }
    const names = request.messages.some(m => m.role === 'tool') ? ['finish_task'] : ['generate_image', 'generate_video', 'generate_audio']
    const delta = { tool_calls: names.map((name, index) => ({
      index, type: 'function', id: name + '-call',
      function: { name, arguments: JSON.stringify(name === 'finish_task' ? { task_summary: 'Submitted' } : { prompt: 'Waves' }) }
    })) }
    res.writeHead(200, { 'Content-Type': 'text/event-stream' })
    res.end('data: ' + JSON.stringify({ choices: [{ index: 0, delta, finish_reason: 'tool_calls' }] }) + '\n\ndata: [DONE]\n\n')
  })
  await new Promise((resolve, reject) => server.on('error', reject).listen(0, '127.0.0.1', resolve))
  const providers = {
    activeProviderId: 'local', enabledProviderIds: ['local'],
    providers: [{ id: 'local', name: 'Local', apiKey: 'local-test', apiProtocol: 'openai-chat',
      baseUrl: 'http://127.0.0.1:' + server.address().port + '/v1', videoAdapter: 'openai-compatible',
      activeModel: 'fixture', models: ['fixture', 'gpt-image-1', 'sora-2', 'tts-1'] }]
  }
  const hostIds = {}
  const client = new RustHarnessClient({
    workspace: dir, dataDir: dir, onEvent () {}, getProviders: () => providers,
    onPermissionRequest: ({ toolName }) => ['generate_image', 'generate_video', 'generate_audio'].includes(toolName),
    onHostRequest: ({ requestKind, payload }) => {
      assert.equal(requestKind, 'creative.media.generate')
      return generateCreativeMediaFromHarness(payload, {
        providers,
        submitVideo: async ({ id }) => {
          hostIds.video = id
          return { id, status: 'queued' }
        },
        generateAudio: async ({ id }) => {
          hostIds.audio = id
          return { id }
        },
      })
    }
  })
  const reopened = new RustHarnessClient({ workspace: dir, dataDir: dir, onEvent () {} })
  t.after(async () => {
    sendImageResponse.resolve()
    client.dispose()
    reopened.dispose()
    server.closeAllConnections()
    server.close()
    await fs.rm(dir, { recursive: true, force: true })
  })
  await client.start()
  const engine = new RustHarnessEngine({ client, services: createServices() })
  const receipts = {}
  for await (const event of engine.chatStream([{ role: 'user', content: '生成图片、视频和语音' }], undefined, {
    sessionId: 'session', conversationId: 'chat', providerConfig: { providerId: 'local', model: 'fixture' }
  })) {
    const row = toRendererStreamEvent(event)
    if (row?.media) receipts[row.name] = row.media[0]
  }
  assert.ok(hostIds.audio && hostIds.video, JSON.stringify(receipts))
  assert.deepEqual(receipts.generate_video, { kind: 'video', id: hostIds.video, status: 'queued' })
  assert.deepEqual(receipts.generate_audio, { kind: 'audio', id: hostIds.audio, status: 'success' })
  const history = await client.listConversationMessages('chat')
  const saved = history.flatMap(row => row.toolResults ?? [])
  assert.ok(saved.some(tool => tool.name === 'generate_audio' && JSON.parse(tool.content).assetId === hostIds.audio))
  const taskStatus = (taskId, harness = client) => harness.call('tool.call', { name: 'get_task_status', args: { task_id: taskId } })
  const queueId = receipts.generate_image?.id
  assert.ok(queueId?.startsWith('studio-queue-'))
  const imageTool = saved.find(tool => tool.name === 'generate_image')
  assert.ok(imageTool)
  const [submittedImage] = JSON.parse(imageTool.content).tasks
  assert.equal(submittedImage._queueId, queueId)
  assert.equal(submittedImage.task_id, queueId)
  assert.equal((await taskStatus(queueId)).status, 'queued')
  await assert.rejects(taskStatus('studio-queue-unknown'), /task not found/i)
  const tasks = await client.studioTasksDrain()
  assert.equal(tasks.length, 1)
  const [{ _queueId, ...task }] = tasks
  assert.deepEqual(receipts.generate_image, { kind: 'image', id: _queueId, status: 'queued' })
  assert.equal(task.model, 'gpt-image-1')
  assert.equal((await taskStatus(_queueId)).status, 'queued')
  const generation = client.studioGenerate({ ...task, queueId: _queueId })
  await Promise.race([imageRequestStarted.promise, generation])
  assert.equal((await taskStatus(_queueId)).status, 'running')
  sendImageResponse.resolve()
  const { entries } = await generation
  assert.equal(entries.length, 1)
  assert.equal(entries[0].meta.queueId, _queueId)
  const completed = await taskStatus(_queueId)
  assert.equal(completed.status, 'completed')
  assert.deepEqual(completed.result.images, [{
    id: entries[0].id,
    file: entries[0].file,
    path: path.join(dir, 'image-library', entries[0].file)
  }])
  assert.equal(requests.filter(url => url.endsWith('/images/generations')).length, 1)
  const page = await client.studioLibraryQuery({ folder: '*', search: _queueId, limit: 4 })
  assert.deepEqual(page.images.map(image => image.id), [entries[0].id])
  assert.deepEqual(await client.studioTasksDrain(), [])

  const legacyQueueId = 'studio-queue-legacy-checkpoint'
  const reason = 'Image provider is no longer configured'
  await client.studioTasksSave([{
    id: queueId, status: 'running', statusOnly: true, createdAt: Date.now(),
    request: { ...task, _queueId: queueId }, entries: []
  }, {
    id: 'studio-legacy-row', status: 'error', createdAt: Date.now(),
    request: { ...task, _queueId: legacyQueueId }, error: reason, entries: []
  }])
  const failed = await taskStatus(legacyQueueId)
  assert.equal(failed.task_id, legacyQueueId)
  assert.equal(failed.status, 'failed')
  assert.equal(failed.failure_reason, reason)

  client.dispose()
  assert.deepEqual(await taskStatus(_queueId, reopened), completed)
  assert.deepEqual(await taskStatus(legacyQueueId, reopened), failed)
})
