// Opt-in live probe for the same JSON-RPC tool calls that desktop chat uses.
// Run cargo build --locked --manifest-path harness-rs/Cargo.toml -p worldbase-app-server first.
// node scripts/probe-web-search.mjs [path-to-app-server] [--check]
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { access, constants, mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { createInterface } from 'node:readline'
import { fileURLToPath } from 'node:url'

const executable = process.platform === 'win32' ? 'worldbase-app-server.exe' : 'worldbase-app-server'
const supplied = process.argv.slice(2).find(a => !a.startsWith('--'))
const binary = supplied ? resolve(supplied) : fileURLToPath(new URL('../harness-rs/target/debug/' + executable, import.meta.url))
await access(binary, constants.X_OK)
const root = await mkdtemp(join(tmpdir(), 'worldbase-web-search-'))
const child = spawn(binary, ['--workspace', root, '--data-dir', join(root, 'data')], {
  cwd: root, timeout: 120000, stdio: ['pipe', 'pipe', 'inherit']
})
const exited = once(child, 'close')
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

const samples = [
  [{ query: '上海博物馆开放时间' }, /shanghaimuseum\.net|上海博物馆/],
  [{ query: '故宫博物院门票预约' }, /dpm\.org\.cn|故宫博物院/],
  [{ query: 'Rust async book' }, /async-book|asynchronous programming in rust/i],
  [{ query: 'how to make sourdough bread' }, /sourdough/i],
  [{ query: 'Python pathlib 官方文档', allowed_domains: ['python.org'] }, /pathlib/i],
  [{ query: 'tokio select macro site:docs.rs' }, /docs\.rs.*select/i],
  [{ query: 'Vue 组合式 API', allowed_domains: ['vuejs.org'], auto_fetch_top_n: 1, fetch_max_chars: 1200 }, /composition-api|组合式\s*API/i]
]

const failures = []
const timings = []
const check = (condition, name) => { if (!condition) failures.push(name) }
const tool = (name, args) => call('tool.call', { name, args })
const inDomain = (url, domain) => {
  const host = new URL(url).hostname
  return host === domain || host.endsWith('.' + domain)
}

try {
  await call('initialize', { capabilities: { platform: 'desktop', features: ['interactive'] } })
  for (const [args, topic] of samples) {
    const { query } = args
    const started = performance.now()
    const response = await tool('web_search', args)
    const ms = Math.round(performance.now() - started)
    timings.push(ms)
    const { results, source_errors: errors = [], fetched_results: pages = [] } = response
    const onTopic = results.slice(0, 3).some(r => topic.test(r.url + ' ' + r.title))
    check(onTopic, query + ' top 3')
    check(results.length <= 6 && results.every((r, i) => r.rank === i + 1 && /^https?:\/\//.test(r.url)), query + ' contract')
    check(results.length === new Set(results.map(r => r.url)).size, query + ' duplicates')
    const domain = args.allowed_domains?.[0] || query.split('site:')[1]
    if (domain) check(results.every(r => inDomain(r.url, domain)), query + ' domain filter')
    if (args.auto_fetch_top_n) {
      check(pages.length === 1 && pages[0].ok && pages[0].access === 'ok' &&
        pages[0].content && inDomain(pages[0].final_url, domain), query + ' auto-fetch')
    }
    console.log(JSON.stringify({
      query, ms, onTopic, hits: results.length, domains: results.slice(0, 3).map(r => r.source),
      errors: errors.map(e => [e.source, e.reason]), pages: pages.map(p => p.access)
    }))
  }
  // Report repeat latency without imposing an Internet speed threshold. The
  // cached source responses must still go through the normal result filters.
  const [repeatArgs, repeatTopic] = samples[0]
  const repeatStarted = performance.now()
  const repeated = await tool('web_search', repeatArgs)
  const repeatMs = Math.round(performance.now() - repeatStarted)
  check(repeated.results.slice(0, 3).some(r => repeatTopic.test(r.url + ' ' + r.title)), 'repeat search')
  const denied = await tool('fetch_webpage', {
    urls: ['http://127.0.0.1/', 'http://192.168.1.1/', 'https://[::1]/', 'https://198.18.0.1/']
  })
  check(denied.results.length === 4 && denied.results.every(r => !r.ok && !r.fallback &&
    r.access_detail?.reason === 'policy_blocked'), 'private address policy')
  timings.sort((a, b) => a - b)
  console.log(JSON.stringify({
    searches: samples.length, medianMs: timings[Math.floor(timings.length / 2)], maxMs: timings.at(-1), repeatMs, failures
  }))
  if (failures.length && process.argv.includes('--check')) process.exitCode = 1
} finally {
  child.stdin.end()
  if (child.exitCode === null) child.kill()
  try {
    await exited
  } finally {
    await rm(root, { recursive: true, force: true })
  }
}
