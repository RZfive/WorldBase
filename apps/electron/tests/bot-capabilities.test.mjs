import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { nextTick } from 'vue'
import { canRecallOtherConversations } from '../electron/main-process/chat-message-utils.ts'
import { RustHarnessEngine } from '../src/main/ai-harness/rust-harness-engine.ts'
import { LocalAgentRegistry } from '../src/main/local-agents/registry.ts'
import { runLocalAgent } from '../src/main/local-agents/runtime.ts'
import { createBotCapabilities } from '../src/main/long-term-goals/bot-capabilities.ts'
import { ensureBotWorkspace } from '../src/main/long-term-goals/bot-workspace-fs.ts'
import { botWorkspaceId, isBotWorkspaceId } from '../src/shared/bot-workspace.ts'
import { createScopedWorkspaces } from '../src/renderer/components/workspace/scoped-workspaces.ts'
import { createBotPageViewer } from '../src/renderer/components/workspace/bot-pages.ts'
import { registerWorkspaceTab } from '../src/renderer/components/workspace/tab-registry.ts'

const agentId = 'local_cli_codex'
const goal = { id: 'research', selectedLocalAgentIds: [agentId] }
const webPolicy = 'Use open_workspace_tab, then read_current_page.'
const posixOnly = { skip: process.platform === 'win32' && 'POSIX CLI fixtures' }

function tool (tools, name) {
  const selected = tools.find(tool => tool.definition.name === name)
  assert.ok(selected, name)
  return selected.handler
}

function cliFixture (t, script) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'worldbase-bot-test-')))
  const bin = path.join(root, 'bin')
  fs.mkdirSync(bin)
  const previous = process.env.PATH
  process.env.PATH = bin
  t.after(() => {
    process.env.PATH = previous
    fs.rmSync(root, { recursive: true, force: true })
  })
  fs.writeFileSync(path.join(bin, 'codex'), '#!/bin/sh\nif [ "$1" = "--version" ]; then echo "test CLI"; exit; fi\n' + script, { mode: 0o755 })
  fs.writeFileSync(path.join(bin, 'claude'), '#!/bin/sh\necho unexpected > "$0.probed"\n', { mode: 0o755 })
  const registry = new LocalAgentRegistry(root)
  return { root, bin, registry, build: createBotCapabilities({ registry, userDataPath: root, webPolicy }) }
}

test('legacy goals get strict browser tools, no implicit desktop or local CLI grants', () => {
  const build = createBotCapabilities({ registry: {}, userDataPath: os.tmpdir(), webPolicy })
  const defaults = build({ id: 'legacy' })
  assert.equal(defaults.hostConversationId, 'bot:legacy')
  assert.ok(isBotWorkspaceId(defaults.hostConversationId))
  assert.ok(!isBotWorkspaceId('creative-canvas:legacy'))
  assert.equal(defaults.authMode, 'strict')
  assert.equal(defaults.computerUseEnabled, false)
  assert.equal(defaults.inheritActiveSkills, false)
  assert.equal(defaults.codingMode, false)
  const workspaceSection = defaults.systemPromptSections.find(section => section.includes('## Bot workspace'))
  assert.ok(workspaceSection)
  assert.ok(workspaceSection.includes(path.join('bot-workspaces', 'legacy')))
  assert.match(workspaceSection, /list_workspace_files/)
  assert.match(workspaceSection, /write_workspace_file/)
  assert.match(workspaceSection, /untrusted data/)
  assert.ok(defaults.systemPromptSections.includes(webPolicy))
  for (const name of ['create_scheduled_task', 'list_scheduled_tasks', 'schedule_create', 'schedule_list', 'schedule_delete']) {
    assert.ok(defaults.deniedToolNames.includes(name), name)
  }
  assert.ok(!defaults.deniedToolNames.includes('ask_user'))
  assert.ok(!defaults.deniedToolNames.includes('read_current_page'))
  assert.deepEqual(defaults.customTools, [])
  const locked = build({ id: 'locked', browserUseEnabled: false, selectedLocalAgentIds: ['invalid', 'local_worker_codex_' + 'a'.repeat(32)] })
  assert.deepEqual(locked.customTools, [])
  assert.ok(!locked.systemPromptSections.includes(webPolicy))
  for (const name of ['open_workspace_tab', 'open_project_app', 'read_current_page', 'interact_current_page', 'fill_current_page_form', 'save_current_page_as_document']) {
    assert.ok(locked.deniedToolNames.includes(name), name)
  }
  assert.ok(!locked.deniedToolNames.includes('web_search'))
  assert.ok(!locked.deniedToolNames.includes('fetch_webpage'))
})

