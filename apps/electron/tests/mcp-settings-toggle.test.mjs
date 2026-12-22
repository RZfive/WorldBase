import assert from 'node:assert/strict'
import test from 'node:test'
import './register-ts-hooks.mjs'
import { reactive } from 'vue'
import { flush, loadSetupComponent, rendererFixture } from './helpers/renderer-fixture.mjs'

// The Settings > MCP panel must let a user disable a server, bring it back,
// and reconnect a disconnected one without opening the editor. Enabling and
// disabling go through saveMcpServers (the main process re-applies the
// catalog); connecting goes through the per-server refresh.

const MCPSettingsPanel = await loadSetupComponent(new URL('../src/renderer/components/settings/MCPSettingsPanel.vue', import.meta.url))

function serverConfig (overrides = {}) {
  return {
    id: 'srv-1',
    name: 'Filesystem',
    enabled: true,
    transport: 'stdio',
    command: 'npx',
    args: [],
    cwd: '',
    env: {},
    url: '',
    headers: {},
    timeoutMs: 15000,
    ...overrides
  }
}

function snapshot (config, status, extra = {}) {
  return {
    id: config.id,
    name: config.name,
    enabled: config.enabled,
    transport: config.transport,
    status,
    updatedAt: null,
    tools: [],
    resources: [],
    prompts: [],
    capabilities: { tools: false, resources: false, prompts: false },
    ...extra
  }
}

function mountPanel (t, { servers, statusFor, onRefresh, initialServerId, getMcpServers }) {
  const fixture = rendererFixture(t)
  let saved = servers
  const calls = { save: [], refresh: [], disconnect: [] }
  const state = () => ({ servers: saved.map(server => snapshot(server, statusFor(server))), updatedAt: 'now' })
  fixture.window.electronAPI = {
    getMcpServers: getMcpServers || (async () => saved),
    getMcpState: async () => state(),
    saveMcpServers: async (next) => { calls.save.push(next); saved = next; return { success: true } },
    refreshMcpServer: async (serverId) => {
      calls.refresh.push(serverId)
      return onRefresh(serverId, saved)
    },
    disconnectMcpServer: async (serverId) => {
      calls.disconnect.push(serverId)
      return snapshot(saved.find(server => server.id === serverId), 'disconnected')
    },
    onMcpStateChanged: () => () => {}
  }
  const mounted = fixture.mount(MCPSettingsPanel, { initialServerId })
  return { ...mounted, window: fixture.window, calls, savedServers: () => saved }
}

test('toggle disables an enabled server and re-enables it from the server row', async t => {
  const enabledStatus = new Map([['srv-1', 'connected']])
  const panel = mountPanel(t, {
    servers: [serverConfig()],
    statusFor: server => (server.enabled ? enabledStatus.get(server.id) : 'disconnected'),
    onRefresh: () => { throw new Error('toggle must not go through refresh') }
  })
  await flush()
  assert.equal(panel.state.selectedConfig.enabled, true)
  assert.equal(panel.state.selectedIsLive, true)

  await panel.state.toggleSelectedEnabled()
  assert.equal(panel.calls.save.length, 1)
  assert.equal(panel.calls.save[0][0].enabled, false)
  assert.equal(panel.state.selectedConfig.enabled, false)
  assert.equal(panel.state.selectedSnapshot.status, 'disconnected')
  assert.equal(panel.state.selectedIsLive, false)
  assert.equal(panel.state.statusMessage, '已禁用 Filesystem')

  await panel.state.toggleSelectedEnabled()
  assert.equal(panel.calls.save.length, 2)
  assert.equal(panel.calls.save[1][0].enabled, true)
  assert.equal(panel.savedServers()[0].enabled, true)
  assert.equal(panel.state.selectedConfig.enabled, true)
  assert.equal(panel.state.selectedSnapshot.status, 'connected')
  assert.equal(panel.state.selectedIsLive, true)
  assert.equal(panel.state.statusMessage, '已启用 Filesystem')
})

test('a failed save rolls the toggle back to the persisted enabled flag', async t => {
  const panel = mountPanel(t, {
    servers: [serverConfig()],
    statusFor: () => 'connected',
    onRefresh: () => { throw new Error('unused') }
  })
  await flush()
  panel.window.electronAPI.saveMcpServers = async () => { throw new Error('disk full') }

  await panel.state.toggleSelectedEnabled()
  assert.equal(panel.state.selectedConfig.enabled, true)
  assert.equal(panel.state.selectedIsLive, true)
  assert.match(panel.state.statusMessage, /disk full/)
})

