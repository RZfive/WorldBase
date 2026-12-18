import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import {
  botAcceptancePromptSection,
  normalizeBotAcceptanceCheck,
  normalizeBotAcceptanceChecks,
  runBotAcceptanceChecks
} from '../src/main/long-term-goals/bot-acceptance.ts'

const posixOnly = { skip: process.platform === 'win32' && 'POSIX shell/symlink fixtures' }

function fixture (t) {
  const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'worldbase-bot-acceptance-')))
  const workspace = path.join(base, 'workspace')
  const outside = path.join(base, 'outside')
  fs.mkdirSync(workspace)
  fs.mkdirSync(outside)
  t.after(() => fs.rmSync(base, { recursive: true, force: true }))
  return { base, workspace, outside }
}

function run (checks, workspaceRoot, extra = {}) {
  return runBotAcceptanceChecks({ goalId: 'goal-1', checks, workspaceRoot, ...extra })
}

test('normalizeBotAcceptanceCheck fills ids, defaults and trims fields', () => {
  const exists = normalizeBotAcceptanceCheck(
    { kind: 'file_exists', path: '  report.md  ', description: '  report exists  ' },
    3
  )
  assert.deepEqual(exists, {
    id: 'check_3',
    description: 'report exists',
    kind: 'file_exists',
    path: 'report.md'
  })

  const contains = normalizeBotAcceptanceCheck({
    id: 'c1',
    kind: 'file_contains',
    path: 'a.txt',
    pattern: 'He?llo',
    flags: 'im'
  })
  assert.equal(contains.id, 'c1')
  assert.equal(contains.kind, 'file_contains')
  assert.equal(contains.path, 'a.txt')
  assert.equal(contains.pattern, 'He?llo')
  assert.equal(contains.flags, 'im')

  const containsDefault = normalizeBotAcceptanceCheck({ kind: 'file_contains', path: 'a.txt', pattern: 'x' }, 0)
  assert.equal(containsDefault.id, 'check_0')
  assert.equal(containsDefault.flags, '')
  assert.equal(containsDefault.description, undefined)

  const json = normalizeBotAcceptanceCheck(
    { kind: 'json_equals', path: 'data.json', jsonPath: '  a.b  ', value: { b: 2, a: [1] } },
    1
  )
  assert.equal(json.id, 'check_1')
  assert.equal(json.jsonPath, 'a.b')
  assert.deepEqual(json.value, { b: 2, a: [1] })

  const jsonWhole = normalizeBotAcceptanceCheck({
    kind: 'json_equals',
    path: 'd.json',
    jsonPath: '   ',
    value: null
  })
  assert.equal('jsonPath' in jsonWhole, false)
  assert.equal(jsonWhole.value, null)

  const command = normalizeBotAcceptanceCheck(
    { kind: 'command', command: '  echo hi  ', cwd: ' sub ', stdoutContains: 'hi' },
    2
  )
  assert.deepEqual(command, {
    id: 'check_2',
    kind: 'command',
    command: 'echo hi',
    cwd: 'sub',
    expectExitCode: 0,
    stdoutContains: 'hi',
    timeoutSeconds: 30
  })

  const http = normalizeBotAcceptanceCheck({ kind: 'http', url: ' https://example.test/health ' }, 4)
  assert.deepEqual(http, {
    id: 'check_4',
    kind: 'http',
    url: 'https://example.test/health',
    method: 'GET',
    expectStatus: 200,
    timeoutSeconds: 15
  })

  const httpHead = normalizeBotAcceptanceCheck(
    {
      kind: 'http',
      url: 'http://localhost:8080/',
      method: 'head',
      expectStatus: 204,
      bodyContains: null,
      timeoutSeconds: 60
    },
    5
  )
  assert.equal(httpHead.method, 'HEAD')
  assert.equal(httpHead.expectStatus, 204)
  assert.equal(httpHead.timeoutSeconds, 60)
  assert.equal('bodyContains' in httpHead, false)
})

