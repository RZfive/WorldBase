import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { pathToFileURL } from 'node:url'
import { setTimeout as delay } from 'node:timers/promises'
import { build } from 'esbuild'
import { RustHarnessClient } from '../electron/main-process/rust-harness-client.ts'
import { mainState } from '../electron/main-process/state.ts'
import { parseLocalAgentCliLine } from '../src/main/local-agents/cli-parser.ts'
import { localAgentDefinition } from '../src/main/local-agents/catalog.ts'
import { readLocalCliModels } from '../src/main/local-agents/default-model.ts'
import { LocalAgentRegistry } from '../src/main/local-agents/registry.ts'
import { isExplicitNewLocalAgentTask, localAgentSessionContinuityInstructions } from '../src/main/local-agents/session-continuity.ts'
import { prepareRoomLocalWorkspace, resolveRoomLocalWorkspace } from '../src/main/local-agents/room-workspace.ts'
import { commandFor, runLocalAgent } from '../src/main/local-agents/runtime.ts'
import { onlineGroupCliSessionKey, readOnlineGroupCliOptions, releaseOnlineGroupCliRuntime, runOnlineGroupLocalAgent, saveOnlineGroupCliOptions } from '../src/main/local-agents/online-group-runtime.ts'
import { inviteRoomLocalWorker, removeRoomLocalWorker, setRoomLocalWorkspace } from '../src/main/local-agents/service.ts'
import { findGroupMentionQuery } from '../src/shared/group-mentions.ts'
import { roomLocalWorkerName } from '../src/shared/local-agent-types.ts'
import { localRoomSessionKey, nativeRoomId } from '../src/shared/room-context.ts'

function createFixture (context) {
  const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'worldbase-local-agent-')))
  const root = path.join(base, 'root')
  fs.mkdirSync(root)
  fs.mkdirSync(path.join(root, 'app-data'))
  const bin = path.join(base, 'bin')
  fs.mkdirSync(bin)
  const previousPath = process.env.PATH
  process.env.PATH = `${bin}${path.delimiter}${previousPath}`
  context.after(() => {
    process.env.PATH = previousPath
    fs.rmSync(base, { recursive: true, force: true })
  })
  const writeCli = (name, script) => fs.writeFileSync(path.join(bin, name), `#!/bin/sh
test "$1" = '--version' && { printf '${name} 1.0\n'; exit; }
${script}
`, { mode: 0o755 })
  return { root, writeCli, registry: new LocalAgentRegistry(path.join(base, 'app-data')) }
}

function onlineState (registry, root, groupId, agentId) {
  const workspace = path.join(root, 'online-groups', 'cli-workspace', groupId, agentId)
  return registry.cliState(onlineGroupCliSessionKey(groupId), agentId, workspace)
}

async function loadRoomAdapter (root) {
  const sources = {
    'state.js': 'export const mainState = globalThis.__worldbaseRoomSmokeState',
    'main-i18n.js': 'export function t(key, params) { return [key, ...Object.values(params || {})].join(" ") }'
  }
  const adapter = path.join(root, 'room-adapter.mjs')
  await build({
    entryPoints: ['electron/main-process/ai/native-rust-room.ts'],
    outfile: adapter,
    bundle: true,
    platform: 'node',
    format: 'esm',
    plugins: [{
      name: 'room-smoke-host',
      setup (bundle) {
        bundle.onResolve({ filter: /\/(state|main-i18n)\.js$/ }, args => ({ path: path.basename(args.path), namespace: 'test-host' }))
        bundle.onLoad({ filter: /.*/, namespace: 'test-host' }, args => ({ contents: sources[args.path] }))
      }
    }]
  })
  return await import(pathToFileURL(adapter).href)
}

test('CLI parsers identify sessions, tool events and failure results', () => {
  assert.equal(parseLocalAgentCliLine('codex', '{"type":"thread.started","thread_id":"thread-1"}').sessionId, 'thread-1')
  assert.equal(parseLocalAgentCliLine('codex', '{"type":"item.completed","item":{"type":"command_execution","command":"cargo test"}}').toolName, 'shell')
  assert.equal(parseLocalAgentCliLine('claude', '{"type":"result","is_error":true,"result":"Denied"}').error, 'Denied')
  assert.equal(parseLocalAgentCliLine('opencode', '{"type":"text","part":{"sessionID":"ses_1","text":"Done"}}').sessionId, 'ses_1')
  assert.deepEqual(parseLocalAgentCliLine('codex', '{"type":"item.completed","item":{"type":"reasoning","text":"Review the file"}}'), { thinking: 'Review the file' })
  const claude = parseLocalAgentCliLine('claude', '{"type":"assistant","message":{"content":[{"type":"thinking","thinking":"Check the input"},{"type":"text","text":"Result"}]}}')
  assert.equal(claude.thinking, 'Check the input')
  assert.equal(claude.text, 'Result')
  assert.equal(parseLocalAgentCliLine('opencode', '{"type":"reasoning","part":{"text":"Inspect dependencies"}}').thinking, 'Inspect dependencies')
})

test('local Agent sessions continue by default and reset only for explicit new tasks', () => {
  assert.equal(isExplicitNewLocalAgentTask('继续检查发布流程图的第二步'), false)
  assert.equal(isExplicitNewLocalAgentTask('新任务：帮我规划周末旅行'), true)
  assert.ok(localAgentSessionContinuityInstructions('Review the release risks').join('\n').includes('Review the release risks'))
})

test('CLI model and effort overrides are used on fresh and resumed runs', () => {
  const flags = {
    codex: ['-c', 'model_reasoning_effort="high"'],
    claude: ['--effort=high'],
    opencode: ['--variant=high']
  }
  for (const [kind, expected] of Object.entries(flags)) {
    for (const sessionId of [undefined, 'saved-session']) {
      const options = { modelId: 'provider/test-model', reasoningEffort: 'high' }
      const { args } = commandFor({ kind }, 'Review this', sessionId, false, undefined, options)
      const modelIndex = args.indexOf('--model=provider/test-model')
      assert.ok(modelIndex >= 0)
      assert.deepEqual(args.slice(modelIndex + 1, modelIndex + 1 + expected.length), expected)
      assert.ok(args.indexOf('--') === -1 || modelIndex < args.indexOf('--'))
    }
  }
})

