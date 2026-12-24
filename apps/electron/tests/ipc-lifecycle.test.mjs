import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { readFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import test from 'node:test'
import { transform } from 'esbuild'
import './register-ts-hooks.mjs'
import { onRendererGone } from '../src/main/renderer-lifetime.ts'
import { DocumentFileWatcher } from '../electron/main-process/document-file-watcher.ts'
import { activeSurfaceContext } from '../src/main/ai-harness/active-surface.ts'
import { isSideChatId } from '../src/shared/conversation-metadata.ts'
import { canRecallOtherConversations } from '../electron/main-process/chat-message-utils.ts'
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
    app: { getPath: () => '/tmp' },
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
    registerCreativeCanvasAgentIpc () {},
    registerLightAppAgentIpc () {},
    registerComputerUsePermissionIpc () {},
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
    normalizeAuthMode: () => 'strict',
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
  const harness = {
    chatStream (_messages, _progress, options) { calls.push(options); return [] }
  }
  const { handlers } = fixture(async () => harness, activeSurfaceContext, {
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
  const page = sender(1)
  for (const route of ['direct', 'channel', 'side', 'restricted', 'denied', 'anonymous']) {
    const id = route === 'side' ? 'side-chat-tab' : route === 'anonymous' ? undefined : 'local-chat'
    const args = [[], 'session', id]
    if (route === 'restricted' || route === 'denied') args[8] = route
    if (route === 'channel') args[10] = 'external'
    args[20] = route === 'side'
    await handlers.get('ai:chatStream')({ sender: page }, ...args)
    assert.equal(calls.shift()?.crossConversationRecall, route === 'direct', route)
  }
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

test('destroyed guest pages release logs, requests, themes and failed debugger queues', async () => {
  const f = fixture()
  const host = sender(1)
  for (let id = 2; id < 502; id++) {
    const page = Object.assign(sender(id), { hostWebContents: host, debugger: { isAttached: () => true } })
    f.guests.set(id, page)
    const details = { webContentsId: id, id: 11, timestamp: 1, url: 'https://example.com/' }
    let released = false
    f.network.start(details, () => { released = true })
    assert.ok(released)
    f.network.complete(details)
    f.network.start({ ...details, id: 12 }, () => {})
    assert.equal(f.browserNetworkLogs.size, 1)
    assert.equal(f.browserNetworkRequestStarts.size, 1)
    await assert.rejects(f.handlers.get('pageAutomation:setTheme')({ sender: host },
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