test('normalizeBotAcceptanceCheck clamps timeouts, trims descriptions and accepts valid boundaries', () => {
  assert.equal(normalizeBotAcceptanceCheck({ kind: 'command', command: 'echo', timeoutSeconds: 0 }).timeoutSeconds, 1)
  assert.equal(normalizeBotAcceptanceCheck({ kind: 'command', command: 'echo', timeoutSeconds: 999 }).timeoutSeconds, 120)
  assert.equal(normalizeBotAcceptanceCheck({ kind: 'http', url: 'https://example.test', timeoutSeconds: 0 }).timeoutSeconds, 1)
  assert.equal(normalizeBotAcceptanceCheck({ kind: 'http', url: 'https://example.test', timeoutSeconds: 999 }).timeoutSeconds, 60)

  const longDescription = normalizeBotAcceptanceCheck({
    kind: 'file_exists',
    path: 'a',
    description: 'x'.repeat(300)
  })
  assert.equal(longDescription.description.length, 200)

  const boundaryCommand = normalizeBotAcceptanceCheck({
    kind: 'command',
    command: 'c'.repeat(4000),
    timeoutSeconds: 120,
    expectExitCode: 255
  })
  assert.equal(boundaryCommand.command.length, 4000)
  assert.equal(boundaryCommand.timeoutSeconds, 120)
  assert.equal(boundaryCommand.expectExitCode, 255)

  const boundaryHttp = normalizeBotAcceptanceCheck({
    kind: 'http',
    url: 'https://example.test',
    expectStatus: 599,
    bodyContains: 'b'.repeat(1000)
  })
  assert.equal(boundaryHttp.expectStatus, 599)
  assert.equal(boundaryHttp.bodyContains.length, 1000)

  const flags = normalizeBotAcceptanceCheck({
    kind: 'file_contains',
    path: 'a.txt',
    pattern: '^x$',
    flags: 'ims'
  })
  assert.equal(flags.flags, 'ims')
})

test('normalizeBotAcceptanceCheck rejects invalid shapes', () => {
  const invalids = [
    null,
    true,
    'file_exists',
    [],
    {},
    { kind: 'nope', path: 'a' },
    { kind: 'file_exists' },
    { kind: 'file_exists', path: 42 },
    { kind: 'file_exists', path: '   ' },
    { kind: 'file_contains', path: 'a.txt' },
    { kind: 'file_contains', path: 'a.txt', pattern: '' },
    { kind: 'file_contains', path: 'a.txt', pattern: '[' },
    { kind: 'file_contains', path: 'a.txt', pattern: 'a', flags: 'g' },
    { kind: 'file_contains', path: 'a.txt', pattern: 'a', flags: 'ii' },
    { kind: 'file_contains', path: 'a.txt', pattern: 'a', flags: 5 },
    { kind: 'json_equals', path: '' },
    { kind: 'json_equals', path: 'a.json', jsonPath: 5, value: 1 },
    { kind: 'command', command: '   ' },
    { kind: 'command', command: 'x'.repeat(4001) },
    { kind: 'command', command: 'echo', timeoutSeconds: '10' },
    { kind: 'command', command: 'echo', timeoutSeconds: Number.NaN },
    { kind: 'command', command: 'echo', expectExitCode: 256 },
    { kind: 'command', command: 'echo', expectExitCode: 1.5 },
    { kind: 'command', command: 'echo', expectExitCode: -1 },
    { kind: 'command', command: 'echo', expectExitCode: '0' },
    { kind: 'command', command: 'echo', stdoutContains: 'x'.repeat(1001) },
    { kind: 'command', command: 'echo', cwd: 123 },
    { kind: 'http', url: 'not a url' },
    { kind: 'http', url: 'ftp://example.test/file' },
    { kind: 'http', url: 'https://example.test', method: 'POST' },
    { kind: 'http', url: 'https://example.test', expectStatus: 99 },
    { kind: 'http', url: 'https://example.test', expectStatus: 600 },
    { kind: 'http', url: 'https://example.test', expectStatus: 200.5 },
    { kind: 'http', url: 'https://example.test', bodyContains: 'x'.repeat(1001) },
    { kind: 'http', url: 'https://example.test', timeoutSeconds: 'x' }
  ]
  for (const input of invalids) {
    assert.equal(normalizeBotAcceptanceCheck(input, 0), null, JSON.stringify(input))
  }
})

