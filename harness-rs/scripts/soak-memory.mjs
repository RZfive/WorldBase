// Run after `cargo build -p worldbase-app-server` on macOS or Linux.
// node scripts/soak-memory.mjs [rounds]  (from harness-rs)
// Uses synthetic messages only. Sample the child after each identical batch.
import assert from 'node:assert/strict'
import { execFileSync, spawn } from 'node:child_process'
import { once } from 'node:events'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createInterface } from 'node:readline'
import { setTimeout as sleep } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'

const rounds = Number(process.argv[2] ?? 20)
assert.ok(Number.isSafeInteger(rounds) && rounds > 0)
const binary = fileURLToPath(new URL('../target/debug/worldbase-app-server', import.meta.url))
const directory = await mkdtemp(join(tmpdir(), 'worldbase-soak-'))
const child = spawn(binary, ['--workspace', directory, '--data-dir', directory], {
  cwd: directory, stdio: ['pipe', 'pipe', 'inherit']
})
const closed = once(child, 'close')
const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]()
let id = 0
async function rpc (method, params) {
  const request = { jsonrpc: '2.0', id: ++id, method, params }
  if (!child.stdin.write(JSON.stringify(request) + '\n')) await once(child.stdin, 'drain')
  for (;;) {
    const { value, done } = await lines.next()
    assert.ok(!done, 'unexpected EOF from harness')
    const message = JSON.parse(value)
    if (message.id == null) continue
    assert.equal(message.id, id)
    assert.ifError(message.error)
    return message.result
  }
}

const messages = Array.from({ length: 500 }, (_, i) => ({
  role: i % 2 ? 'assistant' : 'user', content: 'sample ' + i + ' ' + 'hello '.repeat(12)
}))
messages[0].parts = [{ type: 'image_url', image_url: { url: 'data:image/png;base64,' + 'A'.repeat(1024 * 1024) } }]
const session = { id: 'soak', authoritative: true, messages }
const samples = []
let lastResponse = performance.now()
const watchdog = setInterval(() => {
  if (performance.now() - lastResponse > 60_000) child.kill()
}, 5000)
try {
  await rpc('initialize', { protocolVersion: '1.0', capabilities: { platform: 'desktop', features: [], excludes: [] } })
  for (let round = 0; round <= rounds; round++) {
    const start = performance.now()
    for (let n = 0; n < 5; n++) {
      const response = await rpc('conversation.sync', session)
      assert.equal(response.messageCount, messages.length)
      assert.equal(response.synced, true)
    }
    for (let n = 0; n < 1000; n++) await rpc('ping', {})
    lastResponse = performance.now()
    await sleep(100)
    const rssKiB = Number(execFileSync('ps', ['-o', 'rss=', '-p', String(child.pid)], { encoding: 'utf8' }))
    assert.ok(rssKiB > 0)
    const sample = { round, rssKiB, batchMs: Math.round(lastResponse - start) }
    if (round) samples.push(sample)
    if (round % Math.ceil(rounds / 20) === 0 || round === rounds) console.log(JSON.stringify(sample))
  }
  const window = Math.max(1, Math.floor(rounds / 5))
  const median = (entries, key) => entries.map(item => item[key]).sort((a, b) => a - b)[Math.floor(entries.length / 2)]
  const summarize = entries => ({ rssKiB: median(entries, 'rssKiB'), batchMs: median(entries, 'batchMs') })
  console.log(JSON.stringify({
    batches: rounds, syncs: rounds * 5, pings: rounds * 1000, medianWindow: window,
    first: summarize(samples.slice(0, window)), last: summarize(samples.slice(-window))
  }))
} finally {
  clearInterval(watchdog)
  child.stdin.end()
  const timeout = setTimeout(() => child.kill(), 5000)
  try {
    const [code] = await closed
    assert.equal(code, 0)
  } finally {
    clearTimeout(timeout)
    await rm(directory, { recursive: true, force: true })
  }
}