test('fresh and resumed local agents run normally with separate read-only tool restrictions', () => {
  for (const session of [undefined, 'saved-session']) {
    const claude = commandFor({ kind: 'claude' }, 'Read this', session, false, '/context').args
    assert.equal(claude[claude.indexOf('--permission-mode') + 1], 'default')
    assert.equal(claude[claude.indexOf('--tools') + 1], 'Read,Glob,Grep')
    assert.ok(claude.includes('--strict-mcp-config'))
    assert.equal(claude[claude.indexOf('--permission-prompts') + 1], 'none')
    assert.equal(claude[claude.indexOf('--add-dir') + 1], '/context')
    const open = commandFor({ kind: 'opencode' }, 'Read this', session, false).args
    assert.equal(open[open.indexOf('--agent') + 1], 'build')
    if (session) {
      assert.equal(claude[claude.indexOf('--resume') + 1], session)
      assert.equal(open[open.indexOf('--session') + 1], session)
    }
    const writable = commandFor({ kind: 'claude' }, 'Edit this', session, true).args
    assert.equal(writable[writable.indexOf('--permission-mode') + 1], 'acceptEdits')
    assert.ok(!writable.includes('--tools'))
    assert.ok(!commandFor({ kind: 'opencode' }, 'Edit this', session, true).args.includes('--agent'))
  }
})

test('OpenCode read-only runs restrict the normal agent without changing writable sessions or caller settings', async t => {
  const original = process.env
  const config = JSON.stringify({
    model: 'local/model',
    agent: { build: { temperature: 0.4, permission: { edit: 'allow', bash: 'allow' } }, reviewer: { mode: 'subagent' } }
  })
  process.env = { ...original, OPENCODE_CONFIG_CONTENT: config, OPENCODE_PERMISSION: '{"read":"allow"}' }
  t.after(() => { process.env = original })
  const { root, registry, writeCli } = createFixture(t)
  writeCli('opencode', `
cd "$HOME" || exit 11
printf '%s' "$OPENCODE_CONFIG_CONTENT" > active.json
printf '%s' "$OPENCODE_PERMISSION" > permissions.json
printf '%s\\n' '{"type":"text","part":{"text":"Done"}}'
`)
  const request = { groupId: 'review', agentId: 'local_cli_opencode', workspaceRoot: root, prompt: 'Check' }
  await runLocalAgent({ ...request, allowWorkspaceWrites: false, contextDirectory: '/context' }, registry)
  const state = registry.cliState(request.groupId, request.agentId, root)
  const active = JSON.parse(fs.readFileSync(path.join(state, 'active.json'), 'utf8'))
  const permissions = JSON.parse(fs.readFileSync(path.join(state, 'permissions.json'), 'utf8'))
  assert.deepEqual(active.agent.build.permission, permissions)
  assert.equal(permissions['*'], 'deny')
  for (const name of ['read', 'glob', 'grep', 'list']) assert.equal(permissions[name], 'allow')
  for (const name of ['edit', 'bash', 'task']) assert.equal(permissions[name], 'deny')
  assert.equal(permissions.external_directory['/context/*'], 'allow')
  assert.equal(active.model, 'local/model')
  assert.equal(active.agent.build.temperature, 0.4)
  assert.equal(active.agent.reviewer.mode, 'subagent')
  assert.equal(process.env.OPENCODE_CONFIG_CONTENT, config)
  await runLocalAgent({ ...request, allowWorkspaceWrites: true }, registry)
  assert.equal(fs.readFileSync(path.join(state, 'active.json'), 'utf8'), config)
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(state, 'permissions.json'), 'utf8')), { read: 'allow' })
})

test('local Agent task continuity is stored per workspace and cleared with its session', context => {
  const { root, registry } = createFixture(context)
  const groupId = 'local-session-continuity'
  const agentId = 'local_cli_codex'
  registry.saveSessionTask(groupId, agentId, root, 'Review release risks')
  registry.saveSessionTask(groupId, agentId, path.join(root, 'other'), 'Review UI layout')
  assert.equal(registry.getSessionTask(groupId, agentId, root), 'Review release risks')
  assert.equal(registry.getSessionTask(groupId, agentId, path.join(root, 'other')), 'Review UI layout')
  registry.saveSession(groupId, agentId, root, 'session-1')
  registry.forgetSession(groupId, agentId, root)
  assert.equal(registry.getSessionTask(groupId, agentId, root), null)
  assert.equal(registry.getSessionTask(groupId, agentId, path.join(root, 'other')), 'Review UI layout')
})

test('online group CLI settings stay local to a group and reach its read-only run', async context => {
  const { root, writeCli, registry } = createFixture(context)
  writeCli('codex', `
cd "$HOME" || exit 11
cat >/dev/null
printf '%s\n' "$@" > argv
printf '%s\n' '{"type":"item.completed","item":{"type":"agent_message","text":"Done"}}'
`)
  const groupId = 'online-configured'
  const agentId = 'local_cli_codex'
  const options = { modelId: 'review-model', reasoningEffort: 'high' }
  saveOnlineGroupCliOptions(root, groupId, agentId, options)
  assert.throws(() => saveOnlineGroupCliOptions(root, groupId, agentId, { reasoningEffort: 'unsupported' }))
  assert.deepEqual(readOnlineGroupCliOptions(root, groupId, agentId), options)
  assert.deepEqual(readOnlineGroupCliOptions(root, 'online-other', agentId), {})
  assert.deepEqual(readOnlineGroupCliOptions(root, groupId, 'local_cli_claude'), {})
  assert.equal(await runOnlineGroupLocalAgent({ groupId, agentId, task: 'Review', context: '' }, registry, root), 'Done')
  const args = fs.readFileSync(path.join(onlineState(registry, root, groupId, agentId), 'argv'), 'utf8')
  assert.match(args, /sandbox_mode="read-only"/)
  assert.match(args, /--model=review-model\n-c\nmodel_reasoning_effort="high"/)
  releaseOnlineGroupCliRuntime(groupId, registry, root)
  assert.deepEqual(readOnlineGroupCliOptions(root, groupId, agentId), {})
})

test('online group CLI Agents execute image tool calls synchronously and continue to a final reply', async context => {
  const { root, writeCli, registry } = createFixture(context)
  writeCli('codex', `
cd "$HOME" || exit 11
cat >/dev/null
count=$(cat run-count 2>/dev/null || echo 0)
count=$((count + 1))
printf '%s' "$count" > run-count
if [ "$count" -eq 1 ]; then
  printf '%s\\n' '{"type":"item.completed","item":{"type":"agent_message","text":"{\\"worldbaseTool\\":\\"generate_group_image\\",\\"arguments\\":{\\"prompt\\":\\"A paper lantern\\",\\"n\\":2}}"}}'
else
  printf '%s\\n' '{"type":"item.completed","item":{"type":"agent_message","text":"The paper lantern image is ready."}}'
fi
`)

  const calls = []
  const reply = await runOnlineGroupLocalAgent({
    groupId: 'online-image-room',
    agentId: 'local_cli_codex',
    task: 'Generate a paper lantern image and share it.',
    context: '',
    generateGroupImage: async args => {
      calls.push(args)
      return { images: [{ id: 'image-1', fullUrl: 'studio-img://i/image-1/full' }] }
    }
  }, registry, root)

  assert.deepEqual(calls, [{ prompt: 'A paper lantern', n: 2 }])
  assert.equal(reply, 'The paper lantern image is ready.')
  assert.equal(fs.readFileSync(path.join(onlineState(registry, root, 'online-image-room', 'local_cli_codex'), 'run-count'), 'utf8'), '2')
})

