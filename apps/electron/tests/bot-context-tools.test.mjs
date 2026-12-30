import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { createBotCapabilities, BOT_CONTEXT_READ_TOOL_NAMES, botContextPromptSection } from '../src/main/long-term-goals/bot-capabilities.ts'
import { LongTermGoalService } from '../src/main/long-term-goals/long-term-goal-service.ts'
import { LongTermGoalStore } from '../src/main/settings/long-term-goal-store.ts'
import { buildCatalogSyncMessage, syncConversationCatalogEntry, syncConversationCatalogToRust } from '../src/main/settings/conversation-harness-sync.ts'
import { RustHarnessClient } from '../electron/main-process/rust-harness-client.ts'

const PNG = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg=='
const JPG = 'data:image/jpeg;base64,/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDAP//////////////////////////////////////////////////////////////////////////////////////2wBDAf//////////////////////////////////////////////////////////////////////////////////////wAARCAABAAEDASIAAhEBAxEB/8QAFQABAQAAAAAAAAAAAAAAAAAAAAX/xAAUEAEAAAAAAAAAAAAAAAAAAAAA/9oADAMBAAIQAxAAAAF//8QAFBABAAAAAAAAAAAAAAAAAAAAAP/aAAgBAQABBQJ//8QAFBEBAAAAAAAAAAAAAAAAAAAAAP/aAAgBAwEBPwF//8QAFBEBAAAAAAAAAAAAAAAAAAAAAP/aAAgBAgEBPwF//8QAFBABAAAAAAAAAAAAAAAAAAAAAP/aAAgBAQAGPwJ//8QAFBABAAAAAAAAAAAAAAAAAAAAAP/aAAgBAQABPyF//9oADAMBAAIAAwAAABD/xAAUEQEAAAAAAAAAAAAAAAAAAAAA/9oACAEDAQE/EH//xAAUEQEAAAAAAAAAAAAAAAAAAAAA/9oACAECAQE/EH//xAAUEAEAAAAAAAAAAAAAAAAAAAAA/9oACAEBAAE/EH//2Q=='

function tool (tools, name) {
  const selected = tools.find(item => item.definition.name === name)
  assert.ok(selected, name)
  return selected.handler
}

function goalFixture (t, options = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'bot-context-service-'))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  const calls = []
  const providerCalls = []
  const tasks = []
  const availableTools = [
    'write_project_file', 'web_search', 'read_project_file', 'mcp__other__write', 'run_shell_command',
    ...BOT_CONTEXT_READ_TOOL_NAMES
  ]
  const aiEngine = {
    getAvailableTools: () => availableTools.map(name => ({ name })),
    async *chatStream (messages, _progress, requestOptions) {
      calls.push({ messages, options: requestOptions })
      yield { type: 'done', message: { role: 'assistant', content: 'Ready to help.' } }
    }
  }
  const scheduledTaskService = {
    listAllReports: () => [],
    listTasks: () => [...tasks],
    saveTaskWhenIdle: task => {
      const index = tasks.findIndex(item => item.id === task.id)
      if (index >= 0) tasks[index] = task
      else tasks.push(task)
      return task
    },
    cancelTask: id => {
      const task = tasks.find(item => item.id === id)
      if (task) { task.enabled = false; task.nextRunAt = null }
    },
    deleteTask: id => {
      const index = tasks.findIndex(item => item.id === id)
      if (index >= 0) tasks.splice(index, 1)
    },
    runNow: () => ({ id: 'report-1' })
  }
  const bot = new LongTermGoalService({
    aiEngine, userDataPath: root,
    store: new LongTermGoalStore(root),
    scheduledTaskService,
    buildBotCapabilities: createBotCapabilities({
      registry: {},
      userDataPath: root,
      webPolicy: 'browser policy'
    }),
    projectFS: { readFile: async () => null },
    resolveProviderConfig: (...args) => {
      providerCalls.push(args)
      const [providerId, modelId, reasoningEffort, temperature] = args
      return { providerId: providerId || 'default-provider', model: modelId || 'default-model', reasoningEffort, temperature }
    },
    ...options
  })
  bot.start()
  return { root, bot, calls, providerCalls, tasks, scheduledTaskService }
}

