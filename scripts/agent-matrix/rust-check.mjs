// Pinned Rust exercises. Keep the original sources on the CLI side.
// The independent copy prints the location of an executed placeholder.
import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import { dirname, join, resolve } from 'node:path'
import { data } from './tasks.mjs'
import { executable, independent, observe } from './compiled-cli.mjs'

export function cases () {
  const run = spawnSync('/usr/bin/python3', ['-B', join(import.meta.dirname, 'rust_checks.py'), data],
    { encoding: 'utf8', maxBuffer: 8 * 1024 * 1024, timeout: 30000 })
  assert.equal(run.status, 0, run.stderr.slice(-240))
  const modules = JSON.parse(run.stdout)
  assert.equal(modules.length, 23)
  return modules
}

const xcrun = (...args) => execFileSync('/usr/bin/xcrun', args, { encoding: 'utf8' }).trim()
export function rustRuntime () {
  const cargo = executable('cargo')
  const bin = dirname(cargo)
  const sdk = xcrun('--show-sdk-path')
  const cc = xcrun('--find', 'clang')
  const toolchain = resolve(dirname(cc), '../..')
  return {
    cargo, read: [dirname(bin), sdk, toolchain],
    env: {
      PATH: bin + ':' + dirname(cc) + ':/usr/bin:/bin', SDKROOT: sdk, CC: cc,
      CARGO_TERM_COLOR: 'never', CARGO_NET_OFFLINE: 'true', CARGO_BUILD_JOBS: '2',
      CARGO_PROFILE_DEV_DEBUG: '0', CARGO_PROFILE_TEST_DEBUG: '0', CARGO_INCREMENTAL: '0',
      RUST_TEST_THREADS: '1', RUST_BACKTRACE: '0',
    },
  }
}

export function tagPanics (source) {
  let count = 0
  const copy = source.replace(/^([ \t]*)((?:todo|unimplemented)!\()/gm, (_, indent, macro) => {
    count++
    return indent + 'eprintln!("wb-line-{}",line!()); ' + macro
  })
  assert.ok(count)
  return copy
}

const steps = [['check'], ['clippy', '--', '-D', 'warnings'], ['test'], ['build']]

export function expand (files) {
  return Object.fromEntries(Object.entries(files).map(([path, source]) => {
    if (!path.startsWith('tests/')) return [path, source]
    const expanded = source.replace(/^[ \t]*#\[ignore(?:\s*=\s*".*")?\][ \t]*$/gm, '')
    assert.ok(!expanded.includes('#[ignore'))
    return [path, expanded]
  }))
}

function summary (text) {
  const matches = [...text.matchAll(/^test result: (?:ok|FAILED)\. (\d+) passed; (\d+) failed; (\d+) ignored;/gm)]
  const sum = index => matches.reduce((n, fields) => n + Number(fields[index]), 0)
  return { passed: sum(1), failed: sum(2), ignored: sum(3) }
}

export async function oracle (files, runtime, starter) {
  const codes = [], hits = new Set()
  let counts = summary('')
  for (const args of steps) {
    const test = args[0] === 'test'
    const original = files['src/lib.rs']
    const input = test && starter ? { ...files, 'src/lib.rs': tagPanics(original) } : files
    const result = await independent(input, runtime, [runtime.cargo, ...args])
    assert.ok([0, 101].includes(result.status), result.stderr.slice(-200))
    codes.push(result.status)
    if (test) {
      counts = summary(result.stdout)
      for (const match of result.stdout.matchAll(/^wb-line-(\d+)$/gm)) {
        const row = Number(match[1])
        const col = original.split('\n')[row - 1].search(/(?:todo|unimplemented)!\(/)
        assert.ok(col >= 0)
        hits.add(row + ':' + (col + 1))
      }
    }
    if (result.status !== 0) break
  }
  return { codes, ...counts, positions: [...hits].sort() }
}

export function inspect (name, mode, variant, expected, { raw }) {
  const row = { name, mode, variant, ...expected, readable: false, accepted: null, reported: 0, matched: 0, over: false }
  let receipt
  try { receipt = JSON.parse(raw) } catch (error) {
    assert.ok(raw.length >= 20000, error.message)
    return row
  }
  assert.deepEqual(receipt.outcomes.map(r => r.exitCode), expected.codes, name + ' ' + mode)
  for (const [i, command] of receipt.outcomes.entries()) {
    assert.equal(command.program, 'cargo')
    assert.deepEqual(command.args, steps[i])
    assert.ok(!command.cancelled && !command.timedOut)
    if (command.args[0] === 'test') row.over = Buffer.byteLength(command.stdout) > 4096
  }
  row.readable = true
  row.accepted = receipt.passed
  const points = new Set(receipt.diagnostics.filter(d => d.file === 'src/lib.rs' && d.code === 'TEST' && d.line && d.column)
    .map(d => d.line + ':' + d.column))
  row.reported = points.size
  row.matched = expected.positions.filter(site => points.has(site)).length
  return row
}

export async function runRust ({ sample = false, emit = () => {} } = {}) {
  const runtime = rustRuntime(), results = []
  for (const { name, files, example } of cases()) {
    if (sample && name !== 'acronym') continue
    for (const variant of ['original', 'expanded']) {
      const base = variant === 'original' ? files : expand(files)
      for (const mode of ['starter', 'reference']) {
        const input = mode === 'starter' ? base : { ...base, 'src/lib.rs': example }
        const proof = await oracle(input, runtime, mode === 'starter')
        const row = inspect(name, mode, variant, proof, await observe(input, runtime))
        emit(row)
        results.push(row)
      }
    }
  }
  return results
}

if (process.argv[1] === import.meta.filename) {
  await runRust({ sample: process.argv.includes('--sample'), emit: row => console.log(JSON.stringify(row)) })
}