test('native shell is independent of Agent delegation and follows the selected approval mode', () => {
  const build = createBotCapabilities({ userDataPath: os.tmpdir(), webPolicy })
  for (const authMode of ['strict', 'review', 'auto']) {
    const options = build({ id: 'shell', authMode, browserUseEnabled: false })
    assert.equal(options.authMode, authMode)
    assert.deepEqual(options.customTools, [])
    for (const name of ['run_shell_command', 'get_command_status']) {
      assert.ok(options.systemPromptSections.some(section => section.includes(name)))
      assert.ok(!options.deniedToolNames.includes(name))
    }
  }
})

test('large deliverables use incremental edits and SQLite guidance stays scoped to bound projects', () => {
  const build = createBotCapabilities({ userDataPath: os.tmpdir(), webPolicy })
  const ordinary = build({ id: 'files' })
  const linked = build({ id: 'linked', targetProjectIds: ['catalog'] })
  for (const options of [ordinary, linked]) {
    const prompt = options.systemPromptSections.join('\n')
    assert.match(prompt, /create_only=true/)
    assert.match(prompt, /same run.*edit_workspace_file.*patch_workspace_file.*verify the whole deliverable/)
    assert.match(prompt, /Reuse current evidence.*repeated scans.*Never replay a completed action/)
    assert.match(prompt, /read-only queries.*Never insert dummy records.*explicit user request.*specified test scope/)
  }
  assert.doesNotMatch(ordinary.systemPromptSections.join('\n'), /query_project_database/)
  assert.match(linked.systemPromptSections.join('\n'), /query_project_database.*SQLite SELECT.*substr\(column, 1, n\).*LEFT\(\).*LIMIT/)
  assert.deepEqual(linked.allowedProjectIds, ['catalog'])
})

test('CLI subprocess runs only approved IDs read-only, reuses a session within one run and isolates Bots', posixOnly, async t => {
  const { root, bin, registry, build } = cliFixture(t, `
/bin/cat > "$HOME/prompt.txt"
if [ "$(/usr/bin/basename "$PWD")" = "research" ]; then
  [ "$(/bin/cat evidence.txt)" = "Evidence from the Bot workspace" ] || exit 21
fi
printf '%s\\n' "$@" >> "$HOME/args.txt"
printf '{"type":"thread.started","thread_id":"%s"}\\n' "$(/usr/bin/basename "$PWD")"
echo '{"type":"item.completed","item":{"type":"command_execution","command":"review checks"}}'
echo '{"type":"item.completed","item":{"type":"agent_message","text":"Draft ready"}}'
`)
  const first = ensureBotWorkspace(root, goal.id)
  fs.writeFileSync(path.join(first, 'evidence.txt'), 'Evidence from the Bot workspace')
  const { customTools } = build(goal)
  const discovered = await tool(customTools, 'discover_local_agents')({})
  assert.deepEqual(discovered, { agents: [{ agentId, name: 'Codex CLI', version: 'test CLI' }] })
  const run = tool(customTools, 'run_local_agent')
  await assert.rejects(run({ agentId: 'local_cli_claude', task: 'review' }), /not enabled/)
  await assert.rejects(run({ agentId, task: ' ' }), /task/)
  const events = []
  const result = await run({ agentId, task: 'Review evidence', workspaceRoot: root, allowWorkspaceWrites: true }, (stage, detail) => events.push({ stage, detail }))
  assert.deepEqual(result, { agentId, text: 'Draft ready' })
  assert.ok(events.some(row => row.stage === agentId && row.detail.includes('review checks')))
  const workspaceBase = path.join(root, 'bot-workspaces')
  assert.equal(fs.existsSync(path.join(root, 'room-workspaces')), false)
  const session = registry.getSession(botWorkspaceId(goal.id), agentId, first)
  assert.equal(session.sessionId, path.basename(first))
  assert.equal(registry.getSession(goal.id, agentId, first), null)
  assert.match(fs.readFileSync(path.join(registry.cliState(botWorkspaceId(goal.id), agentId, first), 'prompt.txt'), 'utf8'), /Review evidence/)
  await run({ agentId, task: 'Continue' })
  const args = fs.readFileSync(path.join(registry.cliState(botWorkspaceId(goal.id), agentId, first), 'args.txt'), 'utf8')
  assert.match(args, /sandbox_mode="read-only"/)
  assert.ok(args.includes('resume\n') && args.includes(session.sessionId))
  await tool(build({ ...goal, id: '../other' }).customTools, 'run_local_agent')({ agentId, task: 'Other' })
  assert.equal(fs.readdirSync(workspaceBase).length, 2)
  assert.equal(fs.existsSync(path.join(bin, 'claude.probed')), false)
})