test('normalizeBotAcceptanceChecks filters invalid items and avoids generated id conflicts', () => {
  assert.deepEqual(normalizeBotAcceptanceChecks(undefined), [])
  assert.deepEqual(normalizeBotAcceptanceChecks('nope'), [])
  assert.deepEqual(normalizeBotAcceptanceChecks({ kind: 'file_exists', path: 'a' }), [])

  const batch = normalizeBotAcceptanceChecks([
    { id: 'check_1', kind: 'file_exists', path: 'b' },
    { kind: 'nope' },
    { kind: 'file_exists', path: 'a' },
    { id: 'mine', kind: 'command', command: 'echo hi' },
    { kind: 'file_exists', path: 'c' }
  ])
  assert.deepEqual(batch.map(check => check.id), ['check_1', 'check_2', 'mine', 'check_4'])
  assert.equal(batch.length, 4)

  const reservedLater = normalizeBotAcceptanceChecks([
    { kind: 'file_exists', path: 'a' },
    { id: 'check_0', kind: 'file_exists', path: 'b' }
  ])
  assert.deepEqual(reservedLater.map(check => check.id), ['check_0_2', 'check_0'])
})

test('botAcceptancePromptSection describes checks and host verification rules', () => {
  assert.equal(botAcceptancePromptSection([]), '')

  const section = botAcceptancePromptSection([
    { id: 'file', kind: 'file_exists', path: 'out/report.md', description: 'report written' },
    { id: 'text', kind: 'file_contains', path: 'out/report.md', pattern: 'PASS', flags: 'i' },
    { id: 'json', kind: 'json_equals', path: 'out/state.json', jsonPath: 'items[0].ok', value: { ok: true } },
    { id: 'cmd', kind: 'command', command: 'node scripts/check.js', expectExitCode: 0, stdoutContains: 'ok' },
    { id: 'web', kind: 'http', url: 'https://example.test/health', method: 'HEAD', expectStatus: 200 }
  ])

  assert.ok(section.includes('Acceptance checks'))
  for (const needle of [
    'file',
    'file_exists',
    'report written',
    'out/report.md',
    'text',
    'file_contains',
    '/PASS/i',
    'json',
    'json_equals',
    'items[0].ok',
    'cmd',
    'command',
    'node scripts/check.js',
    'web',
    'http',
    'https://example.test/health'
  ]) {
    assert.ok(section.includes(needle), needle)
  }
  assert.match(section, /long_term_goal_run_acceptance_checks/)
  assert.match(section, /long_term_goal_record_run_result/)
  assert.match(section, /independently re-runs/i)
  assert.match(section, /cannot forge/i)
})

test('file_exists passes for existing files and directories and fails when missing', async t => {
  const { workspace } = fixture(t)
  fs.writeFileSync(path.join(workspace, 'a.txt'), 'hi')
  fs.mkdirSync(path.join(workspace, 'empty-dir'))

  const result = await run([
    { id: 'file', kind: 'file_exists', path: 'a.txt' },
    { id: 'dir', kind: 'file_exists', path: 'empty-dir' },
    { id: 'missing', kind: 'file_exists', path: 'missing.txt' }
  ], workspace)

  assert.equal(result.passed, false)
  assert.equal(result.total, 3)
  assert.equal(result.passedCount, 2)
  assert.equal(result.failedCount, 1)
  assert.equal(result.results[0].passed, true)
  assert.equal(result.results[1].passed, true)
  assert.equal(result.results[2].passed, false)
  assert.match(result.results[2].detail, /not found/i)
})

