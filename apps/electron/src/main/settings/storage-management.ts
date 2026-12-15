import type { Session } from 'electron'
import type { Stats } from 'node:fs'
import path from 'node:path'
import { diskFs as fs, unusedHotFiles } from '../app-update/hot-storage.js'
import { readConversationTokenUsage } from './conversation-token-usage.js'
import {
  CLEANUP_TARGETS, LOG_RETENTION_DAYS,
  type CleanupTarget, type StorageCategory, type StorageCleanupResult, type StorageUsage
} from '../../shared/storage-management.js'

type CacheSession = Pick<Session, 'storagePath' | 'getCacheSize' | 'clearCache'>
type FileTarget = Exclude<CleanupTarget, 'webCache'>

interface StorageOptions {
  dataPath: string
  hotPath?: string
  hotUpdateBusy?: () => boolean
  sessions: CacheSession[]
  isObsoleteDownload: (file: string) => boolean
}

interface Candidate {
  file: string
  target: FileTarget
  size: number
  mtimeMs: number
  ino: number
  dev: number
}

const BATCH_SIZE = 32
const LOG_RETENTION_MS = LOG_RETENTION_DAYS * 24 * 60 * 60 * 1000

function dataCategory (name: string): StorageCategory {
  switch (name) {
    case 'projects':
    case 'lightweight-apps':
      return 'projects'
    case 'snapshots':
      return 'snapshots'
    case 'image-library':
    case 'creative-canvas-audio':
    case 'creative-canvas-video':
      return 'media'
    case 'ai-logs':
    case 'conversations':
    case 'online-groups':
    case 'tool-results':
    case 'agent-memory':
      return 'conversations'
    default:
      return 'other'
  }
}

function fileTarget (options: StorageOptions, file: string, stat: Stats, cutoff: number, hotFiles: Set<string>): FileTarget | undefined {
  if (stat.nlink !== 1) return
  if (hotFiles.has(file)) return 'hot'
  const [root, entry, name, extra] = path.relative(options.dataPath, file).split(path.sep)
  if (extra !== undefined || !entry) return
  if (root === 'ai-logs' && !name && /^[\w-]+\.json$/.test(entry) && stat.mtimeMs < cutoff) return 'logs'
  if (root === 'document-render-cache' && name && /^[a-f0-9]{40}$/.test(entry) &&
    /\.(?:zh-CN|en-US)\.preview\.html(?:\.grid-v\d+\.html)?$/.test(name)) return 'previews'
  if (root === 'updates' && name && options.isObsoleteDownload(file)) return 'installers'
}

async function diskSpace (directory: string): Promise<StorageUsage['disk']> {
  try {
    const disk = await fs.statfs(directory)
    return { totalBytes: disk.blocks * disk.bsize, freeBytes: disk.bavail * disk.bsize }
  } catch {
    return null
  }
}

async function cacheSize (session: CacheSession): Promise<number> {
  const bytes = await session.getCacheSize()
  if (!Number.isFinite(bytes) || bytes < 0) throw new Error('Cache size unavailable')
  return bytes
}

/** Only the main process retains individual file paths from the most recent scan. */
export class StorageManager {
  private readonly options: StorageOptions
  private readonly hotPath: string
  private candidates: Candidate[] = []
  private caches: CacheSession[] = []
  private folders = new Set<string>()
  private managed = new Map<string, Pick<Stats, 'dev' | 'ino'>>()
  private scanning?: Promise<StorageUsage>
  private cleaning?: Promise<StorageCleanupResult>

  constructor (options: StorageOptions) {
    this.options = options
    this.hotPath = path.resolve(options.hotPath ?? path.join(options.dataPath, 'hot'))
  }

  async getUsage (): Promise<StorageUsage> {
    if (this.cleaning) await this.cleaning
    this.scanning ??= this.scan().finally(() => { this.scanning = undefined })
    return this.scanning
  }

  private async hotFiles (): Promise<Set<string>> {
    return this.options.hotUpdateBusy?.() ? new Set() : unusedHotFiles(this.hotPath)
  }

  private async expectedHotPath (): Promise<string> {
    return path.join(await fs.realpath(path.dirname(this.hotPath)), path.basename(this.hotPath))
  }

  async resolveFolder (name: unknown): Promise<string> {
    if (typeof name !== 'string' || !this.folders.has(name)) throw new Error('Unknown storage folder')
    const root = await fs.realpath(this.options.dataPath)
    const folder = name === 'hot' ? await this.expectedHotPath() : path.join(root, name)
    if (await fs.realpath(folder) !== folder || !(await fs.lstat(folder)).isDirectory()) {
      throw new Error('Storage folder has changed')
    }
    return folder
  }

