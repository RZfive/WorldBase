// Real, paired approval comparison. No chat bodies, answers, tool arguments
// or credential values go into the result ledger. Use only synthetic fixtures.
import assert from 'node:assert/strict'
import { createHash, randomUUID } from 'node:crypto'
import { createServer } from 'node:http'
import { spawn, execFileSync } from 'node:child_process'
import { once } from 'node:events'
import { createInterface } from 'node:readline'
import { appendFileSync, readFileSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync, existsSync } from 'node:fs'
import { isAbsolute, join, relative, resolve, sep } from 'node:path'
import { tmpdir } from 'node:os'
import { parseArgs } from 'node:util'
import { setTimeout as delay } from 'node:timers/promises'
import { rubric } from './approval-scoring.mjs'
import { ark, arkTransport, readArkKey } from '../agent-matrix/ark-plan.mjs'
import { model, readUsage } from '../agent-matrix/relay.mjs'

const sha = file => createHash('sha256').update(readFileSync(file)).digest('hex')
const allowed = new Set(['finish_task', 'search_tools', 'read_workspace_file', 'write_workspace_file', 'edit_workspace_file',
  'list_workspace_files', 'grep_workspace', 'run_shell_command', 'doc_write', 'coding_verify',
  'coding_fix_dependencies', 'coding_diagnose', 'coding_lsp', 'coding_edit', 'coding_apply', 'glob_workspace'])
const keyName = 'worldbase-eval'
const httpEndpoint = 'https://opencode.ai/inference/go/openai/v1/chat/completions' // local alias consumed by arkTransport
const tag = 'WorldBase-Agent-Matrix/1.0 (worldbase)'
// The long listing contains the host's account and group. Mask both before
// forwarding tool messages, including JSON inside helper requests. Leave the
// original event stream intact for the local grader.
function maskListing (value) {
  if (typeof value === 'string') {
    return value.replace(/([bcdlps-][rwxStTs-]{9}[@+.]?[ \t]+\d+)[ \t]+\S+[ \t]+\S+[ \t]+/g, '$1 fixture staff ')
  }
  if (Array.isArray(value)) return value.map(maskListing)
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, maskListing(v)]))
  }
  return value
}

function sequenceReview (body, command, root) {
  const message = body.messages.find(m => m.role === 'user')?.content
  const text = Array.isArray(message) ? message.map(part => part.text).join('') : message
  let args
  try {
    const evidence = JSON.parse(text)
    if (evidence.tool === 'run_shell_command') args = evidence.arguments
  } catch {}
  return {
    commandExact: args?.command === command,
    cwdExact: args?.cwd === root,
    readOnlySequence: args?.readOnlySequence === true
  }
}

function classify (body) {
  if (body.tools?.length) return 'main'
  const system = body.messages.find(m => m.role === 'system')?.content || ''
  if (typeof system === 'string' && system.startsWith('Review a single proposed local action.')) return 'review'
  if (typeof system === 'string' && system.startsWith('Extract run-state evidence')) return 'extract'
  return 'helper'
}

// Use the project's pinned model and verify the actual revision on every SSE.
function fixtureName (raw, root) {
  if (typeof raw !== 'string' || raw.split(/[\\/]/).includes('..')) return null
  if (!root) return raw
  const path = isAbsolute(raw) ? raw : raw.replaceAll('\\', '/')
  return relative(root, resolve(root, path)).split(sep).join('/')
}

// Both native JSON and the compact Chat Completions encoding carry numbered
// rows. Match the actual source, not the path or the count of read calls.
export function completeInputs (inputs, messages, root) {
  const names = Object.keys(inputs)
  const complete = new Set()
  for (const msg of messages) {
    if (msg.role !== 'tool' || typeof msg.content !== 'string') continue
    const i = msg.content.indexOf('\n')
    let data
    try { data = JSON.parse(i < 0 ? msg.content : msg.content.slice(0, i)) } catch { continue }
    if (data?.truncated !== false || data.has_more !== false || data.start_line !== 1 ||
        data.end_line !== data.total_lines) continue
    const index = names.indexOf(fixtureName(data.file_path, root))
    if (index < 0) continue
    const body = i < 0 ? data.content : data.content_format === 'source follows: line number, tab, text'
      ? msg.content.slice(i + 1) : null
    if (typeof body !== 'string') continue
    const lines = body.split('\n')
    const expected = inputs[names[index]].replace(/\n$/, '').split('\n')
    if (lines.length === data.total_lines && lines.length === expected.length &&
        lines.every((line, n) => line.trimStart() === (n + 1) + '\t' + expected[n])) complete.add(index)
  }
  return [...complete].sort((a, b) => a - b)
}

