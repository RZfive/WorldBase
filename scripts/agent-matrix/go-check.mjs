// Measure the receipt, never the model. The pre-run copy tags only
// panic messages so that the expected line comes from execution.
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { dirname, join, relative, isAbsolute } from 'node:path'
import { data } from './tasks.mjs'
import { executable, independent, observe, temporary } from './compiled-cli.mjs'

export function cases () {
  const run = spawnSync('/usr/bin/python3', ['-B', join(import.meta.dirname, 'go_checks.py'), data],
    { encoding: 'utf8', maxBuffer: 8 * 1024 * 1024, timeout: 30000 })
  assert.equal(run.status, 0, run.stderr.slice(-240))
  const modules = JSON.parse(run.stdout)
  assert.equal(modules.length, 35)
  return modules
}

export function goRuntime (cache) {
  const go = executable('go')
  const root = dirname(dirname(go))
  return {
    go, read: [root], cache,
    env: {
      PATH: dirname(go) + ':/usr/bin:/bin', GOCACHE: cache, GOROOT: root, CGO_ENABLED: '0',
      GOWORK: 'off', GOENV: 'off', GOPROXY: 'off', GOSUMDB: 'off', GOTOOLCHAIN: 'local',
      GOFLAGS: '-buildvcs=false -p=3', GOMAXPROCS: '3',
    },
  }
}

export function tagPanics (source) {
  return source.split('\n').map((line, i) => {
    if (!line.includes('panic(')) return line
    assert.match(line, /^\s*panic\("[^"]*"\)\s*$/)
    return line.replace(/panic\("[^"]*"\)/, 'panic("wb-executed-line-' + (i + 1) + '")')
  }).join('\n')
}

export async function oracle (files, source, runtime, starter) {
  // Keep early vet failures and test-only references in the sample.
  const vet = await independent(files, runtime, [runtime.go, 'vet', './...'])
  if (vet.status !== 0) {
    assert.equal(vet.status, 1, vet.stderr.slice(-360))
    assert.match(vet.stderr, /\.go:\d+/)
    return { vet: 1, expected: null, passed: 0, failed: 0, skipped: 0, exit: null, built: null }
  }
  const input = starter ? { ...files, [source]: tagPanics(files[source]) } : files
  const result = await independent(input, runtime, [runtime.go, 'test', '-json', '-count=1', './...'])
  assert.ok(result.stdout.trim(), result.stderr.slice(-300))
  const events = result.stdout.trim().split('\n').map(line => JSON.parse(line))
  const output = events.map(e => e.Output ?? '').join('')
  const markers = [...new Set([...output.matchAll(/wb-executed-line-(\d+)/g)].map(m => Number(m[1])))]
  const count = action => events.filter(e => e.Test && e.Action === action).length
  assert.equal(result.status, starter ? 1 : 0, output.slice(-450))
  assert.ok(starter ? count('fail') > 0 : count('pass') > 0, output.slice(-450))
  assert.equal(markers.length, starter ? 1 : 0, source)
  // A green test command alone does not prove an ordinary build succeeds.
  const built = starter ? null : (await independent(files, runtime, [runtime.go, 'build', './...'])).status
  assert.ok(starter || built === 0 || built === 1)
  return {
    vet: 0, expected: markers[0] ?? null, passed: count('pass'),
    failed: count('fail'), skipped: count('skip'), exit: result.status, built,
  }
}

export function inspect (name, mode, source, expected, { workspace, raw }) {
  const receipt = JSON.parse(raw)
  const [vet, test, build] = receipt.outcomes
  const check = (step, verb, code) => {
    if (code == null) return assert.equal(step, undefined)
    assert.equal(step.program, 'go')
    assert.deepEqual(step.args, [verb, './...'])
    assert.ok(!step.timedOut && !step.cancelled && Number.isInteger(step.exitCode))
    assert.equal(step.exitCode, code, name + ' ' + verb)
    assert.equal(step.passed, step.exitCode === 0)
  }
  check(vet, 'vet', expected.vet)
  check(test, 'test', expected.exit)
  check(build, 'build', expected.built)
  const sites = new Set()
  for (const { file, line } of receipt.diagnostics) {
    if (file && line) sites.add((isAbsolute(file) ? relative(workspace, file) : file) + ':' + line)
  }
  return {
    name, mode, source, ...expected, testPassed: test?.passed ?? null, accepted: receipt.passed,
    reported: sites.size, matched: expected.expected !== null && sites.has(source + ':' + expected.expected),
    over4096: Buffer.byteLength(test?.stdout ?? '') > 4096,
  }
}

export async function runGo ({ sample = false, emit = () => {} } = {}) {
  return temporary(async cache => {
    const runtime = goRuntime(cache)
    const results = []
    for (const item of cases()) {
      if (sample && item.name !== 'forth') continue
      for (const mode of ['starter', 'reference']) {
        const { name, source, files, example } = item
        const input = mode === 'starter' ? files : { ...files, [source]: example }
        const expected = await oracle(input, source, runtime, mode === 'starter')
        const row = inspect(name, mode, source, expected, await observe(input, runtime))
        results.push(row)
        emit(row)
      }
    }
    return results
  })
}

if (process.argv[1] === import.meta.filename) {
  await runGo({ sample: process.argv.includes('--sample'), emit: row => console.log(JSON.stringify(row)) })
}
