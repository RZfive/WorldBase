import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import fs from 'node:fs/promises'
import path from 'node:path'
import test from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import './register-ts-hooks.mjs'
import { BotTeamHost } from '../src/main/teams/bot.ts'
import { TeamLocalHost } from '../src/main/teams/local.ts'
import { LocalAgentRegistry } from '../src/main/local-agents/registry.ts'
import { RustHarnessEngine } from '../src/main/ai-harness/rust-harness-engine.ts'
import { RustHarnessClient } from '../electron/main-process/rust-harness-client.ts'
import { info, fixture } from './team-fixture.mjs'
import { currentAssignments, attemptsAt, runOptions, teamTurn } from '../src/shared/team.ts'

for (const [surface, mode, verdict, count, switchTo, workDraft] of [
  ['chat', 'auto', '', 4], ['chat', 'strict', '', 9], ['chat', 'review', 'APPROVE', 4],
  ['chat', 'review', 'MANUAL', 4], ['bot', 'auto', '', 2], ['bot', 'review', 'APPROVE', 1],
  ['chat', 'strict', 'APPROVE', 1, 'review'], ['chat', 'review', 'APPROVE', 1, 'strict'],
  ['chat', 'review', 'APPROVE', 1, 'auto'],
  ['chat', 'auto', '', 8, undefined, '多排几个claudecode不同角度去找一下这次改动有什么风险']
]) {
  const title = workDraft ? 'chat → an informal request dispatches multiple Claude Code risk reviews without demo mode'
    : surface + ' → Claude Code follows ' + mode + (switchTo ? ' → ' + switchTo : '') + (verdict ? ' ' + verdict : '') + ' from the first assignment through review'
  test(title, {
    skip: !process.env.WORLDBASE_RUST_HARNESS, timeout: 30000
  }, async t => {
    const job = await fixture(t)
    // Only the macOS loopback smoke runner opts into the installed binary.
    const smoke = process.env.WORLDBASE_TEST_LOOPBACK_CLAUDE === '1'
    if (smoke) {
      assert.equal(process.platform, 'darwin')
      assert.equal(process.env.ANTHROPIC_API_KEY, 'local-test')
      assert.match(process.env.ANTHROPIC_BASE_URL, /^http:\/\/127\.0\.0\.1:\d+$/)
      assert.equal(process.env.HOME, process.env.TMPDIR)
      job.registry = new LocalAgentRegistry(job.data)
      assert.ok(job.registry.installedNames().some(item => item.kind === 'claude'))
    }
    const demo = !workDraft && count > 1
    const continuation = verdict === 'MANUAL'
    const original = workDraft ?? (demo ? '演示控制' + count + '个claudecode并发的演示' : '加入claudecode演示一下')
    const draft = continuation ? '继续派一下调查' : original
    const maxParallel = mode === 'auto' ? 4 : 2
    const prefs = { mode: 'auto', maxParallel, sharedMaxParallel: maxParallel }
    const selected = teamTurn(prefs, undefined, draft, true, job.registry.installedNames().map(item => item.kind))
    job.session = job.journal.start({ ...info, workspace: job.workspace, options: prefs })
    const manual = []
    const reviews = []
    let reviewing = 0
    let peakReviews = 0
    const authorize = async request => {
      manual.push(request)
      if (switchTo !== 'review') return true
      const decision = Promise.withResolvers()
      const unwatch = request.onPolicyGrant(() => { decision.resolve(true); return true })
      const timeout = setTimeout(() => decision.resolve(false), 5000)
      try {
        await client.setSessionAuthMode(info.sessionId, 'review')
        return await decision.promise
      } finally { clearTimeout(timeout); unwatch() }
    }
    const bot = surface === 'bot'
    const owner = bot ? 'bot:sample' : info.conversationId
    const deployment = bot ? new BotTeamHost({
      ...job, registry: () => job.registry, preferences: () => prefs, sender: () => info.senderId,
      authorize: (_, __, request) => authorize(request), translate: key => key, stop () {}, purge: async () => {}
    }).prepare({ id: 'sample', title: 'sample', authMode: mode, selectedLocalAgentIds: ['local_cli_claude'] }, job.workspace, draft)
      : {
          subagents: runOptions(prefs, selected), teamSession: job.session,
          localTeam: new TeamLocalHost(job.session, selected, job.registry, job.files, authorize,
            (key, p) => p?.executor || key, job.processes, { aiSelection: true, authMode: mode })
        }
    const client = new RustHarnessClient({
      workspace: job.dir, dataDir: path.join(job.dir, 'harness'), onEvent () {},
      onPermissionRequest: () => false, onHostRequest: () => ({ error: 'Unexpected general callback' })
    })
    if (workDraft) {
      await fs.writeFile(path.join(job.workspace, 'changes.diff'),
        '-before\n+review-evidence\noutside-selection\n+separate-evidence\n' + 'outside-selection\n'.repeat(30000))
    }
    const tasks = workDraft ? ['兼容性', '性能', '可用性', '一致性', '迁移', '计费', '覆盖率', '维护性'].map(scope => ({
      executor: 'claude', description: scope + '风险',
      prompt: '背景：仓库 sample-gateway-token 是一个 Go 网关。从' + scope + '角度审查移除缓存的改动。见 changes.diff。',
      scope, acceptance: '说明风险和验证方法'
    })) : Array.from({ length: count }, (_, i) => ({
      executor: 'claude', description: '计算 ' + (i + 1), prompt: '计算 ' + (i + 1) + ' + 2。',
      scope: '只做计算，不读写任何文件', acceptance: '只返回数字', allowed_tools: []
    }))
    let calls = 0
    let missing, oversized
    let rootPrompt = ''
    let advertised
    const server = createServer(async (req, res) => {
      let body = ''
      for await (const chunk of req) body += chunk
      const { messages, tools } = JSON.parse(body)
      const system = messages.filter(m => m.role === 'system').map(m => m.content).join('\n')
      const result = messages.filter(m => m.role === 'tool').at(-1)
      const invoke = (name, args) => ({
        tool_calls: [{ index: 0, type: 'function', id: 'call-' + calls, function: { name, arguments: JSON.stringify(args) } }]
      })
      let delta
      if (system.includes('Review a single proposed local agent delegation')) {
        reviews.push({ input: JSON.parse(messages.find(m => m.role === 'user').content), tools })
        peakReviews = Math.max(peakReviews, ++reviewing)
        if (count > 1) await delay(50)
        if (switchTo && mode === 'review') await client.setSessionAuthMode(info.sessionId, switchTo)
        reviewing--
        delta = { content: verdict || 'MANUAL' }
      } else if (workDraft && !tools?.length) {
        // A large batch may also ask for a tool-free context checkpoint.
        // This does not advance the scripted coordinator's dispatch/approval.
        delta = { content: 'The pending review IDs are in the most recent tool result.' }
      } else if (++calls === 1) {
        rootPrompt = system
        const spawn = tools.find(item => item.function.name === 'spawn_subagents')
        advertised = spawn?.function.parameters.properties.tasks.items.properties.executor.enum
        delta = invoke('spawn_subagents', { tasks })
      } else if (workDraft && calls === 2 && result) {
        missing = JSON.parse(result.content)
        delta = invoke('spawn_subagents', { tasks: tasks.map(task => ({ ...task, materials: ['changes.diff'] })) })
      } else if (workDraft && calls === 3 && result) {
        oversized = JSON.parse(result.content).results
        delta = invoke('spawn_subagents', { reviews: oversized.map(task => ({
          task_id: task.task_id, decision: 'retry', evidence: 'Full file too large. Inspect only the selected lines.',
          materials: ['changes.diff#L1-L2', 'changes.diff#L4-L4']
        })) })
      } else if (calls === (workDraft ? 4 : 2) && result) {
        const items = JSON.parse(result.content).results ?? []
        delta = invoke('spawn_subagents', { reviews: items.map((task, i) => ({
          task_id: task.task_id, decision: task.status === 'completed' && (!smoke || task.result.trim() === (workDraft ? 'Looked.' : String(i + 3)))
            ? 'accept' : 'unverified', evidence: workDraft ? 'Checked ' + task.description : 'Checked isolated response for ' + (i + 1) + ' + 2'
        })) })
      } else delta = invoke('finish_task', { status: 'completed', final_response: 'Done.' })
      res.writeHead(200, { 'Content-Type': 'text/event-stream' })
      res.end('data: ' + JSON.stringify({
        choices: [{ index: 0, delta, finish_reason: delta.tool_calls ? 'tool_calls' : 'stop' }],
        usage: { prompt_tokens: 24, completion_tokens: 10 }
      }) + '\n\ndata: [DONE]\n\n')
    })
    try {
      await new Promise((resolve, reject) => server.on('error', reject).listen(0, '127.0.0.1', resolve))
      await client.call('settings.set', { key: 'provider', value: {
        kind: 'openai', model: 'fixture', apiKey: 'local-only',
        baseUrl: 'http://127.0.0.1:' + server.address().port + '/v1/chat/completions'
      } })
      const engine = new RustHarnessEngine({ client, services: {
        projectFS: { listProjects: async () => [] }, runtimeManager: { getStatus: () => ({ status: 'stopped' }) },
        builderService: {}, apiClient: {}, dataAccess: {}, asyncTaskManager: {}
      } })
      const conversation = [{ role: 'user', content: original }]
      if (continuation) conversation.push({ role: 'assistant', content: '上次任务没有派出。' }, { role: 'user', content: draft })
      const stream = engine.chatStream(conversation, undefined, {
        ...deployment, authMode: mode, approvalIntent: draft, sessionId: bot ? 'bot-demo' : info.sessionId,
        conversationId: owner, hostConversationId: owner, workspaceRoot: job.workspace
      })
      const frames = []
      for await (const event of stream) {
        if (event.type !== 'subagent_update') continue
        frames.push(event.task)
        if (smoke && event.task.error && !(workDraft && event.task.assignment?.attempt === 1 &&
          event.task.error.includes('512 KiB'))) assert.fail(event.task.error)
        if (workDraft) assert.notEqual(event.task.status, 'handoff', event.task.result)
      }
      if (!bot) job.session.finish('completed', 'Done.')
      assert.match(rootPrompt, /Available local executors for leaves only:/)
      assert.doesNotMatch(rootPrompt, /explicitly requested these executors this turn|Current native delegation demo/)
      assert.deepEqual(advertised?.sort(), ['worldbase', ...(bot ? ['claude'] : selected.executors.map(item => item.kind))].sort())
      if (demo) {
        const running = new Set()
        let peak = 0
        for (const task of frames) {
          if (task.step?.state === 'started') running.add(task.taskId)
          if (task.step?.state === 'succeeded') running.delete(task.taskId)
          peak = Math.max(peak, running.size)
        }
        assert.equal(peak, Math.min(count, maxParallel))
      }
      const checked = mode === 'review' || switchTo === 'review'
      assert.equal(reviews.length, checked ? count : 0)
      assert.ok(peakReviews <= prefs.maxParallel)
      for (const { input, tools } of reviews) {
        assert.deepEqual(input.userIntents, [draft])
        assert.equal(input.arguments.executor, 'claude')
        assert.equal(input.arguments.invitedThisTurn, false)
        assert.equal(input.tool, 'team_package')
        assert.ok(!tools?.length)
      }
      const human = mode === 'strict' || verdict === 'MANUAL' || switchTo === 'strict'
      assert.equal(manual.length, human ? 1 : 0)
      if (human) assert.match(manual[0].title, /Claude Code/)
      assert.equal(frames.some(task => task.phase === 'awaitingApproval'), human)
      assert.equal(frames.some(task => task.phase === 'reviewingApproval'), checked)
      const runs = job.journal.list(owner, info.senderId)
      assert.equal(runs.length, 1)
      // Streaming CLI progress can put the review decisions on later pages.
      const page = job.journal.read(owner, runs[0].rootId, info.senderId)
      let part = page
      while (part.more) {
        part = job.journal.read(owner, runs[0].rootId, info.senderId, part.records.at(-1).order)
        page.records.push(...part.records)
      }
      const finalMode = switchTo || mode
      const receipt = finalMode === 'strict' || verdict === 'MANUAL' ? 'granted' : finalMode === 'auto' ? 'autoGranted' : 'reviewGranted'
      assert.equal(frames.some(task => task.phase === 'reviewApproved'), receipt === 'reviewGranted')
      assert.equal(page.records.filter(r => r.action === receipt).length, count)
      const roster = currentAssignments(attemptsAt(page.records))
      assert.equal(roster.length, count)
      assert.ok(roster.every(t => t.assignment.executor === 'claude' && t.assignment.review.decision === 'accept'))
      if (workDraft) {
        assert.deepEqual(missing.missing_materials_indices, tasks.map((_, i) => i))
        assert.equal(oversized.length, count)
        assert.ok(oversized.every(t => t.status === 'failed' && t.error.includes('512 KiB')))
        assert.ok(roster.every(t => t.status === 'completed' && t.result.trim() === (smoke ? 'Looked.' : 'Checked.')))
        assert.ok(roster.every(t => t.assignment.attempt === 2 && oversized.some(old => t.assignment.id === old.task_id)))
        assert.equal(new Set(page.records.filter(r => r.task).map(r => r.callId)).size, 1)
      }
      assert.equal(page.run.status, 'completed')
      assert.equal(page.run.mode, 'team')
      assert.equal(prefs.mode, 'auto')
      if (smoke) {
        const sessions = roster.map(item => job.journal.binding(owner, runs[0].rootId, item.taskId)?.sessionId)
        assert.ok(sessions.every(Boolean))
        assert.equal(new Set(sessions).size, count)
      } else {
        const launched = await job.invoked()
        assert.equal(launched.length, count)
        assert.ok(launched.every(entry => entry.kind === 'claude'))
        if (workDraft) assert.ok(launched.every(entry => entry.input.includes('+review-evidence') &&
          entry.input.includes('+separate-evidence') && !entry.input.includes('outside-selection')))
        assert.equal(new Set(launched.map(entry => entry.cwd)).size, count)
      }
    } finally {
      client.dispose()
      server.closeAllConnections()
      server.close()
    }
  })
}