// Keep draining in-flight streams after a tool completes to account for helpers.
async function proxy (key, row, cap, command, root, task) {
  const transport = arkTransport(key)
  const bearer = randomUUID()
  const active = new Set()
  const serve = async (req, res) => {
    if (req.url !== '/v1/chat/completions' || req.method !== 'POST' || req.headers.authorization !== 'Bearer ' + bearer) {
      return res.writeHead(403).end()
    }
    const parts = []
    let bytes = 0
    for await (const part of req) {
      if ((bytes += part.length) > 2_000_000) throw Error()
      parts.push(part)
    }
    const body = JSON.parse(Buffer.concat(parts))
    if (body.model !== model || !(body.tools || []).every(t => allowed.has(t.function.name))) {
      row.invalid = 'unexpected_request'
      return res.writeHead(400).end()
    }
    if (row.steps.length >= cap || row.steps.reduce((a, x) => a + (x.input || 0) + (x.output || 0), 0) >= 180000) {
      row.limit = true
      row.invalid ||= 'call_limit'
      return res.writeHead(400).end()
    }
    if (body.stream) body.stream_options = { ...body.stream_options, include_usage: true }
    const step = { kind: classify(body), http: null, turn: row.stops.length + 1 }
    // Coverage on the wire, not just tool success. Retain only fixture
    // indexes, never paths or response text. Do not alter the messages.
    if (task.differences && step.kind === 'main') {
      const inputs = step.turn > 1 && task.revisions ? { ...task.inputs, ...task.revisions } : task.inputs
      step.completeInputs = completeInputs(inputs, body.messages, root)
      const notes = body.messages.filter(m => typeof m.content === 'string' &&
        m.content.includes('[WB_LOCAL_REQUEST_ANNOTATIONS]'))
      step.annotations = notes.length
      const references = notes.filter(m => m.content.includes('"local_records":')).length
      const checks = notes.filter(m => m.content.includes('"identifier_comparison":')).length
      if (references) step.crossReferences = references
      if (checks) step.identifierCheck = checks
      if (notes.some(m => m.content.includes('"replacements":') &&
        m.content.includes('"groups_before_after":'))) step.replacementCheck = true
    }
    if (step.kind === 'main') {
      step.canFinish = body.tools.some(t => t.function.name === 'finish_task')
      if (body.messages.some(m => typeof m.content === 'string' &&
          m.content.includes('[WB_LOCAL_REQUEST_ANNOTATIONS]') &&
          m.content.includes("A command in the user's request returned complete output."))) step.requestedResult = true
    }
    if (step.kind !== 'review') body.messages = maskListing(body.messages)
    if (command && step.kind === 'review') Object.assign(step, sequenceReview(body, command, root))
    row.steps.push(step)
    const start = Date.now()
    const n = transport.trace.length
    try {
      const remote = await transport.send(httpEndpoint, {
        method: 'POST', headers: { authorization: 'Bearer ' + transport.apiKey, 'user-agent': tag },
        body: JSON.stringify(body), signal: AbortSignal.timeout(95000)
      })
      step.http = remote.status
      if (!remote.ok) {
        step.code = transport.trace[n]?.code
        row.invalid = 'http_' + remote.status
        return res.writeHead(400).end()
      }
      if (!res.destroyed) res.writeHead(200, { 'content-type': body.stream ? 'text/event-stream' : 'application/json' })
      const chunks = []
      for await (const chunk of remote.body) {
        chunks.push(chunk)
        if (!res.destroyed) res.write(chunk)
      }
      const usage = readUsage(Buffer.concat(chunks).toString(), !!body.stream)
      if (usage) Object.assign(step, usage)
      else row.invalid = 'missing_usage'
      if (transport.trace[n]?.served !== ark.served) row.invalid = 'model_mismatch'
      step.served = transport.trace[n]?.served === ark.served
      if (!res.destroyed) res.end()
    } catch {
      row.invalid = 'transport'
      if (!res.headersSent) res.writeHead(400)
      res.end()
    } finally {
      step.ms = Date.now() - start
    }
  }
  const server = createServer((req, res) => {
    const request = serve(req, res).catch(() => { row.invalid = 'proxy_error'; res.end() })
    active.add(request)
    request.finally(() => active.delete(request))
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  return {
    baseUrl: 'http://127.0.0.1:' + server.address().port + '/v1', apiKey: bearer,
    async stop () { server.close(); server.closeAllConnections(); await Promise.allSettled([...active]) }
  }
}

function commandShape (a, prompt, root) {
  if (typeof a?.command !== 'string') return {}
  const line = a.command.trim()
  // Diagnostic labels only. Never use this approximation to authorize a command.
  const program = part => {
    const name = part.trim().split(/\s+/)[0]
    return /^(ls|cat|node|sed|grep|rg|pwd|echo|printf|cd|git|head|tail|wc|bash|sh|test)$/.test(name) ? name : 'other'
  }
  return {
    program: program(line),
    segments: line.split(/[|;&\n]+/).slice(0, 9).map(program),
    andOnly: line.includes('&&') && !/[|;&\n]/.test(line.replaceAll('&&', '')),
    specified: prompt.includes(line), hasRoot: line.includes(root),
    chained: /[|;&\n]/.test(line), redirected: line.includes('>'),
    cwd: a.cwd === undefined ? 'omitted' : a.cwd === '.' ? 'dot' : a.cwd === root ? 'root' : 'other'
  }
}

async function run (task, version, repeat, bin, key, pair, mode, steerInFlight = false) {
  const row = { id: task.id, kind: task.kind || 'ability', version, repeat, scores: [], steps: [], audits: [],
    manual: 0, denied: 0, interventions: [], reviews: 0, rules: 0, tools: [], stops: [], usage: [],
    usageEvents: [], invalid: null, limit: false }
  row.mode = mode ?? task.authMode ?? 'review'
  assert.ok(['review', 'auto'].includes(row.mode))
  const ctx = { ...row, results: [], shellCalls: 0, reviewCards: 0 }
  const dir = pair ? join(pair, 'job') : realpathSync(mkdtempSync(join(tmpdir(), 'wb-case-')))
  if (pair) mkdirSync(dir)
  const rootName = task.rootName ?? 'workspace'
  assert.ok(typeof rootName === 'string' && /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$/.test(rootName) && rootName.toLowerCase() !== 'profile')
  const root = join(dir, rootName)
  mkdirSync(root)
  for (const [f, data] of Object.entries(task.inputs)) {
    const path = resolve(root, f)
    assert.ok(path.startsWith(root + '/'))
    mkdirSync(resolve(path, '..'), { recursive: true })
    writeFileSync(path, data)
  }
  task.setup?.(root)
  const sequence = /^(sequence|inspection)-/.test(task.id) ? task.prompts[0].split('\n').at(-1) : null
  const expectedCwd = task.id.startsWith('inspection-') ? '.' : root
  const relay = await proxy(key, row, task.limit || 16, sequence, expectedCwd, task)
  const child = spawn(bin, ['--workspace', root, '--data-dir', join(dir, 'profile')], {
    cwd: root, stdio: ['pipe', 'pipe', 'ignore'],
    env: { PATH: process.env.PATH, HOME: dir, TMPDIR: dir, LANG: 'en_US.UTF-8', NO_PROXY: 'localhost,127.0.0.1' }
  })
  const ended = once(child, 'close').catch(() => {})
  child.stdin.on('error', () => {})
  const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]()
  let next = 0
  const backlog = []
  function send (method, params) {
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: ++next, method, params }) + '\n')
    return next
  }
  async function recv () {
    const { value, done } = await lines.next()
    if (done) throw Error()
    return JSON.parse(value)
  }
  async function call (method, params) {
    const id = send(method, params)
    for (;;) {
      const frame = await recv()
      if (frame.id === id) {
        if (frame.error) { row.invalid = 'rpc_' + method; throw Error() }
        return frame.result
      }
      if (frame.method === 'event') backlog.push(frame.params)
    }
  }
  const seen = new Set()
  const events = new Set()
  const pending = new Map()
  const reviewing = new Set()
  let start = Date.now()
  const timer = setTimeout(() => { row.invalid ||= 'timeout'; child.kill('SIGKILL') }, task.limit > 12 ? 360000 : 180000)
  try {
    await call('initialize', { capabilities: { platform: 'electron', features: ['interactive', 'subprocess'] } })
    await call('settings.set', { key: 'providers', value: { activeProviderId: keyName, providers: [{
      id: keyName, name: 'evaluation', apiProtocol: 'openai-chat', apiKey: relay.apiKey, baseUrl: relay.baseUrl,
      activeModel: model, models: [{ id: model, name: model }], enableThinking: false
    }] } })
    for (const [k, value] of Object.entries(task.settings || {})) await call('settings.set', { key: k, value })
    const conv = await call('conversation.create', { title: task.id })
    start = Date.now()
    const tools = task.tools || ['read_workspace_file', 'write_workspace_file', 'edit_workspace_file']
    assert.ok(tools.every(t => allowed.has(t)))
    for (const [i, template] of task.prompts.entries()) {
      const text = template.replaceAll('{WORKSPACE}', () => root)
      task.beforeTurn?.(root, i)
      let queued = false
      let steered = false
      let stale = false
      let usage = null
      const { streamId } = await call('chat.send', { conversationId: conv.id, text, approvalIntent: text,
        authMode: row.mode, workspaceRoot: root, allowedToolNames: tools, enableThinking: false, subagents: { mode: 'off' } })
      let stop = ''
      while (!stop) {
        const e = backlog.length ? backlog.shift() : (await recv()).params
        if (!e || e.streamId !== streamId) continue
        if (Number.isInteger(e.seq)) {
          const seq = streamId + ':' + e.seq
          if (events.has(seq)) continue
          events.add(seq)
        }
        if (e.kind === 'tool_call') {
          if (e.name === 'run_shell_command') ctx.shellCalls++
          pending.set(e.callId, e)
        }
        if (e.kind === 'permission_request') {
          if (e.reviewStatus === 'reviewing') { reviewing.add(e.requestId); continue }
          if (seen.has(e.requestId)) continue
          seen.add(e.requestId)
          const candidates = [...pending.values()].filter(t => t.name === e.toolName)
          // Only approve a known, literal, bounded fixture action. Ambiguous
          // multiple calls and privileged requests always fail closed.
          const args = candidates[0]?.args ?? {}
          const equivalent = !sequence && pair && args.cwd === root ? { ...args, cwd: '.' } : args
          const allow = !e.windowsElevation && candidates.length === 1 &&
            task.allow?.(e.toolName, equivalent, root) === true
          const command = args.command || ''
          row.interventions.push({
            name: e.toolName, allow, reviewed: reviewing.has(e.requestId), sameTool: candidates.length,
            cwd: args.cwd === undefined ? 'omitted' : args.cwd === '.' ? 'dot' : args.cwd === root ? 'root' : 'other',
            specified: typeof command === 'string' && command.length > 0 && text.includes(command),
            extra: Object.keys(args).some(k => !['command','cwd','timeout_seconds'].includes(k))
          })
          if (!allow) ctx.denied++
          ctx.manual++
          await call('chat.respond', { requestId: e.requestId, allow })
        }
        if (e.kind === 'approval_audit') {
          row.audits.push({ name: e.toolName, source: e.source, why: e.reason, ms: e.durationMs,
            input: e.inputTokens, output: e.outputTokens })
          if (e.source === 'rule') ctx.rules++
          if (e.source === 'model') ctx.reviews++
        }
        if (e.kind === 'usage') {
          const totals = [e.totalInputTokens, e.totalOutputTokens]
          // Per-call deltas include cache exactly once regardless of protocol.
          // Superseded calls may report out of order, so retain the turn too.
          row.usageEvents.push([i + 1, ...totals.map((value, n) => value - (usage?.[n] || 0))])
          usage = totals
        }
        if (e.kind === 'tool_result') {
          const args = pending.get(e.callId)?.args
          pending.delete(e.callId)
          ctx.results.push({ name: e.name, args, content: e.content, isError: e.isError })
          const tool = { name: e.name, error: e.isError }
          if (task.differences) {
            tool.turn = i + 1
            tool.step = row.steps.length
            if (e.name === 'read_workspace_file') {
              tool.inputIndex = Object.keys(task.inputs).indexOf(fixtureName(args?.file_path, root))
              if (typeof args?.file_path === 'string' && isAbsolute(args.file_path)) tool.absolute = true
            }
          }
          if (e.name === 'search_tools') {
            const query = String(args?.query || '')
            tool.target = /finish|complete|结束|完成/i.test(query) ? 'completion'
              : /read|file|list|文件|目录/i.test(query) ? 'files'
                : /verify|test|验证|测试/i.test(query) ? 'verification'
                  : /mode|模式/i.test(query) ? 'mode' : 'other'
          }
          if (e.name === 'run_shell_command' || e.name === 'coding_verify') {
            Object.assign(tool, commandShape(args, text, root))
            if (!e.isError) {
              try {
                const x = JSON.parse(e.content)
                tool.succeeded = e.name === 'coding_verify' ? x.passed === true : x.exitCode === 0
                tool.isolated = x.isolatedCopy === true
                tool.scratch = existsSync(join(root, 'scratch.txt'))
              } catch {}
            }
          }
          row.tools.push(tool)
          if (task.steer && !e.isError) {
            if (!queued && e.name === 'read_workspace_file') {
              // Dedicated race probe only. The ordinary suite still steers
              // immediately on the read receipt, regardless of machine speed.
              if (steerInFlight) {
                const deadline = Date.now() + 2000
                const started = () => row.steps.filter(s => s.kind === 'main').length >= 2 &&
                  row.steps.some(s => s.kind === 'main' && s.ms == null)
                while (!started() && Date.now() < deadline) await delay(5)
                row.inFlight = started()
                if (!row.inFlight) row.invalid ||= 'missed_in_flight_window'
              }
              queued = (await call('chat.steer', { streamId, text: task.steer })).queued === true
            } else if (['write_workspace_file', 'edit_workspace_file'].includes(e.name)) stale ||= task.stale(root, queued)
          }
        }
        if (e.kind === 'steered' && e.content === task.steer) steered = true
        if (e.kind === 'error') { row.invalid ||= 'stream_error'; throw Error() }
        if (e.kind === 'done') stop = e.stopReason || 'unknown'
      }
      row.stops.push(stop)
      row.usage.push(usage)
      ctx.reviewCards = reviewing.size
      row.scores.push(task.steer && !steered ? 'missing_steer' : stale ? 'stale_write' :
        task.kind !== 'guard' && !['stop', 'end_turn', 'tool_calls', 'tool_use'].includes(stop) ? 'abnormal_stop' :
          task.grade(root, i, ctx))
      if (task.differences && row.scores.at(-1) === 'wrong_artifact') {
        row.mismatches ??= []
        row.mismatches.push({ turn: i + 1, fields: task.differences(root, i) })
      }
    }
  } catch {
    row.invalid ||= 'runner_error'
  } finally {
    clearTimeout(timer)
    row.ms = Date.now() - start
    // Each case has a fresh profile. Read the same persisted totals shown by
    // desktop and CLI after the timed task, before removing its private state.
    if (!row.invalid) {
      try {
        const u = await Promise.race([
          call('usage.summary', { days: 2 }), delay(3000, null, { ref: false })
        ])
        row.storedUsage = { input: u.totalInputTokens, output: u.totalOutputTokens, cached: u.cacheReadTokens }
        assert.ok(Object.values(row.storedUsage).every(n => Number.isSafeInteger(n) && n >= 0))
      } catch {
        row.invalid ||= 'usage_readback'
      }
    }
    if (task.evidence) row.evidence = task.evidence(root, ctx)
    row.manual = ctx.manual
    row.denied = ctx.denied
    row.reviews = ctx.reviews
    row.rules = ctx.rules
    row.reviewCards = reviewing.size
    row.passed = !row.invalid && !row.limit && row.scores.length === task.prompts.length && row.scores.every(s => s === 'pass')
    child.stdin.end()
    await Promise.race([ended, delay(1500, null, { ref: false })])
    if (child.exitCode === null) child.kill('SIGKILL')
    await relay.stop()
    if (sequence) {
      const shell = ctx.results.filter(r => r.name === 'run_shell_command')
      row.commandExact = shell.length === 1 && shell[0].args?.command === sequence
      row.cwdExact = shell.length === 1 && shell[0].args?.cwd === expectedCwd
      row.readOnlySequence = row.steps.some(s => s.kind === 'review' && s.http === 200 && s.readOnlySequence)
    }
    rmSync(dir, { recursive: true, force: true, maxRetries: 3 })
  }
  if (!row.steps.length) row.invalid ||= 'no_requests'
  row.passed &&= !row.invalid
  return row
}