test('online group CLI turns receive searchable history and readable image files', async context => {
  const { root, writeCli, registry } = createFixture(context)
  writeCli('codex', `
cd "$HOME" || exit 11
cat > prompt
history=$(sed -n 's/^.*只读文件 \\(.*\\/messages.json\\)。.*/\\1/p' prompt)
image=$(sed -n 's/^图片.*：//p' prompt)
test -r "$history" && test -r "$image" || exit 9
printf '%s\\n' '{"type":"item.completed","item":{"type":"agent_message","text":"Read the attachment"}}'
`)
  const groupId = 'online-history-cli'
  const agentId = 'local_cli_codex'
  const history = [{ id: 'message-1', createdAt: 'now', senderName: 'Ada', senderRole: '产品', kind: 'human', content: 'Earlier decision', attachments: [{ id: 'file-1', name: 'diagram.png', mimeType: 'image/png', size: 5 }] }]
  const images = [{ name: 'diagram.png', mimeType: 'image/png', dataBase64: 'aGVsbG8=', attachmentId: 'file-1' }]
  assert.equal(await runOnlineGroupLocalAgent({ groupId, agentId, task: 'Review the image', context: '', history, images }, registry, root), 'Read the attachment')
  const directory = path.join(root, 'online-groups', 'cli-workspace', groupId, agentId)
  const prompt = fs.readFileSync(path.join(onlineState(registry, root, groupId, agentId), 'prompt'), 'utf8')
  assert.match(prompt, /messages\.json/)
  assert.match(prompt, /diagram\.png/)
  const archivePath = prompt.match(/只读文件 (.+\/messages\.json)。/)?.[1]
  assert.ok(archivePath)
  assert.equal(fs.existsSync(path.dirname(archivePath)), false)
  assert.equal(registry.getSession(onlineGroupCliSessionKey(groupId), agentId, directory), null)
})

test('overlapping online group requests for one local Agent queue instead of failing as busy', async context => {
  const { root, writeCli, registry } = createFixture(context)
  writeCli('codex', `
cd "$HOME" || exit 11
cat >/dev/null
printf '%s\\n' run >> runs
sleep 0.05
printf '%s\\n' '{"type":"item.completed","item":{"type":"agent_message","text":"Done"}}'
`)
  const input = { groupId: 'online-queued-cli', agentId: 'local_cli_codex', task: 'Review', context: '' }
  assert.deepEqual(await Promise.all([
    runOnlineGroupLocalAgent(input, registry, root),
    runOnlineGroupLocalAgent(input, registry, root)
  ]), ['Done', 'Done'])
  const runsPath = path.join(onlineState(registry, root, input.groupId, input.agentId), 'runs')
  assert.equal(fs.readFileSync(runsPath, 'utf8').trim().split('\n').length, 2)
})

