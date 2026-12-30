import assert from 'node:assert/strict'
import test from 'node:test'
import { ElectronToolRegistry } from '../src/main/ai-harness/electron-tool-registry.ts'
import { PermissionEngine } from '../src/main/ai-host/agent/permissions/permission-engine.ts'
import { toolInteractCurrentPage, toolReadCurrentPage } from '../src/main/ai-host/agent/tools/tool-active-page.ts'
import { toolManageWorkspaceTabs } from '../src/main/ai-host/agent/tools/tool-manage-workspace-tabs.ts'
import { toolOpenWorkspaceTab } from '../src/main/ai-host/agent/tools/tool-open-workspace-tab.ts'
import { validateAiBrowserTarget } from '../src/shared/web-target-validation.ts'

function createEngine (authMode, { delegated = false } = {}) {
  return new PermissionEngine({
    delegated,
    getMainWindow: () => null,
    getSessionState: () => ({
      createdProjectId: null,
      targetProjectId: null,
      authMode,
      conversationId: 'page-security-test',
      sessionId: 'page-security-test-session'
    })
  })
}

test('strict and review modes allow page reads but require confirmation for mutations', async () => {
  for (const authMode of ['strict', 'review']) {
    const engine = createEngine(authMode)

    const read = await engine.check('read_current_page', {})
    assert.deepEqual(read, { allowed: true, reason: 'Read-only tool', askedUser: false })

    for (const tool of ['fill_current_page_form', 'interact_current_page']) {
      const result = await engine.check(tool, {})
      assert.equal(result.askedUser, true, `${tool} must ask in ${authMode} mode`)
      assert.equal(result.reason, 'High-risk tool requires confirmation')
      // No window is available in this test, so the simulated prompt denies.
      assert.equal(result.allowed, false)
    }
  }
})

test('auto mode approves page tools without prompting, including explicit ask rules', async () => {
  const engine = createEngine('auto')
  engine.addRule({ tool: 'fill_current_page_form', decision: 'ask' })
  for (const tool of ['read_current_page', 'fill_current_page_form', 'interact_current_page']) {
    const result = await engine.check(tool, {})
    assert.equal(result.allowed, true, tool)
    assert.equal(result.askedUser, false, tool)
    assert.equal(result.reason, 'Automatic execution')
  }
})

test('explicit denials override page reads, wildcard allows and automatic execution', async () => {
  for (const authMode of ['strict', 'review', 'auto']) {
    const engine = createEngine(authMode)
    engine.addRule({ tool: '*', decision: 'allow' })
    for (const tool of ['read_current_page', 'fill_current_page_form', 'interact_current_page']) {
      const rule = { tool, decision: 'deny' }
      engine.addRule(rule)
      assert.deepEqual(await engine.check(tool, {}), {
        allowed: false, askedUser: false, reason: 'Denied by rule', rule
      })
    }
  }
})

test('delegated page tools cannot prompt or use auto mode to evaluate page scripts', async () => {
  const child = createEngine('strict', { delegated: true })
  const form = await child.check('fill_current_page_form', {})
  assert.equal(form.allowed, false)
  assert.equal(form.askedUser, false)

  const autoChild = createEngine('auto', { delegated: true })
  const evaluate = { type: 'evaluate', script: 'document.title' }
  for (const args of [evaluate, { actions: [{ type: 'find', text: 'News' }, evaluate] },
    { action: ' evaluate ' }, { action: 'batch', actions: [{ type: ' evaluate' }] }]) {
    const result = await autoChild.check('interact_current_page', args)
    assert.equal(result.allowed, false)
    assert.equal(result.askedUser, false)
    assert.match(result.reason, /Only the main conversation/)
  }
})

test('AI browser target validation accepts public http and https URLs', () => {
  assert.deepEqual(validateAiBrowserTarget('https://example.com/a'), {
    ok: true,
    url: 'https://example.com/a'
  })
  assert.deepEqual(validateAiBrowserTarget('http://example.com'), {
    ok: true,
    url: 'http://example.com/'
  })
})

test('AI browser target validation accepts public IPv4-embedded transition addresses', () => {
  const accepted = [
    'http://[2002:808:808::]',
    'http://[64:ff9b::808:808]',
    'http://[2001:0:4136:e378:8000:63bf:3fff:fdd2]',
    'http://[::ffff:0:808:808]',
    'http://[::ffff:0:0:808:808]',
    'http://[::ffff:0:0:0:8.8.8.8]',
    'http://[::ffff:8.8.8.8]'
  ]

  for (const raw of accepted) {
    const result = validateAiBrowserTarget(raw)
    assert.equal(result.ok, true, `${raw} must remain allowed`)
  }
})