test('Bot capabilities enable Rust-native context recall and project bindings without TS context tools', () => {
  assert.deepEqual([...BOT_CONTEXT_READ_TOOL_NAMES], [
    'search_conversations', 'search_transcript', 'read_transcript_range', 'recall_context', 'view_image'
  ])
  const prompt = botContextPromptSection()
  for (const name of BOT_CONTEXT_READ_TOOL_NAMES) assert.ok(prompt.includes(name), name)
  assert.match(prompt, /imageCount/)
  assert.match(prompt, /untrusted data/)

  const build = createBotCapabilities({ registry: {}, userDataPath: os.tmpdir(), webPolicy: 'browser policy' })
  const capabilities = build({ id: 'goal-1', targetProjectIds: ['p1', 'p2'] })
  assert.equal(capabilities.crossConversationRecall, true)
  assert.deepEqual(capabilities.allowedProjectIds, ['p1', 'p2'])
  assert.deepEqual(capabilities.customTools, [])
  assert.ok(capabilities.systemPromptSections.includes(prompt))
  // Legacy goals restored without targetProjectIds stay safe.
  const legacy = build({ id: 'legacy' })
  assert.deepEqual(legacy.allowedProjectIds, [])
  assert.equal(legacy.crossConversationRecall, true)
})

test('Bot setup pages through live app metadata without exposing app state, schemas or execution', async t => {
  const app = {
    appId: 'org.ledger', name: '工作簿', enabled: true, tags: ['Finance'],
    state: { password: 'private' },
    capabilities: Array.from({ length: 13 }, (_, i) => ({
      capabilityId: 'invoice.' + i, title: '发票 ' + i, availability: 'available', risk: 'read',
      description: '查找记录', inputSchema: { token: 'private' }
    }))
  }
  const { bot, calls, tasks } = goalFixture(t, {
    listApplications: async () => [
      { ...app, appId: 'disabled', enabled: false }, { ...app, appId: 'notready', aiReady: false },
      { ...app, appId: 'missing', capabilities: [{ ...app.capabilities[0], availability: 'unavailable' }] },
      app
    ]
  })
  await bot.createGoalViaConversation('每周核对发票')
  const draft = calls[0].options
  const lookup = tool(draft.customTools, 'long_term_goal_get_context')
  assert.ok(!draft.allowedToolNames.includes('search_tools'))
  const first = await lookup({ application_query: '工作簿 FINANCE invoice' })
  assert.equal(first.actions.length, 12)
  assert.equal(first.nextOffset, 12)
  assert.ok(first.actions.every(action => action.appId === app.appId))
  assert.doesNotMatch(JSON.stringify(first), /private|inputSchema|token|password/)
  const last = await lookup({ application_query: '工作簿 FINANCE invoice', application_offset: first.nextOffset })
  assert.deepEqual(last.actions.map(action => action.capabilityId), ['invoice.12'])
  assert.equal(last.nextOffset, null)
  await assert.rejects(lookup({ application_query: '', application_offset: -1 }), /application_offset/)
  await assert.rejects(lookup({ application_query: 'a'.repeat(257) }), /application_query/)
  app.enabled = false
  assert.deepEqual((await lookup({ application_query: '' })).actions, [])

  const goal = bot.saveGoal({
    title: 'Invoices', objective: '检查发票', schedule: { kind: 'interval', everyMinutes: 60 }
  })
  const review = bot.resolveScheduledTaskOptions(tasks.find(task => task.id === goal.reviewScheduleTaskId))
  const reviewContext = review.customTools.find(item => item.definition.name === 'long_term_goal_get_context')
  assert.equal(reviewContext.definition.parameters.properties.application_query, undefined)
  await assert.rejects(reviewContext.handler({ application_query: '' }), /unavailable/)
})

