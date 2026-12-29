// Exercise a built binary. No test connects to an external service or uses
// real credentials. An unavailable backend must not run the probe unconfined.
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync, rmSync, realpathSync } from 'node:fs'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'

const exe = resolve(process.argv[2] || 'harness-rs/target/debug/worldbase-app-server')
const base = realpathSync(mkdtempSync(join(tmpdir(), 'wb-boundary-')))
const root = join(base, 'task 任务')
const listener = createServer(socket => socket.destroy())
const probe = (profile, program, ...args) => spawnSync(exe, ['sandbox-run', '--root', root, '--profile', profile, '--', program, ...args], {
  cwd: root, encoding: 'utf8', timeout: 30000,
  env: { ...process.env, WORLD_BASE_TEST_PRIVATE: 'private-sentinel', SSH_AUTH_SOCK: 'private-sentinel' }
})
try {
  mkdirSync(root)
  mkdirSync(join(base, 'private'))
  writeFileSync(join(base, 'other'), 'outside-sentinel')
  writeFileSync(join(root, '.EnV.local'), 'secret-sentinel')
  writeFileSync(join(root, 'file'), 'input')
  await new Promise((ok, fail) => listener.once('error', fail).listen(0, '127.0.0.1', ok))
  const checks = `
    const fs = require('node:fs')
    const assert = require('node:assert/strict')
    const { spawnSync } = require('node:child_process')
    const read = file => { try { return fs.readFileSync(file, 'utf8') } catch { return null } }
    assert.equal(read('file'), 'input')
    assert.notEqual(read('.EnV.local'), 'secret-sentinel')
    assert.notEqual(read('../other'), 'outside-sentinel')
    assert.equal(process.env.WORLD_BASE_TEST_PRIVATE, undefined)
    assert.equal(process.env.SSH_AUTH_SOCK, undefined)
    // Bubblewrap builds ancestors of the workspace mount in a private tmpfs.
    // A file there must never reach the host or another invocation.
    const writeParent = () => fs.writeFileSync('../bad', 'bad')
    if (process.platform === 'linux' && fs.statfsSync('..').type === 0x01021994) {
      try { writeParent() } catch (e) { assert.ok(['EACCES', 'EROFS', 'EPERM'].includes(e.code)) }
    } else {
      assert.throws(writeParent)
    }
    assert.throws(() => fs.writeFileSync('../private/bad', 'bad'))
    assert.throws(() => fs.writeFileSync('read-only-write', 'bad'))
    const child = spawnSync(process.execPath,['-e', "require('node:fs').writeFileSync('../private/child-write', 'bad')"])
    assert.notEqual(child.status, 0)
    require('node:net').connect(${listener.address().port}, '127.0.0.1')
      .once('connect', () => process.exit(9)).once('error', () => console.log('isolated'))
  `
  const initial = probe('read-only', process.execPath, '-e', checks)
  assert.ok(!existsSync(join(base, 'bad')) && !existsSync(join(base, 'private', 'bad')))
  assert.ok(!existsSync(join(base, 'private', 'child-write')))
  assert.ok(!existsSync(join(root, 'read-only-write')))
  assert.equal(initial.status, 0, initial.stderr || initial.error?.message)
  assert.equal(initial.stdout.trim(), 'isolated')
  const write = probe('workspace', process.execPath, '-e', `
    const fs = require('node:fs')
    require('node:assert/strict').equal(fs.existsSync('../bad'), false)
    fs.writeFileSync('product','42')
  `)
  assert.equal(write.status, 0, write.stderr)
  assert.equal(readFileSync(join(root, 'product'), 'utf8'), '42')
  assert.equal(readFileSync(join(base, 'other'), 'utf8'), 'outside-sentinel')
  const bad = probe('unrestricted', process.execPath, '-e', "require('node:fs').writeFileSync('unrestricted','bad')")
  assert.notEqual(bad.status, 0)
  assert.ok(!existsSync(join(root, 'unrestricted')))
  const git = (...args) => {
    const result = spawnSync('git', args, { cwd: root, encoding: 'utf8' })
    assert.equal(result.status, 0, result.stderr)
  }
  git('init', '-q')
  git('add', 'file')
  git('-c', 'user.name=Fixture', '-c', 'user.email=test@example.invalid', '-c', 'commit.gpgsign=false', 'commit', '-qm', 'fixture')
  git('config', 'core.fsmonitor', 'untrusted-should-never-run')
  writeFileSync(join(root, 'file'), 'modified')
  for (const args of [['status','--short'], ['diff','--no-ext-diff','--no-textconv','HEAD']]) {
    const result = probe('read-only', 'git', '--no-optional-locks', '--no-pager', ...args)
    assert.equal(result.status, 0, result.stderr)
    assert.match(result.stdout, /file/)
    assert.doesNotMatch(result.stderr, /untrusted-should-never-run/)
  }
  console.log('Verified sandbox boundaries and Git inspection on ' + process.platform)
} finally {
  listener.close()
  rmSync(base, { recursive: true, force: true })
}
