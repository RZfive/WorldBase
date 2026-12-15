import { createRequire } from 'node:module'
import nodeFs from 'node:fs/promises'
import path from 'node:path'
import type { HotCurrentPointer, HotPayloadManifest } from './hot-payload-store.js'

// Electron normally treats app.asar as a directory. Count the archive itself
// and never change the process-wide noAsar flag while other services are running.
export const diskFs: typeof nodeFs = process.versions.electron
  ? createRequire(import.meta.url)('original-fs').promises
  : nodeFs

const VERSION = /^\d+\.\d+\.\d+(?:-[\w.-]+)?$/
const STAGING = /^staging-[\w.-]+$/

async function readJson (file: string) {
  const stat = await diskFs.lstat(file)
  if (!stat.isFile() || stat.size > 8 * 1024 * 1024) throw new Error('Invalid update metadata')
  return JSON.parse(await diskFs.readFile(file, 'utf8'))
}

/** Return only published payload files. A malformed pointer disables cleanup. */
export async function unusedHotFiles (root: string): Promise<Set<string>> {
  const files = new Set<string>()
  const rootStat = await diskFs.lstat(root).catch(error => {
    if (error.code !== 'ENOENT') throw error
  })
  if (!rootStat?.isDirectory()) return files

  const protectedNames = new Set<string>()
  const running = process.env.WORLDBASE_HOT_RESOURCES
  if (running) protectedNames.add(path.basename(running))
  const pointer = await readJson(path.join(root, 'current.json')).catch(error => {
    if (error.code !== 'ENOENT') throw error
    return undefined
  }) as HotCurrentPointer | undefined
  if (pointer !== undefined) {
    if (!pointer || typeof pointer.version !== 'string' || !pointer.version) throw new Error('Invalid current payload')
    for (const item of [pointer, pointer.previous]) {
      if (!item) continue
      if (typeof item.version !== 'string' || !item.version) throw new Error('Invalid rollback payload')
      protectedNames.add(item.version)
      if (item.dir) {
        if (typeof item.dir !== 'string' || path.basename(item.dir) !== item.dir) throw new Error('Invalid payload dir')
        protectedNames.add(item.dir)
      }
    }
  }

  for (const entry of await diskFs.readdir(root, { withFileTypes: true })) {
    const name = entry.name
    if (!entry.isDirectory() || protectedNames.has(name) || !(VERSION.test(name) || STAGING.test(name))) continue
    const dir = path.join(root, name)
    const manifestFile = path.join(dir, 'manifest.json')
    const manifest: HotPayloadManifest | null = await readJson(manifestFile).catch(() => null)
    if (manifest?.kind !== 'hot_payload' || manifest.appId !== 'com.theworld.app' ||
      !VERSION.test(manifest.version) || (!STAGING.test(name) && manifest.version !== name) ||
      !Array.isArray(manifest.files) || !manifest.files.some(file => file?.path === 'app.asar')) continue
    for (const item of manifest.files) {
      if (typeof item?.path !== 'string') continue
      const parts = item.path.split(/[\\/]/)
      if (parts.some(part => !part || part === '.' || part === '..' || part.includes(':'))) continue
      if (item.path === 'app.asar' || parts[0] === 'app.asar.unpacked' || parts[0] === 'harness') {
        files.add(path.join(dir, ...parts))
      }
    }
    files.add(manifestFile)
    files.add(path.join(dir, 'manifest.sig'))
  }
  return files
}
