import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, join } from 'node:path'
import { test } from 'node:test'
import { checkReleaseTag, prepareGithubDraft } from './github-release.mjs'
import { readReleaseNotes } from './release-notes.mjs'

const tag = 'v1.7.14'
const sha = 'a'.repeat(40)
const { title, body } = await readReleaseNotes(tag)
const draft = { databaseId: 42, tagName: tag, name: title, body, isDraft: true }
const digest = data => createHash('sha256').update(data).digest('hex')

function fixture (t) {
  const root = mkdtempSync(join(tmpdir(), 'worldbase-github-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const output = join(root, 'outputs')
  const env = { GITHUB_REF_NAME: tag, GITHUB_SHA: sha, GITHUB_OUTPUT: output }
  const files = [
    ['windows-build', 'WorldBase Setup 1.7.14.exe'],
    ['mac-arm-build', 'WorldBase-1.7.14-arm64.dmg'],
    ['linux-build', 'WorldBase-1.7.14.AppImage'],
    ['android-arm64-apk', 'app-arm64-v8a-release.apk']
  ].map(([dir, name]) => {
    mkdirSync(join(root, dir))
    const path = join(root, dir, name)
    writeFileSync(path, dir)
    return path
  })
  writeFileSync(join(root, 'windows-build', 'WorldBase-hot-1.7.14-win32-x64.zip'), 'private')
  writeFileSync(`${files[3]}.sha256`, `${digest('android-arm64-apk')}  build/${basename(files[3])}\n`)
  const assets = files.map(path => ({
    name: basename(path).replaceAll(' ', '.'), state: 'uploaded', digest: `sha256:${digest(readFileSync(path))}`
  }))
  const remote = { head: sha, draft: null, assets: [], writes: [] }
  function run (args, input) {
    const [cmd, verb, ref, ...rest] = args
    if (cmd === 'api') {
      if (verb === '--method') {
        assert.equal(ref, 'DELETE')
        assert.ok(rest[0].endsWith('/releases/assets/87'))
        remote.assets = remote.assets.filter(asset => asset.id !== 87)
        remote.writes.push('delete-starter')
        return
      }
      if (verb.endsWith(`/git/ref/tags/${tag}`)) {
        return JSON.stringify({ ref: `refs/tags/${tag}`, object: { type: 'commit', sha: remote.head } })
      }
      assert.match(verb, /\/releases\/42\/assets\b/)
      return JSON.stringify(remote.assets)
    }
    assert.equal(cmd, 'release')
    assert.equal(ref, tag)
    if (verb === 'view') {
      if (remote.error) throw remote.error
      if (!remote.draft) throw Object.assign(new Error('gh failed'), { stderr: 'release not found\n' })
      return JSON.stringify(remote.draft)
    }
    remote.writes.push(verb)
    if (verb === 'create') {
      assert.ok(rest.includes('--draft') && rest.includes('--verify-tag'))
      assert.ok(!rest.some(arg => arg === '--target' || arg.startsWith('--target=')))
      assert.equal(rest[rest.indexOf('--title') + 1], title)
      assert.equal(rest[rest.indexOf('--notes-file') + 1], '-')
      assert.equal(input, body)
      remote.draft = { ...draft, body: input.replaceAll('\n', '\r\n') + '\r\n' }
      if (remote.moveDuringCreate) remote.head = 'b'.repeat(40)
      return
    }
    assert.equal(verb, 'upload')
    remote.paths = rest
    if (!remote.dropUpload) {
      for (const path of rest) {
        assert.ok(files.includes(path), `unexpected upload argument ${path}`)
        remote.assets.push(assets[files.indexOf(path)])
      }
    }
  }
  return { files, assets, output, remote, prepare: () => prepareGithubDraft(env, root, run) }
}

test('creates a bilingual draft via stdin, uploads only four installers and reports verified outputs', async t => {
  const { prepare, files, remote, output } = fixture(t)
  const apkSha256 = digest('android-arm64-apk')
  assert.deepEqual(await prepare(), { releaseId: 42, apkSha256 })
  assert.deepEqual(remote.writes, ['create', 'upload'])
  assert.deepEqual(remote.paths, files)
  assert.equal(readFileSync(output, 'utf8'), `release_id=42\napk_sha256=${apkSha256}\n`)
})

test('a tag moved during draft creation cannot receive assets or an Admin handoff', async t => {
  const { prepare, remote, output } = fixture(t)
  remote.moveDuringCreate = true
  await assert.rejects(prepare(), /moved/)
  assert.deepEqual(remote.writes, ['create'])
  assert.equal(existsSync(output), false)
})

test('reruns upload only missing installers and leave a complete draft untouched', async t => {
  const { prepare, files, assets, remote } = fixture(t)
  remote.draft = draft
  remote.assets = [assets[2], assets[0]]
  await prepare()
  assert.deepEqual(remote.paths, [files[1], files[3]])
  assert.equal((await prepare()).releaseId, 42)
  assert.deepEqual(remote.writes, ['upload'])
})

test('an annotated tag resolves through its exact Git object, including nested tags', () => {
  const first = 'b'.repeat(40)
  const second = 'c'.repeat(40)
  const responses = {
    [`ref/tags/${tag}`]: { ref: `refs/tags/${tag}`, object: { type: 'tag', sha: first } },
    [`tags/${first}`]: { sha: first, object: { type: 'tag', sha: second } },
    [`tags/${second}`]: { sha: second, object: { type: 'commit', sha } }
  }
  const run = ([cmd, path]) => {
    assert.equal(cmd, 'api')
    assert.ok(path.startsWith('repos/{owner}/{repo}/git/'))
    return JSON.stringify(responses[path.slice('repos/{owner}/{repo}/git/'.length)])
  }
  assert.equal(checkReleaseTag(tag, sha, run), sha)
  assert.throws(() => checkReleaseTag(tag, second, run), /moved/)
  responses[`tags/${second}`].object = { type: 'tree', sha }
  assert.throws(() => checkReleaseTag(tag, sha, run), /commit/)
  responses[`tags/${second}`].object = { type: 'tag', sha: first }
  assert.throws(() => checkReleaseTag(tag, sha, run), /commit/)
  responses[`tags/${first}`].sha = second
  assert.throws(() => checkReleaseTag(tag, sha, run), /Unexpected tag object/)
  responses[`ref/tags/${tag}`].object.sha = '../other'
  assert.throws(() => checkReleaseTag(tag, sha, run), /Invalid tag object/)
  responses[`ref/tags/${tag}`].ref = `refs/heads/${tag}`
  assert.throws(() => checkReleaseTag(tag, sha, run), /Unexpected release ref/)
})

test('moved tags, service errors, public releases and edited drafts cannot be replaced by a rerun', async t => {
  const { prepare, remote, output } = fixture(t)
  remote.head = 'b'.repeat(40)
  await assert.rejects(prepare(), /moved/)
  remote.head = sha
  remote.error = Object.assign(new Error('forbidden'), { stderr: 'HTTP 403' })
  await assert.rejects(prepare(), /forbidden/)
  delete remote.error
  for (const patch of [{ isDraft: false }, { isPrerelease: true }, { tagName: 'v9.9.9' }, { databaseId: null }, { name: 'edit' }, { body: 'edit' }]) {
    remote.draft = { ...draft, ...patch }
    await assert.rejects(prepare(), /unpublished|differs/)
  }
  assert.deepEqual(remote.writes, [])
  assert.equal(existsSync(output), false)
})

test('conflicting files and incomplete uploads never emit an Admin handoff', async t => {
  const { prepare, remote, assets, output } = fixture(t)
  remote.draft = draft
  for (const invalid of [[assets[0], assets[0]], [{ ...assets[0], state: 'starter' }],
    [{ ...assets[0], digest: assets[1].digest }], [{ ...assets[0], name: 'hot.zip' }]]) {
    remote.assets = invalid
    await assert.rejects(prepare(), /Unexpected or different/)
  }
  assert.deepEqual(remote.writes, [])
  remote.assets = []
  remote.dropUpload = true
  await assert.rejects(prepare(), /incomplete/)
  assert.equal(existsSync(output), false)
})

test('duplicate, empty or missing local installers stop before draft creation', async t => {
  const { prepare, files, remote } = fixture(t)
  const duplicate = files[0] + '.exe'
  writeFileSync(duplicate, 'duplicate')
  await assert.rejects(prepare(), /Expected one .exe/)
  rmSync(duplicate)
  writeFileSync(files[0], '')
  await assert.rejects(prepare(), /Empty installer/)
  rmSync(files[0])
  await assert.rejects(prepare(), /Expected one .exe/)
  assert.deepEqual(remote.writes, [])
})

test('the Android installer must match the checksum from its build job', async t => {
  const { prepare, files, remote, output } = fixture(t)
  writeFileSync(files[3], 'corrupt')
  await assert.rejects(prepare(), /Android checksum mismatch/)
  assert.deepEqual(remote.writes, [])
  assert.equal(existsSync(output), false)
})

test('an interrupted upload can replace an empty starter without clobbering a finished installer', async t => {
  const { prepare, files, assets, remote } = fixture(t)
  remote.draft = draft
  remote.assets = [{ ...assets[0], id: 87, state: 'starter', size: 0 }, ...assets.slice(1)]
  await prepare()
  assert.deepEqual(remote.paths, [files[0]])
  assert.deepEqual(remote.writes, ['delete-starter', 'upload'])
})
