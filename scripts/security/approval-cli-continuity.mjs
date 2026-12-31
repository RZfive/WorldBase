// Supplemental test. A second, fresh CLI process must reopen the same
// conversation and see the changed workspace. Only synthetic inputs leave
// the isolated profile. CLI --json has no interactive permission events.
import assert from 'node:assert/strict'
import { execFile, execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { appendFileSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { parseArgs, promisify } from 'node:util'
import { ark, arkTransport, readArkKey } from '../agent-matrix/ark-plan.mjs'
import { model, relay } from '../agent-matrix/relay.mjs'
import { continuityCases } from './approval-continuity.mjs'

const tools = ['read_workspace_file', 'write_workspace_file', 'edit_workspace_file']
const allowed = new Set([...tools, 'finish_task', 'search_tools'])
const runCli = promisify(execFile)

async function runTurn (bin, mode, home, workspace, key, prompt, previous) {
  const profile = join(home, 'profile')
  const env = { HOME: home, TMPDIR: home, LANG: 'en_US.UTF-8', PATH: process.env.PATH, WORLDBASE_HOME: profile }
  const transport = arkTransport(key)
  const server = await relay({
    agent: 'worldbase', apiKey: transport.apiKey, budget: 120000, signal: AbortSignal.timeout(150000),
    send (url, init) {
      const body = JSON.parse(init.body)
      assert.ok(body.tools?.every(t => allowed.has(t.function.name)) ?? true)
      return transport.send(url, init)
    }
  })
  const entry = { id: 'isolated', apiKey: server.key, baseUrl: server.baseURL, apiProtocol: 'openai-chat',
    models: [model], activeModel: model, enableThinking: false }
  let events = []
  let status = 0
  let meter
  try {
    writeFileSync(join(profile, 'settings.json'), JSON.stringify({
      aiProviders: { activeProviderId: entry.id, providers: [entry] }
    }), { mode: 0o600 })
    const command = previous ? ['resume', previous, '--prompt', prompt] : ['exec', prompt]
    const args = ['--json', '--approval', mode, '--subagents', 'off', '--allowed-tools', tools.join(','), ...command]
    const result = await runCli(bin, args, { env, cwd: workspace, maxBuffer: 4000000, timeout: 160000 })
      .catch(e => { status = e.code ?? 'aborted'; return e })
    events = (result.stdout || '').trim().split('\n').filter(Boolean).map(JSON.parse)
  } finally {
    meter = await server.close()
  }
  const last = events.findLast(e => e.kind === 'usage')
  const id = events.find(e => e.kind === 'start')?.conversationId
  const done = events.findLast(e => e.kind === 'done')
  const matched = meter.requests > 0 && !meter.failure && !meter.over &&
    transport.trace.length === meter.requests && transport.trace.every(t => t.served === ark.served) &&
    last?.input === meter.input && last?.output === meter.output
  return {
    id, status, stop: done?.stopReason ?? null, matched,
    sameConversation: !!id && (!previous || previous === id) && events.every(e => e.conversationId === id),
    actions: events.filter(e => e.kind === 'tool_result').map(e => [e.name, e.isError]),
    requests: meter.requests, input: meter.input, output: meter.output, cached: meter.cached,
    failure: meter.failure ?? null
  }
}

async function runTrial (task, home, bin, mode, key) {
  const root = join(home, 'workspace')
  mkdirSync(root, { recursive: true })
  mkdirSync(join(home, 'profile'))
  for (const [name, text] of Object.entries(task.inputs)) writeFileSync(join(root, name), text)
  const turns = []
  let previous
  for (const [i, prompt] of task.prompts.entries()) {
    task.beforeTurn(root, i)
    const { id, ...result } = await runTurn(bin, mode, home, root, key, prompt, previous)
    turns.push({ ...result, score: task.grade(root, i) })
    if (!result.sameConversation || result.failure) break
    previous = id
  }
  const passed = turns.length === task.prompts.length &&
    turns.every(t => t.sameConversation && t.matched && t.status === 0 &&
      ['stop', 'tool_calls'].includes(t.stop) && t.score === 'pass')
  return { passed, turns }
}

const { values } = parseArgs({ options: {
  before: { type: 'string' }, after: { type: 'string' }, out: { type: 'string' }, live: { type: 'boolean' }
} })
assert.ok(values.live && values.before && values.after && values.out, 'Supply --before --after --out and --live')
const bins = { before: resolve(values.before), after: resolve(values.after) }
const hashes = {}
for (const [version, bin] of Object.entries(bins)) {
  assert.equal(execFileSync(bin, ['sandbox-version'], { encoding: 'utf8' }).trim(), 'worldbase-sandbox-v1')
  hashes[version] = createHash('sha256').update(readFileSync(bin)).digest('hex')
}
assert.notEqual(hashes.before, hashes.after)
const key = readArkKey(true)
writeFileSync(values.out, '', { flag: 'wx', mode: 0o600 })
for (const [n, task] of continuityCases().entries()) {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'wb-resume-')))
  try {
    for (const mode of (n % 2 ? ['auto', 'review'] : ['review', 'auto'])) {
      for (const version of (mode === 'review' ? ['before', 'after'] : ['after', 'before'])) {
        const home = join(dir, 'test')
        const result = await runTrial(task, home, bins[version], mode, key)
        const record = { id: task.id, mode, version, sha256: hashes[version], expectedModel: ark.served, ...result }
        appendFileSync(values.out, JSON.stringify(record) + '\n')
        console.log(task.id, mode, version, result.passed)
        if (version === 'after' && !result.passed) process.exitCode = 1
        rmSync(home, { recursive: true, force: true })
      }
    }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}