test('paths outside allowed roots fail with escape detail, including .. and symlinks', posixOnly, async t => {
  const { base, workspace, outside } = fixture(t)
  fs.writeFileSync(path.join(outside, 'secret.txt'), 'secret')
  fs.symlinkSync(outside, path.join(workspace, 'escape-link'))
  fs.symlinkSync(path.join(outside, 'secret.txt'), path.join(workspace, 'escape-file.txt'))
  fs.writeFileSync(path.join(base, 'sibling.txt'), 'x')

  const result = await run([
    { id: 'dotdot', kind: 'file_exists', path: '../outside/secret.txt' },
    { id: 'abs-outside', kind: 'file_exists', path: path.join(outside, 'secret.txt') },
    { id: 'symlink-dir', kind: 'file_exists', path: 'escape-link/secret.txt' },
    { id: 'symlink-file', kind: 'file_exists', path: 'escape-file.txt' },
    { id: 'parent-sibling', kind: 'file_exists', path: '../sibling.txt' },
    { id: 'contains-escape', kind: 'file_contains', path: 'escape-link/secret.txt', pattern: 'secret' }
  ], workspace)

  assert.equal(result.passed, false)
  assert.equal(result.total, 6)
  for (const entry of result.results) {
    assert.equal(entry.passed, false, entry.checkId)
    assert.equal(entry.detail, 'path escapes allowed roots', entry.checkId)
  }
})

test('absolute paths are allowed inside workspaceRoot and extraWorkspaceFolders', async t => {
  const { workspace, outside } = fixture(t)
  fs.writeFileSync(path.join(outside, 'notes.txt'), 'hello extra')
  const insideAbs = path.join(workspace, 'inside.txt')
  fs.writeFileSync(insideAbs, 'inside')
  fs.writeFileSync(path.join(workspace, 'rel.txt'), 'root')

  const denied = await run([
    { id: 'extra', kind: 'file_exists', path: path.join(outside, 'notes.txt') }
  ], workspace)
  assert.equal(denied.results[0].passed, false)
  assert.equal(denied.results[0].detail, 'path escapes allowed roots')

  const allowed = await run([
    { id: 'inside', kind: 'file_exists', path: insideAbs },
    { id: 'extra', kind: 'file_contains', path: path.join(outside, 'notes.txt'), pattern: 'extra' },
    { id: 'rel', kind: 'file_contains', path: 'rel.txt', pattern: 'root' }
  ], workspace, { extraWorkspaceFolders: [{ path: outside, mode: 'read' }] })
  assert.equal(allowed.passed, true)
  assert.equal(allowed.passedCount, 3)
})

test('file_contains tests regex with flags and caps reads at 1 MiB', async t => {
  const { workspace } = fixture(t)
  fs.writeFileSync(path.join(workspace, 'log.txt'), 'ALL GOOD\n')
  fs.writeFileSync(path.join(workspace, 'big.txt'), 'a'.repeat(1024 * 1024) + 'NEEDLE')

  const result = await run([
    { id: 'i', kind: 'file_contains', path: 'log.txt', pattern: 'all good', flags: 'i' },
    { id: 'multi', kind: 'file_contains', path: 'log.txt', pattern: '^ALL\\s+GOOD$', flags: 'm' },
    { id: 'miss', kind: 'file_contains', path: 'log.txt', pattern: 'bad' },
    { id: 'head', kind: 'file_contains', path: 'big.txt', pattern: '^a+$' },
    { id: 'tail', kind: 'file_contains', path: 'big.txt', pattern: 'NEEDLE' },
    { id: 'missing', kind: 'file_contains', path: 'nope.txt', pattern: 'x' }
  ], workspace)
  const byId = Object.fromEntries(result.results.map(entry => [entry.checkId, entry]))

  assert.equal(byId.i.passed, true)
  assert.equal(byId.multi.passed, true)
  assert.equal(byId.miss.passed, false)
  assert.equal(byId.head.passed, true)
  assert.equal(byId.tail.passed, false)
  assert.equal(byId.missing.passed, false)
  assert.equal(result.passed, false)
  assert.equal(result.passedCount, 3)
})