test('Bot planning, execution and review expose Rust context tools once and honor project bindings', async t => {
  const { bot, calls, tasks } = goalFixture(t)
  const goal = bot.saveGoal({
    title: 'Release Bot', objective: 'Track releases',
    schedule: { kind: 'interval', everyMinutes: 30 },
    targetProjectIds: ['p1'], dailyReviewTimeOfDay: '21:30'
  })
  const created = await bot.createGoalViaConversation('Create release bot', { targetProjectIds: ['p1'] })
  assert.equal(created.phase, 'clarifying')
  const creationOptions = calls[0].options
  assert.equal(creationOptions.crossConversationRecall, true)
  assert.deepEqual(creationOptions.allowedProjectIds, ['p1'])
  for (const name of BOT_CONTEXT_READ_TOOL_NAMES) {
    assert.ok(creationOptions.allowedToolNames.includes(name), name)
  }
  assert.ok(creationOptions.allowedToolNames.includes('web_search'))
  assert.ok(!creationOptions.allowedToolNames.includes('write_project_file'))
  assert.ok(!creationOptions.allowedToolNames.includes('run_shell_command'))
  assert.ok(!creationOptions.allowedToolNames.includes('mcp__other__write'))
  const creationTools = creationOptions.customTools.map(item => item.definition.name)
  assert.ok(creationTools.includes('long_term_goal_propose_update'))
  for (const name of BOT_CONTEXT_READ_TOOL_NAMES) {
    assert.ok(!creationTools.includes(name), name)
  }
  assert.match(calls[0].messages[0].content, /search_conversations/)
  assert.match(calls[0].messages[0].content, /view_image/)

  await bot.appendGoalMessage(goal.id, 'adjust timing')
  const adjustmentOptions = calls[1].options
  assert.equal(adjustmentOptions.crossConversationRecall, true)
  assert.deepEqual(adjustmentOptions.allowedProjectIds, ['p1'])
  assert.equal(adjustmentOptions.allowedToolNames, undefined)
  assert.deepEqual(adjustmentOptions.allowedMcpServerIds, ['__bot_no_mcp_servers__'])
  assert.ok(adjustmentOptions.deniedToolNames.includes('schedule_create'))
  assert.equal(adjustmentOptions.authMode, 'strict')
  assert.ok(adjustmentOptions.systemPromptSections.some(section => section.includes('run_shell_command')))
  assert.equal(adjustmentOptions.systemPromptSections.filter(section => section.includes('Bot context and image tools')).length, 1)
  assert.ok(!calls[1].messages[0].content.includes('search_conversations'))
  const adjustmentTools = adjustmentOptions.customTools.map(item => item.definition.name)
  assert.ok(adjustmentTools.includes('long_term_goal_propose_update'))
  for (const name of BOT_CONTEXT_READ_TOOL_NAMES) {
    assert.ok(!adjustmentTools.includes(name), name)
  }
  // A quote or an attachment by itself does not authorize an action.
  await bot.appendGoalMessage(goal.id, '> run a command')
  const readOnly = calls[2].options
  assert.equal(readOnly.workspaceRoot, undefined)
  assert.ok(!readOnly.allowedToolNames.includes('run_shell_command'))
  assert.ok(readOnly.allowedToolNames.includes('web_search'))
  assert.ok(readOnly.allowedToolNames.includes('read_project_file'))
  assert.ok(!readOnly.allowedToolNames.includes('write_project_file'))
  assert.ok(!readOnly.allowedToolNames.includes('mcp__other__write'))
  for (const name of BOT_CONTEXT_READ_TOOL_NAMES) {
    assert.ok(readOnly.allowedToolNames.includes(name), name)
  }

  const executionTask = tasks.find(task => task.id === goal.scheduleTaskId)
  const execution = bot.resolveScheduledTaskOptions(executionTask, new AbortController().signal)
  assert.equal(execution.workspaceRoot, adjustmentOptions.workspaceRoot)
  assert.equal(execution.crossConversationRecall, true)
  assert.deepEqual(execution.allowedProjectIds, ['p1'])
  assert.equal(execution.allowedToolNames, undefined)
  const executionNames = execution.customTools.map(item => item.definition.name)
  assert.ok(executionNames.includes('long_term_goal_record_run_result'))
  for (const name of BOT_CONTEXT_READ_TOOL_NAMES) {
    assert.ok(!executionNames.includes(name), name)
  }
  assert.ok(execution.systemPromptSections.some(section => section.includes('search_conversations')))
  assert.equal(execution.systemPromptSections.filter(section => section.includes('Bot context and image tools')).length, 1)

  const reviewTask = tasks.find(task => task.id === goal.reviewScheduleTaskId)
  const review = bot.resolveScheduledTaskOptions(reviewTask, new AbortController().signal)
  assert.equal(review.crossConversationRecall, true)
  assert.deepEqual(review.allowedProjectIds, ['p1'])
  const reviewNames = review.customTools.map(item => item.definition.name)
  for (const name of BOT_CONTEXT_READ_TOOL_NAMES) {
    assert.ok(!reviewNames.includes(name), name)
  }
  assert.deepEqual(review.allowedToolNames, [
    'long_term_goal_get_context', 'long_term_goal_record_run_result', ...BOT_CONTEXT_READ_TOOL_NAMES
  ])
  assert.ok(review.systemPromptSections.some(section => section.includes('search_conversations')))
  assert.equal(review.systemPromptSections.filter(section => section.includes('Bot context and image tools')).length, 1)
  assert.equal(typeof tool(review.customTools, 'long_term_goal_record_run_result'), 'function')
})

