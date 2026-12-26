// Runs on ubuntu-latest after the four builds. Keep the upload job dependency-free.
import { execFileSync } from 'node:child_process'
import { createHash, createPublicKey, verify } from 'node:crypto'
import { createReadStream } from 'node:fs'
import { appendFile, readdir, readFile, stat } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { pathToFileURL } from 'node:url'
import { readReleaseNotes } from './release-notes.mjs'
import publicKeys from '../apps/electron/src/main/app-update/hot-payload-keys.json' with { type: 'json' }

const targets = [
  ['windows-build', 'win32', 'x64', '.exe'],
  ['mac-arm-build', 'darwin', 'arm64', '.dmg'],
  ['linux-build', 'linux', 'x64', '.AppImage']
]
const api = 'https://api.worldbase.world/api/admin/releases/ci'
const partSize = 8 * 1024 * 1024

async function sha256 (path) {
  const hash = createHash('sha256')
  for await (const chunk of createReadStream(path)) hash.update(chunk)
  return hash.digest('hex')
}

function readManifest (path, expected, keys, commit) {
  // Only read the two small entries. The trailing newline is part of the signature.
  const read = (entry) => execFileSync('unzip', ['-p', path, entry], { maxBuffer: 1024 * 1024 })
  const bytes = read('manifest.json')
  const manifestSig = read('manifest.sig').toString().trim()
  const valid = keys.some(key => verify(null, bytes, createPublicKey({
    key: Buffer.from(key, 'base64'), type: 'spki', format: 'der'
  }), Buffer.from(manifestSig, 'base64')))
  if (!valid) throw new Error(`Invalid manifest signature: ${path}`)
  const manifestJson = bytes.toString('utf8')
  const manifest = JSON.parse(manifestJson)
  for (const [key, value] of Object.entries(expected)) {
    if (manifest[key] !== value) throw new Error(`Wrong manifest ${key}: ${path}`)
  }
  if (!manifest.electronVersion || !/^[a-f0-9]{7,40}$/.test(manifest.gitSha) || !commit.startsWith(manifest.gitSha)) {
    throw new Error(`Missing Electron version or unexpected git SHA: ${path}`)
  }
  return { manifestJson, manifestSig }
}

export async function collectAssets (root, version, commit, keys = publicKeys) {
  const assets = []
  for (const [folder, platform, arch, ext] of targets) {
    const dir = join(root, folder)
    const files = await readdir(dir)
    for (const [kind, suffix] of [['installer', ext], ['hot_payload', '.zip']]) {
      const matches = files.filter(name => name.endsWith(suffix))
      const [name] = matches
      if (matches.length !== 1 || !name.startsWith('WorldBase') ||
          !name.slice(0, -suffix.length).split(/[\s_-]+/).includes(version)) {
        throw new Error(`Expected one WorldBase ${version} ${suffix} in ${dir}`)
      }
      const path = join(dir, name)
      const { size } = await stat(path)
      if (!size) throw new Error(`Empty asset: ${path}`)
      const digest = await sha256(path)
      const asset = { platform, kind, fileName: name.replace(/[^\w.-]+/g, '-'), size, sha256: digest }
      if (kind === 'hot_payload') {
        const sidecar = (await readFile(`${path}.sha256`, 'utf8')).trim().split(/\s+/)
        if (sidecar[0] !== digest || sidecar[1] !== name) throw new Error(`Checksum mismatch: ${name}`)
        Object.assign(asset, readManifest(path, {
          version, platform, arch, kind, channel: 'stable', appId: 'com.theworld.app', schemaVersion: 1
        }, keys, commit))
      }
      assets.push({ path, asset })
    }
  }
  return assets
}