test('a failed add keeps the draft for retry without adding a server to the list', async t => {
  const panel = mountPanel(t, { servers: [], statusFor: () => 'disconnected' })
  await flush()
  panel.state.startAdd()
  Object.assign(panel.state.draft, { name: 'Docs', command: 'docs-server' })
  const save = panel.window.electronAPI.saveMcpServers
  panel.window.electronAPI.saveMcpServers = async () => { throw new Error('disk full') }

  await panel.state.saveDraft()
  assert.match(panel.state.statusMessage, /disk full/)
  assert.equal(panel.state.serverCards.length, 0)
  assert.equal(panel.state.editing, true)
  assert.equal(panel.state.draft.command, 'docs-server')

  panel.window.electronAPI.saveMcpServers = save
  await panel.state.saveDraft()
  assert.equal(panel.savedServers().length, 1)
  assert.equal(panel.state.selectedConfig.name, 'Docs')
  assert.equal(panel.state.editing, false)
  assert.equal(panel.state.draft, null)
})

test('cancelling a failed edit leaves the original server intact on the next save', async t => {
  const panel = mountPanel(t, { servers: [serverConfig()], statusFor: () => 'disconnected' })
  await flush()
  panel.state.startEdit()
  panel.state.draft.name = 'Unsaved'
  const save = panel.window.electronAPI.saveMcpServers
  panel.window.electronAPI.saveMcpServers = async () => ({ success: false })

  await panel.state.saveDraft()
  assert.match(panel.state.statusMessage, /保存 MCP 配置失败/)
  assert.equal(panel.state.draft?.name, 'Unsaved')
  panel.state.cancelEdit()
  panel.window.electronAPI.saveMcpServers = save
  await panel.state.toggleSelectedEnabled()
  assert.equal(panel.savedServers()[0].name, 'Filesystem')
})

test('a failed delete keeps the selected server in the list', async t => {
  const panel = mountPanel(t, { servers: [serverConfig()], statusFor: () => 'connected' })
  await flush()
  panel.window.confirm = () => true
  panel.window.electronAPI.saveMcpServers = async () => { throw new Error('disk full') }

  await panel.state.deleteSelected()
  assert.equal(panel.state.selectedConfig?.id, 'srv-1')
  assert.equal(panel.state.serverCards.length, 1)
  assert.match(panel.state.statusMessage, /disk full/)
})

test('a status refresh failure does not undo a successful save', async t => {
  const panel = mountPanel(t, { servers: [serverConfig()], statusFor: () => 'connected' })
  await flush()
  panel.window.electronAPI.getMcpState = async () => { throw new Error('offline') }

  await panel.state.toggleSelectedEnabled()
  assert.equal(panel.savedServers()[0].enabled, false)
  assert.equal(panel.state.selectedConfig.enabled, false)
  assert.match(panel.state.statusMessage, /刷新 MCP 状态失败.*offline/)
})

test('connect reconnects a disconnected but enabled server through the per-server refresh', async t => {
  const config = serverConfig()
  const panel = mountPanel(t, {
    servers: [config],
    statusFor: () => 'disconnected',
    onRefresh: (serverId, saved) => snapshot(saved.find(server => server.id === serverId), 'connected', { updatedAt: 'now' })
  })
  await flush()
  assert.equal(panel.state.selectedIsLive, false)

  await panel.state.connectSelected()
  assert.deepEqual(panel.calls.refresh, ['srv-1'])
  assert.equal(panel.calls.save.length, 0)
  assert.equal(panel.state.selectedSnapshot.status, 'connected')
  assert.equal(panel.state.selectedIsLive, true)
  assert.equal(panel.state.statusMessage, '已连接 Filesystem')

  await panel.state.disconnectSelected()
  assert.deepEqual(panel.calls.disconnect, ['srv-1'])
  assert.equal(panel.state.selectedSnapshot.status, 'disconnected')
  assert.equal(panel.state.selectedIsLive, false)
})

test('connect surfaces a snapshot-level error instead of reporting success', async t => {
  const panel = mountPanel(t, {
    servers: [serverConfig()],
    statusFor: () => 'disconnected',
    onRefresh: (serverId, saved) => snapshot(saved.find(server => server.id === serverId), 'error', { error: 'spawn npx ENOENT' })
  })
  await flush()

  await panel.state.connectSelected()
  assert.equal(panel.state.selectedSnapshot.status, 'error')
  assert.equal(panel.state.selectedIsLive, false)
  assert.match(panel.state.statusMessage, /spawn npx ENOENT/)
})

test('connect is a no-op for a disabled server; the toggle is the way back', async t => {
  const panel = mountPanel(t, {
    servers: [serverConfig({ enabled: false })],
    statusFor: () => 'disconnected',
    onRefresh: () => { throw new Error('refresh must not run for a disabled server') }
  })
  await flush()

  await panel.state.connectSelected()
  assert.equal(panel.calls.refresh.length, 0)
  assert.equal(panel.state.selectedIsLive, false)
})