  /** The settings UI can only act on a local app or chat that was actually measured. */
  async assertManaged (kind: 'projects' | 'conversations' | 'ai-logs', id: string): Promise<void> {
    // Project IDs are trimmed by the native runtime. Never let that point at a sibling directory.
    if (typeof id !== 'string' || !id || id !== id.trim() || /[\\/:]/.test(id) || id === '.' || id === '..') {
      throw new Error('Invalid storage item')
    }
    const key = path.join(kind, kind === 'projects' ? id : id + '.json')
    const original = this.managed.get(key)
    if (!original) throw new Error('Unknown storage item')
    const file = path.join(await fs.realpath(this.options.dataPath), key)
    const stat = await fs.lstat(file)
    if (kind === 'conversations') {
      const metadata = path.join(path.dirname(file), 'metadata')
      const metaStat = await fs.lstat(metadata).catch(error => {
        if (error.code !== 'ENOENT') throw error
      })
      if (metaStat && !metaStat.isDirectory()) throw new Error('Invalid conversation metadata directory')
    }
    if (stat.ino !== original.ino || stat.dev !== original.dev || await fs.realpath(file) !== file) {
      throw new Error('Storage item has changed')
    }
  }

  private async scan (): Promise<StorageUsage> {
    const { dataPath, sessions } = this.options
    const bytes: StorageUsage['bytes'] = {
      projects: 0, snapshots: 0, media: 0, conversations: 0, other: 0,
      webCache: 0, previews: 0, installers: 0, hot: 0, logs: 0
    }
    const cutoff = Date.now() - LOG_RETENTION_MS
    const candidates: Candidate[] = []
    const caches: CacheSession[] = []
    let partial = false

    // Chromium owns these directories. Its HTTP cache size is counted exactly once,
    // separately from cookies, local storage and the rest of the session profile.
    const httpRoots = new Set<string>()
    for (const session of sessions) {
      try {
        const size = await cacheSize(session)
        if (session.storagePath) httpRoots.add(path.join(session.storagePath, 'Cache'))
        bytes.webCache += size
        if (size > 0) caches.push(session)
      } catch {
        partial = true
      }
    }

    // Project trees may contain hundreds of thousands of files. Limit concurrent
    // filesystem calls, never follow links, and count shared hard links only once.
    const links = new Set<string>()
    const folderSizes = new Map<string, number>()
    const managed = new Map<string, Pick<Stats, 'dev' | 'ino'>>()
    const projectIds = new Set<string>()
    const histories = new Map<string, number>()
    const metadata = new Map<string, number>()
    const logs = new Map<string, number>()
    const directories = [dataPath]
    // On Windows and Linux the bootstrap stores hot updates outside userData.
    if (this.hotPath !== path.join(dataPath, 'hot')) {
      try {
        if ((await fs.lstat(this.hotPath)).isDirectory()) directories.push(this.hotPath)
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') partial = true
      }
    }
    const hotFiles = await this.hotFiles().catch(() => {
      partial = true
      return new Set<string>()
    })
    while (directories.length) {
      const directory = directories.pop()!
      const isHot = directory === this.hotPath || directory.startsWith(this.hotPath + path.sep)
      const relative = isHot ? 'hot' : path.relative(dataPath, directory)
      const [root, project] = relative.split(path.sep, 2)
      const chatFiles = relative === 'conversations' ? histories
        : relative === path.join('conversations', 'metadata') ? metadata
          : relative === 'ai-logs' ? logs : undefined
      const folder = root === 'projects' && project ? path.join(root, project) : root === 'hot' && !isHot ? '' : root
      const category = dataCategory(root)
      let directoryBytes = 0
      let names: string[]
      try {
        names = await fs.readdir(directory)
      } catch (error) {
        if (directory === dataPath) throw error
        partial = true
        continue
      }
      for (let i = 0; i < names.length; i += BATCH_SIZE) {
        await Promise.all(names.slice(i, i + BATCH_SIZE).map(async name => {
          const file = path.join(directory, name)
          if (httpRoots.has(file)) return
          try {
            const stat = await fs.lstat(file)
            if (stat.isDirectory()) {
              if (relative === 'projects') {
                projectIds.add(name)
                managed.set(path.join(relative, name), { dev: stat.dev, ino: stat.ino })
              }
              directories.push(file)
              return
            }
            if (!stat.isFile()) return
            const { dev, ino, nlink, mtimeMs, size } = stat
            if (nlink > 1) {
              const key = `${dev}:${ino}`
              if (links.has(key)) return
              links.add(key)
            }
            if (chatFiles && name !== 'catalog.json' && /^[\w-]+\.json$/.test(name)) {
              chatFiles.set(name.slice(0, -5), size)
              if (chatFiles !== metadata && nlink === 1) managed.set(path.join(relative, name), { dev, ino })
            }
            const target = category === 'other' || root === 'ai-logs'
              ? fileTarget(this.options, file, stat, cutoff, hotFiles) : undefined
            directoryBytes += size
            bytes[target ?? category] += size
            if (target) candidates.push({ file, target, size, mtimeMs, dev, ino })
          } catch (error) {
            // Files can disappear normally while the app is running.
            if ((error as NodeJS.ErrnoException).code !== 'ENOENT') partial = true
          }
        }))
      }
      if (folder && directoryBytes) folderSizes.set(folder, (folderSizes.get(folder) ?? 0) + directoryBytes)
    }
    const largestFolders = [...folderSizes].sort((a, b) => b[1] - a[1]).slice(0, 10)
      .map(([name, bytes]) => ({ name, bytes }))
    const projectSizes = [...projectIds].map(id => ({ id, bytes: folderSizes.get(path.join('projects', id)) ?? 0 }))
    const tokenUsage = await readConversationTokenUsage(dataPath)
    const conversationSizes = [...histories].map(([id, historyBytes]) => ({
      id, historyBytes, metadataBytes: metadata.get(id) ?? 0, logBytes: logs.get(id) ?? 0,
      ...(Object.hasOwn(tokenUsage, id) ? tokenUsage[id] : {})
    }))
    this.managed = managed
    this.folders = new Set(largestFolders.map(folder => folder.name))
    this.candidates = candidates
    this.caches = caches
    return { bytes, dataPath, partial, largestFolders, projectSizes, conversationSizes, disk: await diskSpace(dataPath) }
  }