function adminRequest (env) {
  const id = env.WORLDBASE_ADMIN_CLIENT_ID
  const secret = env.WORLDBASE_ADMIN_CLIENT_SECRET
  if (!id || !secret) throw new Error('Missing admin service token')
  return async (path, data) => {
    const part = Buffer.isBuffer(data)
    const response = await fetch(api + path, {
      method: part ? 'PUT' : 'POST',
      redirect: 'error',
      signal: AbortSignal.timeout(120_000),
      headers: {
        'CF-Access-Client-Id': id,
        'CF-Access-Client-Secret': secret,
        ...(part ? { 'Content-Length': String(data.byteLength) } : {}),
        'Content-Type': part ? 'application/octet-stream' : 'application/json'
      },
      body: part ? data : JSON.stringify(data)
    })
    const result = await response.json().catch(() => null)
    if (!response.ok || !result) {
      throw new Error(`Admin ${path.split('?')[0]} returned ${response.status}: ${result?.error || 'expected JSON'}`)
    }
    return result
  }
}

export async function uploadAsset (request, runId, { path, asset }) {
  const { fileName, size, sha256 } = asset
  const { key, uploadId, exists } = await request('/multipart/create', { runId, fileName, size, sha256 })
  if (exists && key) return { ...asset, key }
  if (!key || !uploadId) throw new Error('Invalid upload session')
  const parts = []
  try {
    for await (const chunk of createReadStream(path, { highWaterMark: partSize })) {
      const partNumber = parts.length + 1
      const query = new URLSearchParams({ key, uploadId, partNumber: String(partNumber) })
      // Only retry an individual part. Reusing its number replaces an interrupted PUT.
      for (let attempt = 1; ; attempt++) {
        try {
          const part = await request(`/multipart/part?${query}`, chunk)
          if (part.partNumber !== partNumber || !part.etag) throw new Error('Invalid uploaded part')
          parts.push(part)
          break
        } catch (error) {
          if (attempt === 3) throw error
          await sleep(attempt * 1000)
        }
      }
    }
    const completed = await request('/multipart/complete', { key, uploadId, parts })
    if (completed.key !== key) throw new Error(`Unexpected upload key for ${fileName}`)
    return { ...asset, key }
  } catch (error) {
    await request('/multipart/abort', { key, uploadId }).catch(() => {})
    throw error
  }
}

export async function stageRelease (env, root, keys, request = adminRequest(env), project) {
  const version = /^v(\d+\.\d+\.\d+)$/.exec(env.GITHUB_REF_NAME)?.[1]
  const commit = env.GITHUB_SHA
  const runId = env.GITHUB_RUN_ID
  if (!version || !/^[0-9a-f]{40}$/.test(commit) || !/^\d{1,16}$/.test(runId)) {
    throw new Error('Expected a version tag, commit and Actions run ID')
  }
  const { copy, body } = await readReleaseNotes(env.GITHUB_REF_NAME, project)
  const releaseId = Number(env.RELEASE_ID)
  if (!Number.isSafeInteger(releaseId) || releaseId < 1 || !/^[0-9a-f]{64}$/.test(env.APK_SHA256)) {
    throw new Error('Expected a GitHub draft ID and Android checksum')
  }
  const github = {
    releaseId, apkSha256: env.APK_SHA256,
    bodySha256: createHash('sha256').update(body).digest('hex')
  }
  // Validate the complete set before opening any remote uploads.
  const files = await collectAssets(root, version, commit, keys)
  const assets = []
  for (const file of files) {
    console.log(`Staging ${file.asset.fileName} (${file.asset.size} bytes)`)
    assets.push(await uploadAsset(request, runId, file))
  }
  const result = await request('/draft', { version, runId, commit, assets, copy, github })
  if (!result.ok || result.releaseId !== releaseId) throw new Error('Admin did not confirm the linked GitHub draft. Check the Admin deployment.')
  if (env.GITHUB_STEP_SUMMARY) {
    await appendFile(env.GITHUB_STEP_SUMMARY, `[在 Admin 确认发布 WorldBase v${version}](https://api.worldbase.world/releases?runId=${runId}) · 双语文案、3 个安装包和 3 个已验签热更新包，确认后同步公开 GitHub Release。\n`)
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  await stageRelease(process.env, resolve('dist-artifacts'))
}