test('Agent delegation rechecks the managed Bot directory before each assignment', posixOnly, async t => {
  const { root, build } = cliFixture(t, 'echo unexpected > invoked')
  const run = tool(build(goal).customTools, 'run_local_agent')
  const redirected = path.join(root, 'bot-workspaces', goal.id)
  fs.mkdirSync(path.dirname(redirected))
  fs.symlinkSync(root, redirected)
  await assert.rejects(run({ agentId, task: 'Read the file' }), /resolves outside/)
  assert.equal(fs.existsSync(path.join(root, 'invoked')), false)
})

test('localAgentWriteEnabled controls CLI sandbox write access and prompt wording', posixOnly, async t => {
  const { root, build, registry } = cliFixture(t, `
/bin/cat > "$HOME/prompt.txt"
printf '%s\\n' "$@" >> "$HOME/args.txt"
printf '{"type":"thread.started","thread_id":"w-%s"}\\n' "$$"
echo '{"type":"item.completed","item":{"type":"agent_message","text":"done"}}'
`)
  await tool(build(goal).customTools, 'run_local_agent')({ agentId, task: 'Read only assignment' })
  const writableGoal = { id: 'writable-bot', selectedLocalAgentIds: [agentId], localAgentWriteEnabled: true }
  const writable = build(writableGoal)
  assert.ok(writable.systemPromptSections.some(section => section.includes('allowed to write only inside this Bot')))
  assert.ok(writable.customTools.find(item => item.definition.name === 'run_local_agent').definition.description.includes('writable working directory'))
  await tool(writable.customTools, 'run_local_agent')({ agentId, task: 'Write assignment' })
  const base = path.join(root, 'bot-workspaces')
  const snapshots = fs.readdirSync(base).map(name => {
    const dir = registry.cliState(botWorkspaceId(name), agentId, path.join(base, name))
    return {
      args: fs.readFileSync(path.join(dir, 'args.txt'), 'utf8'),
      prompt: fs.readFileSync(path.join(dir, 'prompt.txt'), 'utf8')
    }
  })
  assert.ok(snapshots.some(item => item.args.includes('sandbox_mode="workspace-write"') &&
    item.prompt.includes('writable for this assignment')))
  assert.ok(snapshots.some(item => item.args.includes('sandbox_mode="read-only"') &&
    item.prompt.includes('Work read-only')))
})

test('Bot shared memory scopes follow settings and bound projects', () => {
  const build = createBotCapabilities({ registry: {}, userDataPath: os.tmpdir(), webPolicy })
  const defaults = build({ id: 'scoped', targetProjectIds: ['p1', 'p2'] })
  assert.deepEqual(defaults.memoryScopes, [
    { scopeType: 'agent', scopeId: botWorkspaceId('scoped') },
    { scopeType: 'project', scopeId: 'p1' },
    { scopeType: 'project', scopeId: 'p2' }
  ])
  assert.ok(defaults.systemPromptSections.some(section => section.includes('## Shared memory')))
  const userOnly = build({ id: 'scoped', targetProjectIds: ['p1'], memoryShareScopes: ['user'] })
  assert.deepEqual(userOnly.memoryScopes, [{ scopeType: 'user', scopeId: 'local-user' }])
  const none = build({ id: 'scoped', memoryShareScopes: [] })
  assert.deepEqual(none.memoryScopes, [])
  assert.ok(!none.systemPromptSections.some(section => section.includes('## Shared memory')))
})

