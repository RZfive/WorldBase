// Explicit opt-in only. Each selected installed CLI may use its configured
// provider and account quota. Never run as part of the offline test suite.
import assert from 'node:assert/strict'
import { randomInt } from 'node:crypto'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import './register-ts-hooks.mjs'
const { LocalAgentRegistry } = await import('../src/main/local-agents/registry.ts')
const { TeamLocalHost } = await import('../src/main/teams/local.ts')
const { TeamJournal } = await import('../src/main/teams/journal.ts')
const { TeamFiles } = await import('../src/main/teams/files.ts')
const { info, makeTask, options, payload, reviewed, root } = await import('./team-fixture.mjs')

const [flag, ...args] = process.argv.slice(2)
const staged = args[0] === '--parts'
const selected = staged ? args.slice(1) : args
const supported = ['codex', 'claude', 'opencode']
const kinds = selected.length ? selected : supported
assert.ok(flag === '--live' && kinds.every(k => supported.includes(k)) && new Set(kinds).size === kinds.length,
  'Run explicitly with --live [--parts] [codex|claude|opencode]. This uses real model quota.')
const dir = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'wb-live-team-')))
const workspace = path.join(dir, 'example')
const journal = new TeamJournal(dir)
const registry = new LocalAgentRegistry(dir)
const session = journal.start({ ...info, workspace })
const turn = { ...options, proposals: false, executors: kinds.map(kind => ({ kind })) }
let consent = 0
const host = new TeamLocalHost(session, turn, registry, new TeamFiles(dir, journal),
  async () => ++consent === 1, key => key, undefined, { authMode: 'strict' })
let seq = 0
const emit = task => session.observe({ kind: 'subagent_update', streamId: root, callId: 'sample', seq: ++seq, task })
try {
  await fs.mkdir(workspace)
  const results = await Promise.all(kinds.map(async (kind, i) => {
    const a = randomInt(100, 500)
    const b = randomInt(100, 500)
    const ref = randomInt(100000, 1000000)
    // Nine separated excerpts of one file require two calls. The unselected
    // lines carry a conflicting value that must not enter either request.
    const first = `-old=0\n+reference=${ref}\n+apples=${a}\n`
    const last = `+pears=${b}\n`
    const pieces = staged ? [first, ...Array(7).fill('+empty basket\n'), last] : [first + last]
    const file = `example-${i}.diff`
    await fs.writeFile(path.join(workspace, file), pieces.join('+pears=99999\n'))
    const names = staged ? pieces.map((_, n) => n === 0 ? file + '#L1-L3' :
      file + '#L' + (3 + 2 * n) + '-L' + (3 + 2 * n)) : [file]
    const task = { ...makeTask(i + 1, root, kind, names),
      prompt: 'Read the attached example. Return a one-line report WB-<reference>-<total fruit count>. Replace both placeholders with digits and add apples and pears. Do not include a preamble.' }
    const signal = AbortSignal.timeout(120000)
    emit({ ...task, phase: 'awaitingApproval' })
    const prepared = await host.handle('subagent.prepare', task.taskId, payload(task), signal)
    assert.equal(prepared.approved, true)
    assert.ok(!prepared.partial)
    if (staged) assert.equal(prepared.parts, 2)
    emit({ ...task, status: 'running' })
    const result = await host.handle('subagent.run', task.taskId, {}, signal)
    const expected = `WB-${ref}-${a + b}`
    const passed = result.exitCode === 0 && result.text?.includes(expected)
    const end = { ...task, status: passed ? 'completed' : 'failed' }
    emit(end)
    emit(reviewed(end, passed ? 'accept' : 'unverified'))
    console.log(kind, passed ? `verified reference ${ref}, ${a} + ${b} = ${a + b}` : result.error || 'unexpected answer', result.exitCode)
    return !!passed
  }))
  session.finish(results.every(Boolean) ? 'completed' : 'partial')
  assert.equal(consent, 1)
  assert.ok(results.every(Boolean), 'One or more live checks failed')
} finally {
  if (!session.closed) session.finish('stopped')
  journal.close()
  await fs.rm(dir, { recursive: true, force: true })
}
