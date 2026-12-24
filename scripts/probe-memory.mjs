// Exercise the real app-server and SQLite store with synthetic, isolated turns.
// No existing settings, transcript, embedding server or chat model are needed.
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { createInterface } from 'node:readline'

const root = await mkdtemp(join(tmpdir(), 'worldbase-memory-'))
const binary = resolve(process.argv.slice(2).find(a => !a.startsWith('--')) || 'harness-rs/target/debug/worldbase-app-server')
const child = spawn(binary, ['--workspace', root, '--data-dir', join(root, 'data')], {
  cwd: root, timeout: 90000, env: { PATH: process.env.PATH, HOME: root, TMPDIR: root },
  stdio: ['pipe', 'pipe', 'inherit']
})
const exited = once(child, 'exit')
const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]()
let sequence = 0
async function call (method, params) {
  const id = ++sequence
  child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n')
  for (;;) {
    const { value, done } = await lines.next()
    if (done) throw new Error('app-server closed before ' + method)
    const frame = JSON.parse(value)
    if (frame.id !== id) continue
    if (frame.error) throw new Error(frame.error.message)
    return frame.result
  }
}

const user = scopeId => [{ scopeId, scopeType: 'user' }]
const ingest = async (scopeId, ...userMessages) => (await call('memory.ingest', {
  scopes: user(scopeId), userMessages, sourceConversationId: 'fixture-' + sequence
})).entries
const list = async scopes => (await call('memory.list', { scopes, limit: 5000 })).entries
const checks = {}
try {
  await call('initialize', { capabilities: { platform: 'desktop', features: ['interactive'] } })
  for (const [name, text, fact] of [
    ['technical', 'I prefer Node.js.', 'Node.js'],
    ['taste', '我喜欢吃苹果。', '苹果'], ['english', 'I prefer tea.', 'tea'],
    ['address', '以后叫我小林。', '小林'], ['style', '以后回复简洁一点。', '简洁'],
    ['language', '以后用英文回复。', '英文'], ['negative', '我不喜欢吃香蕉。', '不喜欢吃香蕉']
  ]) {
    const rows = await ingest(name, text)
    checks[name] = rows.length === 1 && rows[0].summary.includes(fact) && rows[0].sourceText === text
  }
  for (const [name, text] of [
    ['question', '以后用中文回复吗？'], ['hypothetical', '如果以后用中文呢？'],
    ['example', '例如：以后用中文。'], ['temporary', '这次先出方案。'],
    ['reported', '同事说：“以后用中文。”'], ['secret', '我喜欢密码是sk-fakeprivate123。']
  ]) checks[name] = (await ingest(name, text)).length === 0
  await ingest('opt-out', '我喜欢绿茶。', '请不要把这个保存到记忆里。')
  checks.optOut = (await list(user('opt-out'))).length === 0
  await ingest('revoke', '以后叫我小林。')
  const address = await list(user('revoke'))
  await ingest('revoke', '以后不要叫我小林了。')
  checks.revoke = address.length === 1 && (await list(user('revoke'))).length === 0
  await ingest('newDefault', '以后用中文回复。', '以后用英文回复。')
  const language = await list(user('newDefault'))
  checks.lastExplicitDefault = language.length === 1 && language[0].summary.includes('英文')
  await ingest('correction', '我喜欢吃苹果。')
  await ingest('correction', '我不喜欢吃苹果。')
  const corrected = await list(user('correction'))
  checks.correction = corrected.length === 1 && corrected[0].summary.includes('不喜欢')
  await ingest('multiple', '我喜欢吃苹果。', '我喜欢吃梨。')
  checks.multiple = (await list(user('multiple'))).length === 2
  const [first] = await ingest('repeat', '我喜欢吃苹果。')
  await call('memory.pin', { id: first.id, pinned: true })
  await ingest('repeat', '我喜欢吃苹果。')
  const repeated = await list(user('repeat'))
  checks.keepPin = repeated.length === 1 && repeated[0].pinned
  checks.evidence = repeated[0].evidenceCount === 2
  checks.isolated = (await list(user('unknown'))).length === 0
  await call('memory.delete', { id: first.id })
  checks.forgotten = (await list(user('repeat'))).length === 0
  const scopes = [{ scopeType: 'agent', scopeId: 'fixture-agent' }]
  for (let i = 0; i < 200; i++) {
    await call('memory.ingest', { scopes, userMessages: ['继续'], toolNames: ['read_file', 'task_' + i] })
  }
  const steps = (await list(scopes)).length
  checks.stepBudget = steps > 0 && steps <= 48
  const failed = Object.keys(checks).filter(k => !checks[k])
  console.log(JSON.stringify({ checks: Object.keys(checks).length, failed, stepsAfter200: steps }))
  if (failed.length && process.argv.includes('--check')) process.exitCode = 1
} finally {
  child.stdin.end()
  if (child.exitCode === null) child.kill()
  await exited
  await rm(root, { recursive: true, force: true })
}