for (const [mode, authMode = 'strict', textOnly = false] of [
  ['accepted'], ['refused'], ['stop working lead'], ['stop during approval'],
  ['accepted', 'auto'], ['accepted', 'review'], ['accepted', 'review', true]
]) {
  const allowed = mode === 'accepted'
  const stopping = mode.startsWith('stop')
  test('real app server → lead → local leaf → review, package ' + mode + ' ' + authMode + (textOnly ? ' text' : ' draft'), {
    skip: !process.env.WORLDBASE_RUST_HARNESS, timeout: 30000
  }, async t => {
    let approvalCancelled = false
    const job = await fixture(t, async (_, signal) => {
      if (mode !== 'stop during approval') return mode !== 'refused'
      return await new Promise(resolve => signal.addEventListener('abort', () => {
        approvalCancelled = true
        resolve(false)
      }, { once: true }))
    }, { requested: ['codex'] })
    const intent = textOnly ? '让 Codex 统计一段样例文字的字数并复核。' : 'team'
    const policyInputs = []
    const requests = []
    const client = new RustHarnessClient({
      workspace: job.dir, dataDir: path.join(job.dir, 'harness'), onEvent () {},
      onPermissionRequest: () => false,
      onHostRequest: request => { requests.push(request.requestKind); return { error: 'No general callbacks.' } }
    })
    const calls = []
    const server = createServer(async (req, res) => {
      let body = ''
      for await (const chunk of req) body += chunk
      const { messages } = JSON.parse(body)
      const prompt = messages.find(m => m.role === 'user')?.content
      const results = messages.filter(m => m.role === 'tool').map(m => {
        try { return JSON.parse(m.content) } catch { return String(m.content).slice(0, 256) }
      })
      calls.push({ prompt, results: results.at(-1) })
      const invoke = (name, args) => ({
        tool_calls: [{ index: 0, type: 'function', id: 'call-' + calls.length, function: { name, arguments: JSON.stringify(args) } }]
      })
      let delta
      if (calls.length > 12) {
        delta = { content: 'Unexpected fixture request.' }
      } else if (messages.some(m => m.role === 'system' && m.content.includes('Review a single'))) {
        policyInputs.push(JSON.parse(prompt))
        delta = { content: 'APPROVE' }
      } else if (prompt === 'sibling') {
        delta = { content: 'Independent work completed.' }
      } else if (!results.length) {
        const lead = { description: 'Review revisions', prompt: 'lead', scope: 'review', acceptance: 'one replacement' }
        const worker = textOnly ? { description: 'Check length', prompt: 'Count the letters in "cat".', executor: 'codex',
          scope: 'Sample only', acceptance: 'Verify the count' } :
          { description: 'Prepare draft', prompt: stopping ? 'HOLD_OPEN' : 'Update the heading.', executor: 'codex',
          scope: 'note.md', acceptance: 'Replace first word', materials: ['note.md'], proposal: true }
        const sibling = { description: 'Other branch', prompt: 'sibling', scope: 'review', acceptance: 'short report' }
        delta = invoke('spawn_subagents', { tasks: prompt === intent ? (stopping ? [lead, sibling] : [lead]) : [worker] })
      } else if (results.at(-1)?.results?.length) {
        const item = results.at(-1).results[0]
        const retry = allowed && prompt === 'lead' && results.length === 1 && item.status === 'completed'
        delta = invoke('spawn_subagents', { reviews: results.at(-1).results.map(entry => ({
          task_id: entry.task_id, decision: retry ? 'retry' : entry.status === 'completed' ? 'accept' : 'unverified',
          evidence: retry ? 'Re-check formatting before final acceptance' : 'Reviewed returned report'
        })) })
      } else delta = invoke('finish_task', { status: allowed ? 'completed' : 'partial', final_response: allowed ? 'Checked.' : 'Approval refused.' })
      res.writeHead(200, { 'Content-Type': 'text/event-stream' })
      res.end('data: ' + JSON.stringify({
        choices: [{ index: 0, delta, finish_reason: delta.tool_calls ? 'tool_calls' : 'stop' }],
        usage: { prompt_tokens: 25, completion_tokens: 10 }
      }) + '\n\ndata: [DONE]\n\n')
    })
    const controller = new AbortController()
    try {
      await new Promise((resolve, reject) => server.on('error', reject).listen(0, '127.0.0.1', resolve))
      await client.call('settings.set', { key: 'provider', value: {
        kind: 'openai', model: 'fixture', apiKey: 'local-only',
        baseUrl: 'http://127.0.0.1:' + server.address().port + '/v1/chat/completions'
      } })
      const engine = new RustHarnessEngine({ client, services: {
        projectFS: { listProjects: async () => [] }, runtimeManager: { getStatus: () => ({ status: 'stopped' }) },
        builderService: {}, apiClient: {}, dataAccess: {}, asyncTaskManager: {}
      } })
      const stream = engine.chatStream([{ role: 'user', content: intent }], undefined, {
        sessionId: info.sessionId, conversationId: info.conversationId, hostConversationId: info.conversationId,
        authMode, approvalIntent: intent, workspaceRoot: job.workspace, abortSignal: controller.signal,
        subagents: { mode: 'team', maxParallel: 1 }, localTeam: job.host, teamSession: job.session
      })
      const frames = []
      const consume = async () => { for await (const event of stream) frames.push(event) }
      if (allowed) await consume()
      else {
        const consumption = assert.rejects(consume(), /任务未完成|incomplete|partial|blocked|受阻|部分/i)
        if (stopping) {
          for (let i = 0; i < 350; i++) {
            if (mode === 'stop during approval' ? job.approvals.length : (await job.invoked()).length) break
            await delay(20)
          }
          assert.equal(job.approvals.length, 1)
          const lead = job.session.roster().find(task => task.description === 'Review revisions')
          const leaf = job.session.roster().find(task => task.parentTaskId === lead?.taskId)
          assert.ok(lead && leaf)
          assert.equal(await client.controlSubagent('unrelated', lead.taskId, { type: 'stop' }), false)
          assert.ok(await client.controlSubagent(info.sessionId, lead.taskId, { type: 'stop' }))
        }
        await consumption
        assert.ok(job.session.partialReport)
      }
      const debug = () => JSON.stringify({ calls, approvals: job.approvals, requests, last: frames.at(-1) }, null, 2).slice(0, 4400)
      assert.ok(job.session.root, debug())
      job.session.finish('completed', 'Report')
      const page = job.journal.read(info.conversationId, job.session.root, info.senderId)
      assert.equal(page.run.status, allowed ? 'completed' : 'partial')
      const attempts = attemptsAt(page.records)
      const active = currentAssignments(attempts)
      const roster = active.filter(task => task.description !== 'Other branch')
      const invocations = await job.invoked()
      assert.equal(roster.length, 2, debug())
      const automatic = authMode === 'auto' || textOnly
      assert.equal(job.approvals.length, automatic ? 0 : 1, debug())
      assert.equal(policyInputs.length, textOnly ? 2 : 0, 'never send project materials to the review model')
      for (const input of policyInputs) {
        assert.deepEqual(input.userIntents, [intent])
        assert.equal(input.arguments.invitedThisTurn, true)
        assert.equal(input.arguments.executor, 'codex')
      }
      if (automatic) assert.equal(page.records.filter(r => r.action === (textOnly ? 'reviewGranted' : 'autoGranted')).length, 2)
      assert.equal(invocations.length, allowed ? 2 : mode === 'stop working lead' ? 1 : 0, debug())
      assert.equal(page.artifacts.length, allowed && !textOnly ? 2 : 0, debug())
      assert.equal(roster[1].parentTaskId, roster[0].taskId)
      assert.equal(roster[1].assignment.executor, 'codex')
      if (stopping) {
        assert.equal(roster[0].status, 'cancelled')
        assert.equal(roster[1].status, 'cancelled')
        assert.equal(approvalCancelled, mode === 'stop during approval')
        const sibling = active.find(task => task.description === 'Other branch')
        assert.equal(sibling?.assignment.review?.decision, 'accept', debug())
        if (invocations.length) {
          const alive = () => {
            try { process.kill(invocations[0].pid, 0); return true } catch { return false }
          }
          for (let i = 0; i < 60 && alive(); i++) await delay(35)
          assert.equal(alive(), false, 'detached CLI process must have exited')
        }
        assert.deepEqual(page.retainedTasks, [])
      } else assert.equal(roster[1].assignment.review?.decision, allowed ? 'accept' : 'unverified', debug())
      assert.equal(roster[0].assignment.review?.decision, allowed ? 'accept' : 'unverified', debug())
      assert.ok(!requests.some(r => r.startsWith('subagent.')))
      assert.equal(await fs.readFile(path.join(job.workspace, 'note.md'), 'utf8'), 'Original content\n')
      if (allowed && !textOnly) {
        const verifiable = calls.filter(c => c.prompt === 'lead' && c.results?.results?.[0]?.result?.includes('Revised'))
        assert.equal(verifiable.length, 2, debug())
        assert.match(verifiable[0].results.results[0].result, /"before":"Original"/)
        assert.doesNotMatch(JSON.stringify(page), /"before"|Revised|Original content/)
      }
      if (allowed) {
        assert.equal(attempts[1].assignment.review.decision, 'retry')
        assert.equal(roster[1].assignment.attempt, 2)
        assert.equal(invocations[0].cwd, invocations[1].cwd)
        assert.ok(invocations[1].args.includes('resume'))
        assert.ok(!job.journal.accepted(info.conversationId, job.session.root, attempts[1].taskId))
        assert.ok(job.journal.accepted(info.conversationId, job.session.root, roster[1].taskId))
        assert.equal(roster[1].activity.at(-1).state, 'succeeded')
      }
    } finally {
      controller.abort()
      client.dispose()
      server.closeAllConnections()
      server.close()
    }
  })
}