test('a failed initial load prevents adding a server over an unread list and allows retry', async t => {
  const existing = serverConfig()
  const panel = mountPanel(t, {
    servers: [existing],
    statusFor: () => 'connected',
    getMcpServers: async () => { throw new Error('read failed') }
  })
  await flush()
  assert.match(panel.state.loadError, /read failed/)
  panel.state.startAdd()
  assert.equal(panel.state.draft, null)
  assert.equal(panel.calls.save.length, 0)
  panel.window.electronAPI.getMcpServers = async () => [existing]
  await panel.state.loadData()
  assert.equal(panel.state.loadError, '')
  assert.equal(panel.state.selectedConfig.id, existing.id)
})

test('invalid URLs, timeout and malformed maps keep the draft; header values can contain equals signs', async t => {
  const panel = mountPanel(t, { servers: [], statusFor: () => 'connected' })
  await flush()
  panel.state.startAdd()
  const draft = panel.state.draft
  Object.assign(draft, { name: 'Docs', transport: 'streamable-http', url: 'file:///tmp/info' })
  await panel.state.saveDraft()
  assert.equal(panel.state.invalid.field, 'url')
  draft.url = 'https://docs.example.test/mcp'
  draft.headersText = 'Authorization=abc=\nauthorization=xyz'
  await panel.state.saveDraft()
  assert.equal(panel.state.invalid.field, 'headersText')
  assert.equal(panel.state.invalid.line, 2)
  draft.headersText = 'Authorization=Bearer abc=='
  draft.timeoutMs = 99
  await panel.state.saveDraft()
  assert.equal(panel.state.invalid.field, 'timeoutMs')
  draft.timeoutMs = 15000
  draft.transport = 'stdio'
  draft.command = 'node'
  draft.envText = 'missing-key-value'
  await panel.state.saveDraft()
  assert.equal(panel.state.invalid.field, 'envText')
  assert.equal(panel.calls.save.length, 0)
  draft.envText = 'X=foo=bar'
  draft.transport = 'sse'
  await panel.state.saveDraft()
  assert.deepEqual(panel.savedServers()[0].headers, { Authorization: 'Bearer abc==' })
  assert.equal(panel.state.draft, null)
})

test('refresh cannot silently report an error snapshot as successful', async t => {
  const config = serverConfig()
  const panel = mountPanel(t, {
    servers: [config],
    statusFor: () => 'connected',
    onRefresh: () => snapshot(config, 'error', { error: 'offline' })
  })
  await flush()
  await panel.state.refreshSelected()
  assert.equal(panel.state.statusError, true)
  assert.match(panel.state.statusMessage, /offline/)
  assert.equal(panel.state.selectedIsLive, false)
})

function remoteSkill (uri = 'skill://acme/review/SKILL.md') {
  return {
    id: 'mcp-skill:7372762d31:' + uri, name: 'review', uri, description: 'Audit changes',
    files: [], dynamic: true, revision: 'rev'
  }
}

test('origin deep link, server filters and search work with missing or partial skill catalogs', async t => {
  const docs = serverConfig({ id: 'docs', name: 'Z Docs', transport: 'sse', url: 'https://u:pass@docs.test/path?token=test' })
  const panel = mountPanel(t, {
    servers: [serverConfig(), docs, serverConfig({ id: 'disabled', enabled: false })],
    initialServerId: 'docs',
    statusFor: () => 'connected'
  })
  await flush()
  assert.equal(panel.state.selectedConfig.id, 'docs')
  panel.state.mergeServerSnapshot(snapshot(docs, 'connected', {
    skills: [remoteSkill()], skillsError: 'One entry failed', tools: [{ name: 'get_docs', localName: 'mcp__get_docs' }]
  }))
  panel.state.filter = 'attention'
  assert.deepEqual(panel.state.filteredServers.map(item => item.config.id), ['docs'])
  assert.equal(panel.state.filteredServers[0].target, 'https://docs.test')
  panel.state.filter = 'disabled'
  assert.deepEqual(panel.state.filteredServers.map(item => item.config.id), ['disabled'])
  panel.state.clearFilters()
  for (const term of ['REVIEW', 'acme', 'mcp__get_docs']) {
    panel.state.search = term
    assert.deepEqual(panel.state.filteredServers.map(item => item.config.id), ['docs'])
  }
  panel.state.mergeServerSnapshot(snapshot(docs, 'disconnected', { skills: [remoteSkill()] }))
  panel.state.search = 'review'
  assert.equal(panel.state.filteredServers.length, 0)
})

