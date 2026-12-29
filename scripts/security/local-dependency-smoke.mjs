// Real app-server and OS sandbox, a scripted local model. Offline by default.
// Only --registry requests the pinned public itoa crate from crates.io.
// Test both indirect package access and the live permission boundary.
import assert from 'node:assert/strict'
import { execFileSync, spawn } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { homedir, tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { createInterface } from 'node:readline'

const exe = resolve(process.argv[2] || 'harness-rs/target/debug/worldbase-app-server')
const dir = realpathSync(mkdtempSync(join(tmpdir(), 'wb-deps-')))
const root = join(dir, 'work')
const custom = join(dir, 'custom SDK')
const cache = join(dir, 'unknown packages')
const home = join(dir, 'home')
const extraStore = join(home, '.unlisted', 'packages')
const secret = randomUUID()
const model = 'fixture-model'
const registryTest = process.argv.includes('--registry')
const rust = registryTest || process.argv.includes('--rust')
const go = process.argv.includes('--go')
const electron = process.argv.includes('--electron')

// Construct a real Go file proxy in a private module cache. The archive,
// go.sum and the consumer are all local and do not use the developer's Go
// packages, network, go env settings or previously extracted source trees.
function goFixture () {
  const module = 'example.org/wb/fixture'
  const version = 'v1.0.0'
  const prefix = module + '@' + version
  const mod = 'module ' + module + '\n\ngo 1.20\n'
  const src = 'package fixture\nfunc Answer() int { return 42 }\n'
  const source = join(dir, 'go-source')
  const cache = join(home, 'go/pkg/mod/cache/download', module, '@v')
  const consumer = join(root, 'go-project')
  mkdirSync(join(source, prefix), { recursive: true })
  mkdirSync(cache, { recursive: true })
  mkdirSync(consumer)
  writeFileSync(join(source, prefix, 'go.mod'), mod)
  writeFileSync(join(source, prefix, 'fixture.go'), src)
  writeFileSync(join(cache, version + '.info'), JSON.stringify({ Version: version, Time: '2026-01-01T00:00:00Z' }))
  writeFileSync(join(cache, version + '.mod'), mod)
  execFileSync('zip', ['-Xq', join(cache, version + '.zip'), prefix + '/fixture.go', prefix + '/go.mod'], { cwd: source })
  const hash = files => {
    const manifest = files.map(([path, data]) => createHash('sha256').update(data).digest('hex') + '  ' + path + '\n')
    return 'h1:' + createHash('sha256').update(manifest.join('')).digest('base64')
  }
  writeFileSync(join(consumer, 'go.mod'), 'module example.org/wb/app\n\ngo 1.20\n\nrequire ' + module + ' ' + version + '\n')
  writeFileSync(join(consumer, 'go.sum'), module + ' ' + version + ' ' +
    hash([[prefix + '/fixture.go', src], [prefix + '/go.mod', mod]]) + '\n' +
    module + ' ' + version + '/go.mod ' + hash([['go.mod', mod]]) + '\n')
  writeFileSync(join(consumer, 'main_test.go'), 'package app\nimport ("testing"; "' + module + '")\n' +
    'func TestLocal(t *testing.T) { if fixture.Answer() != 42 { t.Fail() } }\n')
  writeFileSync(join(consumer, 'verify.sh'), 'set -eu\ngit ls-files --error-unmatch ../fixture.test.cjs\n' +
    'go list -mod=readonly -deps -test ./... | grep -Fx ' + module + '\n')
}
// Use the locked public dependency already fetched for the app-server build.
// Present only index + archive, with neither extracted sources nor a target.
function rustFixture () {
  const lock = readFileSync(resolve('harness-rs/Cargo.lock'), 'utf8')
  const pkg = lock.split('[[package]]').find(p => p.includes('name = "itoa"')).trim()
  const version = pkg.match(/version = "([^"]+)"/)[1]
  const registry = join(process.env.CARGO_HOME || join(homedir(), '.cargo'), 'registry')
  const entry = readdirSync(join(registry, 'index')).find(k => k.startsWith('index.crates.io-') &&
    existsSync(join(registry, 'cache', k, 'itoa-' + version + '.crate')))
  assert.ok(entry, 'build the app-server with the standard crates.io sparse cache first')
  const store = join(home, '.cargo', 'registry')
  for (const rel of [join('index', entry, 'config.json'), join('index', entry, '.cache/it/oa/itoa'),
    join('cache', entry, 'itoa-' + version + '.crate')]) {
    mkdirSync(join(store, rel, '..'), { recursive: true })
    copyFileSync(join(registry, rel), join(store, rel))
  }
  writeFileSync(join(home, '.cargo/config.toml'), '[invalid\n')
  writeFileSync(join(home, '.cargo/credentials.toml'), 'private')
  writeFileSync(join(root, 'Cargo.toml'), '[workspace]\nmembers = ["app", "helper"]\nresolver = "2"\n')
  for (const name of ['helper', 'app']) {
    mkdirSync(join(root, name, 'src'), { recursive: true })
    const dep = name === 'helper' ? 'itoa = "=' + version + '"' : 'helper = { path = "../helper" }'
    writeFileSync(join(root, name, 'Cargo.toml'), '[package]\nname = "' + name +
      '"\nversion = "0.1.0"\nedition = "2021"\n[dependencies]\n' + dep + '\n')
  }
  writeFileSync(join(root, 'Cargo.lock'), 'version = 4\n\n[[package]]\n' + pkg +
    '\n\n[[package]]\nname = "helper"\nversion = "0.1.0"\ndependencies = ["itoa"]\n' +
    '\n[[package]]\nname = "app"\nversion = "0.1.0"\ndependencies = ["helper"]\n')
  writeFileSync(join(root, 'helper/src/lib.rs'), 'pub fn answer() -> String { itoa::Buffer::new().format(42).to_owned() }\n')
  writeFileSync(join(root, 'app/src/main.rs'), 'fn main() { println!("{}", helper::answer()); }\n' +
    '#[test]\nfn cached_dependency() { assert_eq!(helper::answer(), "42"); }\n')
}
let test
let child
const server = createServer(async (req, res) => {
  if (!test || req.url !== '/v1/messages' || req.headers['x-api-key'] !== secret) return res.writeHead(403).end()
  const chunks = []
  for await (const chunk of req) chunks.push(chunk)
  const body = JSON.parse(Buffer.concat(chunks))
  if (!body.tools?.length) {
    test.unexpectedReview = true
    return res.writeHead(400).end()
  }
  const next = test.commands[test.index++]
  const name = next ? 'run_shell_command' : 'finish_task'
  const input = next ?? { task_summary: 'Checked fixture.', status: 'completed' }
  const events = [
    { type: 'message_start', message: { type: 'message', role: 'assistant', model, id: randomUUID(), content: [], usage: { input_tokens: 1, output_tokens: 0 } } },
    { type: 'content_block_start', index: 0, content_block: { type: 'tool_use', id: 'tool_' + randomUUID(), name, input: {} } },
    { type: 'content_block_delta', index: 0, delta: { type: 'input_json_delta', partial_json: JSON.stringify(input) } },
    { type: 'content_block_stop', index: 0 },
    { type: 'message_delta', delta: { stop_reason: 'tool_use' }, usage: { output_tokens: 1 } },
    { type: 'message_stop' }
  ]
  res.writeHead(200, { 'content-type': 'text/event-stream' })
  res.end(events.map(e => 'event: ' + e.type + '\ndata: ' + JSON.stringify(e) + '\n\n').join(''))
})
try {
  // Match the development desktop client. Its helper is built outside the
  // Electron app bundle, so a plain system Node cannot cover this case.
  const runtime = electron ? {
    WORLDBASE_RUNTIME_NODE: realpathSync('apps/electron/node_modules/electron/dist/Electron.app/Contents/MacOS/Electron'),
    WORLDBASE_RUNTIME_NODE_IS_ELECTRON: '1',
    WORLDBASE_RUNTIME_PNPM: realpathSync('apps/electron/node_modules/pnpm/bin/pnpm.cjs')
  } : {}
  for (const path of [root, custom, cache, home]) mkdirSync(path)
  mkdirSync(extraStore, { recursive: true })
  writeFileSync(join(extraStore, 'library'), 'configured')
  if (rust) rustFixture()
  if (go) goFixture()
  writeFileSync(join(cache, 'payload'), 'cached')
  writeFileSync(join(custom, 'value'), 'extra')
  writeFileSync(join(home, '.npmrc'), 'private')
  writeFileSync(join(root, '.env.local'), 'private')
  writeFileSync(join(root, '.env.example'), 'example')
  writeFileSync(join(root, 'fixture.test.cjs'), [
    "const fs = require('node:fs'), assert = require('node:assert/strict')",
    ...(electron ? ["assert.equal(fs.realpathSync(process.execPath), " + JSON.stringify(runtime.WORLDBASE_RUNTIME_NODE) + ")"] : []),
    "const files = require('node:child_process').execFileSync('git', ['ls-files'], {encoding:'utf8'})",
    "assert.match(files, /fixture.test.cjs/)",
    "assert.equal(fs.readFileSync('.env.example','utf8'),'example')",
    "assert.throws(() => fs.readFileSync('.env.local'))",
    "assert.throws(() => fs.readFileSync('.git/config'))",
    "assert.equal(process.env.EXAMPLE_SECRET_CACHE_DIR,undefined)",
    "assert.equal(fs.readFileSync(process.env.HOME + '/.unlisted/packages/library','utf8'),'configured')",
    "const data = process.env.CUSTOM_ENGINE_CACHE_DIR + '/payload'",
    "assert.equal(fs.readFileSync(data,'utf8'),'cached')",
    "assert.throws(() => fs.writeFileSync(data,'poison'))",
    "assert.throws(() => fs.linkSync(data,process.env.TMPDIR + '/hardlink'))",
    "fs.symlinkSync(data, process.env.TMPDIR + '/link')",
    "assert.throws(() => fs.writeFileSync(process.env.TMPDIR + '/link','poison'))",
    "fs.writeFileSync('disposable','yes')",
    "console.log('local-pass')"
  ].join('\n'))
  writeFileSync(join(root, 'extra.cjs'), [
    "const fs = require('node:fs'),assert=require('node:assert/strict')",
    "const target = " + JSON.stringify(join(custom, 'value')),
    "assert.throws(() => fs.writeFileSync(target,'bad'))",
    "assert.throws(() => fs.readFileSync(" + JSON.stringify(join(home, '.npmrc')) + "))",
    "try { console.log(fs.readFileSync(target,'utf8')) } catch { console.log('isolated') }"
  ].join('\n'))
  const git = (...args) => execFileSync('git', args, { cwd: root, env: { ...process.env, HOME: home, GIT_CONFIG_NOSYSTEM: '1' } })
  git('init', '-q', '--template=')
  git('add', 'fixture.test.cjs')
  writeFileSync(join(root, '.git/config'), '[invalid\n')
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  child = spawn(exe, ['--workspace', root, '--data-dir', join(dir, 'state')], {
    cwd: root, env: { HOME: home, PATH: process.env.PATH, LANG: 'en_US.UTF-8', TMPDIR: dir, NO_PROXY: '127.0.0.1,localhost',
      WORLDBASE_HOME: join(dir, 'state'), ...runtime,
      RUSTUP_HOME: process.env.RUSTUP_HOME || join(homedir(), '.rustup'),
      ...(go && { GOROOT: execFileSync('go', ['env', 'GOROOT'], {
        cwd: dir, env: { PATH: process.env.PATH, HOME: home, GOTOOLCHAIN: 'local' }, encoding: 'utf8'
      }).trim() }),
      WORLDBASE_DEPENDENCY_PATHS: extraStore,
      CUSTOM_ENGINE_CACHE_DIR: cache, EXAMPLE_SECRET_CACHE_DIR: custom },
    stdio: ['pipe', 'pipe', 'ignore']
  })
  const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]()
  const watchdog = setTimeout(() => child.kill(), 180000).unref()
  let serial = 0
  const pending = []
  async function next () {
    const line = await lines.next()
    assert.ok(!line.done, 'app-server stopped before the test completed')
    return JSON.parse(line.value)
  }
  async function rpc (method, params) {
    const id = ++serial
    child.stdin.write(JSON.stringify({ id, method, params, jsonrpc: '2.0' }) + '\n')
    for (;;) {
      const frame = await next()
      if (frame.id === id) {
        assert.ok(!frame.error, method)
        return frame.result
      }
      if (frame.method === 'event') pending.push(frame.params)
    }
  }
  await rpc('initialize', { capabilities: { platform: 'electron', features: ['interactive', 'subprocess'] } })
  await rpc('settings.set', { key: 'providers', value: { activeProviderId: 'fixture', providers: [{
    id: 'fixture', name: 'fixture', apiProtocol: 'anthropic', apiKey: secret, activeModel: model,
    models: [{ id: model, name: model }], baseUrl: 'http://127.0.0.1:' + server.address().port
  }] } })
  async function run (commands, approve, authMode = 'strict') {
    test = { commands, index: 0 }
    const conv = await rpc('conversation.create', { title: 'dependency fixture' })
    const text = '运行本地项目测试并验证依赖。'
    const { streamId } = await rpc('chat.send', { conversationId: conv.id, text, approvalIntent: text,
      authMode, workspaceRoot: root, allowedToolNames: ['run_shell_command'], subagents: { mode: 'off' } })
    const cards = new Set()
    const results = []
    let stopReason
    for (;;) {
      const e = pending.shift() ?? (await next()).params
      if (e?.streamId !== streamId) continue
      if (e.kind === 'done') {
        stopReason = e.stopReason
        break
      }
      assert.notEqual(e.kind, 'error', e.message)
      if (e.kind === 'permission_request' && !cards.has(e.requestId)) {
        assert.equal(e.toolName, 'run_shell_command')
        assert.notEqual(e.reviewStatus, 'reviewing')
        cards.add(e.requestId)
        await rpc('chat.respond', { requestId: e.requestId, allow: approve(e.argsSummary) })
      }
      if (e.kind === 'tool_result' && e.name === 'run_shell_command') {
        try { results.push(JSON.parse(e.content)) } catch { results.push({ error: e.content }) }
      }
    }
    assert.ok(!test.unexpectedReview)
    assert.equal(results.length, commands.length, JSON.stringify(results))
    return { results, cards: cards.size, stopReason }
  }
  const automatic = () => assert.fail('unexpected manual approval')
  const plain = { command: 'node extra.cjs' }
  const local = { ...plain, dependency_paths: [custom] }
  const snapshot = await run([{ command: 'node --test' }], automatic, 'auto')
  const [result] = snapshot.results
  assert.equal(result.exitCode, 0, JSON.stringify(result))
  assert.ok(snapshot.stopReason && !['partial', 'blocked'].includes(snapshot.stopReason))
  assert.ok(result.isolatedCopy && result.stdout.includes('local-pass'))
  assert.ok(!existsSync(join(root, 'disposable')))
  if (go) {
    const checks = await run(['bash verify.sh', 'go test ./...'].map(command =>
      ({ command, cwd: 'go-project' })), automatic, 'auto')
    const [script, tests] = checks.results
    assert.equal(script.exitCode, 0, JSON.stringify(script))
    assert.match(script.stdout, /example.org\/wb\/fixture/)
    assert.ok(tests.isolatedCopy && tests.exitCode === 0, JSON.stringify(tests))
    assert.match(tests.stdout, /ok\s+example.org\/wb\/app/)
    assert.ok(checks.stopReason && !['partial', 'blocked'].includes(checks.stopReason))
    assert.ok(!existsSync(join(home, 'go/pkg/mod/example.org')))
    console.log('Verified indirect Git and Go dependency resolution plus isolated offline tests')
  }
  if (rust) {
    const commands = ['cargo check --workspace --locked --offline', 'cargo test --workspace --locked --offline',
      'cargo clippy --workspace --all-targets --locked --offline -- -D warnings']
    const checks = await run(commands.map(command => ({ command })), automatic, 'auto')
    for (const item of checks.results) {
      assert.equal(item.exitCode, 0, JSON.stringify(item))
      assert.ok(item.isolatedCopy, item.command)
    }
    assert.match(checks.results[1].stdout, /cached_dependency .* ok/)
    assert.ok(checks.stopReason && !['partial', 'blocked'].includes(checks.stopReason))
    assert.ok(!existsSync(join(root, 'target')) && !existsSync(join(home, '.cargo/registry/src')))
    console.log('Verified offline Rust workspace check, tests and Clippy using only local Cargo archives')
    if (registryTest) {
      const hostRegistry = join(home, '.cargo/registry')
      renameSync(hostRegistry, join(dir, 'unavailable-registry'))
      let requests = 0
      const recovery = await run([
        { command: commands[0] },
        { command: 'cargo fetch --locked', dependency_registry: 'cargo' },
        { command: commands[1] }
      ], summary => {
        if (summary.includes('index.crates.io')) {
          assert.ok(summary.includes('cargo fetch --locked') && !summary.includes('npmjs.org'))
          ++requests
        }
        return true
      })
      const [miss, fetch, retest] = recovery.results
      assert.equal(requests, 1)
      assert.ok(miss.exitCode > 0 && miss.dependencyBlocked === 'cargo', JSON.stringify(miss))
      assert.ok(fetch.exitCode === 0 && fetch.dependencyRegistry === 'cargo', JSON.stringify(fetch))
      assert.ok(retest.isolatedCopy && retest.exitCode === 0 && !retest.dependencyRegistry, JSON.stringify(retest))
      assert.match(retest.stdout, /cached_dependency .* ok/)
      assert.ok(recovery.stopReason && !['partial', 'blocked'].includes(recovery.stopReason))
      assert.ok(!existsSync(hostRegistry))
      assert.ok(!existsSync(join(root, 'target')))
      console.log('Verified cold Cargo miss, authorized fetch, isolated offline retest and completed turn')
    }
  }
  const authorized = await run([local], summary => {
    assert.ok(summary.includes(custom) && summary.includes(plain.command) && summary.includes(root))
    return true
  }, 'review')
  assert.equal(authorized.cards, 1)
  assert.equal(authorized.results[0].stdout?.trim(), 'extra', JSON.stringify(authorized))
  const isolation = await run([local, plain], automatic, 'auto')
  assert.deepEqual(isolation.results.map(x => x.stdout?.trim()), ['extra', 'isolated'])
  const denied = await run([local], () => false)
  assert.ok(denied.cards === 1 && denied.results[0].error)
  const registry = { command: 'node -p "!!process.env.HTTPS_PROXY"', dependency_registry: 'cargo' }
  const access = await run([registry], summary => {
    assert.ok(summary.includes('index.crates.io') && !summary.includes('npmjs.org'))
    return true
  })
  assert.equal(access.cards, 1)
  assert.equal(access.results[0].stdout?.trim(), 'true', JSON.stringify(access))
  for (const args of [{ ...local, dependency_registry: 'cargo' }, { ...plain, dependency_paths: [home] },
    { ...plain, dependency_registry: 'https://127.0.0.1' }]) {
    const rejected = await run([args], automatic, 'auto')
    assert.ok(rejected.results[0].error)
  }
  assert.equal(readFileSync(join(custom, 'value'), 'utf8'), 'extra')
  const stale = await run([local], () => {
    renameSync(custom, custom + '.old')
    mkdirSync(custom)
    writeFileSync(join(custom, 'value'), 'new')
    return true
  })
  assert.ok(stale.cards === 1 && stale.results[0].error)
  assert.equal(readFileSync(join(cache, 'payload'), 'utf8'), 'cached')
  assert.equal(readFileSync(join(root, '.git/config'), 'utf8'), '[invalid\n')
  console.log('Verified indirect Git, offline custom SDKs, isolated verification, single-command grants, denial and path replacement')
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