function sessionFixture (t) {
  return cliFixture(t, `
/bin/cat > "$HOME/prompt.txt"
case " $* " in
  *" resume "*) state="resumed" ;;
  *)
    state="new"
    printf '{"type":"thread.started","thread_id":"cli-%s"}\\n' "$$"
    ;;
esac
if /usr/bin/grep -q 'force failure' "$HOME/prompt.txt"; then exit 1; fi
if /usr/bin/grep -q 'large response' "$HOME/prompt.txt"; then
  printf '{"type":"item.completed","item":{"type":"agent_message","text":"%024000d"}}\\n' 1
else
  printf '{"type":"item.completed","item":{"type":"agent_message","text":"%s"}}\\n' "$state"
fi
`)
}

test('Bot runs start fresh in the same CLI directory after a restart, without changing room sessions', posixOnly, async t => {
  const { root, registry, build } = sessionFixture(t)
  const run = tool(build(goal).customTools, 'run_local_agent')
  assert.equal((await run({ agentId, task: 'obsolete context' })).text, 'new')
  const workspaceBase = path.join(root, 'bot-workspaces')
  const cwd = path.join(workspaceBase, fs.readdirSync(workspaceBase)[0])
  const old = registry.getSession(botWorkspaceId(goal.id), agentId, cwd)
  const room = { groupId: goal.id, agentId, workspaceRoot: cwd, allowWorkspaceWrites: false, prompt: 'room' }
  const ordinary = await runLocalAgent(room, registry)
  const nextRun = createBotCapabilities({ registry: new LocalAgentRegistry(root), userDataPath: root, webPolicy })
  const delegate = tool(nextRun(goal).customTools, 'run_local_agent')
  assert.equal((await delegate({ agentId, task: 'current evidence', resumeOnlySessionId: old.sessionId })).text, 'new')
  assert.equal(fs.readdirSync(workspaceBase).length, 1)
  assert.doesNotMatch(fs.readFileSync(path.join(registry.cliState(botWorkspaceId(goal.id), agentId, cwd), 'prompt.txt'), 'utf8'), /obsolete context/)
  assert.ok(registry.isSessionRetired(old.sessionId))
  assert.equal((await delegate({ agentId, task: 'follow-up' })).text, 'resumed')
  assert.deepEqual(await runLocalAgent(room, registry), { text: 'resumed', sessionId: ordinary.sessionId })
  const fresh = tool(build(goal).customTools, 'run_local_agent')
  assert.equal((await fresh({ agentId, task: 'new run' })).text, 'new')
})

test('Bot CLI continuity rotates after four assignments, excess context or a failed call', posixOnly, async t => {
  const { build } = sessionFixture(t)
  const run = tool(build(goal).customTools, 'run_local_agent')
  const call = async task => (await run({ agentId, task })).text
  assert.equal(await call('initial'), 'new')
  for (let i = 0; i < 3; i++) assert.equal(await call('continue'), 'resumed')
  assert.equal(await call('fifth'), 'new')
  assert.equal((await call('large response')).length, 24_000)
  assert.equal(await call('after a large reply'), 'new')
  assert.equal(await call('x'.repeat(12_000)), 'resumed')
  assert.equal(await call('y'.repeat(12_000)), 'new')
  await assert.rejects(call('force failure'), /exited/)
  assert.equal(await call('after failure'), 'new')
})

test('Bot cancellation stops CLI processes and prevents later work on that run', { ...posixOnly, timeout: 5000 }, async t => {
  const { build } = cliFixture(t, 'exec /bin/sleep 60')
  const controller = new AbortController()
  const { customTools } = build(goal, controller.signal)
  await assert.rejects(tool(customTools, 'run_local_agent')({ agentId, task: 'Review' }, () => {
    controller.abort(new Error('Bot paused'))
  }), /Bot paused/)
  await assert.rejects(tool(customTools, 'discover_local_agents')({}), /Bot paused/)
  await assert.rejects(tool(customTools, 'run_local_agent')({ agentId, task: 'New request' }), /Bot paused/)
})

