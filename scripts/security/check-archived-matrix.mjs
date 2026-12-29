// Historical experiments seal the auditor itself and the C24 evaluator.
// Run this offline suite in a temporary tree without resetting the current
// harness or changing any published checksums. Run today's harness separately.
import { createHash } from 'node:crypto'
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { spawnSync } from 'node:child_process'
import { gunzipSync } from 'node:zlib'
import assert from 'node:assert/strict'

const repo = resolve(import.meta.dirname, '../..')
const archive = join(repo, 'docs/evals/agent-reliability-2026-12-26')
const harness = 'harness-rs/crates/core/tests/harness_eval.rs'
// git show a3a50290:harness-rs/crates/core/tests/harness_eval.rs | gzip -n
const original = gunzipSync(readFileSync(join(archive, 'harness-eval-c24.rs.gz')), { maxOutputLength: 100000 })
const manifest = JSON.parse(readFileSync(join(archive, 'manifest.json'), 'utf8'))
assert.equal(createHash('sha256').update(original).digest('hex'), manifest.c24Sources[harness])

const tree = mkdtempSync(join(tmpdir(), 'worldbase-history-'))
try {
  mkdirSync(dirname(join(tree, harness)), { recursive: true })
  writeFileSync(join(tree, harness), original)
  cpSync(join(repo, 'scripts'), join(tree, 'scripts'), { recursive: true })
  const fixtures = join(repo, '.tmp/agent-matrix')
  if (existsSync(fixtures)) {
    mkdirSync(join(tree, '.tmp'))
    symlinkSync(fixtures, join(tree, '.tmp/agent-matrix'), 'junction')
  }
  for (const name of ['apps', 'docs', 'benchmarks', 'packages']) {
    symlinkSync(join(repo, name), join(tree, name), 'junction')
  }
  for (const file of ['README.md', 'README.en.md']) cpSync(join(repo, file), join(tree, file))
  const suite = join(tree, 'scripts/agent-matrix')
  const tests = readdirSync(suite).filter(file => file.endsWith('.test.mjs')).map(file => join(suite, file))
  const env = { ...process.env }
  delete env.WORLDBASE_BENCH_BIN
  const run = spawnSync(process.execPath, ['--test', '--test-concurrency=3', ...tests], {
    cwd: tree, env, stdio: 'inherit'
  })
  if (run.error) throw run.error
  process.exitCode = run.status ?? 1
} finally {
  rmSync(tree, { recursive: true, force: true })
}