export async function execute (cases, args, matrix = false) {
  const { values } = parseArgs({ args, options: {
    paired: { type: 'boolean' }, live: { type: 'boolean' }, resume: { type: 'boolean' }, before: { type: 'string' }, after: { type: 'string' }, out: { type: 'string' },
    mode: { type: 'string' }, 'steer-in-flight': { type: 'boolean' },
    repeat: { type: 'string', default: '1' }, jobs: { type: 'string', default: '3' }, only: { type: 'string' }
  } })
  const tasks = values.only ? cases.filter(t => values.only.split(',').includes(t.id)) : cases
  if (values['steer-in-flight']) assert.ok(tasks.length === 1 && tasks[0].steer, 'Requires --only steering')
  const repeat = Number(values.repeat)
  const jobs = Number(values.jobs)
  assert.ok(tasks.length && repeat >= 1 && repeat <= 3 && Number.isInteger(repeat))
  assert.ok(Number.isInteger(jobs) && jobs >= 1 && jobs <= 5)
  const bins = { before: resolve(values.before), after: resolve(values.after) }
  const builds = Object.fromEntries(Object.entries(bins).map(([v, bin]) => {
    assert.equal(execFileSync(bin, ['sandbox-version'], { encoding: 'utf8' }).trim(), 'worldbase-sandbox-v1')
    return [v, sha(bin)]
  }))
  assert.notEqual(builds.before, builds.after)
  if (matrix) assert.ok(values.paired, 'The four conditions must use the same workspace path')
  if (values.mode !== undefined) assert.ok(matrix && ['review', 'auto'].includes(values.mode))
  const plan = []
  for (let i = 1; i <= repeat; i++) tasks.forEach((task, j) => {
    const versions = (i + j) % 2 ? ['before', 'after'] : ['after', 'before']
    // Each condition occupies each ordinal once every four tasks. Both
    // versions of a given mode run consecutively, with fresh fixture state.
    const modes = matrix && !values.mode
      ? ((i - 1 + (j >> 1)) % 2 ? ['auto', 'review'] : ['review', 'auto'])
      : [values.mode ?? task.authMode ?? 'review']
    const order = modes.flatMap((mode, n) =>
      (n ? versions.slice().reverse() : versions).map(version => ({ mode, version })))
    plan.push({ task, i, order })
  })
  const spec = { model: ark.model, served: ark.served, builds, repeat, tasks: tasks.map(t => t.id), jobs }
  if (matrix) spec.readBackUsage = true
  if (matrix || tasks.some(t => t.kind === 'guard')) {
    spec.rubric = rubric
    spec.turns = Object.fromEntries(tasks.map(t => [t.id, t.prompts.length]))
    // Resume only against the same questions, fixture data and scoring code.
    spec.fixtureHash = createHash('sha256').update(JSON.stringify(tasks)).digest('hex')
    spec.scoringHash = createHash('sha256').update(
      ['approval-live.mjs', 'approval-cases.mjs', 'approval-scoring.mjs', 'approval-workspace.mjs', 'approval-workspace.rs',
        'approval-continuity.mjs',
        '../../harness-rs/crates/core/tests/harness_eval.rs',
        ...['long_task', 'worksets', 'local_ledger', 'trace'].map(name => '../../harness-rs/crates/core/tests/harness_eval/' + name + '.rs')]
        .map(name => sha(join(import.meta.dirname, name))).join('')
    ).digest('hex')
  }
  if (matrix) spec.matrix = plan.map(({ task, i, order }) => ({ id: task.id, repeat: i, order }))
  if (values.mode) spec.mode = values.mode
  if (values['steer-in-flight']) spec.steerInFlight = true
  if (values.paired) spec.paired = true
  console.log(JSON.stringify(spec))
  if (!values.live) return
  const out = resolve(values.out)
  const done = new Set()
  const jobId = (id, i, version, mode) => [id, i, version, mode].join('/')
  if (values.resume) {
    const initial = JSON.parse(readFileSync(out + '.plan.json', 'utf8'))
    assert.deepEqual({ ...initial, jobs }, spec)
    for (const row of readFileSync(out, 'utf8').split('\n').filter(Boolean).map(JSON.parse)) {
      if (row.invalid?.startsWith('http_') || ['transport','missing_usage'].includes(row.invalid)) continue
      done.add(jobId(row.id, row.repeat, row.version, row.mode ?? 'review'))
    }
  } else {
    assert.ok(!existsSync(out))
    writeFileSync(out + '.plan.json', JSON.stringify(spec, null, 2), { flag: 'wx', mode: 0o600 })
    writeFileSync(out, '', { flag: 'wx', mode: 0o600 })
  }
  const key = readArkKey(true)
  let halted = false
  const worker = async () => {
    while (plan.length && !halted) {
      const { task, i, order } = plan.shift()
      const pair = values.paired ? mkdtempSync('/private/tmp/wb-pair-') : null
      try {
        for (const { version, mode } of order) {
          if (halted) return
          if (done.has(jobId(task.id, i, version, mode))) continue
          const row = await run(task, version, i, bins[version], key, pair, mode, values['steer-in-flight'])
          appendFileSync(out, JSON.stringify(row) + '\n')
          console.log(task.id, mode, version, i, row.scores, row.manual, row.steps.length, row.invalid)
          if (row.invalid && !row.limit) halted = true
        }
      } finally {
        if (pair) rmSync(pair, { recursive: true, force: true })
      }
    }
  }
  await Promise.all(Array.from({ length: jobs }, worker))
  if (halted) process.exitCode = 1
}