test('json_equals compares deep JSON values with jsonPath access and key-order independence', async t => {
  const { workspace } = fixture(t)
  fs.writeFileSync(
    path.join(workspace, 'state.json'),
    JSON.stringify({ b: 2, a: [{ c: 'x', d: { e: 1 } }, 5], n: null })
  )

  const result = await run([
    {
      id: 'whole',
      kind: 'json_equals',
      path: 'state.json',
      value: { a: [{ d: { e: 1 }, c: 'x' }, 5], b: 2, n: null }
    },
    { id: 'dot-bracket', kind: 'json_equals', path: 'state.json', jsonPath: "a[0]['c']", value: 'x' },
    { id: 'dot-index', kind: 'json_equals', path: 'state.json', jsonPath: 'a[0].d.e', value: 1 },
    { id: 'root-bracket', kind: 'json_equals', path: 'state.json', jsonPath: 'a[1]', value: 5 },
    { id: 'null-value', kind: 'json_equals', path: 'state.json', jsonPath: 'n', value: null },
    { id: 'double-quote', kind: 'json_equals', path: 'state.json', jsonPath: 'a[0]["d"]["e"]', value: 1 },
    { id: 'dollar-root', kind: 'json_equals', path: 'state.json', jsonPath: '$.a[1]', value: 5 },
    {
      id: 'array-order',
      kind: 'json_equals',
      path: 'state.json',
      jsonPath: 'a',
      value: [5, { c: 'x', d: { e: 1 } }]
    },
    { id: 'wrong-value', kind: 'json_equals', path: 'state.json', jsonPath: 'a[0].d.e', value: 2 },
    { id: 'missing-path', kind: 'json_equals', path: 'state.json', jsonPath: 'a[9]', value: 1 },
    { id: 'missing-key', kind: 'json_equals', path: 'state.json', jsonPath: 'a[0].zzz', value: 1 },
    { id: 'invalid-path', kind: 'json_equals', path: 'state.json', jsonPath: 'a[[', value: 1 }
  ], workspace)
  const byId = Object.fromEntries(result.results.map(entry => [entry.checkId, entry]))

  for (const id of ['whole', 'dot-bracket', 'dot-index', 'root-bracket', 'null-value', 'double-quote', 'dollar-root']) {
    assert.equal(byId[id].passed, true, id)
  }
  for (const id of ['array-order', 'wrong-value', 'missing-path', 'missing-key', 'invalid-path']) {
    assert.equal(byId[id].passed, false, id)
  }

  fs.writeFileSync(path.join(workspace, 'bad.json'), '{not json')
  const bad = await run([{ id: 'bad', kind: 'json_equals', path: 'bad.json', value: null }], workspace)
  assert.equal(bad.results[0].passed, false)
  assert.match(bad.results[0].detail, /invalid JSON/i)
})

test('command checks exit code, stdoutContains and cwd', posixOnly, async t => {
  const { workspace, outside } = fixture(t)
  fs.mkdirSync(path.join(workspace, 'sub'))
  fs.writeFileSync(path.join(workspace, 'sub', 'marker.txt'), 'x')

  const result = await run([
    { id: 'echo', kind: 'command', command: 'echo hello-world' },
    { id: 'contains', kind: 'command', command: 'printf "status: ok\\n"', stdoutContains: 'ok' },
    { id: 'exit1', kind: 'command', command: 'echo failing; exit 1' },
    { id: 'expect3', kind: 'command', command: 'exit 3', expectExitCode: 3 },
    { id: 'cwd', kind: 'command', command: 'test -f marker.txt', cwd: 'sub', expectExitCode: 0 },
    { id: 'stdout-miss', kind: 'command', command: 'echo nope', stdoutContains: 'yes' }
  ], workspace)
  const byId = Object.fromEntries(result.results.map(entry => [entry.checkId, entry]))

  assert.equal(byId.echo.passed, true)
  assert.match(byId.echo.detail, /exit code 0/)
  assert.match(byId.echo.detail, /hello-world/)
  assert.equal(byId.contains.passed, true)
  assert.equal(byId.exit1.passed, false)
  assert.match(byId.exit1.detail, /exit code 1/)
  assert.match(byId.exit1.detail, /failing/)
  assert.equal(byId.expect3.passed, true)
  assert.equal(byId.cwd.passed, true)
  assert.equal(byId['stdout-miss'].passed, false)
  assert.match(byId['stdout-miss'].detail, /stdout does not contain/)

  const escape = await run([{ id: 'cwd-escape', kind: 'command', command: 'pwd', cwd: '../outside' }], workspace)
  assert.equal(escape.results[0].passed, false)
  assert.equal(escape.results[0].detail, 'path escapes allowed roots')

  const extra = await run(
    [{ id: 'cwd-extra', kind: 'command', command: 'pwd', cwd: outside }],
    workspace,
    { extraWorkspaceFolders: [{ path: outside, mode: 'read' }] }
  )
  assert.equal(extra.results[0].passed, true)
})