test('URI lookup checks server capability and identity and merges the updated snapshot', async t => {
  const config = serverConfig()
  const panel = mountPanel(t, { servers: [config], statusFor: () => 'connected' })
  await flush()
  const skill = remoteSkill('github://team/docs/review/SKILL.md')
  const initial = snapshot(config, 'connected', { skills: [], capabilities: { resources: true, skills: true } })
  const calls = []
  panel.window.electronAPI.lookupMcpSkill = async (...args) => {
    calls.push(args)
    return { ...initial, skills: [skill] }
  }
  await assert.rejects(panel.state.lookupSkill(skill.uri))
  assert.equal(calls.length, 0)
  panel.state.mergeServerSnapshot(initial)
  await panel.state.lookupSkill(skill.uri)
  assert.deepEqual(calls, [[config.id, skill.uri]])
  assert.equal(panel.state.selectedSnapshot.skills[0].uri, skill.uri)
  panel.window.electronAPI.lookupMcpSkill = async () => ({ ...initial, id: 'other' })
  await assert.rejects(panel.state.lookupSkill(skill.uri))
  assert.equal(panel.state.selectedSnapshot.id, config.id)
  assert.equal(panel.state.busy, false)
})

const MCPServerCatalog = await loadSetupComponent(new URL('../src/renderer/components/settings/MCPServerCatalog.vue', import.meta.url))

test('a skill lookup rejects incomplete URIs and surfaces a newly found entry above same-name skills', async t => {
  const fixture = rendererFixture(t)
  const server = reactive(snapshot(serverConfig(), 'connected', {
    skills: [remoteSkill()], capabilities: { resources: true, skills: true }
  }))
  const calls = []
  const { state } = fixture.mount(MCPServerCatalog, {
    snapshot: server, busy: false, focusSkills: true, search: '',
    lookupSkill: async uri => {
      calls.push(uri)
      server.skills.push(remoteSkill(uri))
    }
  })
  assert.equal(state.active, 'skills')
  state.uri = 'review'
  await state.lookup()
  assert.match(state.lookupError, /SKILL\.md/)
  assert.deepEqual(calls, [])
  const uri = 'github://team/docs/review/SKILL.md'
  state.uri = ' ' + uri + ' '
  await state.lookup()
  assert.equal(state.lookupError, '')
  assert.equal(state.entries[0].uri, uri)
  assert.equal(state.entries.length, 2)
  assert.deepEqual(calls, [uri])
  state.query = 'acme'
  assert.equal(state.entries.length, 1)
  assert.equal(state.entries[0].uri, 'skill://acme/review/SKILL.md')
})

test('server search brings a matching tool into view even beyond the first page', t => {
  const fixture = rendererFixture(t)
  const tools = Array.from({ length: 100 }, (_, i) => ({ name: 'tool-' + i, localName: 'local_' + i }))
  const { state } = fixture.mount(MCPServerCatalog, {
    snapshot: snapshot(serverConfig(), 'connected', { skills: [remoteSkill()], tools }),
    busy: false, focusSkills: false, search: 'local_93', lookupSkill: async () => {}
  })
  assert.equal(state.active, 'tools')
  assert.ok(state.visibleCount < tools.length)
  assert.equal(state.entries[0].name, 'tool-93')
  assert.equal(tools[0].name, 'tool-0')
})

test('switching transports cannot overwrite saved values with a half-edited hidden field', async t => {
  const config = serverConfig({ env: { KEY: 'kept' } })
  const panel = mountPanel(t, { servers: [config], statusFor: () => 'connected' })
  await flush()
  panel.state.startEdit()
  Object.assign(panel.state.draft, { envText: 'X=changed\ninvalid', transport: 'sse', url: 'https://example.org/mcp' })
  await panel.state.saveDraft()
  assert.deepEqual(panel.savedServers()[0].env, { KEY: 'kept' })
})

test('an in-flight lookup cannot restore a disconnected server', async t => {
  const config = serverConfig()
  const panel = mountPanel(t, { servers: [config], statusFor: () => 'connected' })
  await flush()
  const connected = snapshot(config, 'connected', { capabilities: { resources: true, skills: true } })
  const skill = remoteSkill()
  panel.state.mergeServerSnapshot(connected)
  panel.window.electronAPI.lookupMcpSkill = async () => {
    panel.state.mergeServerSnapshot(snapshot(config, 'disconnected'))
    return { ...connected, skills: [skill] }
  }
  await assert.rejects(panel.state.lookupSkill(skill.uri))
  assert.equal(panel.state.selectedSnapshot.status, 'disconnected')
  assert.equal(panel.state.busy, false)
})