test('AI browser target validation rejects dangerous schemes and local/private hosts', () => {
  const rejected = [
    'file:///etc/passwd',
    'javascript:alert(1)',
    'data:text/html,x',
    'http://localhost:3000',
    'http://localhost./',
    'http://localhost.localdomain',
    'http://ip6-localhost',
    'http://ip6-loopback',
    'http://localhost4',
    'http://localhost6',
    'http://127.0.0.1',
    'http://10.0.0.1',
    'http://172.16.0.1',
    'http://192.168.1.1',
    'http://169.254.1.1',
    'http://100.64.0.1',
    'http://foo.local',
    'http://foo.internal',
    'http://[::1]',
    'http://[fe80::1]',
    'http://[fd00::1]',
    'http://[fec0::1]',
    'http://[::ffff:127.0.0.1]',
    'http://[::ffff:0:127.0.0.1]',
    'http://[::ffff:0:0:127.0.0.1]',
    'http://[::ffff:0:0:0:127.0.0.1]',
    'http://[2002:7f00:1::]',
    'http://[2002:c0a8:101::]',
    'http://[64:ff9b::127.0.0.1]',
    'http://[64:ff9b::c0a8:101]',
    'http://[2001:0:4136:e378:8000:63bf:80ff:fffe]',
    'http://[2001:0:c0a8:101:8000:63bf:3fff:fdd2]',
    'http://2130706433',
    'http://0.0.0.0'
  ]

  for (const raw of rejected) {
    const result = validateAiBrowserTarget(raw)
    assert.equal(result.ok, false, `${raw} must be rejected`)
    assert.equal(typeof result.reason, 'string', `${raw} must include a reason`)
    assert.ok(result.reason.length > 0, `${raw} must include a non-empty reason`)
  }
})

test('open_workspace_tab rejects unsafe browser targets before sending IPC', async () => {
  const sent = []
  const tool = toolOpenWorkspaceTab({
    getMainWindow: () => ({
      isDestroyed: () => false,
      isMinimized: () => false,
      restore: () => {},
      focus: () => {},
      webContents: {
        send: (...args) => sent.push(args)
      }
    })
  })

  for (const url of ['file:///etc/passwd', 'http://127.0.0.1', 'http://foo.local']) {
    await assert.rejects(
      tool.handler({ kind: 'browser', url }),
      /browser URL rejected/,
      `${url} must be rejected before IPC`
    )
  }
  assert.equal(sent.length, 0)

  const opened = await tool.handler({ kind: 'browser', url: 'https://example.com/a' })
  assert.equal(opened.success, true)
  assert.deepEqual(sent, [[
    'workspace:openTab',
    { kind: 'browser', payload: { url: 'https://example.com/a' } }
  ]])
})

test('browser opens and tab switches stay in the background unless explicitly revealed', async () => {
  const calls = []
  const services = {
    conversationId: 'chat-a',
    getMainWindow: () => { throw new Error('must not restore or focus the shell') },
    openBrowserTab: async (url, conversation) => {
      calls.push([url, conversation])
      return { tabId: 'tab-a', visible: false, ready: true }
    },
    requestWorkspaceTabControl: async request => {
      calls.push(request)
      return { ok: true, action: request.action, tab: { id: request.tabId } }
    }
  }
  const open = toolOpenWorkspaceTab(services).handler
  const manage = toolManageWorkspaceTabs(services).handler
  const unbound = toolOpenWorkspaceTab({ ...services, conversationId: undefined }).handler
  await assert.rejects(unbound({ kind: 'browser', url: 'https://example.org' }), /require a conversation/)
  const emptyId = toolOpenWorkspaceTab({ ...services, openBrowserTab: async () => ({ tabId: '  ' }) }).handler
  await assert.rejects(emptyId({ kind: 'browser', url: 'https://example.org' }), /no tab id/)
  await assert.rejects(open({ kind: 'browser', url: 'http://localhost/' }), /rejected/)
  const result = await open({ kind: 'browser', url: 'https://example.org' })
  assert.equal(result.tab_id, 'tab-a')
  assert.equal(result.visible, false)
  assert.equal(result.ready, true)
  await manage({ action: 'activate', tab_id: 'tab-a' })
  await manage({ action: 'activate', tab_id: 'tab-a', reveal: true })
  await assert.rejects(manage({ action: 'activate', tab_id: 'tab-a', reveal: 'false' }))
  assert.deepEqual(calls, [
    ['https://example.org/', 'chat-a'],
    { action: 'activate', tabId: 'tab-a', conversationId: 'chat-a' },
    { action: 'activate', tabId: 'tab-a', conversationId: 'chat-a', reveal: true }
  ])
})