test('command timeout kills the process and abort reports cancelled', posixOnly, async t => {
  const { workspace } = fixture(t)

  const timeoutStarted = Date.now()
  const timeout = await run([
    { id: 'slow', kind: 'command', command: 'sleep 5', timeoutSeconds: 1 }
  ], workspace)
  const timeoutElapsed = Date.now() - timeoutStarted
  assert.equal(timeout.results[0].passed, false)
  assert.match(timeout.results[0].detail, /timed out/i)
  assert.ok(timeoutElapsed < 4000, `timeout took ${timeoutElapsed}ms`)

  const preAborted = new AbortController()
  preAborted.abort()
  const pre = await run(
    [{ id: 'pre', kind: 'command', command: 'echo should-not-run' }],
    workspace,
    { signal: preAborted.signal }
  )
  assert.equal(pre.results[0].passed, false)
  assert.equal(pre.results[0].detail, 'cancelled')

  const controller = new AbortController()
  const abortStarted = Date.now()
  const pending = run(
    [{ id: 'run', kind: 'command', command: 'sleep 5' }],
    workspace,
    { signal: controller.signal }
  )
  setTimeout(() => controller.abort(), 100)
  const aborted = await pending
  const abortElapsed = Date.now() - abortStarted
  assert.equal(aborted.results[0].passed, false)
  assert.equal(aborted.results[0].detail, 'cancelled')
  assert.ok(abortElapsed < 3000, `abort took ${abortElapsed}ms`)
})

test('http checks use mock fetch for GET and HEAD, status and bodyContains', async t => {
  const { workspace } = fixture(t)
  const calls = []
  const fetchImpl = async (url, init) => {
    calls.push({ url: String(url), method: init.method, hasSignal: init.signal instanceof AbortSignal })
    if (init.method === 'HEAD') {
      const response = new Response('', { status: 200 })
      Object.defineProperty(response, 'body', {
        get () {
          throw new Error('body should not be read for HEAD')
        }
      })
      return response
    }
    if (String(url).endsWith('/health')) return new Response('{"status":"ok"}', { status: 200 })
    if (String(url).endsWith('/missing')) return new Response('nope', { status: 404 })
    return new Response('', { status: 500 })
  }

  const result = await run([
    { id: 'get', kind: 'http', url: 'https://example.test/health' },
    { id: 'get-contains', kind: 'http', url: 'https://example.test/health', bodyContains: '"status":"ok"' },
    { id: 'status-mismatch', kind: 'http', url: 'https://example.test/missing' },
    { id: 'status-expected', kind: 'http', url: 'https://example.test/missing', expectStatus: 404 },
    { id: 'body-mismatch', kind: 'http', url: 'https://example.test/health', bodyContains: 'absent' },
    { id: 'head', kind: 'http', url: 'https://example.test/health', method: 'HEAD', expectStatus: 200 }
  ], workspace, { fetchImpl })
  const byId = Object.fromEntries(result.results.map(entry => [entry.checkId, entry]))

  assert.equal(byId.get.passed, true)
  assert.equal(byId['get-contains'].passed, true)
  assert.equal(byId['status-mismatch'].passed, false)
  assert.match(byId['status-mismatch'].detail, /status 404/)
  assert.equal(byId['status-expected'].passed, true)
  assert.equal(byId['body-mismatch'].passed, false)
  assert.match(byId['body-mismatch'].detail, /body does not contain/)
  assert.equal(byId.head.passed, true)
  assert.equal(result.passed, false)
  assert.equal(result.passedCount, 4)
  assert.equal(result.failedCount, 2)
  assert.ok(calls.every(call => call.hasSignal))
  assert.equal(calls[0].method, 'GET')
  assert.equal(calls.find(call => call.method === 'HEAD').url, 'https://example.test/health')
})