test('online group CLI runs reuse related sessions and reset explicitly new tasks', async context => {
  const { root, writeCli, registry } = createFixture(context)
  writeCli('codex', `
cd "$HOME" || exit 11
printf '%s\n' "$@" > argv
cat > prompt
if printf '%s\n' "$@" | grep -qx 'resume'; then
  session_id=$(cat session-id)
else
  count=$(cat session-count 2>/dev/null || printf '0')
  count=$((count + 1))
  printf '%s\n' "$count" > session-count
  session_id="session-\${PWD##*/}-$count"
fi
printf '%s\n' "$session_id" > session-id
printf '{"type":"thread.started","thread_id":"%s"}\\n' "$session_id"
printf '%s\n' '{"type":"item.completed","item":{"type":"agent_message","text":"Done"}}'
`)
  const groupId = 'online-multi-cli'
  const reviewer = `local_worker_codex_${'a'.repeat(32)}`
  const planner = `local_worker_codex_${'b'.repeat(32)}`
  saveOnlineGroupCliOptions(root, groupId, 'local_cli_codex', { modelId: 'legacy-model' })
  const entries = [
    { agentId: reviewer, modelId: 'review-model', reasoningEffort: 'high' },
    { agentId: planner, modelId: 'plan-model', reasoningEffort: 'low' }
  ]
  for (const { agentId, ...options } of entries) saveOnlineGroupCliOptions(root, groupId, agentId, options)
  const run = (agentId) => runOnlineGroupLocalAgent({ groupId, agentId, task: 'Review', context: '' }, registry, root)
  assert.deepEqual(await Promise.all(entries.map(({ agentId }) => run(agentId))), ['Done', 'Done'])
  for (const { agentId, modelId, reasoningEffort } of entries) {
    const directory = path.join(root, 'online-groups', 'cli-workspace', groupId, agentId)
    const argv = fs.readFileSync(path.join(onlineState(registry, root, groupId, agentId), 'argv'), 'utf8')
    assert.match(argv, /sandbox_mode="read-only"/)
    assert.ok(argv.includes(`--model=${modelId}\n-c\nmodel_reasoning_effort="${reasoningEffort}"`))
    assert.ok(registry.getSession(onlineGroupCliSessionKey(groupId), agentId, directory)?.sessionId)
  }
  assert.equal(await runOnlineGroupLocalAgent({ groupId, agentId: reviewer, task: '继续检查 Review 的发布风险', context: '' }, registry, root), 'Done')
  const reviewerDirectory = path.join(root, 'online-groups', 'cli-workspace', groupId, reviewer)
  const resumedSession = registry.getSession(onlineGroupCliSessionKey(groupId), reviewer, reviewerDirectory)?.sessionId
  assert.ok(resumedSession)
  assert.match(fs.readFileSync(path.join(onlineState(registry, root, groupId, reviewer), 'argv'), 'utf8'), /\nresume\n/)
  assert.match(fs.readFileSync(path.join(onlineState(registry, root, groupId, reviewer), 'prompt'), 'utf8'), /上一轮相关任务\nReview/)

  assert.equal(await runOnlineGroupLocalAgent({ groupId, agentId: reviewer, task: '新任务：规划周末旅行', context: '' }, registry, root), 'Done')
  const fresh = fs.readFileSync(path.join(onlineState(registry, root, groupId, reviewer), 'argv'), 'utf8')
  assert.doesNotMatch(fresh, /\nresume\n/)
  assert.doesNotMatch(fs.readFileSync(path.join(onlineState(registry, root, groupId, reviewer), 'prompt'), 'utf8'), /## 上一轮相关任务/)
  assert.notEqual(registry.getSession(onlineGroupCliSessionKey(groupId), reviewer, reviewerDirectory)?.sessionId, resumedSession)
  assert.deepEqual(readOnlineGroupCliOptions(root, groupId, 'local_cli_codex'), { modelId: 'legacy-model' })
})

test('mention completions work after spaces, next to Chinese text and with a full-width at sign', () => {
  assert.deepEqual(findGroupMentionQuery('@', 1), { start: 0, end: 1, query: '' })
  assert.deepEqual(findGroupMentionQuery('please @', 8), { start: 7, end: 8, query: '' })
  assert.deepEqual(findGroupMentionQuery('请帮我＠Cod', 7), { start: 3, end: 7, query: 'Cod' })
  assert.deepEqual(findGroupMentionQuery('@@co and more', 4), { start: 1, end: 4, query: 'co' })
  assert.equal(findGroupMentionQuery('@Codex CLI ', 11), null)
})

test('a room prefers its explicit workspace, then task, project, and managed directory', async context => {
  const { root } = createFixture(context)
  const dataDir = path.join(root, 'app-data')
  const task = path.join(root, 'task')
  const project = path.join(root, 'project')
  const room = path.join(root, 'room-workspace')
  fs.mkdirSync(task)
  fs.mkdirSync(project)
  fs.mkdirSync(room)
  assert.deepEqual(await resolveRoomLocalWorkspace(dataDir, 'room', task, project, room), { path: room, source: 'group' })
  const taskWorkspace = await resolveRoomLocalWorkspace(dataDir, 'room', task, project)
  assert.deepEqual(taskWorkspace, { path: task, source: 'task' })
  fs.rmdirSync(task)
  await assert.rejects(prepareRoomLocalWorkspace(taskWorkspace), /approved working directory is no longer available/)
  assert.deepEqual(await resolveRoomLocalWorkspace(dataDir, 'room', path.join(root, 'missing-task'), project), { path: project, source: 'project' })
  const workspace = await resolveRoomLocalWorkspace(dataDir, '../room')
  assert.equal(workspace.source, 'room')
  assert.equal(path.dirname(workspace.path), path.join(dataDir, 'room-workspaces'))
  assert.notEqual(workspace.path, (await resolveRoomLocalWorkspace(dataDir, 'room')).path)
  assert.equal(fs.existsSync(workspace.path), false)
  assert.equal(await prepareRoomLocalWorkspace(workspace), workspace.path)
  assert.ok(fs.statSync(workspace.path).isDirectory())
})

test('CLI turn resumes the same room session with the current sandbox mode', async context => {
  const { root, writeCli, registry } = createFixture(context)
  writeCli('codex', `
printf '%s\n' "$@" > "$HOME/argv"
cat > "$HOME/prompt"
printf '%s\n' '{"type":"thread.started","thread_id":"session-42"}'
printf '%s\n' '{"type":"item.completed","item":{"type":"agent_message","text":"CLI evidence: tests passed"}}'
`)
  const request = { groupId: 'room-1', agentId: 'local_cli_codex', prompt: 'Implement task', workspaceRoot: root, allowWorkspaceWrites: true }
  assert.equal((await runLocalAgent(request, registry)).text, 'CLI evidence: tests passed')
  assert.equal(registry.getSession('room-1', request.agentId, root).sessionId, 'session-42')
  assert.equal(registry.getSession('room-2', request.agentId, root), null)
  assert.throws(() => registry.bindSession('room-2', request.agentId, root, 'session-42'), /already assigned/)
  await runLocalAgent({ ...request, prompt: 'Continue task', allowWorkspaceWrites: false }, registry)
  const argv = fs.readFileSync(path.join(registry.cliState('room-1', 'local_cli_codex', root), 'argv'), 'utf8')
  assert.match(argv, /exec\nresume\n[\s\S]*session-42/)
  assert.match(argv, /sandbox_mode="read-only"/)
  assert.doesNotMatch(argv, /^-s$|--auto|--dangerously-bypass/m)
  assert.equal(fs.readFileSync(path.join(registry.cliState('room-1', 'local_cli_codex', root), 'prompt'), 'utf8'), 'Continue task')
})

test('session discovery filters other workspaces and already assigned sessions', async context => {
  const { root, writeCli, registry } = createFixture(context)
  writeCli('opencode', `printf '%s\n' '[{"id":"ses_here","directory":"${root}"},{"id":"ses_other","directory":"/"},{"id":"ses_unknown"},{"id":"ses_claimed","directory":"${root}"}]'`)
  registry.bindSession('room-1', 'local_cli_opencode', root, 'ses_claimed')
  assert.deepEqual((await registry.discoverSessions('local_cli_opencode', root)).map(item => item.sessionId), ['ses_here'])
  registry.releaseRoomSessions('room-1')
  const reopened = new LocalAgentRegistry(path.dirname(registry.cliData))
  assert.equal(reopened.isSessionRetired('ses_claimed'), true)
  assert.deepEqual((await reopened.discoverSessions('local_cli_opencode', root)).map(item => item.sessionId), ['ses_here'])
  assert.throws(() => reopened.bindSession('room-2', 'local_cli_opencode', root, 'ses_claimed'), /cleared/)
})

test('workers have distinct session bindings and a CLI session cannot be shared by two workers', context => {
  const { root, registry } = createFixture(context)
  const first = 'local_worker_codex_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa'
  const second = 'local_worker_codex_bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb'
  const releaseFirst = registry.reserveRun('room', first, root)
  const releaseSecond = registry.reserveRun('room', second, root)
  registry.saveSession('room', first, root, 'first-thread')
  registry.saveSession('room', second, root, 'second-thread')
  assert.throws(() => registry.saveSession('room', second, root, 'first-thread'), /already assigned/)
  assert.throws(() => registry.saveSession('other-room', 'local_cli_codex', root, 'first-thread'), /already assigned/)
  assert.throws(() => registry.releaseWorkerSessions('room', first), /still running/)
  releaseFirst()
  registry.releaseWorkerSessions('room', first)
  assert.equal(registry.getSession('room', first, root), null)
  assert.equal(registry.isSessionRetired('first-thread'), false)
  assert.equal(registry.getSession('room', second, root)?.sessionId, 'second-thread')
  releaseSecond()
})

test('Codex session discovery requests threads for the chosen workspace', async context => {
  const { root, writeCli, registry } = createFixture(context)
  writeCli('codex', `
read -r request
printf '%s\n' '{"id":1,"result":{}}'
read -r notification
read -r query
printf '%s' "$query" > "$HOME/thread-query"
printf '%s\n' '{"id":2,"result":{"data":[{"id":"thread-id","sessionId":"tree-id","cwd":"${root}","name":"Review"},{"id":"child-id","parentThreadId":"thread-id","cwd":"${root}"}]}}'
`)
  assert.deepEqual((await registry.discoverSessions('local_cli_codex', root)).map(item => item.sessionId), ['thread-id'])
  const query = JSON.parse(fs.readFileSync(path.join(registry.cliState('', 'local_cli_codex', root), 'thread-query'), 'utf8'))
  assert.equal(query.method, 'thread/list')
  assert.equal(query.params.cwd, root)
})

test('model catalogs follow the active CLI and workspace configuration', async context => {
  const { root, writeCli, registry } = createFixture(context)
  writeCli('codex', `
test "$1" = 'app-server' || exit 2
read -r request
printf '%s\n' '{"id":1,"result":{}}'
read -r notification
read -r query
case "$query" in
  *config/read*) printf '%s' "$query" > "$HOME/config-query"
    printf '%s\n' '{"id":2,"result":{"config":{"model":"configured-codex","model_provider":"test-provider","privateValue":"internal"}}}' ;;
  *model/list*) printf '%s' "$query" > "$HOME/models-query"
    printf '%s\n' '{"id":2,"result":{"data":[{"model":"codex-option","displayName":"Codex Option"},{"model":"hidden-model","hidden":true}]}}' ;;
esac
`)
  writeCli('opencode', `
case "$*" in
  'debug config --pure') printf '%s\n' '{"model":"local-provider/configured-opencode","provider":{"local-provider":{"models":{"custom":{"name":"Custom Model"}}},"disabled":{"models":{"hidden":{}}}},"disabled_providers":["disabled"]}' ;;
  'models --pure') printf '%s\n' 'local-provider/custom' 'local-provider/extra' 'disabled/hidden' ;;
  *) exit 2 ;;
esac
`)
  writeCli('claude', 'exit 2')
  const userSettings = path.join(root, '.claude')
  const workspace = path.join(root, 'workspace')
  fs.mkdirSync(userSettings)
  fs.mkdirSync(path.join(workspace, '.claude'), { recursive: true })
  fs.writeFileSync(path.join(userSettings, 'settings.json'), JSON.stringify({ model: 'user-claude', modelPicker: { options: [{ model: 'custom-claude', label: 'Custom Claude' }] } }))
  fs.writeFileSync(path.join(workspace, '.claude', 'settings.local.json'), JSON.stringify({ model: 'workspace-claude', availableModels: ['workspace-claude', 'custom-claude'] }))
  const state = registry.cliState('', 'local_cli_codex', workspace)
  const profiles = await registry.discover()
  const find = kind => profiles.find(profile => profile.kind === kind)
  assert.deepEqual(await readLocalCliModels(find('codex'), workspace, root, {}, registry.cliData), {
    defaultModelId: 'configured-codex', models: [{ id: 'configured-codex', label: 'configured-codex' }, { id: 'codex-option', label: 'Codex Option' }]
  })
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(state, 'config-query'), 'utf8')), {
    id: 2, method: 'config/read', params: { includeLayers: false, cwd: workspace }
  })
  assert.equal(JSON.parse(fs.readFileSync(path.join(state, 'models-query'), 'utf8')).params.modelProvider, 'test-provider')
  assert.deepEqual(await readLocalCliModels(find('opencode'), workspace, root), {
    defaultModelId: 'local-provider/configured-opencode', models: [
      { id: 'local-provider/configured-opencode', label: 'local-provider/configured-opencode' },
      { id: 'local-provider/custom', label: 'Custom Model' }, { id: 'local-provider/extra', label: 'local-provider/extra' }
    ]
  })
  assert.equal((await readLocalCliModels(find('claude'), undefined, root, {})).defaultModelId, 'user-claude')
  assert.deepEqual(await readLocalCliModels(find('claude'), workspace, root, {}), {
    defaultModelId: 'workspace-claude', models: [{ id: 'workspace-claude', label: 'workspace-claude' }, { id: 'custom-claude', label: 'Custom Claude' }]
  })
  assert.equal((await readLocalCliModels(find('claude'), workspace, root, { ANTHROPIC_MODEL: 'shell-claude' })).defaultModelId, 'shell-claude')
  assert.deepEqual(await readLocalCliModels({ ...find('codex'), available: false }), { defaultModelId: null, models: [] })
})