test('browser fallback sends the request without restoring a minimized window', async () => {
  let sent = false
  const open = toolOpenWorkspaceTab({
    getMainWindow: () => ({
      isDestroyed: () => false, isMinimized: () => true,
      restore: () => assert.fail('restored'), focus: () => assert.fail('focused'),
      webContents: { send: () => { sent = true } }
    })
  }).handler
  await open({ kind: 'browser', url: 'https://example.org/' })
  assert.equal(sent, true)
})

test('observations bind later actions to the original guest without exposing host ids', async () => {
  const calls = []
  const services = {
    conversationId: 'chat',
    async runPageAutomation (request, tabId) {
      if (request.type === 'action') {
        calls.push([request.expectedWebContentsId, request.expectedOrigin, tabId])
        return { ok: true, type: request.action.type }
      }
      const pageTarget = { webContentsId: tabId === 'a' ? 31 : 32, tabId, origin: 'https://example.org' }
      return request.type === 'screenshot'
        ? { pageTarget, dataUrl: 'data:image/png;base64,AAA', width: 640, height: 480 }
        : { pageTarget, textPreview: 'ready', fullTextAvailable: true }
    }
  }
  const read = toolReadCurrentPage(services).handler
  const interact = toolInteractCurrentPage(services).handler
  for (const [tab_id, mode] of [['a', 'interactive'], ['b', 'screenshot']]) {
    const result = await read({ tab_id, mode })
    assert.equal(result.tab_id, tab_id)
    assert.doesNotMatch(JSON.stringify(result), /pageTarget|webContentsId/)
  }
  const click = { action: 'click', x: 5, y: 0, include_snapshot: false }
  await interact({ ...click, expectedWebContentsId: 999 })
  await interact({ ...click, tab_id: 'a' })
  await interact({ ...click, tab_id: 'c' })
  await toolInteractCurrentPage({ ...services }).handler({ ...click, tab_id: 'a' })
  assert.deepEqual(calls, [
    [32, 'https://example.org', 'b'], [31, 'https://example.org', 'a'],
    [undefined, undefined, 'c'], [undefined, undefined, 'a']
  ])
})

test('registered page tools share the implicit tab only within a single run', async () => {
  const actions = []
  let visible = 'a'
  const registry = new ElectronToolRegistry({
    getNativeToolDefinitions: () => [],
    services: {
      getMainWindow: () => null,
      openBrowserTab: async () => ({ tabId: 'c', ready: true, visible: false }),
      requestWorkspaceTabControl: async request => ({
        ok: true, action: request.action, tab: { id: request.tabId, kind: 'browser' },
        tabs: [{ id: visible, kind: 'browser', active: true }]
      }),
      async runPageAutomation (request, tabId) {
        const id = tabId ?? visible
        const pageTarget = { tabId: id, webContentsId: { a: 1, b: 2, c: 3 }[id], origin: `https://${id}.example.org` }
        if (request.type === 'action') {
          actions.push([request.action.type, tabId, request.expectedWebContentsId, request.expectedOrigin])
          return { ok: true, type: request.action.type, pageTarget }
        }
        return { pageTarget, textPreview: 'ready', fullTextAvailable: true }
      }
    }
  })
  const run = sessionId => Object.fromEntries(registry.createRegistrations({
    authMode: 'auto', conversationId: 'same-chat', sessionId
  }).map(({ definition, handler }) => [definition.name, handler]))
  const first = run('one')
  const click = { action: 'click', x: 1, y: 2, include_snapshot: false }
  await first.read_current_page({ tab_id: 'a' })
  visible = 'b'
  await first.interact_current_page(click)
  const found = await first.interact_current_page({ action: 'find', tab_id: 'b', name: 'Next' })
  assert.doesNotMatch(JSON.stringify(found), /pageTarget|webContentsId/)
  await first.interact_current_page(click)
  await first.open_workspace_tab({ kind: 'browser', url: 'https://c.example.org' })
  await first.interact_current_page(click)
  await first.manage_workspace_tabs({ action: 'close', tab_id: 'b' })
  await first.interact_current_page(click)
  await first.manage_workspace_tabs({ action: 'activate', tab_id: 'a' })
  await first.interact_current_page(click)
  await run('two').interact_current_page(click)
  await first.interact_current_page(click)
  visible = 'c'
  await first.manage_workspace_tabs({ action: 'close', tab_id: 'a' })
  await first.interact_current_page(click)
  await first.interact_current_page({ ...click, tab_id: 'a' })
  assert.deepEqual(actions, [
    ['click', 'a', 1, 'https://a.example.org'],
    ['find', 'b', undefined, undefined],
    ['click', 'b', 2, 'https://b.example.org'],
    ['click', 'c', undefined, undefined],
    ['click', 'c', 3, 'https://c.example.org'],
    ['click', 'a', 1, 'https://a.example.org'],
    ['click', undefined, undefined, undefined],
    ['click', 'a', 1, 'https://a.example.org'],
    ['click', 'c', 3, 'https://c.example.org'],
    ['click', 'a', undefined, undefined]
  ])
})

