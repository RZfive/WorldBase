import fs from 'node:fs'
import fsp from 'node:fs/promises'
import path from 'node:path'
import { setImmediate as yieldToMain } from 'node:timers/promises'
import type { AIRequestOptions, StreamEvent } from '../ai-harness/types.js'
import type { BotOutputFile, BotRunOutputs } from '../../shared/long-term-goal-types.js'
import { isBotWorkspaceId } from '../../shared/bot-workspace.js'
import { botWorkspaceRoot } from './bot-workspace-fs.js'

const MAX_ENTRIES = 5000
// Separate budgets for pending write receipts and the serialized inventory.
// A large export of short paths should not consume the run's snapshot budget.
const OUTPUT_METADATA_BYTES = 256 * 1024
const SNAPSHOT_FILES = 32
const SNAPSHOT_BYTES = 16 * 1024 * 1024
const RETAIN_RUNS = 16
const SKIP_DIRS = new Set(['node_modules', 'venv', '__pycache__', 'target', 'coverage'])
const HISTORY = 'bot-output-history'
const RUN_DIR = /^\d{13}-[a-zA-Z0-9]{6}$/

export type BotProjectRoot = (projectId: string) => string | undefined

function inside (root: string, file: string): boolean {
  const relative = path.relative(root, file)
  return !!relative && relative !== '..' && !relative.startsWith('..' + path.sep) && !path.isAbsolute(relative)
}

function validPath (file: unknown): file is string {
  return typeof file === 'string' && !!file && file.length <= 4096 && !/[\0\r\n]/.test(file)
}

// One byte for '[' outside the loop. Each item includes its comma or the
// closing bracket, including JSON escaping and UTF-8 multi-byte characters.
function entryBytes (file: BotOutputFile): number {
  return Buffer.byteLength(JSON.stringify(file)) + 1
}

export function normalizeBotOutputs (record: Record<string, unknown>): BotRunOutputs {
  if (!Array.isArray(record.outputFiles)) return {}
  const outputFiles: BotOutputFile[] = []
  let remaining = OUTPUT_METADATA_BYTES - 1
  let truncated = record.outputFilesTruncated === true
  for (const entry of record.outputFiles) {
    if (!entry || !validPath(entry.path) || entry.path.split(/[\\/]/).includes('..') ||
        !Number.isSafeInteger(entry.size) || entry.size < 0 || !Number.isFinite(entry.mtimeMs)) continue
    const { path: file, size, mtimeMs, snapshotPath } = entry
    const parts = validPath(snapshotPath) ? snapshotPath.split(path.sep) : []
    const index = parts.lastIndexOf(HISTORY)
    const validSnapshot = index >= 0 && RUN_DIR.test(parts[index + 2]) && !parts.includes('..') &&
      path.isAbsolute(snapshotPath) && parts.slice(index + 3).join('/') === file
    const output = {
      path: file, size, mtimeMs,
      ...(validSnapshot ? { snapshotPath } : {})
    }
    remaining -= entryBytes(output)
    if (remaining < 0) {
      truncated = true
      break
    }
    outputFiles.push(output)
  }
  return { outputFiles, ...(truncated ? { outputFilesTruncated: true } : {}) }
}

type Scan = { files: Map<string, fs.Stats>; complete: Set<string>; truncated: boolean }

// Only the Bot's private folder is inventoried. Stream directory entries to
// bound work even for a huge export, and yield between small metadata batches.
async function scanWorkspace (root: string, signal?: AbortSignal): Promise<Scan> {
  const files = new Map<string, fs.Stats>()
  const complete = new Set<string>()
  const folders = [root]
  let count = 0
  let truncated = false
  for (const folder of folders) {
    let dir: fs.Dir | undefined
    try {
      if (fs.realpathSync(folder) !== folder) {
        truncated = true
        continue
      }
      dir = fs.opendirSync(folder)
      let entry: fs.Dirent | null
      while ((entry = dir.readSync())) {
        if (++count > MAX_ENTRIES || signal?.aborted) return { files, complete, truncated: true }
        if (count % 64 === 0) await yieldToMain()
        if (entry.name.startsWith('.') || !validPath(entry.name)) continue
        const file = path.join(folder, entry.name)
        if (entry.isDirectory() && !SKIP_DIRS.has(entry.name)) {
          if (path.relative(root, file).split(path.sep).length <= 12) folders.push(file)
          else truncated = true
        } else if (entry.isFile()) {
          const stat = fs.lstatSync(file, { throwIfNoEntry: false })
          if (stat?.isFile() && stat.nlink === 1) files.set(file, stat)
        }
      }
      complete.add(folder)
    } catch {
      truncated = true
    } finally {
      dir?.closeSync()
    }
  }
  return { files, complete, truncated }
}