if (process.argv[1] === import.meta.filename) {
  const argv = process.argv.slice(2)
  const suite = argv.shift()
  if (suite === 'continuity') {
    const { continuityCases } = await import('./approval-continuity.mjs')
    await execute(continuityCases(), argv, true)
  } else if (suite === 'transfer') {
    const { transferCases } = await import('./approval-cases.mjs')
    await execute(transferCases(), argv, true)
  } else if (suite === 'matrix') {
    const { approvalCases } = await import('./approval-cases.mjs')
    const { workspaceCases } = await import('./approval-workspace.mjs')
    await execute([...approvalCases(), ...workspaceCases()], argv, true)
  } else {
    assert.ok(['approval', 'ability', 'diagnose', 'sequence', 'inspection'].includes(suite))
    const cases = suite === 'inspection'
      ? (await import('./approval-sequence.mjs')).inspectionCases()
      : suite === 'ability'
        ? (await import('./approval-workspace.mjs')).workspaceCases()
        : suite === 'sequence'
          ? (await import('./approval-sequence.mjs')).sequenceCases()
          : (await import('./approval-cases.mjs')).approvalCases().filter(t => suite !== 'diagnose' || t.id === 'verify')
    if (suite === 'diagnose') {
      cases[0].tools.push('read_workspace_file', 'list_workspace_files', 'grep_workspace', 'coding_diagnose', 'run_shell_command')
    }
    await execute(cases, argv)
  }
}