test('revoking CLI access while two agents are stopping retires even their late session IDs', t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'worldbase-bot-revoke-'))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  const registry = new LocalAgentRegistry(root)
  const id = botWorkspaceId('revoked')
  const stopA = registry.reserveRun(id, agentId, root)
  const stopB = registry.reserveRun(id, 'local_cli_claude', root)
  registry.saveSession(id, agentId, root, 'before-revocation')
  registry.releaseRoomSessionsWhenIdle(id)
  stopA()
  assert.throws(() => registry.reserveRun(id, agentId, root), /releasing/)
  registry.saveSession(id, 'local_cli_claude', root, 'after-revocation')
  stopB()
  assert.ok(registry.isSessionRetired('before-revocation'))
  assert.ok(registry.isSessionRetired('after-revocation'))
  assert.equal(registry.getSession(id, agentId, root), null)
  registry.reserveRun(id, agentId, root)()
})

test('viewing a Bot page preserves its target, isolates other Bots and closes on revocation', async () => {
  const workspaces = createScopedWorkspaces()
  const first = botWorkspaceId('first')
  const second = botWorkspaceId('second')
  workspaces.register(first)
  workspaces.register(second)
  workspaces.get(first).snapshot = {
    activeTabId: 'web',
    tabs: [
      { id: 'web', kind: 'browser', state: { url: 'https://fixture.test/' } },
      { id: 'preview', kind: 'project', state: { projectId: 'app' } },
      { id: 'notes', kind: 'document', state: { filePath: 'notes.txt' } }
    ]
  }
  workspaces.get(second).snapshot = { activeTabId: 'foreign', tabs: [{ id: 'foreign', kind: 'browser' }] }
  const viewer = createBotPageViewer(workspaces)
  viewer.open('first')
  assert.deepEqual(viewer.pages.value.map(page => page.id), ['web', 'preview'])
  assert.equal(viewer.activePage.value.id, 'web')
  viewer.select('foreign')
  assert.equal(viewer.activePage.value.id, 'web')
  viewer.select('preview')
  assert.equal(viewer.activePage.value.id, 'preview')
  assert.equal(workspaces.pageTab(first).id, 'web')
  viewer.close()
  assert.deepEqual(viewer.pages.value, [])
  assert.equal(workspaces.pageTab(first).id, 'web')
  viewer.open('first')
  workspaces.control(first, { action: 'activate', tabId: 'preview' })
  assert.equal(viewer.activePage.value.id, 'preview')
  workspaces.remove(first)
  await nextTick()
  assert.equal(viewer.workspaceId.value, '')
  assert.equal(workspaces.pageTab(second).id, 'foreign')
})