function sameVersion (before: fs.Stats, after: fs.Stats): boolean {
  return before.ino === after.ino && before.dev === after.dev && before.size === after.size &&
    before.mtimeMs === after.mtimeMs && before.ctimeMs === after.ctimeMs
}

function historyFolder (root: string, create: boolean): string {
  let folder = path.dirname(path.dirname(root))
  for (const segment of [HISTORY, path.basename(root)]) {
    folder = path.join(folder, segment)
    if (create) fs.mkdirSync(folder, { recursive: true, mode: 0o700 })
    if (fs.realpathSync(folder) !== folder) throw new Error('Redirected Bot output history')
  }
  return folder
}

export async function clearBotOutputHistory (userDataPath: string, goalId: string): Promise<void> {
  try {
    const folder = historyFolder(botWorkspaceRoot(userDataPath, goalId), false)
    await fsp.rm(folder, { recursive: true, force: true })
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') console.warn('[bot] Could not clear output history', error)
  }
}

// Copy from a verified regular file descriptor, never from a link, a pipe
// or an unbounded source. Keep history outside the workspace and its triggers.
async function snapshotFile (source: string, stat: fs.Stats, target: string, signal: AbortSignal): Promise<void> {
  const handle = await fsp.open(source, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK)
  try {
    const actual = await handle.stat()
    if (!actual.isFile() || actual.nlink !== 1 || !sameVersion(stat, actual) ||
        await fsp.realpath(source) !== source) throw new Error('Bot output changed')
    const buffer = Buffer.alloc(stat.size)
    let offset = 0
    while (offset < buffer.length) {
      const { bytesRead } = await handle.read(buffer, offset, buffer.length - offset, offset)
      if (!bytesRead) throw new Error('Bot output truncated')
      offset += bytesRead
    }
    if (!sameVersion(stat, await handle.stat())) throw new Error('Bot output changed')
    signal.throwIfAborted()
    const parent = path.dirname(target)
    await fsp.mkdir(parent, { recursive: true, mode: 0o700 })
    if (await fsp.realpath(parent) !== parent) throw new Error('Redirected Bot output history')
    await fsp.writeFile(target, buffer, { flag: 'wx', mode: 0o600, signal })
  } finally {
    await handle.close()
  }
}

async function snapshotOutputs (root: string, files: BotOutputFile[], stats: Map<string, fs.Stats>, signal: AbortSignal): Promise<void> {
  let bytes = SNAPSHOT_BYTES
  let remaining = SNAPSHOT_FILES
  let folder = ''
  for (const file of files) {
    if (signal.aborted || !remaining) break
    if (path.isAbsolute(file.path) || file.path.split('/').some(part => part.startsWith('.')) ||
        file.size > Math.min(bytes, SNAPSHOT_BYTES / 2)) continue
    const source = path.resolve(root, file.path)
    const stat = stats.get(source)
    if (!stat || !inside(root, source)) continue
    if (!folder) {
      const parent = historyFolder(root, true)
      folder = await fsp.mkdtemp(path.join(parent, Date.now() + '-'))
      const runs = (await fsp.readdir(parent)).filter(name => RUN_DIR.test(name)).sort().reverse()
      for (const stale of runs.filter(name => name !== path.basename(folder)).slice(RETAIN_RUNS - 1)) {
        await fsp.rm(path.join(parent, stale), { recursive: true, force: true })
      }
    }
    const target = path.join(folder, file.path)
    // Charge the attempt even if a partial write fails.
    remaining--
    bytes -= file.size
    try {
      await snapshotFile(source, stat, target, signal)
      file.snapshotPath = target
    } catch {
      // A file may have moved, or the disk may be full. Keep the original link.
    }
  }
}