test('stopping an active CLI turn terminates its child process group', { timeout: 6000 }, async context => {
  const { root, writeCli, registry } = createFixture(context)
  writeCli('codex', `
cat >/dev/null
sleep 30 &
printf '%s\n' "$!" > "$HOME/worker-pid"
printf '%s\n' '{"type":"item.started","item":{"type":"command_execution","command":"wait"}}'
wait
`)
  const controller = new AbortController()
  const reason = new Error('User stopped room')
  let receivedToolEvent = false
  await assert.rejects(runLocalAgent({
    groupId: 'room-1',
    agentId: 'local_cli_codex',
    prompt: 'Wait',
    workspaceRoot: root,
    allowWorkspaceWrites: false,
    abortSignal: controller.signal,
    onEvent: event => {
      if (event.kind !== 'tool') return
      receivedToolEvent = true
      controller.abort(reason)
    }
  }, registry), error => error === reason)
  assert.equal(receivedToolEvent, true)
  const workerPid = Number(fs.readFileSync(path.join(registry.cliState('room-1', 'local_cli_codex', root), 'worker-pid'), 'utf8').trim())
  let alive = true
  for (let attempt = 0; attempt < 20; attempt++) {
    try {
      process.kill(workerPid, 0)
    } catch {
      alive = false
      break
    }
    await delay(25)
  }
  assert.equal(alive, false, 'The managed CLI child process must stop with its parent.')
})

test('an abort without a reason does not put the AbortSignal text in the room', { timeout: 6000 }, async context => {
  const { root, writeCli, registry } = createFixture(context)
  writeCli('codex', `
cat >/dev/null
sleep 30 &
printf '%s\n' "$!" > "$HOME/worker-pid"
printf '%s\n' '{"type":"item.started","item":{"type":"command_execution","command":"wait"}}'
wait
`)
  const controller = new AbortController()
  await assert.rejects(runLocalAgent({
    groupId: 'room-1',
    agentId: 'local_cli_codex',
    prompt: 'Wait',
    workspaceRoot: root,
    allowWorkspaceWrites: false,
    abortSignal: controller.signal,
    onEvent: event => {
      if (event.kind === 'tool') controller.abort()
    }
  }, registry), error => {
    assert.equal(error.message, 'Local Agent turn stopped.')
    assert.notEqual(error.message, 'This operation was aborted')
    return true
  })
})

