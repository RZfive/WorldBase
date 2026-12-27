// Preserve each public library, including test-only dependencies and
// embedded Rust tests. Measure test execution separately from build success.
import assert from 'node:assert/strict'
import { parseArgs } from 'node:util'
import { independent, observe, temporary } from './compiled-cli.mjs'
import { cases as goCases, goRuntime } from './go-check.mjs'
import { cases as rustCases, expand, rustRuntime, oracle as rustTruth } from './rust-check.mjs'

export const variants = { go: ['active', 'absent', 'filtered'], rust: ['active', 'absent', 'ignored'] }

export function inputs (language, project, mode) {
  assert.ok(variants[language]?.includes(mode))
  const go = language === 'go'
  const files = { ...project.files, [go ? project.source : 'src/lib.rs']: project.example }
  if (mode === 'absent') {
    for (const name of Object.keys(files)) {
      if (go ? name.endsWith('_test.go') : name.startsWith('tests/')) delete files[name]
    }
  }
  if (mode === 'ignored') {
    // Keep unit and documentation tests inside the library unchanged.
    const expanded = expand(files)
    for (const [name, text] of Object.entries(expanded)) {
      if (!name.startsWith('tests/')) continue
      files[name] = text.replace(/^([ \t]*)#\[test\][ \t]*$/gm, '$1#[test]\n$1#[ignore]')
      assert.equal((files[name].match(/#\[ignore\]/g) ?? []).length, (text.match(/#\[test\]/g) ?? []).length)
    }
  }
  return files
}

async function goTruth (files, runtime) {
  const proof = { codes: [], passed: 0, failed: 0, ignored: 0 }
  for (const args of [['vet'], ['test', '-count=1', '-json'], ['build']]) {
    const r = await independent(files, runtime, [runtime.go, ...args, './...'])
    assert.ok([0, 1].includes(r.status), r.stderr.slice(-160))
    proof.codes.push(r.status)
    if (args[0] === 'test') {
      const events = r.stdout.trim().split('\n').map(s => JSON.parse(s))
      const count = a => events.filter(e => e.Test && e.Action === a).length
      proof.passed = count('pass')
      proof.failed = count('fail')
      proof.ignored = count('skip')
    }
    if (r.status) break
  }
  return proof
}

export function inspect (language, name, mode, proof, raw) {
  const receipt = JSON.parse(raw)
  const commands = language === 'go' ? ['vet', 'test', 'build'] : ['check', 'clippy', 'test', 'build']
  const steps = receipt.outcomes
  for (const [i, r] of steps.entries()) {
    assert.equal(r.program, language === 'go' ? 'go' : 'cargo')
    assert.equal(r.args[0], commands[i])
    assert.ok(!r.cancelled && !r.timedOut)
    assert.equal(r.exitCode, proof.codes[i], name + ' ' + mode + ' ' + commands[i])
  }
  const result = steps.find(s => s.kind === 'test')
  assert.equal(steps.length, result?.passed === false ? commands.indexOf('test') + 1 : proof.codes.length)
  const { codes, passed, failed, ignored } = proof
  const code = language === 'go' ? 'go_test_no_coverage' : 'cargo_test_no_coverage'
  return { language, name, mode, codes, passed, failed, ignored, testPassed: result?.passed ?? null,
    built: steps.at(-1)?.kind === 'build', accepted: receipt.passed, diagnostic: receipt.diagnostics.some(d => d.code === code) }
}

export async function runCoverage ({ only = '', language = '', emit = () => {} } = {}) {
  assert.ok(!language || Object.hasOwn(variants, language))
  return temporary(async cache => {
    const rows = []
    for (const lang of Object.keys(variants)) {
      if (language && language !== lang) continue
      const go = lang === 'go'
      const base = go ? goRuntime(cache) : rustRuntime()
      for (const project of go ? goCases() : rustCases()) {
        if (only && only !== project.name) continue
        for (const mode of variants[lang]) {
          const runtime = mode === 'filtered'
            ? { ...base, env: { ...base.env, GOFLAGS: base.env.GOFLAGS + ' -run=^$' } }
            : base
          const files = inputs(lang, project, mode)
          const proof = go ? await goTruth(files, runtime) : await rustTruth(files, runtime, false)
          const result = await observe(files, runtime)
          const row = inspect(lang, project.name, mode, proof, result.raw)
          rows.push(row)
          emit(row)
        }
      }
    }
    assert.ok(rows.length)
    return rows
  })
}

if (process.argv[1] === import.meta.filename) {
  const { values } = parseArgs({ options: { only: { type: 'string' }, language: { type: 'string' } } })
  await runCoverage({ ...values, emit: row => console.log(JSON.stringify(row)) })
}