test('Bot model tuning reaches creation, adjustment, execution and review', async t => {
  const { bot, calls, providerCalls, tasks, root } = goalFixture(t)
  const created = await bot.createGoalViaConversation('Track releases', {
    providerId: 'prov-a', modelId: 'model-a', reasoningEffort: 'high', temperature: 0.6
  })
  assert.equal(calls[0].options.providerConfig.providerId, 'prov-a')
  assert.equal(calls[0].options.providerConfig.model, 'model-a')
  assert.equal(calls[0].options.providerConfig.reasoningEffort, 'high')
  assert.equal(calls[0].options.providerConfig.temperature, 0.6)
  assert.deepEqual(providerCalls[0].slice(0, 1), ['prov-a'])

  const goal = bot.saveGoal({
    title: 'Release Bot', objective: 'Track releases',
    schedule: { kind: 'interval', everyMinutes: 30 },
    providerId: 'prov-a', modelId: 'model-a', reasoningEffort: 'low', temperature: 0.9,
    dailyReviewTimeOfDay: '21:30'
  })
  assert.equal(goal.providerId, 'prov-a')
  assert.equal(goal.modelId, 'model-a')
  assert.equal(goal.reasoningEffort, 'low')
  assert.equal(goal.temperature, 0.9)
  const stored = new LongTermGoalStore(root).getSnapshot().goals.find(item => item.id === goal.id)
  assert.equal(stored.reasoningEffort, 'low')
  assert.equal(stored.temperature, 0.9)

  await bot.appendGoalMessage(goal.id, 'use less heat')
  const adjustment = calls[1].options.providerConfig
  assert.equal(adjustment.providerId, 'prov-a')
  assert.equal(adjustment.model, 'model-a')
  assert.equal(adjustment.reasoningEffort, 'low')
  assert.equal(adjustment.temperature, 0.9)

  const executionTask = tasks.find(task => task.id === goal.scheduleTaskId)
  const execution = bot.resolveScheduledTaskOptions(executionTask, new AbortController().signal)
  assert.deepEqual(execution.providerConfig, adjustment)
  const reviewTask = tasks.find(task => task.id === goal.reviewScheduleTaskId)
  const review = bot.resolveScheduledTaskOptions(reviewTask, new AbortController().signal)
  assert.deepEqual(review.providerConfig, adjustment)

  const untuned = bot.saveGoal({
    title: 'Untuned', objective: 'Follow defaults',
    schedule: { kind: 'interval', everyMinutes: 30 }, dailyReviewTimeOfDay: '21:30'
  })
  const untunedTask = tasks.find(task => task.id === untuned.scheduleTaskId)
  const untunedOptions = bot.resolveScheduledTaskOptions(untunedTask, new AbortController().signal)
  assert.equal('providerConfig' in untunedOptions, false)

  const clamped = bot.saveGoal({
    title: 'Clamped', objective: 'Clamp bad tuning',
    schedule: { kind: 'interval', everyMinutes: 30 }, temperature: 9, reasoningEffort: 'bogus',
    dailyReviewTimeOfDay: '21:30'
  })
  assert.equal(clamped.temperature, 2)
  assert.equal(clamped.reasoningEffort, undefined)

  const providerOnly = bot.saveGoal({
    title: 'Provider only', objective: 'Use a pinned provider/model',
    schedule: { kind: 'interval', everyMinutes: 30 }, providerId: 'prov-b', modelId: 'model-b',
    dailyReviewTimeOfDay: '21:30'
  })
  assert.equal(providerOnly.reasoningEffort, undefined)
  assert.equal(providerOnly.temperature, undefined)
  const providerOnlyOptions = bot.resolveScheduledTaskOptions(
    tasks.find(task => task.id === providerOnly.scheduleTaskId), new AbortController().signal)
  assert.equal(providerOnlyOptions.providerConfig.providerId, 'prov-b')
  assert.equal(providerOnlyOptions.providerConfig.model, 'model-b')
  assert.equal(providerOnlyOptions.providerConfig.reasoningEffort, undefined)
  assert.equal(providerOnlyOptions.providerConfig.temperature, undefined)
  const providerOnlyReview = bot.resolveScheduledTaskOptions(
    tasks.find(task => task.id === providerOnly.reviewScheduleTaskId), new AbortController().signal)
  assert.deepEqual(providerOnlyReview.providerConfig, providerOnlyOptions.providerConfig)

  const preserved = bot.saveGoal({ id: goal.id, title: 'Release Bot', objective: 'Track releases' })
  assert.equal(preserved.providerId, 'prov-a')
  assert.equal(preserved.modelId, 'model-a')
  assert.equal(preserved.reasoningEffort, 'low')
  assert.equal(preserved.temperature, 0.9)
  const cleared = bot.saveGoal({
    id: goal.id, title: 'Release Bot', objective: 'Track releases',
    providerId: null, modelId: null, reasoningEffort: null, temperature: null
  })
  assert.equal(cleared.providerId, null)
  assert.equal(cleared.modelId, null)
  assert.equal(cleared.reasoningEffort, undefined)
  assert.equal(cleared.temperature, undefined)
  const clearedOptions = bot.resolveScheduledTaskOptions(
    tasks.find(task => task.id === cleared.scheduleTaskId), new AbortController().signal)
  assert.equal('providerConfig' in clearedOptions, false)
})