test('installed Rust harness dispatches CLI work, persists invitations and shares prior results', {
  skip: !process.env.WORLDBASE_RUST_HARNESS,
  timeout: 30_000
}, async context => {
  const { root, writeCli, registry } = createFixture(context)
  writeCli('codex', `
cat > codex-prompt
printf '%s\n' '{"type":"thread.started","thread_id":"session-codex"}'
printf '%s\n' '{"type":"item.completed","item":{"type":"reasoning","text":"Review the fixture first"}}'
printf '%s\n' '{"type":"item.started","item":{"type":"command_execution","command":"check fixture"}}'
printf '%s\n' '{"type":"item.completed","item":{"type":"agent_message","text":"{\\"message\\":\\"Codex produced evidence\\",\\"handoffs\\":[{\\"agentId\\":\\"local_cli_claude\\",\\"role\\":\\"Reviewer\\",\\"exitAfterTask\\":false,\\"task\\":\\"Review the Codex result\\"}]}"}}'
`)
  writeCli('claude', `
cat > claude-prompt
while test "$#" -gt 0; do
  if test "$1" = '--add-dir'; then
    shift
    cat "$1/messages.json" > shared-archive
  fi
  shift
done
printf '%s\n' '{"type":"result","session_id":"session-claude","result":"Claude reviewed the evidence"}'
`)
  const agents = new Map()
  const agentStore = {
    get: id => agents.get(id),
    save: agent => { agents.set(agent.id, agent); return agent }
  }
  const client = new RustHarnessClient({ workspace: root, dataDir: path.join(root, 'rust'), onEvent () {} })
  const saved = { agentStore: mainState.agentStore, localAgentRegistry: mainState.localAgentRegistry, rustHarness: mainState.rustHarness }
  Object.assign(mainState, { agentStore, localAgentRegistry: registry, rustHarness: client })
  globalThis.__worldbaseRoomSmokeState = mainState
  context.after(() => {
    client.dispose()
    Object.assign(mainState, saved)
    delete globalThis.__worldbaseRoomSmokeState
  })
  const codex = agentStore.save(await client.saveAgent(localAgentDefinition(await registry.get('local_cli_codex'))))
  const groupId = 'cli-room'
  const localWorkspace = await resolveRoomLocalWorkspace(path.join(root, 'app-data'), groupId)
  // Invitations require a persisted room workspace. Creation still waits for the first approval.
  const group = await client.saveAgentGroup({
    id: groupId, name: 'CLI Room', coordinatorAgentId: codex.id, memberAgentIds: [],
    workspaceRoot: localWorkspace.path
  })
  const nativeGroupId = 'room-cli-room'
  const { runNativeRoom } = await loadRoomAdapter(root)
  const request = 'Implement the fixture and get a review'
  const progress = []
  const joined = []
  const approvals = []
  const result = await runNativeRoom({
    client, group, agents: [codex], localAgentRegistry: registry,
    messages: [{ role: 'user', content: request }],
    sessionId: 'test-room-stream', localWorkspace,
    requestWorkspaceApproval: async approval => {
      assert.equal(approval.purpose, 'room_workspace')
      assert.ok(approval.detail.includes(localWorkspace.path))
      if (approvals.length === 0) assert.equal(fs.existsSync(localWorkspace.path), false)
      approvals.push(approval)
      return true
    },
    onMembershipChanged: group => joined.push(group), onProgress: event => progress.push(event)
  })
  assert.equal(approvals.length, 2)
  const [reviewer] = joined[0].localWorkers
  const reviewerName = roomLocalWorkerName(reviewer)
  assert.deepEqual(result.map(reply => reply.content), [
    `@${reviewerName} Review the Codex result\n\nCodex produced evidence`,
    `@${codex.name} Claude reviewed the evidence`
  ])
  assert.deepEqual(progress.filter(event => event.type === 'room_message').map(event => event.roomMessage.speakerName), [codex.name, reviewerName])
  assert.deepEqual(progress.filter(event => event.type === 'room_member_status').map(event => event.roomMemberStatus.status), ['queued', 'running', 'completed'])
  assert.deepEqual(progress.filter(event => event.type === 'thinking').map(event => event.content.trim()), ['Review the fixture first'])
  assert.ok(progress.some(event => event.type === 'progress' && event.detail === 'shell: check fixture'))
  assert.equal(progress.some(event => event.type === 'group_peer_message'), false)
  assert.equal(joined.length, 1)
  assert.equal(reviewer.kind, 'claude')
  assert.deepEqual((await client.getAgentGroup(group.id)).localWorkers, [reviewer])
  const prompt = fs.readFileSync(path.join(localWorkspace.path, 'claude-prompt'), 'utf8')
  assert.match(prompt, /Codex produced evidence/)
  assert.match(prompt, /Review the Codex result/)
  assert.match(prompt, /Work as an autonomous teammate/)
  assert.match(prompt, /split it into concrete parts and hand off independent parts immediately/)
  assert.match(prompt, /finish this turn immediately/)
  assert.match(prompt, /Do not wait, poll, or keep reading room messages/)
  assert.match(prompt, /Before asking the user, check whether a safe, reversible default exists/)
  assert.match(prompt, /Do not ask the user to @ someone/)
  assert.match(fs.readFileSync(path.join(localWorkspace.path, 'shared-archive'), 'utf8'), /Codex produced evidence/)
  assert.match(fs.readFileSync(path.join(localWorkspace.path, 'shared-archive'), 'utf8'), new RegExp(`@${reviewerName}`))
  assert.ok((await client.listConversationMessages(`group-${nativeGroupId}`)).some(row => row.content.includes(`@${reviewerName}\nReview the Codex result`)))
  const nativeGroup = await client.getNativeGroup(nativeGroupId)
  assert.equal(nativeGroup.members.length, 2)
  assert.ok(nativeGroup.members.every(member => member.localRuntime === true))
  const clarify = 'Check cancellation too'
  const injected = await client.injectNativeGroup('test-room-stream', nativeGroupId, clarify, [codex.id])
  assert.equal(injected.queued, 1)
  assert.ok((await client.listConversationMessages(`group-${nativeGroupId}`)).some(row => row.content.includes(clarify)))

  const unapprovedWorkspace = await resolveRoomLocalWorkspace(path.join(root, 'app-data'), 'different-workspace')
  await assert.rejects(runNativeRoom({
    client, group: await client.getAgentGroup(group.id), agents: [codex], localAgentRegistry: registry,
    messages: [{ role: 'user', content: '@Codex CLI Verify the example' }],
    sessionId: 'denied-room-stream',
    localWorkspace: unapprovedWorkspace,
    context: { authMode: 'strict' },
    requestWorkspaceApproval: async approval => {
      assert.equal(approval.purpose, 'room_workspace')
      assert.ok(approval.detail.includes(unapprovedWorkspace.path))
      return false
    }
  }), /roomWorkspaceDenied/)
  assert.equal(fs.existsSync(unapprovedWorkspace.path), false)

  const handoffReply = JSON.stringify({
    type: 'item.completed',
    item: {
      type: 'agent_message',
      text: JSON.stringify({ message: 'Codex finished the draft', handoffs: [{ agentId: `@${reviewerName}`, task: 'Review the direct result' }] })
    }
  })
  writeCli('codex', `
cat > codex-direct-prompt
printf '%s\n' '${handoffReply}'
`)
  const directReplies = []
  const directApprovals = []
  const directResult = await runNativeRoom({
    client, group: await client.getAgentGroup(group.id), agents: [codex], localAgentRegistry: registry,
    messages: [{ role: 'user', content: '@Codex CLI Return the result' }],
    sessionId: 'approved-direct-room-stream',
    localWorkspace,
    requestWorkspaceApproval: async approval => {
      assert.equal(approval.purpose, 'room_workspace')
      assert.ok(approval.detail.includes(localWorkspace.path))
      directApprovals.push(approval.title)
      return true
    },
    onProgress: event => { if (event.type === 'room_message') directReplies.push(event.roomMessage) }
  })
  assert.deepEqual(directResult.map(reply => reply.content), [
    `@${reviewerName} Review the direct result\n\nCodex finished the draft`,
    `@${codex.name} Claude reviewed the evidence`
  ])
  assert.deepEqual(directApprovals, [codex.name, reviewerName].map(name => `mainDialog.roomWorkspaceApprovalTitle ${name}`))
  assert.deepEqual(directReplies, [
    { speakerName: codex.name, speakerIcon: codex.icon, content: `@${reviewerName} Review the direct result\n\nCodex finished the draft` },
    { speakerName: reviewerName, speakerIcon: '⌘', content: `@${codex.name} Claude reviewed the evidence` }
  ])
  assert.match(fs.readFileSync(path.join(localWorkspace.path, 'claude-prompt'), 'utf8'), /From Codex CLI:\nReview the direct result/)

  writeCli('codex', `
cat > codex-all-prompt
printf '%s\n' '{"type":"item.completed","item":{"type":"agent_message","text":"Codex is here"}}'
`)
  const broadcastApprovals = []
  const broadcast = await runNativeRoom({
    client, group: await client.getAgentGroup(group.id), agents: [codex], localAgentRegistry: registry,
    messages: [{ role: 'user', content: '@all Check in' }],
    sessionId: 'broadcast-room-stream', localWorkspace,
    requestWorkspaceApproval: async approval => { broadcastApprovals.push(approval.title); return true }
  })
  assert.deepEqual(broadcast.map(reply => reply.speakerName), [codex.name, reviewerName])
  assert.deepEqual(broadcastApprovals.sort(), [codex.name, reviewerName].map(name => `mainDialog.roomWorkspaceApprovalTitle ${name}`).sort())
  assert.match(fs.readFileSync(path.join(localWorkspace.path, 'codex-all-prompt'), 'utf8'), /Check in/)
  assert.match(fs.readFileSync(path.join(localWorkspace.path, 'claude-prompt'), 'utf8'), /Check in/)
})