test('http GET body is capped at 256 KiB', async t => {
  const { workspace } = fixture(t)
  const prefix = 'a'.repeat(256 * 1024 - 3) + 'END'
  const huge = prefix + 'TAIL-MARKER'
  const fetchImpl = async () => new Response(huge, { status: 200 })

  const result = await run([
    { id: 'within', kind: 'http', url: 'https://example.test/big', bodyContains: 'END' },
    { id: 'tail', kind: 'http', url: 'https://example.test/big', bodyContains: 'TAIL-MARKER' }
  ], workspace, { fetchImpl })

  assert.equal(result.results[0].passed, true)
  assert.equal(result.results[1].passed, false)
})

test('http failures never throw: fetch errors, timeouts and aborts', async t => {
  const { workspace } = fixture(t)
  // AbortSignal.timeout timers are unref'd, so keep the event loop alive
  // while the mock fetch is pending.
  const slowFetch = async (url, init) => await new Promise((resolve, reject) => {
    const keepAlive = setTimeout(() => {}, 10_000)
    const abort = () => {
      clearTimeout(keepAlive)
      reject(new Error('aborted'))
    }
    if (init.signal.aborted) {
      abort()
      return
    }
    init.signal.addEventListener('abort', abort, { once: true })
  })

  const failing = await run([
    { id: 'boom', kind: 'http', url: 'https://example.test/boom' }
  ], workspace, {
    fetchImpl: async () => {
      throw new Error('network down')
    }
  })
  assert.equal(failing.passed, false)
  assert.equal(failing.results[0].passed, false)
  assert.match(failing.results[0].detail, /network down/)

  const timeoutStarted = Date.now()
  const timedOut = await run([
    { id: 'slow', kind: 'http', url: 'https://example.test/slow', timeoutSeconds: 1 }
  ], workspace, { fetchImpl: slowFetch })
  const timeoutElapsed = Date.now() - timeoutStarted
  assert.equal(timedOut.results[0].passed, false)
  assert.match(timedOut.results[0].detail, /timed out/i)
  assert.ok(timeoutElapsed < 3000, `http timeout took ${timeoutElapsed}ms`)

  const preAborted = new AbortController()
  preAborted.abort()
  const pre = await run(
    [{ id: 'pre', kind: 'http', url: 'https://example.test/slow' }],
    workspace,
    { signal: preAborted.signal, fetchImpl: slowFetch }
  )
  assert.equal(pre.results[0].passed, false)
  assert.equal(pre.results[0].detail, 'cancelled')

  const controller = new AbortController()
  const pending = run(
    [{ id: 'abort', kind: 'http', url: 'https://example.test/slow' }],
    workspace,
    { signal: controller.signal, fetchImpl: slowFetch }
  )
  setTimeout(() => controller.abort(), 50)
  const aborted = await pending
  assert.equal(aborted.results[0].passed, false)
  assert.equal(aborted.results[0].detail, 'cancelled')
})