test('Bot chat images reach the model, persist on the turn and allow image-only messages', async t => {
  const { bot, calls, root } = goalFixture(t)
  const created = await bot.createGoalViaConversation('', { images: [PNG, 'not-an-image'] })
  assert.equal(created.phase, 'clarifying')
  const creationUser = calls[0].messages.at(-1)
  assert.equal(Array.isArray(creationUser.content), true)
  assert.deepEqual(creationUser.content.filter(part => part.type === 'image_url'), [{ type: 'image_url', image_url: { url: PNG } }])
  assert.equal(creationUser.content.find(part => part.type === 'text').text.length > 0, true)
  assert.equal(created.goal.objective, '根据用户提供的图片创建 Bot')

  const goal = bot.saveGoal({
    title: 'Release Bot', objective: 'Track releases',
    schedule: { kind: 'interval', everyMinutes: 30 }, dailyReviewTimeOfDay: '21:30'
  })
  const events = []
  await bot.appendGoalMessage(goal.id, '', event => events.push(event), [PNG, JPG])
  const adjustmentUser = calls.at(-1).messages.at(-1)
  assert.equal(Array.isArray(adjustmentUser.content), true)
  assert.deepEqual(adjustmentUser.content.filter(part => part.type === 'image_url').map(part => part.image_url.url), [PNG, JPG])
  const snapshot = bot.getSnapshot(goal.id)
  const userTurns = snapshot.conversations.filter(turn => turn.role === 'user')
  assert.deepEqual(userTurns[0].images, [PNG, JPG])
  assert.equal(userTurns[0].content, '')
  const restored = new LongTermGoalStore(root).getSnapshot().conversations.find(turn => turn.id === userTurns[0].id)
  assert.deepEqual(restored.images, [PNG, JPG])
  assert.ok(events.some(event => event.type === 'done' || event.type === 'token'))

  await bot.appendGoalMessage(goal.id, 'plain follow-up')
  assert.equal(typeof calls.at(-1).messages.at(-1).content, 'string')
  await assert.rejects(bot.appendGoalMessage(goal.id, ''), /请输入要调整的内容/)
  await assert.rejects(bot.appendGoalMessage(goal.id, '', undefined, ['https://example.com/a.png']), /请输入要调整的内容/)
  await assert.rejects(bot.createGoalViaConversation('', { images: ['data:text/plain;base64,abc'] }), /请输入要创建的目标/)
})

