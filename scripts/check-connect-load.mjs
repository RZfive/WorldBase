// Opt-in local regression. Run with node scripts/check-connect-load.mjs.
// Pass --soak to cover the 15-minute reconciliation cycle as well.
// Uses a loopback-only Miniflare instance with ephemeral D1. No identity,
// message, session value, or credential is printed.
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { createInterface } from 'node:readline'
import { fileURLToPath } from 'node:url'

const here = name => fileURLToPath(new URL(name, import.meta.url))
const fixture = spawn(process.execPath, [here('../../worldbase-admin/scripts/connect-fixture.mjs'), '0'], {
  env: { ...process.env, WB_TRACE: '1', WB_FIXTURE_PRODUCTION_LIMITS: '1' },
  stdio: ['ignore', 'pipe', 'inherit']
})
const closed = once(fixture, 'exit')
const lines = createInterface({ input: fixture.stdout })
const counts = Object.create(null)
const soak = process.argv.includes('--soak')
const seconds = soak ? 1000 : 100
const phases = {}
let first = 0
let last = 0
let test
function stop () {
  test?.kill()
  fixture.kill()
}
process.on('SIGINT', stop)
process.on('SIGTERM', stop)

try {
  const ready = new Promise((resolve, reject) => {
    fixture.once('error', reject)
    fixture.once('exit', () => reject(new Error('Connect fixture failed to start')))
    lines.on('line', line => {
      const address = /^WorldBase Connect local (http:\/\/127\.0\.0\.1:\d+)$/.exec(line)
      if (address) return resolve(address[1])
      const entry = /^(open|close|auth|data|credit|frame|http|sql) (\d+)(?: (\d+))?$/.exec(line)
      if (!entry) return
      const [, kind, timestamp, bytes] = entry
      const t = Number(timestamp)
      if (!first) first = t
      const elapsed = (t - first) / 1000
      const window = elapsed < 30 ? 'start' : elapsed < 870 ? 'idle' : elapsed < 950 ? 'recovery' : 'end'
      const phase = phases[window] ??= { http: 0, sqlPrepared: 0, frames: 0, bytes: 0, opens: 0 }
      if (kind === 'http') return phase.http++
      if (kind === 'sql') return phase.sqlPrepared++
      counts[kind] = (counts[kind] || 0) + 1
      phase.bytes += Number(bytes)
      phase.frames++
      if (kind === 'open') phase.opens++
      last = Math.max(last, t)
    })
  })
  const timeout = setTimeout(() => fixture.kill(), 30000)
  timeout.unref()
  const url = await ready
  clearTimeout(timeout)
  assert.ok(new URL(url).port > 0)
  test = spawn('cargo', ['test', '--locked', '-p', 'worldbase-online-groups', '--lib',
    'connect::tests::ten_devices_two_groups', '--', '--exact', '--ignored'], {
    cwd: here('../harness-rs/'),
    env: { ...process.env, WORLDBASE_CONNECT_TEST_URL: url, WORLDBASE_CONNECT_IDLE_SECONDS: String(seconds) },
    stdio: 'inherit'
  })
  const [status] = await once(test, 'exit')
  assert.equal(status, 0, 'Device test failed')
  const frames = Object.values(counts).reduce((sum, value) => sum + value, 0)
  const quietSeconds = Math.floor((Date.now() - last) / 1000)
  console.log(JSON.stringify({ devices: 10, groups: 2, frames, counts, quietSeconds, seconds, phases }))
  // Allow for varying TLS record splits, slower machines and reconnects.
  // The old recursive pull would open hundreds of streams in seconds.
  assert.ok(phases.start?.http > 0 && phases.start.sqlPrepared > 0 && phases.start.bytes > 0, 'Missing fixture counters')
  if (soak) {
    assert.ok(phases.recovery?.opens >= 1, 'Expected rotating group reconciliation')
    assert.ok((phases.idle?.frames ?? 0) < 100, 'Possible return of continuous polling')
  }
  assert.ok(counts.auth >= 10 && counts.open >= 10 && counts.data > 0, 'Incomplete trace')
  assert.ok(counts.open < 160 && frames < 3500, 'Excessive relay fan-out')
  assert.ok(quietSeconds >= 60, 'Unexpected idle application frames')
} finally {
  lines.close()
  fixture.kill()
  await closed
}