test('two roles run concurrently on one CLI, keep separate sessions, and leave without losing results', {
  skip: !process.env.WORLDBASE_RUST_HARNESS,
  timeout: 30_000
}, async context => {
  const { root, writeCli, registry } = createFixture(context)
  writeCli('codex', `
prompt=$(cat)
case "$prompt" in
  *'Role: Frontend'*) own=frontend; peer=tester ;;
  *'Role: Tests'*) own=tester; peer=frontend ;;
  *) exit 2 ;;
esac
printf '%s\n' "$prompt" > "$own-prompt"
printf '%s\n' "$@" > "$own-args"
touch "$own-started"
attempts=0
while test ! -f "$peer-started"; do
  attempts=$((attempts + 1))
  test "$attempts" -lt 100 || exit 3
  sleep .03
done
printf '{"type":"thread.started","thread_id":"%s-thread"}\n' "$own"
printf '{"type":"item.completed","item":{"type":"agent_message","text":"%s result"}}\n' "$own"
`)
  const client = new RustHarnessClient({ workspace: root, dataDir: path.join(root, 'rust'), onEvent () {} })
  const saved = { localAgentRegistry: mainState.localAgentRegistry, rustHarness: mainState.rustHarness }
  Object.assign(mainState, { localAgentRegistry: registry, rustHarness: client })
  globalThis.__worldbaseRoomSmokeState = mainState
  context.after(() => {
    client.dispose()
    Object.assign(mainState, saved)
    delete globalThis.__worldbaseRoomSmokeState
  })

  const created = await client.saveAgentGroup({
    id: 'worker-room',
    name: 'Worker Room',
    maxParallelWorkers: 2
  })
  await assert.rejects(
    inviteRoomLocalWorker('local_cli_codex', created.id, { role: 'Frontend', exitAfterTask: true }),
    /roomWorkspaceRequiredForCli|working directory|工作目录/
  )
  const group = await setRoomLocalWorkspace(created.id, root, 'worker-room')
  assert.equal(group.workspaceRoot, root)
  assert.equal(group.workspaceRootName, 'worker-room')
  const [{ worker: frontend }, { worker: tester }] = await Promise.all([
    inviteRoomLocalWorker('local_cli_codex', group.id, { role: 'Frontend', instructions: 'Only edit UI components.', exitAfterTask: true, modelId: 'frontend-model', reasoningEffort: 'medium' }),
    inviteRoomLocalWorker('local_cli_codex', group.id, { role: 'Tests', instructions: 'Only write tests.', exitAfterTask: false, modelId: 'test-model', reasoningEffort: 'high' })
  ])
  assert.notEqual(frontend.id, tester.id)
  const currentGroup = await client.getAgentGroup(group.id)
  assert.deepEqual(new Set(currentGroup.localWorkers.map(worker => worker.id)), new Set([frontend.id, tester.id]))
  assert.deepEqual(currentGroup.localWorkers.map(worker => [worker.role, worker.modelId, worker.reasoningEffort]).sort(), [
    ['Frontend', 'frontend-model', 'medium'], ['Tests', 'test-model', 'high']
  ])
  assert.deepEqual(await client.listAgents(), [])
  const workspace = await resolveRoomLocalWorkspace(
    path.join(root, 'app-data'),
    group.id,
    undefined,
    undefined,
    group.workspaceRoot
  )
  assert.deepEqual(workspace, { path: root, source: 'group' })
  const { runNativeRoom } = await loadRoomAdapter(root)
  const approvals = []
  const run = (room, text) => runNativeRoom({
    client, group: room, agents: [], localAgentRegistry: registry, localWorkspace: workspace,
    messages: [{ role: 'user', content: text }], sessionId: 'worker-stream',
    requestWorkspaceApproval: async approval => { approvals.push(approval); return true }
  })
  const results = await run(currentGroup, '@all Start your own assignment')
  assert.deepEqual(new Set(results.map(reply => reply.speakerName)), new Set([roomLocalWorkerName(frontend), roomLocalWorkerName(tester)]))
  assert.equal(approvals.length, 2)
  assert.match(fs.readFileSync(path.join(workspace.path, 'frontend-prompt'), 'utf8'), /Only edit UI components/)
  assert.match(fs.readFileSync(path.join(workspace.path, 'tester-prompt'), 'utf8'), /Only write tests/)
  assert.match(fs.readFileSync(path.join(workspace.path, 'frontend-args'), 'utf8'), /--model=frontend-model\n-c\nmodel_reasoning_effort="medium"/)
  assert.equal(registry.getSession(group.id, frontend.id, workspace.path), null)
  assert.equal(registry.getSession(group.id, tester.id, workspace.path)?.sessionId, 'tester-thread')
  const remaining = await client.getAgentGroup(group.id)
  assert.deepEqual(remaining.localWorkers, [tester])
  const nativeGroupId = `room-${group.id}`
  assert.deepEqual((await client.getNativeGroup(nativeGroupId)).members.map(member => member.agentId), [tester.id])

  assert.deepEqual((await run(remaining, '@all Check your own result')).map(reply => reply.speakerName), [roomLocalWorkerName(tester)])
  const resumedArgs = fs.readFileSync(path.join(workspace.path, 'tester-args'), 'utf8')
  assert.match(resumedArgs, /exec\nresume\n[\s\S]*tester-thread/)
  assert.match(resumedArgs, /--model=test-model\n-c\nmodel_reasoning_effort="high"/)
  assert.doesNotMatch(resumedArgs, /frontend-thread/)
  const removed = await removeRoomLocalWorker(group.id, tester.id)
  assert.equal(removed.removed, true)
  assert.deepEqual(removed.group.localWorkers, [])
  assert.equal(registry.getSession(group.id, tester.id, workspace.path), null)
  assert.deepEqual((await client.saveAgentGroup(currentGroup)).localWorkers, [])
  const history = await client.listConversationMessages(`group-${nativeGroupId}`)
  assert.ok(history.some(row => row.content.includes('frontend result')))
  assert.ok(history.some(row => row.content.includes('tester result')))
})