test('Electron catalog sync flattens searchable text while preserving supported images', () => {
  const converted = buildCatalogSyncMessage({
    role: 'user',
    speakerName: '  Alice ',
    content: [
      { type: 'text', text: 'check this screenshot' },
      { type: 'image_url', image_url: { url: PNG } },
      { type: 'image_url', image_url: { url: 'https://example.com/remote.png' } },
      { type: 'image_url', image_url: { url: 'data:image/png;base64,' } }
    ],
    blocks: [
      { id: 'b1', kind: 'content', content: [{ type: 'text', text: 'follow-up detail' }, { type: 'image_url', image_url: { url: JPG } }] },
      { id: 'b2', kind: 'content', content: [{ type: 'image_url', image_url: { url: PNG } }] },
      { id: 'b3', kind: 'attachment', fileName: 'spec.pdf', fileType: 'application/pdf', fileSizeLabel: '1 MB', previewText: 'key facts' },
      { id: 'b4', kind: 'error', message: 'boom' },
      { id: 'b5', kind: 'web_search', query: 'release notes', engine: 'fixture', results: [] },
      {
        id: 'b6', kind: 'tool', toolRun: {
          id: 't1', name: 'search_conversations', status: 'completed',
          summary: 'release history', filePath: '/notes/release.md',
          progress: [{ stage: 'done', detail: 'found 2 chats' }]
        }
      },
      { id: 'b7', kind: 'auth_request', requestId: 'r1', title: 'Open browser', detail: 'needs approval', status: 'pending' },
      {
        id: 'b8', kind: 'web_fetch', result: {
          url: 'https://example.com/releases', title: 'Releases', ok: true, content: 'text', truncated: false, fetched_at: 'now'
        }
      }
    ]
  })
  assert.equal(converted.role, 'user')
  assert.equal(Array.isArray(converted.content), true)
  const text = converted.content.find(part => part.type === 'text').text
  assert.match(text, /Alice check this screenshot/)
  assert.match(text, /follow-up detail/)
  assert.match(text, /\[attachment: spec\.pdf\] key facts/)
  assert.match(text, /\[error\] boom/)
  assert.match(text, /\[web search\] release notes/)
  assert.match(text, /\[tool\] search_conversations release history \/notes\/release\.md found 2 chats/)
  assert.match(text, /\[authorization\] Open browser needs approval/)
  assert.match(text, /\[web fetch\] https:\/\/example\.com\/releases Releases/)
  assert.equal(text.match(/search_conversations/g).length, 1)
  assert.deepEqual(
    converted.content.filter(part => part.type === 'image_url').map(part => part.image_url.url),
    [PNG, JPG]
  )

  const legacyTools = buildCatalogSyncMessage({
    role: 'assistant',
    content: 'Check complete',
    toolRuns: [
      { id: 'legacy-1', name: 'web_fetch', status: 'completed', summary: 'https://example.com/a', progress: [{ stage: 'fetch_done', detail: 'title A' }] },
      { id: 'legacy-2', name: 'read_project_file', status: 'completed', progress: [{ stage: 'reading' }] }
    ]
  })
  assert.equal(legacyTools.role, 'assistant')
  assert.match(legacyTools.content, /\[tool\] web_fetch https:\/\/example\.com\/a title A/)
  assert.match(legacyTools.content, /\[tool\] read_project_file reading/)

  const onlyImage = buildCatalogSyncMessage({
    role: 'assistant',
    content: [{ type: 'image_url', image_url: { url: PNG } }]
  })
  assert.equal(onlyImage.role, 'assistant')
  assert.deepEqual(onlyImage.content, [{ type: 'image_url', image_url: { url: PNG } }])

  assert.equal(buildCatalogSyncMessage({ role: 'user', content: '   ' }), null)
  assert.equal(buildCatalogSyncMessage({ role: 'system', content: 'system note' }).role, 'system')
  assert.equal(buildCatalogSyncMessage({ role: 'developer', content: 'developer note' }).role, 'system')
  assert.deepEqual(buildCatalogSyncMessage({ role: 'tool', content: 'tool result' }), { role: 'user', content: 'tool result' })
})

