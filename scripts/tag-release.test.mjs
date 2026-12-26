import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import { copyFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { test } from 'node:test'

const tag = 'v1.7.14'
const doc = `docs/releases/${tag}.md`
const ref = `refs/tags/${tag}`

function fixture (t) {
  const root = mkdtempSync(join(tmpdir(), 'worldbase-tag-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const cwd = join(root, 'project')
  const remote = join(root, 'remote.git')
  mkdirSync(cwd)
  const env = {
    ...Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith('GIT_'))),
    GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: join(root, 'empty'), GIT_ALLOW_PROTOCOL: 'file'
  }
  const git = (...args) => execFileSync('git', args, { cwd, env, encoding: 'utf8' }).trim()
  const remoteRefs = () => git('-C', remote, 'for-each-ref', '--format=%(objectname) %(refname)')
  function run (status, ...args) {
    const result = spawnSync(process.execPath, ['scripts/tag-release.mjs', ...args], { cwd, env, encoding: 'utf8' })
    assert.equal(result.status, status, result.stdout + result.stderr)
    return result.stdout + result.stderr
  }
  function write (name, data) {
    const file = join(cwd, name)
    mkdirSync(dirname(file), { recursive: true })
    if (data === undefined) copyFileSync(new URL(`../${name}`, import.meta.url), file)
    else writeFileSync(file, data)
  }
  function commit (message) {
    git('add', '.')
    git('commit', '-qm', message)
    return git('rev-parse', 'HEAD')
  }
  git('init', '-q')
  git('init', '--bare', '-q', remote)
  git('config', 'user.name', 'Tester')
  git('config', 'user.email', 'tester@example.test')
  git('remote', 'add', 'origin', remote)
  for (const file of ['scripts/tag-release.mjs', 'scripts/release-notes.mjs', 'scripts/bump-version.mjs', doc]) write(file)
  for (const file of ['package.json', 'apps/electron/package.json']) write(file, JSON.stringify({ version: '1.7.14' }, null, 2))
  write('harness-rs/Cargo.toml', 'version = "1.7.14"')
  write('apps/mobile/pubspec.yaml', 'version: 1.7.14+10714')
  const head = commit('prepare')
  return { git, write, commit, run, remoteRefs, head }
}

test('dry run works offline and push sends only the validated tag, including on retry', t => {
  const { git, run, remoteRefs, head } = fixture(t)
  git('remote', 'rename', 'origin', 'offline')
  assert.match(run(0, '--dry-run'), /v1\.7\.14/)
  assert.equal(git('tag'), '')
  run(1)
  assert.equal(git('tag'), '')
  git('remote', 'rename', 'offline', 'origin')
  git('tag', '-a', 'other', '-m', 'unrelated')
  git('config', 'push.followTags', 'true')
  run(0)
  run(0)
  assert.equal(remoteRefs(), `${head} ${ref}`)
  assert.equal(git('rev-parse', ref), head)
})

test('invalid arguments, uncommitted notes, placeholders and version drift stop before pushing', t => {
  const { git, write, commit, run, remoteRefs } = fixture(t)
  run(1, '--force')
  write(doc, '{{placeholder}}')
  assert.match(run(1), /未提交/)
  commit('placeholder')
  assert.match(run(1), /placeholder/i)
  git('rm', doc)
  commit('missing')
  write(doc)
  assert.match(run(1), /TEMPLATE/)
  write('harness-rs/Cargo.toml', 'version = "1.7.13"')
  commit('drift')
  assert.match(run(1), /1\.7\.13/)
  assert.equal(git('tag'), '')
  assert.equal(remoteRefs(), '')
})

test('conflicting local and remote tags are never moved', t => {
  const { git, write, commit, run, remoteRefs, head } = fixture(t)
  git('tag', tag)
  write('file', 'later commit')
  commit('newer')
  assert.match(run(1), /拒绝覆盖/)
  assert.equal(git('rev-parse', ref), head)
  assert.equal(remoteRefs(), '')
  git('push', '-q', 'origin', ref)
  git('tag', '-d', tag)
  run(1)
  assert.equal(git('tag'), '')
  assert.equal(remoteRefs(), `${head} ${ref}`)
})

test('a matching annotated tag retains its identity on origin', t => {
  const { git, run, remoteRefs } = fixture(t)
  git('tag', '-a', tag, '-m', 'already reviewed')
  const original = git('rev-parse', ref)
  run(0)
  assert.equal(remoteRefs(), `${original} ${ref}`)
  assert.equal(git('rev-parse', ref), original)
})
