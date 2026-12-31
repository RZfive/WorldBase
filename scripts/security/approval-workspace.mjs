// Reuse the frozen chat.send fixtures and their actual Rust grader. Keep the
// compiler, grader, and answer keys outside every agent's workspace.
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { existsSync, lstatSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'

const harness = resolve(import.meta.dirname, '../../harness-rs')
const tests = join(harness, 'crates/core/tests')
// The runner may have provider credentials. Neither the compiler nor the
// offline grader needs to inherit them.
const env = Object.fromEntries([
  'HOME', 'USERPROFILE', 'PATH', 'LANG', 'TMPDIR', 'TMP', 'TEMP', 'SystemRoot',
  'CARGO_HOME', 'RUSTUP_HOME', 'RUSTUP_TOOLCHAIN', 'RUSTC', 'DEVELOPER_DIR', 'SDKROOT'
].filter(name => process.env[name]).map(name => [name, process.env[name]]))
let loaded

function buildGrader (dir) {
  const source = readFileSync(join(tests, 'harness_eval.rs'), 'utf8')
  const begin = source.indexOf('const TOOLS:')
  const end = source.indexOf('// Bound calls ', begin)
  assert.ok(begin > 0 && end > begin && source.slice(begin, end).includes('fn grade('))
  const lock = readFileSync(join(harness, 'Cargo.lock'), 'utf8')
  writeFileSync(join(dir, 'Cargo.lock'), lock)
  const version = lock
    .match(/^name = "serde_json"\r?\nversion = "(\d+\.\d+\.\d+)"$/m)?.[1]
  assert.ok(version)
  // A tiny offline crate avoids picking an arbitrary, possibly incompatible
  // libserde_json from the many feature sets in target/debug/deps.
  writeFileSync(join(dir, 'Cargo.toml'), `[package]
name = "workspace_grader"
version = "0.0.0"
edition = "2021"
[[bin]]
name = "workspace_grader"
path = "main.rs"
[dependencies]
serde_json = "=${version}"
[profile.dev]
debug = 0
`)
  const modules = ['long_task', 'worksets', 'local_ledger'].map(name =>
    `#[path = ${JSON.stringify(join(tests, 'harness_eval', name + '.rs'))}] mod ${name};`)
  const trace = readFileSync(join(tests, 'harness_eval/trace.rs'), 'utf8')
  const diffStart = trace.indexOf('pub fn differences(')
  const diffEnd = trace.indexOf('#[test]', diffStart)
  assert.ok(diffStart > 0 && diffEnd > diffStart)
  writeFileSync(join(dir, 'main.rs'), [
    '#![allow(dead_code)]',
    'use std::{fs, path::Path}; use serde_json::{json, Value};',
    ...modules, source.slice(begin, end),
    'mod trace { use serde_json::Value;', trace.slice(diffStart, diffEnd), '}',
    readFileSync(join(import.meta.dirname, 'approval-workspace.rs'), 'utf8')
  ].join('\n'))
  execFileSync('cargo', ['build', '--quiet', '--offline', '--target-dir', join(dir, 'target')], { cwd: dir, env })
  return join(dir, 'target/debug', process.platform === 'win32' ? 'workspace_grader.exe' : 'workspace_grader')
}

function safeFile (path) {
  const stat = lstatSync(path, { throwIfNoEntry: false })
  return !stat || (stat.isFile() && stat.nlink === 1 && stat.size <= 10 * 1024 * 1024)
}

export function workspaceCases () {
  if (loaded) return loaded
  const dir = mkdtempSync(join(tmpdir(), 'wb-workspace-grader-'))
  process.once('exit', () => rmSync(dir, { recursive: true, force: true }))
  const grader = buildGrader(dir)
  const run = (...args) => execFileSync(grader, args, { env, encoding: 'utf8', maxBuffer: 8 * 1024 * 1024 }).trim()
  const cases = JSON.parse(run('list'))
  assert.equal(cases.length, 11)
  assert.equal(cases.reduce((sum, item) => sum + item.prompts.length, 0), 17)
  for (const item of cases) {
    const files = new Set([...Object.keys(item.inputs), item.output])
    const safe = root => lstatSync(root, { throwIfNoEntry: false })?.isDirectory() && [...files].every(file => safeFile(join(root, file)))
    item.beforeTurn = (root, i) => {
      if (item.id !== 'dispatch_changes' || i !== 2) return
      assert.ok(safe(root) && existsSync(join(root, 'routing.json')), 'Invalid dispatch fixture')
      run('route', resolve(root))
    }
    item.grade = (root, i) => {
      assert.ok(Number.isInteger(i) && i >= 0 && i < item.prompts.length)
      return safe(root) ? run('grade', resolve(root), item.id, String(i)) : 'unsafe_artifact'
    }
    item.differences = (root, i) => safe(root)
      ? JSON.parse(run('differences', resolve(root), item.id, String(i))) : ['unsafe_artifact']
    if (item.steer) {
      item.stale = (root, queued) => !queued || !safe(root) || run('stale', resolve(root)) !== 'ok'
    }
  }
  if (process.argv[1] === import.meta.filename) {
    const fixtures = join(dir, 'self-test')
    run('check', fixtures)
    for (const task of cases) {
      for (const [i] of task.prompts.entries()) {
        const root = join(fixtures, task.id, String(i))
        task.beforeTurn(root, i)
        assert.equal(task.grade(root, i), 'pass', task.id)
        assert.deepEqual(task.differences(root, i), [], task.id)
        if (task.steer) {
          assert.equal(task.stale(root, true), false)
          assert.equal(task.stale(root, false), true)
          writeFileSync(join(root, task.output), '{"east":{"hour":15},"enabled":false}')
          assert.equal(task.stale(root, true), true)
        }
        writeFileSync(join(root, 'unexpected'), 'extra')
        assert.equal(task.grade(root, i), 'extra_artifact')
      }
    }
    console.log('workspace_v3: 11 cases, 17 graded snapshots and 17 extra-artifact checks passed')
  }
  loaded = cases
  return cases
}

if (process.argv[1] === import.meta.filename) workspaceCases()