export class BotRunFiles {
  private readonly writes = new Set<string>()
  private receiptBytes = OUTPUT_METADATA_BYTES - 1
  private readonly external: string[] = []
  private root = ''
  private before?: Scan
  private truncated = false

  async start (options: AIRequestOptions, signal: AbortSignal, projectRoot?: BotProjectRoot): Promise<void> {
    const { hostConversationId, workspaceRoot } = options
    if (!isBotWorkspaceId(hostConversationId) || !workspaceRoot) return
    const data = path.dirname(path.dirname(workspaceRoot))
    if (workspaceRoot !== botWorkspaceRoot(data, hostConversationId.slice(4))) return
    this.root = workspaceRoot
    this.external.push(...(options.additionalWorkspaceRoots || []).filter(dir => path.isAbsolute(dir)))
    if (projectRoot) {
      for (const id of options.allowedProjectIds || []) {
        try {
          const folder = projectRoot(id)
          if (folder && path.isAbsolute(folder)) this.external.push(folder)
        } catch { /* A project might no longer be available. */ }
      }
    }
    this.before = await scanWorkspace(this.root, signal)
  }

  record (event: StreamEvent): void {
    if (!this.before || this.truncated) return
    // The native harness emits these receipts on successful writes, never reads.
    const paths = event.type === 'file_preview_end' ? [event.filePath]
      : event.type === 'coding_status' && Array.isArray(event.status?.changedFiles) ? event.status.changedFiles : []
    for (const file of paths) {
      if (!validPath(file) || !path.isAbsolute(file)) continue
      const normalized = path.normalize(file)
      if (this.writes.has(normalized) || !(inside(this.root, normalized) || this.external.some(dir => inside(dir, normalized)))) continue
      // Bound the number of possible extra lstat/realpath calls before
      // fetching metadata. Repeated coding status frames cost nothing.
      this.receiptBytes -= entryBytes({ path: normalized, size: 0, mtimeMs: 0 })
      if (this.receiptBytes < 0) {
        this.truncated = true
        break
      }
      this.writes.add(normalized)
    }
  }

  async finish (signal: AbortSignal): Promise<BotRunOutputs> {
    if (!this.before) return {}
    const { root, before } = this
    const after = await scanWorkspace(root)
    const outputFiles: BotOutputFile[] = []
    for (const file of this.writes) {
      if (after.files.has(file) || !(inside(root, file) || this.external.some(dir => inside(dir, file)))) continue
      try {
        const stat = await fsp.lstat(file)
        if (stat.isFile() && stat.nlink === 1 && await fsp.realpath(file) === file) after.files.set(file, stat)
      } catch { /* Removed before the run ended. */ }
    }
    for (const file of new Set([...this.writes, ...after.files.keys()])) {
      const stat = after.files.get(file)
      if (!stat) continue
      const old = before.files.get(file)
      // If the initial listing was incomplete, an unobserved file may be old.
      if (old ? sameVersion(old, stat) : before.truncated && !before.complete.has(path.dirname(file)) && !this.writes.has(file)) continue
      const name = inside(root, file) ? path.relative(root, file).split(path.sep).join('/') : file
      outputFiles.push({ path: name, size: stat.size, mtimeMs: stat.mtimeMs })
    }
    try {
      await snapshotOutputs(root, outputFiles, after.files, signal)
    } catch { /* History is best-effort. Preserve the run and original paths. */ }
    // Include the actual snapshot paths in the same byte count used on
    // reload, so a stored report never loses another suffix on restart.
    return normalizeBotOutputs({ outputFiles, outputFilesTruncated: before.truncated || after.truncated || this.truncated })
  }
}
