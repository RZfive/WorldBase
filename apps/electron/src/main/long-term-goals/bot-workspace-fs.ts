import crypto from 'node:crypto'
import fs from 'node:fs'
import { constants as fsConstants } from 'node:fs'
import fsp from 'node:fs/promises'
import path from 'node:path'
import type { BotWorkspaceImportResult, BotWorkspaceInfo } from '../../shared/bot-workspace.js'
import { listFolderWorkspaceFiles } from '../folder-workspace/folder-workspace-fs.js'

const BOT_WORKSPACES_DIR = 'bot-workspaces'
const SAFE_SEGMENT = /^[A-Za-z0-9_-]{1,80}$/
const MAX_COPY_ATTEMPTS = 1000

function requireGoalId (goalId: string): string {
  const id = typeof goalId === 'string' ? goalId.trim() : ''
  if (!id) throw new Error('Bot id is required')
  return id
}

/** Goal ids are used as folder names when safe; anything else is hashed. */
export function botWorkspaceFolderName (goalId: string): string {
  const id = requireGoalId(goalId)
  if (SAFE_SEGMENT.test(id)) return id
  return `bot-${crypto.createHash('sha256').update(id).digest('hex').slice(0, 24)}`
}

/** Pure path computation for prompts; never creates directories on disk. */
export function botWorkspaceRoot (userDataPath: string, goalId: string): string {
  const resolved = path.resolve(userDataPath)
  let dataDir = resolved
  try {
    dataDir = fs.realpathSync(resolved)
  } catch {
    // userData may not exist yet (tests, first run). ensureBotWorkspace
    // canonicalizes it when the folder is actually created.
  }
  return path.join(dataDir, BOT_WORKSPACES_DIR, botWorkspaceFolderName(goalId))
}

/**
 * Creates the managed workspace if needed and refuses redirected parents
 * (a symlinked bot-workspaces directory or goal folder) so a Bot can never
 * be pointed at an arbitrary machine directory.
 */
export function ensureBotWorkspace (userDataPath: string, goalId: string): string {
  const dataDir = path.resolve(userDataPath)
  fs.mkdirSync(dataDir, { recursive: true, mode: 0o700 })
  const canonicalDataDir = fs.realpathSync(dataDir)
  const base = path.join(canonicalDataDir, BOT_WORKSPACES_DIR)
  fs.mkdirSync(base, { recursive: true, mode: 0o700 })
  if (fs.realpathSync(base) !== base) {
    throw new Error(`Bot workspace parent resolves outside its managed path: ${base}`)
  }
  const directory = path.join(base, botWorkspaceFolderName(goalId))
  fs.mkdirSync(directory, { recursive: true, mode: 0o700 })
  if (fs.realpathSync(directory) !== directory) {
    throw new Error(`Bot workspace resolves outside its managed path: ${directory}`)
  }
  return directory
}

export async function listBotWorkspace (userDataPath: string, goalId: string): Promise<BotWorkspaceInfo> {
  const id = requireGoalId(goalId)
  const rootPath = ensureBotWorkspace(userDataPath, id)
  const listed = await listFolderWorkspaceFiles(rootPath, { includeBuildOutputs: true })
  return {
    goalId: id,
    rootPath: listed.rootPath,
    entries: listed.entries,
    totalEntries: listed.totalEntries,
    truncated: listed.truncated
  }
}

function isWithinRoot (rootPath: string, candidate: string): boolean {
  const relative = path.relative(rootPath, candidate)
  return relative === '' || (!relative.startsWith('..') && !path.isAbsolute(relative))
}

function copyDestination (rootPath: string, name: string, attempt: number): string {
  if (attempt === 0) return path.join(rootPath, name)
  const ext = path.extname(name)
  const stem = ext ? name.slice(0, -ext.length) : name
  return path.join(rootPath, `${stem} (${attempt + 1})${ext}`)
}

/**
 * Copies picked files into the Bot workspace. Existing files are never
 * overwritten: a duplicate name gets a " (2)" suffix, and a file already
 * inside the workspace is skipped instead of copying onto itself.
 */
export async function importBotWorkspaceFiles (
  userDataPath: string,
  goalId: string,
  sourcePaths: string[]
): Promise<BotWorkspaceImportResult> {
  const id = requireGoalId(goalId)
  const rootPath = ensureBotWorkspace(userDataPath, id)
  const imported: string[] = []
  const skipped: string[] = []
  const failed: Array<{ name: string; error: string }> = []

  for (const source of Array.isArray(sourcePaths) ? sourcePaths : []) {
    const sourcePath = typeof source === 'string' ? source.trim() : ''
    if (!sourcePath) {
      failed.push({ name: String(source), error: 'Empty path' })
      continue
    }
    const pickedName = path.basename(sourcePath) || sourcePath
    try {
      const resolvedSource = await fsp.realpath(sourcePath)
      const stat = await fsp.stat(resolvedSource)
      if (!stat.isFile()) {
        failed.push({ name: pickedName, error: 'Not a file' })
        continue
      }
      if (isWithinRoot(rootPath, resolvedSource)) {
        skipped.push(pickedName)
        continue
      }
      const name = path.basename(resolvedSource)
      for (let attempt = 0; ; attempt += 1) {
        const destination = copyDestination(rootPath, name, attempt)
        try {
          await fsp.copyFile(resolvedSource, destination, fsConstants.COPYFILE_EXCL)
          imported.push(path.basename(destination))
          break
        } catch (error) {
          if ((error as NodeJS.ErrnoException)?.code === 'EEXIST' && attempt < MAX_COPY_ATTEMPTS) continue
          throw error
        }
      }
    } catch (error) {
      failed.push({ name: pickedName, error: error instanceof Error ? error.message : String(error) })
    }
  }

  return {
    canceled: false,
    info: await listBotWorkspace(userDataPath, id),
    imported,
    skipped,
    failed
  }
}
