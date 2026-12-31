import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { createRequire } from 'node:module'
import path from 'node:path'
import test from 'node:test'
import { transform } from 'esbuild'
import './register-ts-hooks.mjs'
import { onRendererGone } from '../src/main/renderer-lifetime.ts'
import { DocumentFileWatcher } from '../electron/main-process/document-file-watcher.ts'
import { SettingsStore } from '../src/main/settings/settings-store.ts'
import { decryptPortableSettingsConfig, encryptPortableSettingsConfig } from '../src/main/settings/settings-transfer.ts'
import { normalizeThemePalette } from '../src/shared/theme-palette.ts'
import { activeSurfaceContext } from '../src/main/ai-harness/active-surface.ts'
import { fixture as teamFixture, makeTask, reviewed, root } from './team-fixture.mjs'
import { subagentActive } from '../src/shared/subagents.ts'
import { aiChoosesWorkers, executorName, runOptions, teamTurn } from '../src/shared/team.ts'
import { TeamLocalHost } from '../src/main/teams/local.ts'
import { isSideChatId, normalizeChatAuthMode } from '../src/shared/conversation-metadata.ts'
import { isDocumentFile } from '../src/shared/work-file-kind.ts'
import { canRecallOtherConversations, getLastUserMessageText } from '../electron/main-process/chat-message-utils.ts'
import { isBotWorkspaceId } from '../src/shared/bot-workspace.ts'
import { COMPANION_PROMPT, isCompanionThread } from '../src/shared/companion.ts'
import { launcherTool } from '../electron/main-process/ai/launcher-tool.ts'
import { imageLibraryTool } from '../electron/main-process/ai/image-library-tool.ts'
import { appSettingsTool } from '../electron/main-process/ai/app-settings-tool.ts'
import { automationTools } from '../electron/main-process/ai/automation-tool.ts'
import { ConversationTasks, allowedDesktopTool, delegatedPolicy } from '../electron/main-process/ai/conversation-tool.ts'
import { resolvePluginAuthoringAccess } from '../electron/main-process/ai/plugin-authoring.ts'

// Run the real IPC registrations with isolated Electron services. Inspect the
// private collections here without adding runtime debug APIs to the desktop app.
const url = new URL('../electron/main-process/ipc.ts', import.meta.url)
const { code } = await transform(await readFile(url, 'utf8') + `
  export { browserNetworkLogs, browserNetworkRequestStarts, pageEmulationTargetOperations,
    enqueuePageEmulationOperation, pageHostThemes }
`, {
  loader: 'ts', format: 'cjs', target: 'node22', define: { 'import.meta.url': JSON.stringify(url.href) }
})
const require = createRequire(import.meta.url)

function fixture (startSelectedRustHarness, surface = activeSurfaceContext, overrides = {}) {
  const handlers = new Map()
  const guests = new Map()
  const network = {}
  const activeChatSessions = new Map()
  const stubs = {
    app: { getPath: () => '/tmp', getAppPath: () => '/tmp/worldbase' },
    ipcMain: { handle: (name, handler) => handlers.set(name, handler), on () {} },
    mainState: { settingsStore: { getAIExecutionPreferences: () => ({}) } },
    webContents: { fromId: id => guests.get(id) },
    session: { fromPartition: () => ({ webRequest: {
      onBeforeRequest: (_, handler) => { network.start = handler },
      onCompleted: (_, handler) => { network.complete = handler },
      onErrorOccurred: (_, handler) => { network.fail = handler }
    } }) },
    getHotRoot () {},
    onlineGroupIpcListeners: () => [],
    connectHandler: () => () => assert.fail('Unexpected Connect request'),
    webConversations: { busy: () => false }, updateWebTurn () {},
    getLastUserMessageText, ConversationTasks, allowedDesktopTool, delegatedPolicy, isBotWorkspaceId, appSettingsTool, automationTools, launcherTool, imageLibraryTool,
    COMPANION_PROMPT, isCompanionThread,
    registerCanvasBridge: () => ({}), canvasTool: () => ({ definition: { name: 'manage_canvas' } }), CANVAS_PROMPT: 'canvas',
    registerTeamRuns: () => ({ journal: { session () {} }, async remove () {} }),
    aiChoosesWorkers, executorName, teamTurn, runOptions, TeamLocalHost,
    registerCreativeCanvasAgentIpc () {},
    registerBrowserDialogs () {},
    registerLightAppAgentIpc () {},
    registerComputerUsePermissionIpc () {},
    registerCliInstallIpc (_ipc, host) {
      assert.equal(host.resources, path.join('/tmp/worldbase', 'resources'))
      assert.equal(host.rendererUrl, 'http://localhost/')
    },
    registerProjectOpenIpc () {},
    createComputerUsePermissionService: () => ({ initialize () {} }),
    buildRendererWindowUrl: () => ({ devUrl: 'http://localhost/' }),
    ChatAttachmentStaging: class {},
    ProviderCatalogCredentialStore: class {},
    StorageManager: class {},
    BotStreams: class {},
    createAppDatabase: () => ({}),
    getSenderWindow: () => null,
    resolveAgentRuntimeContext: () => ({}),
    normalizeChatAuthMode,
    activeSurfaceContext: surface,
    isSideChatId,
    getConversationTitleFromMessages: () => 'Test',
    toRendererStreamEvent: event => event,
    onRendererGone, DocumentFileWatcher, startSelectedRustHarness, activeChatSessions,
    USER_ABORT_MESSAGE: 'stopped', t: key => key, notifyAiTaskStatus () {},
    ...overrides
  }
  const mod = {}
  new Function('require', 'module', code)(id => id.startsWith('node:') ? require(id) : stubs, mod)
  mod.exports.setupIPC()
  return { ...mod.exports, handlers, activeChatSessions, network, guests }
}

