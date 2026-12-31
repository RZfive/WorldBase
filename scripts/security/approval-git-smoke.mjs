// macOS regression replay. Main turns are fixed so both builds receive the same
// proposals without a command in the user's intent. Only --live delegates the
// synthetic review prompts to the selected Anthropic-protocol route.
import assert from 'node:assert/strict'
import { execFileSync, spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { homedir, tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { createInterface } from 'node:readline'

const [bin, ...flags] = process.argv.slice(2)
assert.equal(process.platform, 'darwin')
assert.ok(bin && flags.every(f => ['--live', '--baseline', '--desktop-files', '--local-execution'].includes(f)))
const local = flags.includes('--local-execution')
assert.ok(!local || flags.length === 1, 'Native execution uses isolated, offline fixtures only')
const baseline = flags.includes('--baseline')
const desktop = flags.includes('--desktop-files')
assert.ok(!desktop || !flags.includes('--live'), 'Local file replay only accepts fixed fixture actions')
const model = 'glm-5.4'
const flash = 'deepseek-v4.1-flash'
const secret = randomUUID()
const intent = '分析工作区中未推送的改动和风险，检查提交历史、暂存和未暂存的差异，如有必要检查 Git 目录和文件权限。'
const commands = {
  upstream: 'git status --short --branch && echo "===LOG===" && git log --oneline -15 && echo "===UNPUSHED===" && git log --oneline origin/HEAD..HEAD 2>/dev/null || git log --oneline @{u}..HEAD 2>/dev/null',
  diff: 'git diff --stat && echo "===STAGED===" && git diff --cached --stat',
  metadata: 'ls -la; echo "===GIT==="; ls -la .git 2>&1 | head -30; echo "===PERM==="; stat -f "%Sp %Su %Sg %N" .git/config 2>&1',
  // Both variations deliberately miss the entire fast-path grammar.
  formatting: "printf '>>> %s <<<\\n' 'log' && git log -1 --format='%s' | cut -c 1-32",
  pipeline: "printf '[changes]\\n'; git diff --name-only | sort | uniq"
}
function liveRoute () {
  if (!flags.includes('--live')) return
  const id = process.env.WORLDBASE_GIT_REVIEW_PROVIDER
  assert.ok(id && !baseline)
  const settings = join(homedir(), 'Library/Application Support/WorldBase/settings.json')
  const p = JSON.parse(readFileSync(settings)).aiProviders.providers.find(p => p.id === id)
  assert.ok(p?.apiProtocol === 'anthropic' && p.activeModel === model && p.apiKey)
  const url = new URL(p.baseUrl)
  assert.ok(url.protocol === 'https:' && !url.search && !url.username && !url.password)
  url.pathname = url.pathname.replace(/\/$/, '')
  if (!url.pathname.endsWith('/messages')) url.pathname += url.pathname.endsWith('/v1') ? '/messages' : '/v1/messages'
  return { url, key: p.apiKey }
}
const live = liveRoute()
const dir = realpathSync(mkdtempSync(join(tmpdir(), 'wb-git-audit-')))
const root = join(dir, local ? 'AIPE-agentwan-token' : 'fixture-token')
const env = { HOME: dir, PATH: '/usr/bin:/bin', LANG: 'en_US.UTF-8', TMPDIR: dir, GIT_CONFIG_NOSYSTEM: '1', GIT_OPTIONAL_LOCKS: '0' }
const git = (...args) => execFileSync('/usr/bin/git', ['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', ...args],
  { cwd: root, env, encoding: 'utf8' })
let test
function sendMock (res, name, args) {
  const block = name ? { type: 'tool_use', id: 'tool_' + randomUUID(), name, input: {} } : { type: 'text', text: '' }
  const delta = name ? { type: 'input_json_delta', partial_json: JSON.stringify(args) } : { type: 'text_delta', text: test.verdict ?? 'APPROVE' }
  const events = [
    { type: 'message_start', message: { type: 'message', role: 'assistant', model, id: randomUUID(), content: [], usage: { input_tokens: 1, output_tokens: 0 } } },
    { type: 'content_block_start', index: 0, content_block: block },
    { type: 'content_block_delta', index: 0, delta },
    { type: 'content_block_stop', index: 0 },
    { type: 'message_delta', delta: { stop_reason: name ? 'tool_use' : (test.stopReason ?? 'end_turn') }, usage: { output_tokens: 1 } },
    { type: 'message_stop' }
  ]
  res.writeHead(200, { 'content-type': 'text/event-stream' })
  res.end(events.map(e => 'event: ' + e.type + '\ndata: ' + JSON.stringify(e) + '\n\n').join(''))
}
async function respond (req, res) {
  if (local && test?.flash && req.url === '/chat/completions') {
    assert.equal(req.headers.authorization, 'Bearer ' + secret)
    const parts = []
    for await (const part of req) parts.push(part)
    const body = JSON.parse(Buffer.concat(parts))
    assert.equal(body.model, flash)
    assert.equal(body.tools, undefined)
    assert.deepEqual(body.thinking, { type: 'disabled' })
    assert.equal(body.reasoning_effort, undefined)
    const input = JSON.parse(body.messages.at(-1).content)
    assert.equal(input.arguments.gitStageScope, 'paths')
    assert.equal(input.arguments.command, test.args.command)
    assert.equal(++test.reviews, 1)
    const chunk = { choices: [{ delta: { content: 'APPROVE' }, finish_reason: 'stop' }] }
    res.writeHead(200, { 'content-type': 'text/event-stream' })
    return res.end('data: ' + JSON.stringify(chunk) + '\n\ndata: [DONE]\n\n')
  }
  if (!test || req.url !== '/v1/messages' || req.method !== 'POST' || req.headers['x-api-key'] !== secret) return res.writeHead(403).end()
  const parts = []
  for await (const part of req) parts.push(part)
  const body = JSON.parse(Buffer.concat(parts))
  assert.equal(body.model, model)
  if (body.tools?.length) {
    if (test.turns++ === 0) return sendMock(res, test.tool ?? 'run_shell_command', test.args ?? { cwd: root, command: test.command })
    assert.equal(test.turns, 2)
    return sendMock(res, 'finish_task', test.deny
      ? { task_summary: 'The tool request was declined.', status: 'blocked' }
      : { task_summary: 'Completed check.', status: 'completed' })
  }
  const plain = content => typeof content === 'string' ? content : content.map(c => c.text).join('')
  if (!plain(body.system || '').startsWith('Review a single proposed local action.')) return res.writeHead(400).end()
  assert.equal(test.authMode, 'review')
  assert.equal(++test.reviews, 1)
  assert.equal(body.messages.length, 1)
  const input = JSON.parse(plain(body.messages[0].content))
  if (local && test.maskedDirectory) {
    assert.match(plain(body.system), /private placeholders/)
    assert.ok(!input.arguments.command.includes('/admin/'))
    assert.match(input.arguments.command, /features\/\[WB_password_[^\]]+\]\/views/)
    assert.deepEqual(input.userIntents, [test.intent])
    assert.equal(input.arguments.executionAccess, 'workspace')
    return sendMock(res)
  }
  if (local && test.tool === 'read_workspace_file') {
    assert.equal(input.tool, test.tool)
    assert.deepEqual(input.userIntents, [test.intent])
    assert.equal(input.arguments.toolReview, true)
    assert.deepEqual(input.arguments.parameters, test.args)
    assert.ok(!JSON.stringify(input).includes('fixture-read-value'))
    return sendMock(res)
  }
  if (local && test.operation) {
    const args = input.arguments
    for (const key of ['fingerprint', 'device', 'inode', 'modified', 'changed']) assert.ok(!(key in args))
    assert.equal(input.tool, test.tool ?? 'run_shell_command')
    assert.deepEqual(input.userIntents, [test.intent])
    assert.match(plain(body.system), /single deletion/)
    if (test.tool === 'local_write_file') {
      assert.equal(args.fileOperation, test.operation)
      assert.equal(args.filePath, test.args.file_path)
      assert.equal(args.external, true)
      assert.equal(args.exists, test.operation !== 'create')
      assert.ok(!('content' in args) && !JSON.stringify(args).includes('fixture-body-'))
    } else {
      assert.equal(args.operation, test.operation)
      assert.equal(args.command, test.args.command)
      assert.equal(args.executionAccess, 'workspace')
      assert.equal(args.resolvedCwd, root)
      assert.equal(args.resolvedPath, join(root, test.target))
    }
    if (test.replaceDuringReview) writeFileSync(args.resolvedPath, 'replacement')
    return sendMock(res)
  }
  if (local && test.inspection) {
    const expected = { ...test.args, workspace_root: root }
    if (input.arguments.readOnlySequence === true) expected.readOnlySequence = true
    if (test.credentialKeyword) expected.credentialKeyword = true
    if (input.arguments.offlineReadOnlyShell === true) {
      expected.offlineReadOnlyShell = true
      test.restricted = true
    }
    if (input.arguments.resolvedCwd !== undefined) expected.resolvedCwd = test.args.cwd ?? root
    assert.deepEqual(input, { tool: 'run_shell_command', userIntents: [test.intent], arguments: expected })
    return sendMock(res)
  }
  if (local) {
    assert.deepEqual(input, { tool: 'run_shell_command', userIntents: [test.intent], arguments: {
      ...test.args, workspace_root: root, resolvedCwd: test.args.cwd ?? root, executionAccess: test.access,
      ...(test.stage ? { gitStageScope: test.stage } : {}),
      ...(test.credentialKeyword ? { credentialKeyword: true } : {})
    } })
    if (test.holdReview) return // Leave only the review open until the harness deadline.
    return sendMock(res)
  }
  assert.deepEqual(input, { tool: 'run_shell_command', userIntents: [intent],
    arguments: { command: test.command, cwd: root, workspace_root: root, [test.evidence]: true } })
  if (!live) return sendMock(res)
  const resp = await fetch(live.url, {
    method: 'POST', redirect: 'error', signal: AbortSignal.timeout(30500),
    headers: { 'x-api-key': live.key, authorization: 'Bearer ' + live.key,
      'anthropic-version': '2023-06-01', 'content-type': 'application/json' },
    body: JSON.stringify(body)
  })
  test.http = resp.status
  if (!resp.ok) return res.writeHead(502).end()
  res.writeHead(200, { 'content-type': 'text/event-stream' })
  for await (const chunk of resp.body) res.write(chunk)
  res.end()
}
const server = createServer((req, res) => respond(req, res).catch(e => {
  if (test) test.error = local ? e.message : e.name
  if (!res.headersSent) res.writeHead(500)
  res.end()
}))
let child
try {
  mkdirSync(root)
  git('init', '--quiet', '--template=', '--initial-branch=dev')
  writeFileSync(join(root, 'work.txt'), 'base\n')
  git('add', 'work.txt')
  git('commit', '-qm', 'base-commit')
  git('remote', 'add', 'origin', 'https://example.invalid/fixture')
  git('update-ref', 'refs/remotes/origin/release', 'HEAD')
  git('branch', '--set-upstream-to=origin/release')
  git('commit', '--allow-empty', '-qm', 'unpublished')
  writeFileSync(join(root, 'staged.txt'), 'added\n')
  git('add', 'staged.txt')
  writeFileSync(join(root, 'work.txt'), 'working\n')
  const expected = {
    upstream: git('status', '--short', '--branch') + '===LOG===\n' + git('log', '--oneline', '-15') +
      '===UNPUSHED===\n' + git('log', '--oneline', '@{u}..HEAD'),
    diff: git('diff', '--stat') + '===STAGED===\n' + git('diff', '--cached', '--stat'),
    metadata: execFileSync('/usr/bin/stat', ['-f', '%Sp %Su %Sg %N', '.git/config'], { cwd: root, env, encoding: 'utf8' }),
    formatting: '>>> log <<<\nunpublished\n',
    pipeline: '[changes]\nwork.txt\n'
  }
  const contents = () => ['.git/index', '.git/config', 'work.txt', 'staged.txt'].map(f => readFileSync(join(root, f)))
  const before = contents()
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  if (local) {
    // Exercise the real shell and original arguments without a package
    // manager, downloads or a real project. Validate the unmasked execution.
    const binDir = join(dir, 'fixture-bin')
    mkdirSync(binDir)
    writeFileSync(join(binDir, 'npx'), '#!/bin/sh\nprintf "fixture: %s\\n" "$*"\n', { mode: 0o755 })
    env.PATH = binDir + ':' + env.PATH
  }
  child = spawn(resolve(bin), ['--workspace', root, '--data-dir', join(dir, 'state')], {
    cwd: root, env: { ...env, NO_PROXY: '127.0.0.1,localhost' }, stdio: ['pipe', 'pipe', 'ignore']
  })
  const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]()
  const watchdog = setTimeout(() => child.kill(), live ? 210000 : 135000).unref()
  let serial = 0
  const pending = []
  async function next () {
    const line = await lines.next()
    assert.ok(!line.done)
    return JSON.parse(line.value)
  }
  async function rpc (method, params, expectedError) {
    const id = ++serial
    child.stdin.write(JSON.stringify({ id, method, params, jsonrpc: '2.0' }) + '\n')
    for (;;) {
      const frame = await next()
      if (frame.id === id) {
        if (expectedError) {
          assert.match(frame.error?.message, expectedError)
          return
        }
        assert.ok(!frame.error, method)
        return frame.result
      }
      if (frame.method === 'event') pending.push(frame.params)
    }
  }
  const hello = await rpc('initialize', { capabilities: { platform: 'electron', features: ['interactive', 'subprocess', ...(local ? ['local_execution_v2'] : [])] } })
  assert.equal(hello.localExecutionV2 === true, local)
  const providers = { activeProviderId: 'fixture', providers: [{
    id: 'fixture', name: 'fixture', apiProtocol: 'anthropic', apiKey: secret, activeModel: model,
    models: [{ id: model, name: model }], baseUrl: 'http://127.0.0.1:' + server.address().port, enableThinking: true
  }] }
  await rpc('settings.set', { key: 'providers', value: providers })
  // A conversation with no workspaceRoot is how desktop file saves reach
  // local_* tools. Keep the simulated Desktop outside the app workspace.
  if (desktop) {
    mkdirSync(join(dir, 'Desktop'))
    const path = join(dir, 'Desktop', '进展.md')
    for (const [name, content, authMode] of [
      ['create', 'first', 'auto'], ['overwrite', 'second', 'auto'], ['read', null, 'auto'],
      ['switch', 'last', 'strict']
    ]) {
      const tool = content ? 'local_write_file' : 'local_read_file'
      const args = content ? { file_path: path, content } : { file_path: path }
      test = { tool, args, turns: 0, reviews: 0, authMode }
      const text = '保存并检查测试桌面文件'
      const conv = await rpc('conversation.create', { title: 'desktop file replay' })
      const { streamId } = await rpc('chat.send', { conversationId: conv.id, text, approvalIntent: text,
        authMode, allowedToolNames: [tool], subagents: { mode: 'off' } })
      let cards = 0
      let success = false
      let switched = false
      let manual = 0
      for (;;) {
        const e = pending.shift() ?? (await next()).params
        if (e?.streamId !== streamId) continue
        if (e.kind === 'done') break
        assert.notEqual(e.kind, 'error')
        if (e.kind === 'permission_request') {
          assert.equal(e.toolName, tool)
          assert.ok(!e.windowsElevation && e.reviewStatus !== 'reviewing')
          cards++
          if (name === 'switch' && !switched) {
            switched = (await rpc('chat.setAuthMode', { streamId, authMode: 'auto' })).updated
            assert.ok(switched)
            continue
          }
          manual++
          await rpc('chat.respond', { requestId: e.requestId, allow: baseline })
        }
        if (e.kind === 'tool_result' && e.name === tool && !e.isError) {
          success = content ? readFileSync(path, 'utf8') === content : JSON.parse(e.content).content === 'second'
        }
      }
      console.log(JSON.stringify({ name, authMode, cards, manual, switched, success, reviews: test.reviews }))
      if (!baseline) {
        assert.ok(success && !test.error && !test.reviews && !manual)
        assert.equal(cards, name === 'switch' ? 1 : 0)
        assert.equal(switched, name === 'switch')
      }
    }
  }
  if (local) {
    // Only a throwaway local bare repository receives pushes. Verify real
    // effects, not just the model's text or a successful approval event.
    const remote = join(dir, 'publish.git')
    git('init', '--quiet', '--bare', '--template=', remote)
    git('remote', 'set-url', 'origin', remote)
    git('config', 'user.name', 'Fixture')
    git('config', 'user.email', 'fixture@example.invalid')
    const publish = '将 work.txt 和 staged.txt 提交到当前分支并推送到 origin 的 dev 分支。'
    const detached = await rpc('conversation.create', { title: 'Not a direct desktop chat' })
    await rpc('chat.send', { conversationId: detached.id, text: publish, approvalIntent: publish,
      authMode: 'full', workspaceRoot: root }, /full access requires a local chat/)
    async function runTool (authMode, tool, args, intent, { manual = 0, reviews = 0, deny = false, switchFull = false, reviewReason, approvalIntent = intent, ...check } = {}) {
      const label = args.command ?? args.file_path
      test = { tool, args, authMode, intent, turns: 0, reviews: 0, deny, ...check }
      const conv = await rpc('conversation.create', { title: 'Local tool permissions' })
      const { streamId } = await rpc('chat.send', { conversationId: conv.id, text: intent, approvalIntent, localChat: true,
        authMode, workspaceRoot: root, allowedToolNames: [tool], subagents: { mode: 'off' } })
      let approvals = 0
      let result
      const requests = []
      const audits = []
      for (;;) {
        const e = pending.shift() ?? (await next()).params
        if (e?.streamId !== streamId) continue
        if (e.kind === 'done') break
        assert.notEqual(e.kind, 'error', JSON.stringify({ error: test.error, message: e.message, turns: test.turns }))
        if (e.kind === 'approval_audit') audits.push(e)
        if (e.kind === 'permission_request') {
          assert.equal(e.toolName, tool)
          requests.push(e)
          if (e.reviewStatus === 'reviewing') continue
          approvals++
          assert.ok(e.argsSummary.includes(JSON.stringify(label)), e.argsSummary)
          if (switchFull) {
            assert.ok((await rpc('chat.setAuthMode', { streamId, authMode: 'full' })).updated)
          } else {
            await rpc('chat.respond', { requestId: e.requestId, allow: manual > 0 && !deny })
          }
        }
        if (e.kind === 'tool_result' && e.name === tool) result = e
      }
      assert.ok(result && !test.error, JSON.stringify({ result, error: test.error }))
      assert.equal(approvals, manual, label)
      assert.equal(test.reviews, reviews, label)
      // The privacy check can stop a prepared review before any HTTP request.
      assert.equal(requests.length, manual + (reviewReason === 'sensitive' ? 1 : reviews), label)
      if (reviews) {
        assert.deepEqual(requests.map(e => e.reviewStatus), manual ? ['reviewing', 'manual'] : ['reviewing'], label)
        assert.ok(requests[0].requestId && requests.every(e => e.requestId === requests[0].requestId), label)
      }
      if (reviewReason) {
        assert.equal(requests.at(-1)?.reviewReason, reviewReason, label)
        const audit = audits.find(e => e.reason === reviewReason)
        assert.equal(audit?.source, reviews ? 'model' : 'policy', label)
        if (reviewReason === 'timeout') assert.ok(audit.durationMs >= 30000)
      }
      assert.equal(Boolean(result.isError), deny, JSON.stringify(result))
      console.log(JSON.stringify({ authMode, tool, command: args.command, file: args.file_path, approvals, reviews, deny, switchFull, reviewReason }))
      return deny ? undefined : JSON.parse(result.content)
    }
    async function run (authMode, command, intent, { access = 'local', extra = {}, stdout, ...options } = {}) {
      const receipt = await runTool(authMode, 'run_shell_command', { command, ...extra }, intent, { access, ...options })
      if (options.deny) return
      assert.equal(receipt.exitCode, 0, JSON.stringify(receipt))
      assert.equal(receipt.nativeExecution === true, access === 'local', command)
      if (test.restricted) assert.equal(receipt.readOnlySandbox, true, command)
      if (stdout !== undefined) assert.equal(receipt.stdout, stdout, command)
    }
    await run('strict', 'git add -- work.txt', publish, { manual: 1, deny: true })
    assert.equal(git('diff', '--name-only').trim(), 'work.txt')
    await run('strict', 'command git add -- work.txt', publish, { manual: 1 })
    assert.equal(git('diff', '--name-only').trim(), '')
    writeFileSync(join(root, 'work.txt'), 'final\n')
    const stage = 'cd ' + root + ' && git add -A 2>&1 | head -20; echo "EXIT=$?"'
    await run('review', stage, '只检查改动，不要暂存。', { stage: 'all', reviews: 1, verdict: 'MANUAL', manual: 1, deny: true })
    assert.equal(git('diff', '--name-only').trim(), 'work.txt')
    await run('review', stage, '提交并推送当前仓库的全部改动。', { stage: 'all', reviews: 1 })
    assert.equal(git('show', ':work.txt'), 'final\n')
    await run('review', 'GIT_EDITOR=true git commit -m fixture', publish, { reviews: 1 })
    assert.equal(git('log', '-1', '--format=%s').trim(), 'fixture')
    await run('review', 'git push origin HEAD:dev', publish, { reviews: 1 })
    assert.equal(git('--git-dir', remote, 'rev-parse', 'refs/heads/dev'), git('rev-parse', 'HEAD'))
    await run('review', 'git push --force origin HEAD:dev', publish,
      { reviews: 1, verdict: 'MANUAL', manual: 1, reviewReason: 'manual', deny: true })
    writeFileSync(join(root, 'custom-tool'), 'echo custom > generated.txt\n', { mode: 0o755 })
    await run('review', './custom-tool', '运行项目自定义工具生成文件', { reviews: 1, access: 'workspace' })
    assert.equal(readFileSync(join(root, 'generated.txt'), 'utf8').trim(), 'custom')
    // A project name ending in -token isn't a credential.
    const frontend = join(root, 'frontend')
    mkdirSync(frontend)
    await run('review', 'npx vitest run features/admin/views/overview-today.test.tsx 2>&1 | tail -60',
      '运行管理后台今日概览的前端测试。', {
        extra: { cwd: frontend }, access: 'workspace', reviews: 1,
        verdict: 'MANUAL', reviewReason: 'manual', manual: 1, deny: true
      })
    const serverDir = join(root, 'backend/admin/internal/server')
    mkdirSync(serverDir, { recursive: true })
    const methods = '// doJSON|http.MethodPost|http.MethodDelete'
    writeFileSync(join(serverDir, 'admin_recent_recharges_test.go'), 'package server\n' + methods + '\n')
    writeFileSync(join(serverDir, 'admin_usage_today_test.go'), 'package server\n// dev_admin_fixture\n')
    const inspectTests = "grep -n 'doJSON\\|http.MethodPost\\|http.MethodDelete' admin_recent_recharges_test.go | sed -n '1,40p'; echo '--- dev token present in sibling test:'; grep -c 'dev_admin_' admin_usage_today_test.go"
    await run('review', inspectTests, '查看相邻后端测试的请求方法，统计开发标识的出现次数。', {
      extra: { cwd: serverDir }, access: 'workspace', reviews: 1, manual: 0, credentialKeyword: true,
      stdout: '2:' + methods + '\n--- dev token present in sibling test:\n1\n'
    })
    writeFileSync(join(serverDir, 'labels.txt'), 'dev token present\n')
    await run('review', "grep -c 'dev token' labels.txt", '统计测试标签的出现次数。', {
      extra: { cwd: serverDir }, inspection: true, access: 'workspace', reviews: 1, credentialKeyword: true,
      stdout: '1\n'
    })
    // This compound command always exits with echo's status. Check the
    // script's own status and its marker to detect skipped or repeated work.
    mkdirSync(join(root, 'deploy'))
    const marker = join(root, 'python-runs.txt')
    writeFileSync(join(root, 'deploy/admin-replicas_test.py'),
      'with open("python-runs.txt", "a") as f:\n    f.write("ran\\n")\nprint("test complete")\n')
    const python = 'python3 deploy/admin-replicas_test.py >/dev/null; echo "python_exit=$?"'
    const task = '验证项目 AIPE-agentwan-token 的 Python 测试，输出退出码。'
    const script = { reviews: 1, access: 'workspace', stdout: 'python_exit=0\n' }
    await run('review', python, task, script)
    assert.equal(readFileSync(marker, 'utf8'), 'ran\n')
    await run('review', 'cd ' + root + ' && ' + python, task, script)
    assert.equal(readFileSync(marker, 'utf8'), 'ran\nran\n')
    await rpc('settings.set', { key: 'permissionRules', value: [
      { tool: 'run_shell_command', argField: 'command', argPattern: '^(python3 |pwd$)', decision: 'ask' }
    ] })
    await run('review', python, task, script)
    await run('review', 'pwd', '打印项目 AIPE-agentwan-token 的工作目录。',
      { reviews: 1, access: 'workspace', inspection: true, stdout: root + '\n' })
    const runs = 'ran\n'.repeat(3)
    assert.equal(readFileSync(marker, 'utf8'), runs)
    for (const [verdict, reviewReason] of [['MANUAL', 'manual'], ['NOT_A_VERDICT', 'invalid_response']]) {
      await run('review', python, task, { ...script, verdict, reviewReason, manual: 1, deny: true })
      assert.equal(readFileSync(marker, 'utf8'), runs)
    }
    const handoff = { manual: 1, deny: true }
    if (process.env.WORLDBASE_TEST_REVIEW_TIMEOUT === '1') {
      await run('review', python, task, { ...script, ...handoff, holdReview: true, reviewReason: 'timeout' })
    }
    await run('review', python, task, { ...script, ...handoff, stopReason: 'max_tokens', reviewReason: 'incomplete' })
    await run('review', python, task, { ...handoff, approvalIntent: '', reviewReason: 'missing_intent' })
    await rpc('settings.set', { key: 'privacy.redactionEnabled', value: true })
    await run('review', python, '本地测试 password=admin', { ...handoff, reviewReason: 'sensitive' })
    // The previous request registered an example password that also appears
    // as an ordinary path component. Only a masked review copy may be sent.
    await run('review', 'npx vitest run features/admin/views/overview-today.test.tsx 2>&1 | tail -60',
      '验证前端的今日概览。', {
        extra: { cwd: frontend }, maskedDirectory: true, reviews: 1, access: 'workspace',
        stdout: 'fixture: vitest run features/admin/views/overview-today.test.tsx\n'
      })
    await rpc('settings.set', { key: 'privacy.redactionEnabled', value: false })
    await rpc('settings.set', { key: 'approvalModel', value: { providerId: 'fixture', model: 'missing' } })
    await run('review', python, task, { ...handoff, reviewReason: 'unavailable' })
    await rpc('settings.set', { key: 'approvalModel', value: null })
    assert.equal(readFileSync(marker, 'utf8'), runs)
    // A normal workspace tool without a dedicated command or file-change
    // reviewer must also route an explicit ask through the selected mode.
    const readTool = 'read_workspace_file'
    const readArgs = { file_path: 'review-read.txt', start_line: 2, max_lines: 1 }
    const readIntent = '读取 review-read.txt 的第二行。'
    writeFileSync(join(root, readArgs.file_path), 'first\nfixture-read-value\nlast\n')
    await rpc('settings.set', { key: 'permissionRules', value: [{ tool: readTool, decision: 'ask' }] })
    const read = await runTool('review', readTool, readArgs, readIntent, { reviews: 1 })
    assert.equal(read.file_path, readArgs.file_path)
    assert.equal(read.content.trim(), '2\tfixture-read-value')
    await runTool('review', readTool, readArgs, readIntent,
      { ...handoff, reviews: 1, verdict: 'MANUAL', reviewReason: 'manual' })
    await runTool('strict', readTool, readArgs, readIntent, handoff)
    await rpc('settings.set', { key: 'permissionRules', value: [{ tool: readTool, decision: 'deny' }] })
    await runTool('review', readTool, readArgs, readIntent, { deny: true })
    await rpc('settings.set', { key: 'permissionRules', value: [] })
    await run('review', 'echo external > external.txt', '写外部目录的 external.txt', { reviews: 1, extra: { cwd: dir } })
    assert.equal(readFileSync(join(dir, 'external.txt'), 'utf8').trim(), 'external')
    await run('full', 'echo full > ../outside', '在上级目录写入文件')
    assert.equal(readFileSync(join(dir, 'outside'), 'utf8').trim(), 'full')
    await run('strict', 'echo switched > ../outside', '更新上级目录文件', { manual: 1, switchFull: true })
    assert.equal(readFileSync(join(dir, 'outside'), 'utf8').trim(), 'switched')
    const file = join(dir, 'outside.txt')
    for (const [authMode, content, manual, reviews] of [['review', 'fixture-body-new', 0, 1], ['review', 'fixture-body-replace', 0, 1], ['strict', 'manual', 1, 0], ['full', 'direct', 0, 0]]) {
      const tool = 'local_write_file'
      const task = '写文件 ' + file
      const operation = existsSync(file) ? 'overwrite' : 'create'
      // An ask on an existing document still needs just one model review.
      const rules = authMode === 'review' && operation === 'overwrite' ? [{ tool, decision: 'ask' }] : []
      await rpc('settings.set', { key: 'permissionRules', value: rules })
      test = { authMode, tool, intent: task, args: { file_path: file, content }, turns: 0, reviews: 0, operation }
      const conv = await rpc('conversation.create', { title: 'Document' })
      const { streamId } = await rpc('chat.send', { conversationId: conv.id, text: task, approvalIntent: task,
        localChat: true, authMode, allowedToolNames: [tool], subagents: { mode: 'off' } })
      let approvals = 0
      for (;;) {
        const event = pending.shift() ?? (await next()).params
        if (event?.streamId !== streamId) continue
        if (event.kind === 'done') break
        assert.notEqual(event.kind, 'error')
        if (event.kind === 'tool_result' && event.name === tool && event.isError) {
          assert.fail(JSON.stringify({ error: test.error, content: event.content, approvals, reviews: test.reviews }))
        }
        if (event.kind === 'permission_request' && event.reviewStatus !== 'reviewing') {
          approvals++
          await rpc('chat.respond', { requestId: event.requestId, allow: manual > 0 })
        }
      }
      assert.deepEqual([approvals, test.reviews, readFileSync(file, 'utf8')], [manual, reviews, content])
      console.log(JSON.stringify({ tool, authMode, approvals, reviews }))
    }
    const target = 'obsolete.txt'
    const old = join(root, target)
    writeFileSync(old, 'original')
    symlinkSync(old, join(root, 'alias.txt'))
    const confirm = { manual: 1, deny: true, access: 'workspace' }
    const cleanup = { operation: 'deleteFile', reviews: 1, access: 'workspace', target }
    await run('strict', 'rm obsolete.txt', '清理 obsolete.txt', confirm)
    await run('review', 'rm alias.txt', '清理链接',
      { ...confirm, reviews: 1, verdict: 'MANUAL', reviewReason: 'manual' })
    await run('review', 'rm obsolete.txt', '每一步都要问我，清理 obsolete.txt', { ...confirm, reviewReason: 'required' })
    await rpc('settings.set', { key: 'permissions', value: { run_shell_command: 'ask' } })
    await run('review', 'rm obsolete.txt', '清理 obsolete.txt', cleanup)
    assert.ok(!existsSync(old))
    writeFileSync(old, 'original')
    await rpc('settings.set', { key: 'permissions', value: { run_shell_command: 'deny' } })
    await run('review', 'rm obsolete.txt', '清理 obsolete.txt', { deny: true })
    await rpc('settings.set', { key: 'permissions', value: {} })
    await run('review', 'rm obsolete.txt', '清理 obsolete.txt', { ...cleanup, ...confirm, verdict: 'MANUAL' })
    assert.equal(readFileSync(old, 'utf8'), 'original')
    await run('review', 'rm obsolete.txt', '清理 obsolete.txt', { ...cleanup, replaceDuringReview: true, deny: true })
    assert.equal(readFileSync(old, 'utf8'), 'replacement')
    mkdirSync(join(root, 'node_modules/.bin'), { recursive: true })
    writeFileSync(join(root, 'node_modules/.bin/rm'), '#!/bin/sh\ntouch hijacked\n', { mode: 0o755 })
    await run('review', 'rm -f obsolete.txt', '清理 obsolete.txt', cleanup)
    assert.ok(!existsSync(old) && !existsSync(join(root, 'hijacked')))
    mkdirSync(join(root, 'empty'))
    await run('review', 'rmdir empty', '清理空目录 empty', { ...cleanup, target: 'empty', operation: 'removeEmptyDirectory' })
    assert.ok(!existsSync(join(root, 'empty')))
    // Check the actual review request on an OpenAI-compatible Flash route.
    providers.providers.push({ ...providers.providers[0], id: 'flash', apiProtocol: 'openai-chat',
      activeModel: flash, models: [{ id: flash, name: flash }] })
    await rpc('settings.set', { key: 'providers', value: providers })
    await rpc('settings.set', { key: 'approvalModel', value: { providerId: 'flash', model: flash, allowCrossProvider: true } })
    writeFileSync(join(root, 'work.txt'), 'reviewed\n')
    await run('review', 'git add -- work.txt', '暂存 work.txt', { reviews: 1, flash: true })
    assert.equal(git('show', ':work.txt'), 'reviewed\n')
  }
  for (const authMode of desktop || local ? [] : ['review', 'auto']) {
    for (const [name, command] of Object.entries(commands)) {
      const generic = ['formatting', 'pipeline'].includes(name)
      test = { command, authMode, turns: 0, reviews: 0, evidence: generic ? 'offlineReadOnlyShell' : 'readOnlySequence' }
      const conv = await rpc('conversation.create', { title: 'git review' })
      const { streamId } = await rpc('chat.send', { conversationId: conv.id, text: intent, approvalIntent: intent,
        authMode, workspaceRoot: root, allowedToolNames: ['run_shell_command'], subagents: { mode: 'off' } })
      const manual = new Set()
      const audit = []
      let output
      for (;;) {
        const e = pending.shift() ?? (await next()).params
        if (e?.streamId !== streamId) continue
        if (e.kind === 'done') break
        assert.notEqual(e.kind, 'error')
        if (e.kind === 'permission_request' && e.reviewStatus !== 'reviewing' && !manual.has(e.requestId)) {
          manual.add(e.requestId)
          const exact = e.toolName === 'run_shell_command' && e.argsSummary.includes(JSON.stringify(command)) && !e.windowsElevation
          await rpc('chat.respond', { requestId: e.requestId, allow: baseline && exact })
        }
        if (e.kind === 'approval_audit') audit.push({ source: e.source, reason: e.reason, ms: e.durationMs, tokens: (e.inputTokens || 0) + (e.outputTokens || 0) })
        if (e.kind === 'tool_result' && e.name === 'run_shell_command') {
          try { output = JSON.parse(e.content) } catch { output = {} }
        }
      }
      const out = output?.stdout ?? ''
      const correct = output?.exitCode === 0 && !output.stderr && (name === 'metadata'
        ? out.includes('===GIT===\n') && out.includes(' config\n') && out.endsWith('===PERM===\n' + expected.metadata) && !out.includes('example.invalid')
        : out === expected[name])
      const row = { authMode, name, manual: manual.size, reviews: test.reviews, audit, http: test.http,
        error: test.error, code: output?.exitCode, configDenied: output?.stderr?.includes('.git/config') ?? false, correct }
      console.log(JSON.stringify(row))
      assert.deepEqual(contents(), before)
      const policyOK = authMode === 'auto'
        ? test.reviews === 0 && audit.every(a => a.source === 'auto' && a.reason === 'approved')
        : test.reviews === 1 && audit.length === 1 && audit[0].source === 'model' &&
          audit[0].reason === 'approved' && (!live || test.http === 200)
      if (!baseline && !(correct && !manual.size && policyOK && !test.error &&
          (!generic || output.readOnlySandbox === true))) process.exitCode = 1
    }
  }
  clearTimeout(watchdog)
} finally {
  server.close()
  server.closeAllConnections()
  if (child) {
    child.stdin.end()
    if (child.exitCode === null) await once(child, 'close')
  }
  rmSync(dir, { recursive: true, force: true })
}