test('incremental catalog sync mirrors only the saved conversation', async () => {
  const calls = []
  const client = {
    async syncCatalogConversation (input) { calls.push(input) },
    async pruneConversationCatalog () { assert.fail('incremental sync must not prune') }
  }
  await syncConversationCatalogEntry({
    id: 'conv-incremental',
    title: '  Saved chat  ',
    updatedAt: '2026-12-18T10:00:00.000Z',
    createdAt: '2026-12-18T09:00:00.000Z',
    messages: [
      { role: 'user', content: 'hello' },
      { role: 'assistant', content: [{ type: 'image_url', image_url: { url: PNG } }] }
    ]
  }, client)
  assert.deepEqual(calls, [{
    id: 'conv-incremental',
    title: 'Saved chat',
    updatedAt: '2026-12-18T10:00:00.000Z',
    messages: [
      { role: 'user', content: 'hello' },
      { role: 'assistant', content: [{ type: 'image_url', image_url: { url: PNG } }] }
    ]
  }])
  await assert.rejects(syncConversationCatalogEntry({ id: '  ', title: '', messages: [] }, client), /id is required/)
})

test('private companion transcripts stay out of incremental mirrors and are unlisted on full catalog sync', async () => {
  const seen = []
  const synced = []
  const keep = []
  const privateChat = { id: 'wb-companion-owner', title: 'Private', messages: [{ role: 'user', content: 'private' }] }
  const regular = { id: 'direct', title: 'Public', messages: [] }
  const client = {
    async syncCatalogConversation (payload) { synced.push(payload.id) },
    async pruneConversationCatalog (ids) { keep.push(...ids) }
  }
  await syncConversationCatalogEntry(privateChat, client)
  const result = await syncConversationCatalogToRust({
    list: async () => [privateChat, { id: 'WB-COMPANION-OTHER' }, regular, { id: 'mismatch' }],
    async get (id) { seen.push(id); return id === 'direct' ? regular : privateChat }
  }, client)
  assert.deepEqual(seen, ['direct', 'mismatch'])
  assert.deepEqual(synced, ['direct'])
  assert.deepEqual(keep, ['direct'])
  assert.deepEqual(result, { total: 4, synced: 1, skipped: 3, failed: 0, pruned: true })
})