function sender (id) {
  const page = Object.assign(new EventEmitter(), {
    id, destroyed: false,
    isDestroyed: () => page.destroyed,
    close () { page.destroyed = true; page.emit('destroyed') }
  })
  return page
}

test('browser transfers reject other windows and subframes before opening a picker or listing downloads', async () => {
  const { handlers, guests } = fixture(undefined, undefined, { getBrowserDownloads: () => ({ downloads: [] }) })
  const owner = Object.assign(sender(1), { mainFrame: {} })
  const stranger = Object.assign(sender(2), { mainFrame: {} })
  guests.set(8, Object.assign(sender(8), { hostWebContents: owner, getType: () => 'webview' }))
  const downloads = handlers.get('pageAutomation:downloads')
  const upload = handlers.get('pageAutomation:uploadFiles')
  for (const event of [{ sender: stranger, senderFrame: stranger.mainFrame }, { sender: owner, senderFrame: {} }]) {
    assert.throws(() => downloads(event, 8), /own/)
    await assert.rejects(upload(event, { webContentsId: 8 }), /own/)
  }
  assert.deepEqual(downloads({ sender: owner, senderFrame: owner.mainFrame }, 8), { downloads: [] })
})

test('palette changes survive restart and portable restore without overriding the appearance mode', async t => {
  const dir = await mkdtemp(path.join(tmpdir(), 'worldbase-appearance-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const filePath = path.join(dir, 'appearance.twcfg')
  const settingsStore = new SettingsStore(dir)
  const nativeTheme = { themeSource: 'system' }
  const refresh = t.mock.fn()
  const changes = []
  const { handlers } = fixture(undefined, undefined, {
    mainState: { settingsStore, desktop: { refresh } },
    nativeTheme, normalizeThemePalette, decryptPortableSettingsConfig, encryptPortableSettingsConfig,
    dialog: { showSaveDialog: () => ({ filePath }), showOpenDialog: () => ({ filePaths: [filePath] }) },
    applyActiveProviderToAiEngine () {}, applyMcpServersToService () {},
    broadcastToAppWindows (channel, value) {
      if (channel === 'settings:themePaletteChanged') changes.push(value)
    }
  })
  const get = handlers.get('settings:getThemePalette')
  const save = handlers.get('settings:saveThemePalette')
  assert.equal(await get(), 'porcelain')
  assert.equal(settingsStore.getThemePreference(), 'system')
  assert.deepEqual(await save({}, 'classic'), { success: true })
  assert.equal(new SettingsStore(dir).getThemePalette(), 'classic')
  await handlers.get('settings:saveThemePreference')({}, 'dark')
  await handlers.get('settings:exportConfig')({})
  await save({}, 'pine')
  assert.deepEqual(await save({}, 'invalid'), { success: false })
  assert.equal(await get(), 'pine')
  assert.equal(nativeTheme.themeSource, 'dark')
  assert.equal(settingsStore.getThemePreference(), 'dark')
  await handlers.get('settings:saveThemePreference')({}, 'light')
  await handlers.get('settings:importConfig')({})
  assert.equal(nativeTheme.themeSource, 'dark')
  assert.equal(await get(), 'classic')
  assert.deepEqual(changes, ['classic', 'pine', 'classic'])
  assert.equal(refresh.mock.callCount(), 5)

  const legacy = settingsStore.exportPortableConfig()
  delete legacy.themePalette
  assert.equal(settingsStore.importPortableConfig(legacy).themePalette, 'porcelain')
  settingsStore.write({ themePalette: { name: 'tea' } })
  assert.equal(await get(), 'porcelain')
})

test('failed chat startup releases the registered session and permits a retry with the same ID', async () => {
  const { handlers, activeChatSessions } = fixture(async () => { throw new Error('harness unavailable') })
  const page = sender(1)
  for (let n = 0; n < 100; n++) {
    const pending = handlers.get('ai:chatStream')({ sender: page }, [], 'session', 'conversation')
    assert.equal(activeChatSessions.size, 1)
    await assert.rejects(pending, /harness unavailable/)
    assert.equal(activeChatSessions.size, 0)
    assert.deepEqual(page.eventNames(), [])
  }
})

test('chat IPC accepts a light app ID only on the main local channel', async () => {
  const surfaces = []
  const { handlers } = fixture(async () => { throw new Error('stop after capture') }, (...args) => {
    surfaces.push(activeSurfaceContext(...args))
    return surfaces.at(-1)
  })
  const page = sender(1)
  for (const route of ['direct', 'group', 'channel', 'side']) {
    const args = [[], 'session', route === 'side' ? 'side-chat-1' : 'conversation']
    if (route === 'group') args[9] = 'group'
    if (route === 'channel') args[10] = 'channel'
    args[20] = route === 'side'
    args[21] = 'app_1'
    await assert.rejects(handlers.get('ai:chatStream')({ sender: page }, ...args), /stop after capture/)
  }
  // Side chats skip workspace surface collection entirely.
  assert.deepEqual(surfaces, [{ lightAppId: 'app_1' }, undefined, undefined])
})

test('chat IPC opts only the permitted local stream into catalog recall', async () => {
  const calls = []
  const page = Object.assign(sender(1), { mainFrame: {} })
  const harness = {
    chatStream (_messages, _progress, options) { calls.push(options); return [] }
  }
  const { handlers } = fixture(async () => harness, activeSurfaceContext, {
    mainState: {
      mainWindow: { webContents: page },
      settingsStore: { getAIExecutionPreferences: () => ({ subagents: { mode: 'off' } }) }
    },
    registerTeamRuns: () => ({ journal: { live: () => [] } }),
    runWithAiRequestWindow: (_window, callback) => callback(),
    canCalibrateModels: () => false,
    canManageProviderConfig: () => false,
    resolvePluginAuthoringAccess,
    canRecallOtherConversations,
    resolveAgentRuntimeContext: ({ agentId }) => ({
      allowedToolNames: agentId === 'restricted' ? ['view_image'] : [],
      deniedToolNames: agentId === 'denied' ? ['search_conversations'] : [],
      systemPromptSections: []
    })
  })
  for (const route of ['direct', 'channel', 'side', 'restricted', 'denied', 'anonymous']) {
    const id = route === 'side' ? 'side-chat-tab' : route === 'anonymous' ? undefined : 'local-chat'
    const args = [[], 'session', id]
    args[6] = 'full'
    if (route === 'restricted' || route === 'denied') args[8] = route
    if (route === 'channel') args[10] = 'external'
    args[20] = route === 'side'
    await handlers.get('ai:chatStream')({ sender: page, senderFrame: page.mainFrame }, ...args)
    const options = calls.shift()
    assert.equal(options.crossConversationRecall, route === 'direct', route)
    const local = ['direct', 'restricted', 'denied'].includes(route)
    assert.equal(options.localChat, local, route)
    assert.equal(options.authMode, local ? 'full' : 'strict', route)
  }
})

test('chat IPC matches submitted documents against local uploads and workbench imports', async () => {
  const page = Object.assign(sender(1), { mainFrame: {} })
  const local = { sender: page, senderFrame: page.mainFrame }
  const workbook = path.resolve('Desktop', '工作簿1.xlsx')
  const other = path.resolve('Desktop', '工作簿2.xlsx')
  const report = path.resolve('Documents', 'report.docx')
  const calls = []
  const { handlers } = fixture(async () => ({
    chatStream (_, __, options) { calls.push(options); return [] }
  }), activeSurfaceContext, {
    mainState: {
      mainWindow: { webContents: page, isDestroyed: () => false },
      settingsStore: { getAIExecutionPreferences: () => ({ subagents: { mode: 'off' } }) },
      documentStore: { listSummaries: () => [{ filePath: report }] }
    },
    registerTeamRuns: () => ({ journal: { live: () => [] } }),
    runWithAiRequestWindow: (_, run) => run(), canCalibrateModels: () => false, canManageProviderConfig: () => false,
    resolveAgentRuntimeContext: () => ({ systemPromptSections: [], allowedToolNames: [], deniedToolNames: [] }),
    resolvePluginAuthoringAccess, canRecallOtherConversations, isDocumentFile, subagentActive,
    getMessageText: value => value, recordModelFailure (_, error) { throw new Error(error) },
    readUploadedAttachmentFromPath: async filePath => ({ filePath })
  })
  const upload = handlers.get('chat:readUploadedAttachmentFile')
  await upload(local, workbook)
  await upload({ sender: sender(2) }, other)
  const run = async (event, files) => {
    const args = [[{ role: 'user', content: JSON.stringify({ localPath: other }) }], 'session', 'local-chat']
    args[23] = files
    await handlers.get('ai:chatStream')(event, ...args)
    return calls.shift()
  }
  const selected = await run(local, [workbook, other, report, null, 'fake.xlsx'])
  assert.deepEqual(selected.documentPaths, [workbook, report])
  assert.equal(selected.workspaceRoot, null)
  assert.deepEqual(selected.additionalWorkspaceRoots, [])
  assert.equal((await run(local)).documentPaths, undefined)
  assert.equal((await run({ sender: page, senderFrame: {} }, [workbook, report])).documentPaths, undefined)
})

test('concurrent streams share renderer listeners and stop on reload before sending a prompt', async () => {
  const { handlers, activeChatSessions } = fixture(async () => ({}))
  const page = sender(1)
  const streams = Array.from({ length: 24 }, (_, id) =>
    handlers.get('ai:chatStream')({ sender: page }, [], String(id), 'conversation'))
  assert.equal(page.listenerCount('did-navigate'), 1)
  page.emit('did-navigate-in-page')
  const sessions = [...activeChatSessions.values()]
  assert.equal(sessions.length, 24)
  assert.ok(sessions.every(item => !item.abortController.signal.aborted))
  page.emit('did-navigate')
  assert.ok(sessions.every(item => item.abortController.signal.aborted))
  await Promise.all(streams)
  assert.equal(activeChatSessions.size, 0)
  assert.deepEqual(page.eventNames(), [])
})

test('page automation cannot send approval keystrokes to the host, another window or a foreign guest', async () => {
  const { guests, handlers } = fixture()
  const host = Object.assign(sender(1), { mainFrame: {}, getType: () => 'window' })
  host.hostWebContents = host
  const otherWindow = Object.assign(sender(2), { hostWebContents: host, getType: () => 'window' })
  const foreign = Object.assign(sender(3), { hostWebContents: otherWindow, getType: () => 'webview' })
  const guest = Object.assign(sender(4), { hostWebContents: host, getType: () => 'webview' })
  const dispatch = handlers.get('pageAutomation:dispatchKey')
  const pressEnter = (page, senderFrame = host.mainFrame) => {
    guests.set(page.id, page)
    return dispatch({ sender: host, senderFrame }, { webContentsId: page.id, key: 'Enter', origin: 'https://example.org' })
  }
  for (const page of [host, otherWindow, foreign]) {
    await assert.rejects(pressEnter(page), /not owned by this window/)
  }
  await assert.rejects(pressEnter(guest, {}), /requires the owning window/)
})

test('destroyed guest pages release logs, requests, themes and failed debugger queues', async () => {
  const f = fixture()
  const host = Object.assign(sender(1), { mainFrame: {} })
  for (let id = 2; id < 502; id++) {
    const page = Object.assign(sender(id), { getType: () => 'webview', hostWebContents: host, debugger: { isAttached: () => true } })
    f.guests.set(id, page)
    const details = { webContentsId: id, id: 11, timestamp: 1, url: 'https://example.com/' }
    let released = false
    f.network.start(details, () => { released = true })
    assert.ok(released)
    f.network.complete(details)
    f.network.start({ ...details, id: 12 }, () => {})
    assert.equal(f.browserNetworkLogs.size, 1)
    assert.equal(f.browserNetworkRequestStarts.size, 1)
    await assert.rejects(f.handlers.get('pageAutomation:setTheme')({ sender: host, senderFrame: host.mainFrame },
      { webContentsId: id, colorScheme: 'dark' }), /already in use/)
    assert.equal(page.listenerCount('destroyed'), 1)
    assert.equal(f.pageHostThemes.size, 1)
    assert.equal(f.pageEmulationTargetOperations.size, 0)
    page.close()
    f.guests.delete(id)
    f.network.fail(details)
    f.network.complete({ ...details, webContents: page })
    assert.equal(f.pageHostThemes.size, 0)
    assert.equal(f.browserNetworkLogs.size, 0)
    assert.equal(f.browserNetworkRequestStarts.size, 0)
  }
})

test('the page queue keeps its newest operation and invalidates running and queued work on close', async () => {
  const f = fixture()
  const page = sender(12)
  f.network.start({ webContents: page, id: 11, timestamp: 1 }, () => {})
  let finish
  const blocking = new Promise(resolve => { finish = resolve })
  const first = f.enqueuePageEmulationOperation(page.id, async () => 1)
  const second = f.enqueuePageEmulationOperation(page.id, async current => {
    assert.equal(current(), true)
    await blocking
    return current()
  })
  assert.equal(await first, 1)
  assert.equal(f.pageEmulationTargetOperations.size, 1)
  const last = f.enqueuePageEmulationOperation(page.id, async () => assert.fail('guest is closed'))
  await Promise.resolve()
  page.close()
  assert.equal(f.pageEmulationTargetOperations.size, 0)
  finish()
  assert.equal(await second, false)
  await assert.rejects(last, /superseded/)
})

test('fresh main chat offers installed CLIs to the AI and honors manual limits', async t => {
  const job = await teamFixture(t)
  const sent = []
  const page = Object.assign(sender(17), { mainFrame: {}, send: (_, value) => sent.push(value) })
  const executions = []
  const daemon = {
    async *chatStream (_, __, options) {
      executions.push(options)
      yield { type: 'done', message: { role: 'assistant', content: 'Done' } }
    }
  }
  const prefs = { mode: 'auto', maxParallel: 2, sharedMaxParallel: 4 }
  const state = {
    mainWindow: { webContents: page, isDestroyed: () => false },
    settingsStore: { getAIExecutionPreferences: () => ({ subagents: prefs }) },
    localAgentRegistry: job.registry
  }
  const deniedToolNames = []
  const { handlers, activeChatSessions } = fixture(async () => daemon, activeSurfaceContext, {
    mainState: state, registerTeamRuns: () => job, subagentActive,
    runWithAiRequestWindow: (_, cb) => cb(), canCalibrateModels: () => false, canManageProviderConfig: () => false,
    resolvePluginAuthoringAccess, canRecallOtherConversations,
    getMessageText: v => v, clearModelFailure () {}, recordModelFailure (_, error) { throw new Error(error) },
    resolveAgentRuntimeContext: () => ({ systemPromptSections: [], allowedToolNames: [], deniedToolNames })
  })
  const draft = '加入claudecode演示一下'
  const turn = { mode: 'team', maxParallel: 3, proposals: false, executors: [] }
  let n = 0
  const run = async (intent = draft, selection, senderFrame = page.mainFrame) => {
    const args = [[{ role: 'user', content: draft }], 'fresh-' + ++n, 'demo']
    args[6] = 'auto'
    args[19] = intent
    args[22] = selection
    sent.length = 0
    executions.length = 0
    await handlers.get('ai:chatStream')({ sender: page, senderFrame }, ...args)
    assert.equal(activeChatSessions.size, 0)
    return executions.at(0)
  }
  for (const text of [draft, '多排几个claudecode不同角度去找一下这次改动有什么风险', '继续派一下调查',
    '不要使用 OpenCode', '演示控制4个claudecode并发的演示', '解释一下为什么报错']) {
    const live = await run(text)
    assert.deepEqual(live.subagents, prefs)
    assert.deepEqual(live.localTeam.executors, ['codex', 'claude', 'opencode'])
    assert.deepEqual(live.localTeam.requested, [])
    assert.equal(live.localTeam.aiSelection, true)
    assert.equal(live.localTeam.proposals, false)
    assert.equal(live.approvalIntent, text)
    assert.equal(live.authMode, 'review')
  }
  const explicit = { ...turn, executors: [{ kind: 'claude' }] }
  const byAI = await run('接着查', { ...turn, aiSelection: true })
  assert.equal(byAI.subagents.mode, 'team')
  assert.deepEqual(byAI.localTeam.executors, ['codex', 'claude', 'opencode'])
  assert.deepEqual(byAI.localTeam.requested, [])
  const manual = await run('检查下结果', { ...explicit, aiSelection: true })
  assert.deepEqual(manual.localTeam.requested, ['claude'])
  assert.equal(manual.localTeam.aiSelection, false)
  assert.equal(manual.subagents.mode, 'team')
  const managed = await run('/team 自行分配')
  assert.equal(managed.subagents.mode, 'team')
  assert.deepEqual(managed.localTeam.requested, [])
  assert.deepEqual(managed.localTeam.executors, ['codex', 'claude', 'opencode'])
  assert.equal((await run('')).localTeam, undefined, 'never infer from a prior message')
  assert.equal((await run(draft, turn)).localTeam, undefined, 'deselected')
  assert.equal((await run(draft, undefined, {})).localTeam, undefined, 'subframe')
  deniedToolNames.push('spawn_subagents')
  assert.equal((await run()).localTeam, undefined)
  assert.equal(await run(draft, explicit), undefined)
  assert.equal(sent.at(-1).error, 'team.delegationUnavailable')
  deniedToolNames.pop()
  job.registry.installedNames = () => []
  assert.equal((await run()).localTeam, undefined)
  assert.equal(await run(draft, explicit), undefined)
  assert.equal(sent.at(-1).error, 'team.executorMissing')
  prefs.mode = 'off'
  assert.equal((await run()).localTeam, undefined)
  assert.equal(await run(draft, explicit), undefined)
  assert.equal(sent.at(-1).error, 'team.disabled')
  assert.deepEqual(await job.invoked(), [])
})

test('a managed chat survives a committed navigation, ignores the old sender and finishes in the journal', async t => {
  const job = await teamFixture(t)
  const page = Object.assign(sender(17), { mainFrame: {}, send () { throw new Error('Old document received a message') } })
  const dispatched = Promise.withResolvers()
  const complete = Promise.withResolvers()
  const task = makeTask()
  const daemon = {
    async *chatStream (_, __, options) {
      const session = options.teamSession
      const emit = (task, seq) => session.observe({ streamId: root, kind: 'subagent_update', task, callId: 'batch', seq })
      emit({ ...task, status: 'running' }, 1)
      dispatched.resolve(options)
      await complete.promise
      const submission = { ...task, status: 'completed', result: 'Delivered' }
      emit(submission, 2)
      emit(reviewed(submission), 3)
      yield { type: 'done', message: { role: 'assistant', content: 'Recovered report' } }
    }
  }
  const state = {
    mainWindow: { webContents: page, isDestroyed: () => false },
    settingsStore: { getAIExecutionPreferences: () => ({ subagents: { mode: 'auto', maxParallel: 3, sharedMaxParallel: 8 } }) }
  }
  const { handlers, activeChatSessions } = fixture(async () => daemon, activeSurfaceContext, {
    mainState: state, registerTeamRuns: () => job, subagentActive,
    runWithAiRequestWindow: (_, cb) => cb(),
    canCalibrateModels: () => false, canManageProviderConfig: () => false,
    resolvePluginAuthoringAccess, canRecallOtherConversations,
    getMessageText: v => v, clearModelFailure () {}, recordModelFailure (_, error) { throw new Error(error) },
    resolveAgentRuntimeContext: () => ({ systemPromptSections: [], allowedToolNames: [], deniedToolNames: [] })
  })
  const args = [[], 'managed', 'ordinary']
  args[19] = '按放羊方式检查'
  args[22] = { mode: 'team', maxParallel: 36, sharedMaxParallel: 240, executors: [], proposals: false }
  const run = handlers.get('ai:chatStream')({ sender: page, senderFrame: page.mainFrame }, ...args)
  const options = await Promise.race([dispatched.promise, run.then(() => assert.fail('Never reached chatStream'))])
  assert.deepEqual(options.subagents, { mode: 'team', maxParallel: 3, sharedMaxParallel: 8 })
  const session = options.teamSession
  const changeMode = handlers.get('ai:updateSessionAuthMode')
  assert.equal((await changeMode({ sender: page, senderFrame: {} }, 'managed', 'auto')).updated, false)
  assert.equal((await changeMode({ sender: page, senderFrame: page.mainFrame }, 'managed', 'review')).updated, true)
  assert.equal(session.detached, false)
  page.emit('did-navigate')
  assert.equal(session.detached, true)
  assert.equal(activeChatSessions.get('managed').abortController.signal.aborted, false)
  assert.equal(job.journal.live().length, 1)
  assert.equal(job.journal.list('ordinary', page.id)[0].sessionId, undefined)
  assert.equal(await handlers.get('ai:controlSubagent')({ sender: sender(33) }, 'managed', task.taskId, { type: 'stop' }), false)
  complete.resolve()
  await run
  assert.equal(activeChatSessions.size, 0)
  assert.equal(job.journal.live().length, 0)
  const recovered = job.journal.read('ordinary', root, 32)
  assert.equal(recovered.run.status, 'completed')
  assert.equal(recovered.run.report, 'Recovered report')
  assert.equal(recovered.run.backgroundReport, true)
  assert.equal(job.journal.list('ordinary', 32)[0].backgroundReport, true)
  assert.equal(recovered.records.at(-2).task.assignment.review.decision, 'accept')
  assert.equal(recovered.run.sessionId, undefined)
})

test('only the main frame can load, save and manage a private companion transcript and its logs', async t => {
  const page = Object.assign(sender(1), { mainFrame: {} })
  const secondary = Object.assign(sender(2), { mainFrame: {} })
  const owner = { sender: page, senderFrame: page.mainFrame }
  const id = 'wb-companion-local'
  const privateRow = { id, title: 'Private', messages: [] }
  const publicRow = { id: 'ordinary', title: 'Public', messages: [] }
  const list = () => [privateRow, publicRow]
  const reads = []
  const writes = []
  const get = key => { reads.push(key); return list().find(row => row.id === key) }
  const change = key => { writes.push(key); return true }
  const { handlers } = fixture(() => assert.fail('unexpected harness request'), activeSurfaceContext, {
    mainState: {
      mainWindow: { webContents: page },
      chatHistory: { list, get, save: row => { change(row.id); return row }, delete: change, updateMetadata: change, rename: change },
      aiLogStore: { listConversations: list, getConversation: get, deleteConversation: change }
    },
    scheduleConversationCatalogSave () {}, scheduleConversationCatalogSync () {}
  })
  for (const other of [{ sender: page, senderFrame: {} }, { sender: secondary, senderFrame: secondary.mainFrame }]) {
    assert.deepEqual(await handlers.get('conversations:list')(other), [publicRow])
    assert.deepEqual(await handlers.get('settings:listAILogConversations')(other), [publicRow])
    for (const variant of [id, id.toUpperCase(), [id], 'catalog']) {
      assert.equal(await handlers.get('conversations:get')(other, variant), null)
      assert.equal((await handlers.get('conversations:save')(other, { ...privateRow, id: variant })).success, false)
      assert.equal((await handlers.get('conversations:rename')(other, variant, 'oops')).success, false)
      assert.equal((await handlers.get('conversations:updateMetadata')(other, variant, {})).success, false)
      assert.equal(await handlers.get('conversations:delete')(other, variant), false)
      assert.equal(await handlers.get('settings:getAILogConversation')(other, variant), null)
      assert.equal(await handlers.get('settings:deleteAILogConversation')(other, variant), false)
    }
    assert.equal(await handlers.get('settings:getAILogConversation')(other, 'wb.-companion-local'), null)
  }
  for (const extra of [{ channelBindingId: 'external' }, { groupId: 'room' }]) {
    assert.equal((await handlers.get('conversations:save')(owner, { ...privateRow, ...extra })).success, false)
  }
  assert.equal((await handlers.get('conversations:save')(owner, privateRow, { count: 0 })).success, false)
  assert.deepEqual(reads, [])
  assert.deepEqual(writes, [])
  assert.deepEqual(await handlers.get('conversations:list')(owner), list())
  assert.deepEqual(await handlers.get('conversations:get')(owner, id), privateRow)
  assert.deepEqual(await handlers.get('settings:getAILogConversation')(owner, id), privateRow)
  assert.equal((await handlers.get('conversations:save')(owner, privateRow)).success, true)
  assert.equal(await handlers.get('conversations:delete')(owner, id), true)
  assert.deepEqual(writes, [id, id])
})

test('only a local primary chat can deliver a task and its recipient cannot repeat or escalate the delegation', async t => {
  const userData = await mkdtemp(path.join(tmpdir(), 'wb-handoff-ipc-'))
  t.after(() => rm(userData, { recursive: true, force: true }))
  const calls = []
  const delivered = []
  const learned = []
  const page = Object.assign(sender(1), { mainFrame: {}, send (name, item) { if (name === 'conversations:task') delivered.push(item) } })
  const local = { sender: page, senderFrame: page.mainFrame }
  const { handlers } = fixture(async () => ({
    chatStream (_, __, options) {
      calls.push(options)
      return [{ type: 'done', message: { role: 'assistant', content: 'Done' } }]
    }
  }), activeSurfaceContext, {
    app: { getPath: () => userData, getAppPath: () => '/tmp/worldbase' },
    clearModelFailure () {},
    mainState: {
      mainWindow: { webContents: page, isDestroyed: () => false },
      rustHarness: { ingestMemory: async record => { learned.push(record.sourceConversationId) } },
      settingsStore: { getAIExecutionPreferences: () => ({ subagents: { mode: 'off' } }) },
      chatHistory: { list: () => [
        { id: 'source', title: 'Source' }, { id: 'target', title: 'Target' }, { id: 'wb-companion-local', title: 'Companion' }
      ] }
    },
    registerTeamRuns: () => ({ journal: { live: () => [] } }),
    runWithAiRequestWindow: (_, run) => run(), canCalibrateModels: () => false, canManageProviderConfig: () => false,
    resolveAgentRuntimeContext: ({ agentId }) => ({
      memoryScopes: [{ scopeType: 'user', scopeId: 'local-user' }],
      systemPromptSections: [], allowedToolNames: agentId === 'restricted' ? ['manage_app_settings'] : [],
      deniedToolNames: agentId === 'deny' ? ['search_conversations'] : ['delete_workspace_file']
    }),
    resolvePluginAuthoringAccess, canRecallOtherConversations, isDocumentFile, subagentActive,
    getMessageText: value => value, recordModelFailure (_, error) { throw new Error(error) }
  })
  const chat = handlers.get('ai:chatStream')
  const names = options => options.customTools?.map(t => t.definition.name) ?? []
  const args = [[], 'session', 'source']
  await chat(local, ...args)
  const origin = calls.shift()
  assert.equal(origin.memoryScopes[0].scopeId, 'local-user')
  for (const entry of [{}, { id: 'invented' }, { updatedAt: 'now' }]) {
    await assert.rejects(handlers.get('memory:save')(local, entry), /existing entry/)
  }
  assert.deepEqual(learned, ['source'])
  assert.ok(!origin.systemPromptSections.includes(COMPANION_PROMPT))
  await chat(local, [], 'personal-session', 'wb-companion-local')
  const personal = calls.shift()
  assert.ok(personal.systemPromptSections.includes(COMPANION_PROMPT))
  assert.deepEqual(names(personal), names(origin))
  const companionTool = personal.customTools.find(t => t.definition.name === 'manage_conversations')
  assert.ok(companionTool.definition.parameters.properties.action.enum.includes('overview'))
  const secondary = Object.assign(sender(7), { mainFrame: {}, send () {} })
  for (const other of [{ sender: page, senderFrame: {} }, { sender: secondary, senderFrame: secondary.mainFrame }]) {
    await assert.rejects(chat(other, [], 'nonprimary-session', 'wb-companion-local'), /Invalid companion conversation route/)
    await chat(other, [], 'nonprimary-session', 'ordinary')
    const remote = calls.shift()
    assert.ok(!remote.systemPromptSections.includes(COMPANION_PROMPT))
    assert.equal(remote.crossConversationRecall, false)
    assert.deepEqual(remote.memoryScopes, [])
    assert.deepEqual(names(remote), [])
  }
  for (const index of [9, 10]) {
    const named = [[], 'nonprivate', 'wb-companion-local']
    named[index] = 'external'
    await assert.rejects(chat(local, ...named), /Invalid companion conversation route/)
  }
  await assert.rejects(chat(local, [], 'handoff-invalid', 'wb-companion-local'), /Invalid companion conversation route/)
  assert.deepEqual(names(origin).sort(), ['manage_app_settings', 'manage_canvas', 'manage_conversations', 'manage_image_library',
    'manage_launcher', 'manage_long_term_goals', 'manage_scheduled_tasks'])
  for (const id of ['bot:goal', 'side-chat-1', undefined]) {
    await chat(local, [], 'session', id)
    assert.deepEqual(names(calls.shift()), [])
  }
  await chat({ sender: page, senderFrame: {} }, ...args)
  assert.deepEqual(names(calls.shift()), [])
  args[8] = 'restricted'
  await chat(local, ...args)
  assert.deepEqual(names(calls.shift()), ['manage_app_settings'])
  args[8] = 'deny'
  await chat(local, ...args)
  assert.equal(names(calls.shift()).includes('manage_conversations'), false)
  const tool = origin.customTools.find(t => t.definition.name === 'manage_conversations')
  assert.ok(!tool.definition.parameters.properties.action.enum.includes('overview'))
  assert.ok((await tool.handler({ action: 'overview' })).error)
  const { taskId } = await tool.handler({ action: 'dispatch', conversationId: 'target', message: 'Review output' })
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(delivered.length, 1)
  assert.equal(delivered[0].taskId, taskId)
  const overview = handlers.get('conversations:taskOverview')
  assert.deepEqual(await overview({ sender: page, senderFrame: {} }), [])
  assert.deepEqual(await overview({ sender: sender(2) }), [])
  const records = await overview(local)
  assert.equal(records[0].taskId, taskId)
  assert.equal(records[0].status, 'starting')
  assert.doesNotMatch(JSON.stringify(records), /Review output/)
  assert.deepEqual(await companionTool.handler({ action: 'overview' }), { tasks: records, nextOffset: null })
  assert.ok((await companionTool.handler({ action: 'status', taskId })).error)
  assert.ok((await companionTool.handler({ action: 'cancel', taskId })).error)
  const request = [[{ role: 'user', content: 'Review output' }], taskId, 'target', undefined, undefined, undefined, 'auto']
  await assert.rejects(chat({ sender: page, senderFrame: {} }, ...request), /Invalid conversation task route/)
  const beforeHandoff = learned.length
  await chat(local, ...request)
  const receiver = calls.shift()
  assert.equal(learned.length, beforeHandoff)
  assert.ok(!receiver.systemPromptSections.includes(COMPANION_PROMPT))
  assert.equal(receiver.crossConversationRecall, false)
  assert.deepEqual(names(receiver), [])
  assert.equal(receiver.authMode, 'strict')
  assert.equal(receiver.approvalIntent, '')
  assert.ok(receiver.deniedToolNames.includes('delete_workspace_file'))
  assert.ok(receiver.deniedToolNames.includes('manage_conversations'))
  assert.ok(receiver.deniedToolNames.includes('manage_canvas'))
  assert.deepEqual(receiver.memoryScopes, [])
  assert.ok(receiver.deniedToolNames.includes('memory_add'))
  assert.ok(receiver.deniedToolNames.includes('memory_delete'))
  assert.equal((await overview(local))[0].status, 'running')
  await assert.rejects(chat(local, ...request), /expired/)
  page.close()
})