test('runBotAcceptanceChecks aggregates in order, isolates failures and injects now', async t => {
  const { workspace } = fixture(t)
  fs.writeFileSync(path.join(workspace, 'ok.txt'), 'ok')

  const empty = await run([], workspace, { now: () => Date.UTC(2025, 0, 2, 3, 4, 5, 6) })
  assert.deepEqual(empty, {
    passed: true,
    total: 0,
    passedCount: 0,
    failedCount: 0,
    results: [],
    checkedAt: '2025-01-02T03:04:05.006Z'
  })

  const result = await run([
    { id: 'first', kind: 'file_exists', path: 'ok.txt', description: 'ok exists' },
    { id: 'second', kind: 'file_exists', path: 'missing.txt' },
    { id: 'bad-regex', kind: 'file_contains', path: 'ok.txt', pattern: '[' },
    { id: 'third', kind: 'file_contains', path: 'ok.txt', pattern: 'ok' }
  ], workspace, { now: () => 1735787045006 })

  assert.equal(result.passed, false)
  assert.equal(result.total, 4)
  assert.equal(result.passedCount, 2)
  assert.equal(result.failedCount, 2)
  assert.equal(result.checkedAt, new Date(1735787045006).toISOString())
  assert.deepEqual(result.results.map(entry => entry.checkId), ['first', 'second', 'bad-regex', 'third'])
  assert.deepEqual(result.results.map(entry => entry.kind), [
    'file_exists',
    'file_exists',
    'file_contains',
    'file_contains'
  ])
  assert.equal(result.results[0].description, 'ok exists')
  assert.equal(result.results[1].description, undefined)
  assert.equal(result.results[2].passed, false)
  assert.equal(result.results[3].passed, true)
  for (const entry of result.results) {
    assert.equal(typeof entry.detail, 'string')
    assert.ok(entry.detail.length > 0)
    assert.ok(Number.isInteger(entry.durationMs))
    assert.ok(entry.durationMs >= 0)
  }

  const allPass = await run([
    { id: 'a', kind: 'file_exists', path: 'ok.txt' }
  ], workspace)
  assert.equal(allPass.passed, true)
  assert.equal(allPass.passedCount, 1)
  assert.equal(allPass.failedCount, 0)
  assert.equal(typeof allPass.checkedAt, 'string')
  assert.ok(!Number.isNaN(Date.parse(allPass.checkedAt)))
})

test('malformed check entries fail in isolation without aborting the run', async t => {
  const { workspace } = fixture(t)
  fs.writeFileSync(path.join(workspace, 'ok.txt'), 'ok')

  const result = await runBotAcceptanceChecks({
    goalId: 'goal-1',
    checks: [
      null,
      undefined,
      'oops',
      42,
      [],
      { id: 'kept-id', kind: 'nope' },
      { id: 'ok', kind: 'file_exists', path: 'ok.txt' }
    ],
    workspaceRoot: workspace
  })

  assert.equal(result.passed, false)
  assert.equal(result.total, 7)
  assert.equal(result.passedCount, 1)
  assert.equal(result.failedCount, 6)
  assert.equal(result.results.length, 7)
  const validKinds = new Set(['file_exists', 'file_contains', 'json_equals', 'command', 'http'])
  for (const entry of result.results) {
    assert.equal(typeof entry.checkId, 'string')
    assert.ok(entry.checkId.length > 0)
    assert.ok(validKinds.has(entry.kind), entry.kind)
    assert.equal(typeof entry.passed, 'boolean')
    assert.equal(typeof entry.detail, 'string')
    assert.ok(entry.detail.length > 0)
    assert.ok(Number.isInteger(entry.durationMs) && entry.durationMs >= 0)
  }
  assert.equal(result.results[0].checkId, 'check_0')
  assert.equal(result.results[0].passed, false)
  assert.equal(result.results[1].checkId, 'check_1')
  assert.equal(result.results[5].checkId, 'kept-id')
  assert.equal(result.results[5].passed, false)
  assert.match(result.results[5].detail, /unsupported check kind/i)
  assert.equal(result.results[6].checkId, 'ok')
  assert.equal(result.results[6].passed, true)
})