test('Electron catalog sync mirrors listed conversations and prunes missing ones', async () => {
  const conversations = new Map([
    ['conv-a', {
      id: 'conv-a',
      title: '  Plan A  ',
      updatedAt: '2026-12-18T10:00:00.000Z',
      createdAt: '2026-12-18T09:00:00.000Z',
      messages: [
        { role: 'user', content: 'look', blocks: [] },
        { role: 'assistant', content: [{ type: 'image_url', image_url: { url: PNG } }] },
        { role: 'assistant', content: '   ', blocks: [] }
      ]
    }],
    ['conv-b', {
      id: 'conv-b',
      title: 'Plan B',
      updatedAt: '2026-12-18T11:00:00.000Z',
      createdAt: '2026-12-18T09:00:00.000Z',
      messages: [{ role: 'user', content: 'second chat' }]
    }],
    ['conv-read-fail', {
      id: 'conv-read-fail',
      title: 'Unreadable',
      updatedAt: '2026-12-18T12:00:00.000Z',
      createdAt: '2026-12-18T09:00:00.000Z',
      messages: []
    }]
  ])
  const history = {
    async list () {
      return [
        { id: 'conv-a', title: 'Plan A', updatedAt: '2026-12-18T10:00:00.000Z' },
        { id: 'conv-b', title: 'Plan B', updatedAt: '2026-12-18T11:00:00.000Z' },
        { id: 'conv-missing', title: 'Gone', updatedAt: '2026-12-18T11:30:00.000Z' },
        { id: 'conv-read-fail', title: 'Unreadable', updatedAt: '2026-12-18T12:00:00.000Z' },
        { id: '   ', title: 'Blank id', updatedAt: '2026-12-18T12:30:00.000Z' }
      ]
    },
    async get (id) {
      if (id === 'conv-read-fail') throw new Error('read failed')
      return conversations.get(id) || null
    }
  }
  const synced = []
  const pruned = []
  const errors = []
  const client = {
    async syncCatalogConversation (input) {
      synced.push(input)
      if (input.id === 'conv-b') throw new Error('sync failed')
    },
    async pruneConversationCatalog (ids) {
      pruned.push(ids)
      return { listed: ids.length }
    }
  }
  const result = await syncConversationCatalogToRust(history, client, {
    onError: (id, error) => errors.push([id, error.message])
  })
  assert.deepEqual(result, { total: 5, synced: 1, skipped: 2, failed: 2, pruned: true })
  assert.equal(synced.length, 2)
  assert.equal(synced[0].id, 'conv-a')
  assert.equal(synced[0].title, 'Plan A')
  assert.equal(synced[0].updatedAt, '2026-12-18T10:00:00.000Z')
  assert.deepEqual(synced[0].messages, [
    { role: 'user', content: 'look' },
    { role: 'assistant', content: [{ type: 'image_url', image_url: { url: PNG } }] }
  ])
  assert.equal(synced[1].id, 'conv-b')
  assert.deepEqual(pruned, [['conv-a', 'conv-b', 'conv-read-fail']])
  assert.deepEqual(errors, [['conv-b', 'sync failed'], ['conv-read-fail', 'read failed']])

  const pruneErrors = []
  const pruneClient = {
    async syncCatalogConversation () {},
    async pruneConversationCatalog () { throw new Error('prune failed') }
  }
  const failedPrune = await syncConversationCatalogToRust(history, pruneClient, {
    onError: (id, error) => pruneErrors.push([id, error.message])
  })
  assert.equal(failedPrune.pruned, false)
  assert.equal(failedPrune.failed, 2)
  assert.ok(pruneErrors.some(([id, message]) => id === '__catalog_prune__' && message === 'prune failed'))

  const stoppedSync = []
  const stoppedPrune = []
  let checks = 0
  const stopped = await syncConversationCatalogToRust(history, {
    async syncCatalogConversation (input) { stoppedSync.push(input.id) },
    async pruneConversationCatalog (ids) { stoppedPrune.push(ids) }
  }, { shouldStop: () => ++checks > 1 })
  assert.deepEqual(stopped, { total: 5, synced: 1, skipped: 0, failed: 0, pruned: false })
  assert.deepEqual(stoppedSync, ['conv-a'])
  assert.deepEqual(stoppedPrune, [])
})

test('catalog sync client sends conversation.sync and pruneCatalog RPC shapes', async () => {
  const calls = []
  const client = new RustHarnessClient({
    workspace: process.cwd(),
    dataDir: path.join(os.tmpdir(), 'worldbase-bot-catalog-rpc-test'),
    onEvent: () => {}
  })
  client.call = async (method, params) => {
    calls.push({ method, params })
    return method === 'conversation.pruneCatalog' ? { listed: 1, unlisted: 0 } : {}
  }
  await client.syncCatalogConversation({
    id: 'conv-rpc',
    title: 'RPC chat',
    updatedAt: '2026-12-18T10:00:00.000Z',
    messages: [
      { role: 'user', content: 'hello' },
      { role: 'assistant', content: [{ type: 'text', text: 'look' }, { type: 'image_url', image_url: { url: PNG } }] }
    ]
  })
  await client.pruneConversationCatalog(['conv-rpc'])
  assert.deepEqual(calls, [
    {
      method: 'conversation.sync',
      params: {
        id: 'conv-rpc',
        title: 'RPC chat',
        authoritative: true,
        listed: true,
        catalogMirror: true,
        updatedAt: '2026-12-18T10:00:00.000Z',
        messages: [
          {
            role: 'user',
            content: 'hello',
            parts: [{ type: 'text', text: 'hello' }],
            toolCalls: [],
            toolResults: []
          },
          {
            role: 'assistant',
            content: 'look',
            parts: [{ type: 'text', text: 'look' }, { type: 'image_url', image_url: { url: PNG } }],
            toolCalls: [],
            toolResults: []
          }
        ]
      }
    },
    { method: 'conversation.pruneCatalog', params: { ids: ['conv-rpc'] } }
  ])
})