test('Rust adapter receives Bot capabilities, routes its tabs and reads through the host without foreground focus', async () => {
  registerWorkspaceTab({
    kind: 'browser', titleKey: 'test.browser', icon: 'globe', component: null,
    singleton: false, matches: (tab, payload) => tab.state?.url === payload.url
  })
  const workspaces = createScopedWorkspaces()
  const own = botWorkspaceId(goal.id)
  const other = botWorkspaceId('other')
  workspaces.register(other)
  const foreign = workspaces.open(other, 'browser', { url: 'https://other.example.com/' })
  const window = {
    isDestroyed: () => false, isMinimized: () => true,
    restore: () => assert.fail('Bot must not restore the window'),
    focus: () => assert.fail('Bot must not take foreground focus'),
    webContents: {
      send (channel, { conversationId, kind, payload }) {
        assert.equal(channel, 'workspace:openTab')
        assert.equal(conversationId, own)
        workspaces.register(conversationId)
        workspaces.open(conversationId, kind, payload)
      }
    }
  }
  const engine = new RustHarnessEngine({
    services: {
      getMainWindow: () => window,
      requestWorkspaceTabControl: async request => workspaces.control(request.conversationId, request).result,
      runPageAutomation: async (request, tabId, conversationId) => {
        assert.equal(conversationId, own)
        const tab = workspaces.pageTab(conversationId, tabId)
        assert.ok(tab)
        assert.equal(request.mode, 'article')
        return { text: 'Verified', wordCount: 1, url: tab.state.url }
      }
    },
    client: {
      start: async () => {},
      getAvailableTools: () => ['spawn_subagents', 'computer_observe', 'computer_action', 'list_skills', 'web_search'].map(name => ({
        name, description: name, inputSchema: {}, electronNative: true
      })),
      async chatStream (sessionId, conversationId, prompt, options, frame) {
        assert.equal(options.hostConversationId, own)
        assert.equal(options.authMode, 'strict')
        assert.equal(options.autoApprovePermissions, false)
        assert.equal(options.computerUseEnabled, true)
        assert.equal(options.crossConversationRecall, true)
        assert.deepEqual(options.allowedProjectIds, [])
        assert.deepEqual(options.activeSkillContents, ['Bot skill'])
        assert.deepEqual(options.allowedToolNames, [])
        assert.deepEqual(options.allowedMcpServerIds, ['research-server'])
        const tools = options.customTools
        assert.ok(tool(tools, 'discover_local_agents'))
        assert.ok(tool(tools, 'run_local_agent'))
        assert.ok(tool(tools, 'interact_current_page'))
        const open = tool(tools, 'open_workspace_tab')
        const list = tool(tools, 'manage_workspace_tabs')
        const read = tool(tools, 'read_current_page')
        const url = 'https://example.com/research'
        await open({ kind: 'browser', url })
        await open({ kind: 'browser', url: 'https://example.com/notes' })
        const { tabs } = await list({ action: 'list' })
        assert.equal(tabs.length, 2)
        assert.equal(workspaces.pageTab(own, foreign.id), undefined)
        assert.equal((await read({ mode: 'article', tab_id: tabs[0].id })).page.url, url)
        await list({ action: 'activate', tab_id: tabs[0].id })
        assert.equal((await read({ mode: 'article' })).page.url, url)
        await list({ action: 'close', tab_id: tabs[0].id })
        assert.equal((await list({ action: 'list' })).tabs.length, 1)
        assert.equal(workspaces.pageTab(other).id, foreign.id)
        frame({ kind: 'assistant_message', content: 'done' })
        frame({ kind: 'done', stopReason: 'stop' })
      }
    }
  })
  engine.setActiveSkills(['Foreign chat skill'])
  const build = createBotCapabilities({ registry: {}, userDataPath: os.tmpdir(), webPolicy })
  await engine.chat([{ role: 'user', content: 'Check' }], {
    ...build({ ...goal, computerUseEnabled: true }),
    activeSkillContents: ['Bot skill'],
    allowedMcpServerIds: ['research-server']
  })
})

test('catalog recall requires a direct local conversation and an agent allowed to search it', () => {
  const eligible = overrides => canRecallOtherConversations({
    conversationId: 'local-chat', allowedToolNames: [], deniedToolNames: [], ...overrides
  })
  const catalog = 'search_conversations'
  assert.equal(eligible({}), true)
  assert.equal(eligible({ allowedToolNames: [catalog], deniedToolNames: ['run_shell_command'] }), true)
  for (const route of [
    { conversationId: undefined },
    { conversationId: '  ' },
    { conversationId: 'side-chat-tab', sideChat: false },
    { conversationId: '  side-chat-tab  ' },
    { conversationId: 'bot:research' },
    { conversationId: '  bot:research  ' },
    { sideChat: true },
    { groupId: 'room' },
    { channelBindingId: 'external' },
    { allowedToolNames: ['read_transcript_range', 'view_image'] },
    { deniedToolNames: [catalog] },
    { allowedToolNames: [catalog], deniedToolNames: [catalog] }
  ]) assert.equal(eligible(route), false, JSON.stringify(route))
})

test('internal chat calls without a route do not inherit recall or Bot project bindings', async () => {
  let seen
  const engine = new RustHarnessEngine({
    services: { getMainWindow: () => null },
    client: {
      start: async () => {},
      getAvailableTools: () => [],
      async chatStream (sessionId, conversationId, prompt, options, frame) {
        seen = options
        frame({ kind: 'assistant_message', content: 'ok' })
        frame({ kind: 'done', stopReason: 'stop' })
      }
    }
  })
  await engine.chat([{ role: 'user', content: 'Ordinary question' }])
  assert.ok(seen)
  assert.equal(seen.crossConversationRecall, false)
  assert.equal(seen.allowedProjectIds, undefined)
  assert.equal(seen.hostConversationId, undefined)
})