  async clean (targets: unknown): Promise<StorageCleanupResult> {
    if (!Array.isArray(targets) || !targets.length || targets.some(id => !CLEANUP_TARGETS.includes(id))) {
      throw new Error('Invalid storage selection')
    }
    if (this.scanning || this.cleaning) throw new Error('Storage manager is busy')
    this.cleaning = this.cleanSelected(new Set(targets)).finally(() => { this.cleaning = undefined })
    return this.cleaning
  }

  private async cleanSelected (targets: Set<CleanupTarget>): Promise<StorageCleanupResult> {
    const failed = new Set<CleanupTarget>()
    let freedBytes = 0
    const { dataPath } = this.options
    const root = await fs.realpath(dataPath)
    let hotFiles = new Set<string>()
    let hotRoot = ''
    if (targets.has('hot') && this.candidates.some(item => item.target === 'hot')) {
      try {
        hotRoot = await this.expectedHotPath()
        hotFiles = await this.hotFiles()
      } catch {
        failed.add('hot')
      }
    }
    const emptyFolders = new Set<string>()
    // Leave a manifest intact if a payload file cannot be removed, so a later scan can retry.
    const isManifest = (item: Candidate) => item.target === 'hot' && path.basename(item.file) === 'manifest.json'
    for (const item of this.candidates.sort((a, b) => Number(isManifest(a)) - Number(isManifest(b)))) {
      if (!targets.has(item.target)) continue
      try {
        // A file, or a directory above it, may have changed since confirmation.
        const expected = item.target === 'hot'
          ? path.join(hotRoot, path.relative(this.hotPath, item.file))
          : path.join(root, path.relative(dataPath, item.file))
        const stat = await fs.lstat(item.file)
        if (!stat.isFile() || stat.dev !== item.dev || stat.ino !== item.ino ||
          stat.mtimeMs !== item.mtimeMs || stat.size !== item.size ||
          await fs.realpath(item.file) !== expected ||
          (item.target === 'hot' && (this.options.hotUpdateBusy?.() || (isManifest(item) && failed.has('hot')))) ||
          fileTarget(this.options, item.file, stat, Date.now() - LOG_RETENTION_MS, hotFiles) !== item.target) {
          failed.add(item.target)
          continue
        }
        await fs.unlink(item.file)
        freedBytes += item.size
        if (item.target === 'installers' || item.target === 'hot') {
          const base = item.target === 'hot' ? hotRoot : path.join(root, 'updates')
          for (let dir = path.dirname(expected); dir.startsWith(base + path.sep); dir = path.dirname(dir)) {
            emptyFolders.add(dir)
          }
        }
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') failed.add(item.target)
      }
    }
    // Only prune verified, now-empty version directories, never the hot or updates roots.
    for (const dir of [...emptyFolders].sort((a, b) => b.length - a.length)) {
      try {
        if (await fs.realpath(dir) === dir && !this.options.hotUpdateBusy?.()) await fs.rmdir(dir)
      } catch {
        // Other files may share this folder or a new download may have started.
      }
    }
    if (targets.has('webCache')) {
      for (const session of this.caches) {
        try {
          const before = await cacheSize(session)
          await session.clearCache()
          freedBytes += Math.max(0, before - await cacheSize(session))
        } catch {
          failed.add('webCache')
        }
      }
    }
    return { freedBytes, failed: [...failed] }
  }
}