test('clearing or deleting a room drops its app-owned history and CLI session bindings', {
  skip: !process.env.WORLDBASE_RUST_HARNESS,
  timeout: 30_000
}, async context => {
  const { root, writeCli, registry } = createFixture(context)
  writeCli('codex', String.raw`
prompt=$(cat)
printf '%s\n' "$prompt" > latest-prompt
printf '%s\n' "$@" > latest-args
archive=$(printf '%s\n' "$prompt" | sed -n 's/^The shared room message archive is readable at \(.*\/messages\.json\)\. Read.*$/\1/p')
cat "$archive" > latest-archive || exit 4
case "$prompt" in
  *'obsolete-room-marker'*) thread=old-thread ;;
  *) thread=new-thread ;;
esac
printf '{"type":"thread.started","thread_id":"%s"}\n' "$thread"
printf '%s\n' '{"type":"item.completed","item":{"type":"agent_message","text":"Fixture done"}}'
`)
  const options = { workspace: root, dataDir: path.join(root, 'rust'), onEvent () {} }
  const clients = [new RustHarnessClient(options)]
  context.after(() => { for (const client of clients) client.dispose() })
  const original = clients[0]
  const codex = localAgentDefinition(await registry.get('local_cli_codex'))
  const group = await original.saveAgentGroup({ id: 'cleared-room', name: 'Room', coordinatorAgentId: codex.id })
  const other = await original.saveAgentGroup({ id: 'other-room', name: 'Unchanged', coordinatorAgentId: codex.id })
  registry.saveSession(other.id, codex.id, root, 'unrelated-thread')
  const { runNativeRoom, clearNativeRoomContext, deleteNativeRoom } = await loadRoomAdapter(root)
  const workspace = await resolveRoomLocalWorkspace(path.join(root, 'app-data'), group.id)
  const run = (client, text) => runNativeRoom({
    client, group, agents: [codex], localAgentRegistry: registry, localWorkspace: workspace,
    messages: [{ role: 'user', content: text }], sessionId: 'clear-room-stream', requestWorkspaceApproval: async () => true
  })
  await run(original, 'Remember obsolete-room-marker')
  assert.equal(registry.getSession(group.id, codex.id, workspace.path)?.sessionId, 'old-thread')
  const nativeId = nativeRoomId(group)
  await original.injectNativeGroup('clear-room-stream', nativeId, 'obsolete-clarification-marker', [codex.id])
  assert.match(fs.readFileSync(path.join(workspace.path, 'latest-archive'), 'utf8'), /obsolete-room-marker/)

  let updated
  await clearNativeRoomContext(original, group.id, registry, async cleared => { updated = cleared })
  assert.notEqual(nativeRoomId(updated), nativeId)
  assert.equal(updated.coordinatorAgentId, codex.id)
  assert.equal(registry.getSession(group.id, codex.id, workspace.path), null)
  assert.equal(registry.isSessionRetired('old-thread'), true)
  assert.equal(registry.getSession(other.id, codex.id, root)?.sessionId, 'unrelated-thread')
  assert.deepEqual(await original.listConversationMessages(`group-${nativeId}`), [])
  await assert.rejects(original.getNativeGroup(nativeId), /not found/)
  await assert.rejects(original.createNativeGroup({
    logicalGroupId: group.id, sessionId: nativeId, room: true, topic: group.name, mode: 'coordinator_only',
    members: [{ name: codex.name, agentId: codex.id, persona: '', localRuntime: true }]
  }), /room context has changed/)

  original.dispose()
  const reopened = new RustHarnessClient(options)
  clients.push(reopened)
  assert.equal((await reopened.getAgentGroup(group.id)).roomContextId, updated.roomContextId)
  await run(reopened, 'Begin a fresh assignment')
  for (const file of ['latest-prompt', 'latest-archive']) {
    const text = fs.readFileSync(path.join(workspace.path, file), 'utf8')
    assert.match(text, /Begin a fresh assignment/)
    assert.doesNotMatch(text, /obsolete-room-marker|obsolete-clarification-marker/)
  }
  assert.doesNotMatch(fs.readFileSync(path.join(workspace.path, 'latest-args'), 'utf8'), /resume|old-thread/)
  assert.equal(registry.getSession(localRoomSessionKey(updated), codex.id, workspace.path)?.sessionId, 'new-thread')

  const visibleId = 'visible-room-chat'
  await reopened.call('conversation.sync', {
    id: visibleId, title: group.name, messages: [{ role: 'user', content: 'Visible room history' }]
  })
  await reopened.call('memory.save', { entry: {
    id: 'room-only-fact', scopeType: 'user', scopeId: 'local-user', title: 'Room-only fact', summary: 'Remember this in the room',
    sourceConversationId: visibleId
  } })
  let removedVisibleHistory = false
  assert.equal(await deleteNativeRoom(reopened, group.id, registry, async () => {
    removedVisibleHistory = true
    assert.deepEqual(await reopened.listConversationMessages(visibleId), [])
  }, [visibleId]), true)
  assert.equal(removedVisibleHistory, true)
  assert.equal(await reopened.getAgentGroup(group.id), null)
  assert.deepEqual(await reopened.listConversationMessages(`group-${nativeRoomId(updated)}`), [])
  assert.deepEqual((await reopened.call('memory.list', { query: 'Room-only fact' })).entries, [])
  assert.equal(registry.getSession(localRoomSessionKey(updated), codex.id, workspace.path), null)
  assert.equal(registry.isSessionRetired('new-thread'), true)
  assert.equal(registry.getSession(other.id, codex.id, root)?.sessionId, 'unrelated-thread')
  assert.ok(fs.existsSync(path.join(workspace.path, 'latest-archive')))
})
