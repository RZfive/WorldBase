// Keep the release job dependency-free and pass Markdown as stdin, never as shell code.
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { createReadStream } from 'node:fs'
import { appendFile, readdir, readFile, stat } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { readReleaseNotes } from './release-notes.mjs'

const installers = [
  ['windows-build', '.exe'], ['mac-arm-build', '.dmg'],
  ['linux-build', '.AppImage'], ['android-arm64-apk', '.apk']
]

async function collectInstallers (root) {
  return Promise.all(installers.map(async ([folder, ext]) => {
    const dir = join(root, folder)
    const names = (await readdir(dir)).filter(name => name.endsWith(ext))
    if (names.length !== 1) throw new Error(`Expected one ${ext} installer in ${dir}`)
    const path = join(dir, names[0])
    if (!(await stat(path)).size) throw new Error(`Empty installer: ${path}`)
    const hash = createHash('sha256')
    for await (const chunk of createReadStream(path)) hash.update(chunk)
    const sha256 = hash.digest('hex')
    if (ext === '.apk' && (await readFile(`${path}.sha256`, 'utf8')).trim().split(/\s+/)[0] !== sha256) {
      throw new Error('Android checksum mismatch')
    }
    return { path, ext, sha256 }
  }))
}

function gh (args, input) {
  return execFileSync('gh', args, { encoding: 'utf8', input, stdio: 'pipe' })
}

// Read the exact ref. GitHub's commits/tags/<name> can return 422 for an
// annotated tag, and looking up a bare name could match a same-named branch.
export function checkReleaseTag (tag, expected, run = gh) {
  if (!/^v\d+\.\d+\.\d+$/.test(tag) || !/^[a-f0-9]{40}$/.test(expected)) {
    throw new Error('Invalid release tag or commit')
  }
  const get = path => JSON.parse(run(['api', `repos/{owner}/{repo}/git/${path}`]))
  const ref = get(`ref/tags/${tag}`)
  if (ref.ref !== `refs/tags/${tag}`) throw new Error('Unexpected release ref')
  let target = ref.object
  for (let i = 0; i < 5 && target?.type === 'tag'; i++) {
    if (!/^[a-f0-9]{40}$/.test(target.sha)) throw new Error('Invalid tag object ID')
    const annotation = get(`tags/${target.sha}`)
    if (annotation.sha !== target.sha) throw new Error('Unexpected tag object')
    target = annotation.object
  }
  if (target?.type !== 'commit' || target.sha !== expected) throw new Error(`Release tag ${tag} moved or does not resolve to the build commit`)
  return target.sha
}

export async function prepareGithubDraft (env, root, run = gh, project) {
  const tag = env.GITHUB_REF_NAME
  const { title, body } = await readReleaseNotes(tag, project)
  const files = await collectInstallers(root)
  const repo = 'repos/{owner}/{repo}'
  checkReleaseTag(tag, env.GITHUB_SHA, run)

  const view = () => JSON.parse(run(['release', 'view', tag, '--json', 'databaseId,isDraft,isPrerelease,name,body,tagName']))
  let release
  try {
    release = view()
  } catch (error) {
    if (!/release not found/i.test(error.stderr ?? '')) throw error
    // The push already created the tag. --target is for creating a new ref and
    // can require workflow write access if main changed while CI was building.
    run(['release', 'create', tag, '--draft', '--verify-tag', '--title', title, '--notes-file', '-'], body)
    release = view()
  }
  const releaseId = release.databaseId
  if (!release.isDraft || release.isPrerelease || release.tagName !== tag || !Number.isSafeInteger(releaseId) || releaseId < 1) {
    throw new Error(`Expected an unpublished GitHub draft for ${tag}`)
  }
  if (release.name !== title || release.body?.replace(/\r\n/g, '\n').trim() !== body) {
    throw new Error(`Draft differs from docs/releases/${tag}.md. Check the existing draft before retrying.`)
  }
  // Recheck the exact ref after resolving the draft, before touching any assets.
  checkReleaseTag(tag, env.GITHUB_SHA, run)

  // Resume interrupted uploads. Do not overwrite a reviewed build on rerun.
  const expected = new Map(files.map(file => [file.ext, file]))
  const assets = () => JSON.parse(run(['api', `${repo}/releases/${releaseId}/assets?per_page=100`]))
  function checkAssets (uploaded) {
    const missing = new Map(expected)
    for (const asset of uploaded) {
      const ext = asset.name.slice(asset.name.lastIndexOf('.'))
      const file = missing.get(ext)
      if (!file || asset.state !== 'uploaded' || asset.digest !== `sha256:${file.sha256}`) {
        throw new Error(`Unexpected or different GitHub asset: ${asset.name}`)
      }
      missing.delete(ext)
    }
    return Array.from(missing.values(), file => file.path)
  }
  // GitHub may leave a zero-byte starter after an upload returns HTTP 502.
  // Only discard these placeholders on a verified draft, never a completed asset.
  const uploaded = assets()
  const starters = uploaded.filter(asset => asset.state === 'starter' && asset.size === 0 &&
    Number.isSafeInteger(asset.id) && asset.id > 0 && expected.has(asset.name.slice(asset.name.lastIndexOf('.'))))
  const missing = checkAssets(uploaded.filter(asset => !starters.includes(asset)))
  for (const asset of starters) run(['api', '--method', 'DELETE', `${repo}/releases/assets/${asset.id}`])
  if (missing.length) {
    run(['release', 'upload', tag, ...missing])
    if (checkAssets(assets()).length) throw new Error('GitHub installer upload incomplete')
  }
  const apkSha256 = expected.get('.apk').sha256
  if (env.GITHUB_OUTPUT) await appendFile(env.GITHUB_OUTPUT, `release_id=${releaseId}\napk_sha256=${apkSha256}\n`)
  return { releaseId, apkSha256 }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  if (process.argv[2] === '--check-tag') {
    checkReleaseTag(process.env.GITHUB_REF_NAME, process.env.GITHUB_SHA)
    console.log('Validated release tag against the workflow commit')
  } else {
    await prepareGithubDraft(process.env, resolve('dist-artifacts'))
  }
}
