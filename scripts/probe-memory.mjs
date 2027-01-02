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
  cwd: root, timeout: 180000, env: { PATH: process.env.PATH, HOME: root, TMPDIR: root },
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
  checks.clientToolNamesCannotAttestSuccess = steps === 0
  const project = [{ scopeType: 'project', scopeId: 'isolated' }]
  const routine = (sequence, text) => call('memory.ingest', {
    scopes: project, userMessages: [text], targetProjectId: 'isolated',
    sourceSessionId: 'run-' + sequence
  })
  // Alternate revisions and repeated sightings across independent runs.
  // Replaying a recent stale delivery may neither replace nor corroborate.
  const before = '本项目的发布流程是先测试，再打包。'
  const after = '把本项目的发布流程改成先测试，再人工验收。'
  const { entries: [initial] } = await routine(0, before)
  for (let i = 1; i < 600; i++) await routine(i, i % 8 < 4 ? before : after)
  await routine(595, before)
  await routine(599, after)
  const rows = await list(project)
  checks.boundedUpdates = rows.length === 1 && rows[0].id === initial.id &&
    rows[0].revision === 150 && rows[0].evidenceCount === 4
  checks.currentMeaning = rows[0].sourceText === after && !JSON.stringify(rows).includes('打包')
  checks.projectIsolation = !(await list([{ scopeType: 'project', scopeId: 'other' }])).length
  await routine(600, '忘记本项目的发布流程。')
  await routine(599, after)
  checks.replayAfterForgetting = !(await list(project)).length
  const { entries: [launch] } = await routine(601, '本项目发布流程是先测试，再构建，最后验收。')
  const amendment = '本项目发布流程在构建后加一步冒烟检查。'
  await routine(602, amendment)
  await routine(602, amendment)
  const revised = await list(project)
  checks.replayIncrementalEdit = revised.length === 1 && revised[0].id === launch.id &&
    revised[0].revision === 2 && revised[0].sourceText === amendment &&
    revised[0].summary.includes('测试 → 构建 → 冒烟检查 → 验收')
  await routine(603, '本项目发布流程在不存在的步骤前插入备份。')
  const unchanged = await list(project)
  checks.unmatchedEditPreservesSequence = unchanged.length === 1 &&
    unchanged[0].revision === 2 && unchanged[0].summary === revised[0].summary
  await routine(604, '把本项目发布流程里的冒烟检查换成集成测试。')
  const [replacement] = await list(project)
  checks.incrementalReplacement = replacement.id === launch.id && replacement.revision === 3 &&
    replacement.summary.includes('测试 → 构建 → 集成测试 → 验收') && !replacement.summary.includes('冒烟')
  const profile = () => call('memory.list', { scopes: user('profile'), withInsights: true })
  await ingest('profile', '我喜欢吃苹果、香蕉、草莓。')
  const snapshot = await profile()
  checks.grouped = snapshot.entries.length === 3 && snapshot.insights.length === 1 &&
    snapshot.insights[0].entryIds.length === 3 && snapshot.insightsPartial === false
  await ingest('profile', '我不喜欢吃香蕉。')
  const updated = await profile()
  checks.correctedInsight = updated.entries.length === 3 && updated.insights.length === 2 &&
    updated.insights.some(i => i.entryIds.length === 1 && i.summary.includes('不喜欢吃香蕉')) &&
    updated.insights.some(i => i.entryIds.length === 2 && !i.summary.includes('香蕉'))
  const { id: conversationId } = await call('conversation.create', { memoryMode: 'readOnly' })
  const contribution = () => call('memory.ingest', {
    scopes: user('local-user'), userMessages: ['我的默认编辑器是 Zed。'], sourceConversationId: conversationId
  })
  const mode = mode => call('memory.conversation', { conversationId, mode })
  const review = () => call('memory.conversation', { conversationId, withReview: true })
  checks.readOnly = !(await contribution()).entries.length
  await mode('off')
  const disabled = await review()
  checks.off = !disabled.review.useMemory && !disabled.review.updateMemory &&
    !(await contribution()).entries.length
  await mode('normal')
  await call('memory.preferences', { updateMemory: false })
  checks.pauseLearning = !(await contribution()).entries.length && !(await list(user('local-user'))).length
  await call('memory.preferences', { updateMemory: true })
  await contribution()
  const latest = (await review()).review.recent
  checks.review = latest.length === 1 && latest[0].summary.includes('Zed') && !latest[0].sourceText
  const failed = Object.keys(checks).filter(k => !checks[k])
  console.log(JSON.stringify({ checks: Object.keys(checks).length, failed, stepsAfter200: steps, workflowRowsAfter600: rows.length, revision: rows[0].revision }))
  if (failed.length && process.argv.includes('--check')) process.exitCode = 1
} finally {
  child.stdin.end()
  if (child.exitCode === null) child.kill()
  await exited
  await rm(root, { recursive: true, force: true })
}
