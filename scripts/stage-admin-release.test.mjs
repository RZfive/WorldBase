import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createHash, generateKeyPairSync } from 'node:crypto'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { collectAssets, stageRelease, uploadAsset } from './stage-admin-release.mjs'
import { fileURLToPath } from 'node:url'

const project = fileURLToPath(new URL('..', import.meta.url))
const app = JSON.parse(await readFile(join(project, 'apps/electron/package.json'), 'utf8'))
const commit = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: project, encoding: 'utf8' }).trim()

test('the real packager produces a verifiable desktop draft before any uploads', async t => {
  const root = await mkdtemp(join(tmpdir(), 'worldbase-stage-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const source = join(root, 'resources')
  await mkdir(join(source, 'app.asar.unpacked'), { recursive: true })
  await mkdir(join(source, 'harness'))
  await writeFile(join(source, 'app.asar'), 'test')
  await writeFile(join(source, 'harness/server'), 'test')
  const { privateKey, publicKey } = generateKeyPairSync('ed25519')
  const keys = [publicKey.export({ type: 'spki', format: 'der' }).toString('base64')]
  const signingKey = privateKey.export({ type: 'pkcs8', format: 'der' }).toString('base64')
  for (const [folder, platform, arch, name] of [
    ['windows-build', 'win32', 'x64', `WorldBase Setup ${app.version}.exe`],
    ['mac-arm-build', 'darwin', 'arm64', `WorldBase-${app.version}-arm64.dmg`],
    ['linux-build', 'linux', 'x64', `WorldBase-${app.version}.AppImage`]
  ]) {
    const output = join(root, folder)
    await mkdir(output)
    await writeFile(join(output, name), platform)
    await writeFile(join(output, 'latest.yml'), 'ignore')
    execFileSync(process.execPath, [
      'apps/electron/scripts/build-hot-payload.mjs', `--source=${source}`, `--output=${output}`,
      `--platform=${platform}`, `--arch=${arch}`, '--require-signature'
    ], { cwd: project, env: { ...process.env, HOT_PAYLOAD_PRIVATE_KEY: signingKey } })
  }

  let draft
  const env = { GITHUB_REF_NAME: `v${app.version}`, GITHUB_SHA: commit, GITHUB_RUN_ID: '321' }
  const request = async (path, data) => {
    if (path === '/draft') {
      draft = data
      return { ok: true }
    }
    assert.equal(path, '/multipart/create')
    return { key: data.fileName, exists: true }
  }
  await stageRelease(env, root, keys, request)
  assert.equal(draft.assets.length, 6)
  assert.equal(draft.assets[0].fileName, `WorldBase-Setup-${app.version}.exe`)
  assert.equal(draft.assets[0].sha256, createHash('sha256').update('win32').digest('hex'))
  assert.ok(draft.assets[1].manifestJson.endsWith('\n'))
  assert.equal(draft.assets[2].platform, 'darwin')
  assert.equal(draft.assets[4].platform, 'linux')
  await assert.rejects(collectAssets(root, app.version, commit), /Invalid manifest signature/)
  const sidecar = join(root, 'linux-build', `WorldBase-hot-${app.version}-linux-x64.zip.sha256`)
  await writeFile(sidecar, 'bad')
  await assert.rejects(stageRelease(env, root, keys, () => assert.fail('unexpected upload')), /Checksum mismatch/)
  await writeFile(join(root, 'windows-build', `WorldBase-${app.version}.exe`), 'duplicate')
  await assert.rejects(collectAssets(root, app.version, commit, keys), /Expected one/)
})

test('multipart upload retries a failed part and aborts an incomplete session', async t => {
  const root = await mkdtemp(join(tmpdir(), 'worldbase-parts-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const path = join(root, 'test.bin')
  const size = 8 * 1024 * 1024 + 123
  await writeFile(path, Buffer.alloc(size, 5))
  const input = { path, asset: { size, fileName: 'test.bin' } }
  const chunks = []
  let aborted = false
  await assert.rejects(uploadAsset(async (route, data) => {
    if (route === '/multipart/create') return { key: 'key', uploadId: 'upload' }
    if (route.startsWith('/multipart/part?')) {
      const partNumber = Number(new URL(route, 'https://example.test').searchParams.get('partNumber'))
      chunks.push([partNumber, data.length])
      if (chunks.length === 1) throw new Error('network')
      return { partNumber, etag: String(partNumber) }
    }
    if (route === '/multipart/complete') {
      assert.deepEqual(data.parts.map(p => p.partNumber), [1, 2])
      throw new Error('complete failed')
    }
    assert.equal(route, '/multipart/abort')
    aborted = true
  }, '321', input), /complete failed/)
  assert.equal(aborted, true)
  assert.deepEqual(chunks, [[1, size - 123], [1, size - 123], [2, 123]])
})