test('pointer, frame, upload and download tools preserve tab scope and validate the whole batch', async () => {
  const calls = []
  const services = {
    conversationId: 'chat',
    async runPageAutomation (request, tabId, conversationId) {
      assert.equal(tabId, 'a')
      assert.equal(conversationId, 'chat')
      calls.push(request.action ?? request)
      if (request.type === 'downloads') return { downloads: [{ id: 'download-a', state: 'completed' }] }
      return { ok: true, type: request.action.type }
    }
  }
  const interact = toolInteractCurrentPage(services).handler
  const act = args => interact({ tab_id: 'a', include_snapshot: false, ...args })
  await act({ action: 'click', x: 0, y: 12.5 })
  await act({ action: 'drag', frame: '#frame', name: 'Source', to_ref: 'e9', duration_ms: 320 })
  await act({ action: 'drag', x: 1, y: 2, to_x: 5, to_y: 8 })
  await act({ action: 'drag', ref: 'e2', to_x: 7, to_y: 4 })
  await act({ action: 'input', frame: '#frame', ref: 'e3', text: 'abc' })
  await act({ action: 'scroll', frame: '#frame', top: '140' })
  await act({ action: 'scroll', frame: '#frame', name: 'Messages', role: 'log', top: 6, left: 0 })
  const upload = { action: 'upload', selector: '#file', files: ['/tmp/image.png'] }
  await act(upload)
  await act({ action: 'upload', selector: '#picker' })
  const downloads = await toolReadCurrentPage(services).handler({ mode: 'downloads', tab_id: 'a' })
  assert.equal(downloads.downloads[0].state, 'completed')
  assert.equal(downloads.tab_id, 'a')
  for (const invalid of [
    { action: 'scroll', frame: '#frame' }, { action: 'scroll', top: 'bad' },
    { action: 'scroll', top: 1, left: null }, { action: 'scroll', top: 1, role: 'feed' },
    { action: 'batch', actions: [{ action: 'click', ref: 'e1' }, { action: 'scroll', top: 0, selector: '' }] },
    { action: ['evaluate'], script: 'document.title' },
    { action: 'click', x: 1 }, { action: 'click', x: 2, y: -1 }, { action: 'click', x: 3, y: 4, ref: 'e1' },
    { action: 'drag', ref: 'e2', to_y: 5 }, { action: 'drag', ref: 'e2', to_ref: 'e1', duration_ms: 5001 },
    { action: 'drag', ref: 'e2', to_selector: '[data-token="secret"]' },
    { action: 'click', ref: 'e1', frame: '[srcdoc="private"]' },
    { ...upload, files: ['relative/path'] }, { ...upload, files: ['/tmp/../secret'] },
    { ...upload, files: Array(11).fill('/tmp/image.png') }, { ...upload, files: [] },
    { action: 'batch', actions: [{ action: 'click', ref: 'e1' }, upload] }
  ]) await assert.rejects(act(invalid), undefined, JSON.stringify(invalid))
  assert.deepEqual(calls, [
    { type: 'click', x: 0, y: 12.5 },
    { type: 'drag', frame: '#frame', name: 'Source', toRef: 'e9', durationMs: 320 },
    { type: 'drag', x: 1, y: 2, toX: 5, toY: 8 },
    { type: 'drag', ref: 'e2', toX: 7, toY: 4 },
    { type: 'input', frame: '#frame', ref: 'e3', text: 'abc', append: false },
    { type: 'scroll', frame: '#frame', top: 140 },
    { type: 'scroll', frame: '#frame', name: 'Messages', role: 'log', top: 6, left: 0 },
    { type: 'upload', selector: '#file', files: ['/tmp/image.png'] },
    { type: 'upload', selector: '#picker', files: [] },
    { type: 'downloads' }
  ])
})