test('one conversation and two Bots share the app server, not their rosters, controls or limits', {
  skip: !process.env.WORLDBASE_RUST_HARNESS, timeout: 90000
}, async t => {
  const job = await fixture(t)
  const client = new RustHarnessClient({
    workspace: job.dir, dataDir: path.join(job.dir, 'harness'), onEvent () {},
    onPermissionRequest: () => false, onHostRequest: () => ({ error: 'No callbacks expected.' })
  })
  let sharedMaxParallel
  let combinedPeak = 0
  const teams = new BotTeamHost({
    ...job, preferences: () => ({ mode: 'auto', maxParallel: 12, sharedMaxParallel }),
    registry: () => null, sender: () => 17, authorize: () => false, translate: key => key,
    stop: id => { void client.stopSession(id) }, purge: id => job.journal.remove(id)
  })
  const sizes = { chat: [6,6,6,6,6,6], alpha: [0,1,9,0,3,2,0,1], beta: [8] }
  const limits = { chat: 4, alpha: 8, beta: 1 }
  const peak = { chat: 0, alpha: 0, beta: 0 }
  const running = { ...peak }
  const unexpected = []
  let serial = 0
  let concurrentRoots = 0
  let liveControl = false
  // The fixture must keep the first calls open long enough for the run
  // contexts to start on slow CI machines. Release as soon as eight overlap.
  let release
  const gate = new Promise(resolve => { release = resolve })
  let timeout
  let sharedTimeout
  let openShared
  const sharedGate = new Promise(resolve => { openShared = resolve })
  const server = createServer(async (req, res) => {
    let body = ''
    for await (const chunk of req) body += chunk
    const { messages, tools } = JSON.parse(body)
    const prompt = messages.find(m => m.role === 'user')?.content ?? ''
    const [owner, group, leaf] = prompt.split('/')
    const results = messages.filter(m => m.role === 'tool').map(m => {
      try { return JSON.parse(m.content) } catch { return String(m.content).slice(0, 160) }
    })
    const invoke = (name, args) => ({
      tool_calls: [{ index: 0, type: 'function', id: 'mock-' + ++serial, function: { name, arguments: JSON.stringify(args) } }]
    })
    const make = prompt => ({ description: prompt, prompt, scope: 'Check ' + prompt, acceptance: 'One matching receipt' })
    let delta
    if (messages.some(m => m.role === 'system' && m.content.includes('Review a single'))) {
      delta = { content: 'APPROVE' }
    } else if (!tools?.length && prompt.startsWith('Create a context checkpoint for continuing the same task.')) {
      delta = { content: 'The current assignments and receipts are recorded in the latest tool results.' }
    } else if (!Object.hasOwn(sizes, owner) || serial > 260) {
      unexpected.push(prompt.slice(0, 80))
      delta = { content: 'Invalid assignment.' }
    } else {
      if (group && tools?.some(t => /^(long_term_goal_|send_bot_handoff|list_bot_handoffs)/.test(t.function?.name))) unexpected.push('leaked Bot controls')
      concurrentRoots = Math.max(concurrentRoots, job.journal.live().length)
      const n = group === undefined ? sizes[owner].length : leaf === undefined ? sizes[owner][Number(group)] : 0
      if (!n) {
        const active = job.journal.live().find(run => run.conversationId === 'bot:' + owner)
        if (active) {
          const session = job.journal.session(owner)
          const target = session?.roster().find(entry => entry.description === prompt)
          if (target && teams.controls(owner, target.taskId)) {
            liveControl = true
            if (teams.controls(owner === 'beta' ? 'alpha' : 'beta', target.taskId)) unexpected.push('cross-owner control')
          }
        }
        peak[owner] = Math.max(peak[owner], ++running[owner])
        if (sharedMaxParallel) {
          // Hold early requests to measure admission, independent of the
          // latency of agent startup and preflight on this machine.
          combinedPeak = Math.max(combinedPeak, Object.values(running).reduce((a,b) => a + b, 0))
          sharedTimeout ??= setTimeout(openShared, 7000)
          if (combinedPeak >= sharedMaxParallel) openShared()
          await sharedGate
        }
        if (owner === 'alpha') {
          timeout ??= setTimeout(release, 7000)
          if (running.alpha >= limits.alpha) release()
          await gate
        } else await delay(40)
        running[owner]--
        delta = { content: 'Receipt ' + prompt }
      } else if (!results.length) {
        delta = invoke('spawn_subagents', { tasks: Array.from({ length: n }, (_, i) => make(prompt + '/' + i)) })
      } else if (results.at(-1)?.results?.length && results.length === 1) {
        const items = results.at(-1).results
        if (items.length !== n || items.some(item => item.status !== 'completed' || !item.task_id)) unexpected.push({ prompt, items })
        delta = invoke('spawn_subagents', { reviews: items.map(item => ({
          task_id: item.task_id, decision: 'accept', evidence: 'Verified ' + item.description
        })) })
      } else {
        if (results.length !== 2) unexpected.push({ prompt, results })
        delta = invoke('finish_task', { status: 'completed', final_response: 'Reviewed ' + prompt })
      }
    }
    res.writeHead(200, { 'Content-Type': 'text/event-stream' })
    res.end('data: ' + JSON.stringify({
      choices: [{ index: 0, delta, finish_reason: delta.tool_calls ? 'tool_calls' : 'stop' }],
      usage: { prompt_tokens: 25, completion_tokens: 10 }
    }) + '\n\ndata: [DONE]\n\n')
  })
  try {
    await new Promise((resolve, reject) => server.on('error', reject).listen(0, '127.0.0.1', resolve))
    await client.call('settings.set', { key: 'provider', value: {
      kind: 'openai', model: 'fixture', apiKey: 'local-only',
      baseUrl: 'http://127.0.0.1:' + server.address().port + '/v1/chat/completions'
    } })
    const engine = new RustHarnessEngine({ client, services: {
      projectFS: { listProjects: async () => [] }, runtimeManager: { getStatus: () => ({ status: 'stopped' }) },
      builderService: {}, apiClient: {}, dataAccess: {}, asyncTaskManager: {}
    } })
    async function run (owner) {
      const bot = owner !== 'chat' && owner !== 'thread'
      const chatId = owner === 'thread' ? owner : info.conversationId
      const prefs = { mode: 'team', maxParallel: limits[owner], sharedMaxParallel }
      const scoped = bot ? teams.prepare({
        id: owner, title: 'Bot ' + owner, objective: owner, teamEnabled: true, teamMaxParallel: limits[owner]
      }, job.workspace, owner === 'alpha' ? owner : undefined) : {
        subagents: prefs, teamSession: owner === 'chat' ? job.session : job.journal.start({
          ...info, sessionId: owner, conversationId: chatId, options: prefs
        })
      }
      const options = {
        ...scoped, sessionId: owner, conversationId: 'model-' + owner, hostConversationId: bot ? 'bot:' + owner : chatId,
        workspaceRoot: job.workspace, approvalIntent: owner, authMode: 'auto',
        customTools: ['long_term_goal_record_run_result', 'send_bot_handoff'].map(name => ({
          definition: { name, description: 'Main Bot only.', parameters: { type: 'object', properties: {} } },
          handler: () => ({ error: 'Unexpected' })
        }))
      }
      for await (const event of engine.chatStream([{ role: 'user', content: owner }], undefined, options)) {
        if (event.type === 'done') { if (!bot) scoped.teamSession.finish('completed', 'Reviewed'); return }
      }
      throw new Error('No final report from ' + owner)
    }
    const outcomes = await Promise.allSettled(Object.keys(sizes).map(run))
    assert.deepEqual(unexpected.slice(0, 1), [])
    for (const outcome of outcomes) if (outcome.status === 'rejected') throw outcome.reason
    assert.equal(concurrentRoots, 3)
    assert.ok(liveControl)
    for (const [owner, groups] of Object.entries(sizes)) {
      const id = owner === 'chat' ? info.conversationId : 'bot:' + owner
      const runs = job.journal.list(id, 17)
      assert.equal(runs.length, 1)
      const [run] = runs
      assert.equal(run.status, 'completed', owner)
      assert.equal(run.maxParallel, limits[owner])
      assert.equal(run.sessionId, undefined)
      assert.equal(job.journal.read(id + '-other', run.rootId, 17), null)
      const records = []
      let part
      do {
        part = job.journal.read(id, run.rootId, 17, records.at(-1)?.order)
        records.push(...part.records)
      } while (part.more)
      const roster = currentAssignments(attemptsAt(records))
      assert.equal(roster.length, groups.length + groups.reduce((sum, size) => sum + size, 0))
      assert.equal(roster.filter(task => !task.parentTaskId).length, groups.length)
      assert.ok(roster.every(task => task.description.startsWith(owner + '/') && task.assignment.review?.decision === 'accept'))
      assert.ok(peak[owner] > 0 && peak[owner] <= limits[owner], JSON.stringify(peak))
      assert.equal(teams.controls(owner, roster[0].taskId), false)
    }
    assert.ok(peak.alpha > 6, 'A user-selected limit above six must take effect: ' + JSON.stringify(peak))
    assert.equal(job.journal.live().length, 0)
    assert.equal(job.journal.inbox().find(run => run.conversationId === 'bot:alpha').project, 'Bot alpha')
    await teams.remove('alpha')
    assert.equal(job.journal.list('bot:alpha', 17).length, 0)
    assert.equal(job.journal.list('bot:beta', 17).length, 1)

    // A second wave uses the same host. An independent chat, a deep Bot and
    // a flat Bot would otherwise get 4 + 1 + 8 simultaneous executions.
    sharedMaxParallel = 3
    const wave = ['thread', 'deep', 'flat']
    Object.assign(sizes, { thread: [0,0,0,0,0,0], deep: [6], flat: [0,0,0,0,0,0,0,0] })
    Object.assign(limits, { thread: 4, deep: 1, flat: 8 })
    for (const owner of wave) running[owner] = peak[owner] = 0
    await Promise.all(wave.map(run))
    assert.deepEqual(unexpected.slice(0, 1), [])
    assert.equal(combinedPeak, sharedMaxParallel, 'one budget across conversations and Bots')
    assert.equal(peak.deep, 1, 'a group can still borrow its parent slot')
    for (const owner of wave) {
      const [entry] = job.journal.list(owner === 'thread' ? owner : 'bot:' + owner, 17)
      assert.equal(entry.status, 'completed')
      assert.equal(entry.sharedMaxParallel, sharedMaxParallel)
      assert.equal(entry.maxParallel, limits[owner])
    }
  } finally {
    clearTimeout(timeout)
    clearTimeout(sharedTimeout)
    openShared()
    release()
    client.dispose()
    server.closeAllConnections()
    server.close()
  }
})
