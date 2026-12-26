import { createHash, randomUUID } from 'node:crypto'
import { constants } from 'node:fs'
import { lstat, mkdir, open, readFile, realpath, rename, rm, writeFile } from 'node:fs/promises'
import path from 'node:path'
import type { TeamArtifact, TeamFilePreview, TeamFileRequest } from '../../shared/team.js'
import { publicText, type TeamJournal } from './journal.js'

const MAX_PACKAGE = 96 * 1024
const MAX_FILE = 48 * 1024

export function digest (value: string): string {
  return createHash('sha256').update(value, 'utf8').digest('hex')
}
export interface Material {
  file: string
  content: string
  baseline: string
  mode: number
}

function checkedName (file: string): string[] {
  if (!file || file.length > 360 || path.isAbsolute(file) || /[\p{Cc}\p{Cf}\\:*?"<>|]/u.test(file)) {
    throw new Error('Select individual relative text files only.')
  }
  const parts = file.split('/')
  if (parts.some(part => !part || part.startsWith('.') || part.trim() !== part || part.endsWith('.') ||
    /^(node_modules|credentials?|private|secrets?|auth|tokens?|passwd|id_rsa|id_ed25519|keychain|api[_-]?keys?)(\.|$)/i.test(part))) {
    throw new Error('Hidden, credential and dependency files cannot be shared.')
  }
  if (!/\.(?:md|mdx|txt|json|csv|tsv|yaml|yml|toml|xml|js|jsx|mjs|cjs|tsx?|css|scss|html?|vue|svelte|py|rb|go|java|rs|c|cpp|h|swift|kt|dart|sql|sh)$/i.test(file)) {
    throw new Error('This is not a supported text material.')
  }
  return parts
}

/** No directory walking, shell patterns, hidden files, links or devices.
 * Read once. The exact bytes inspected before approval form the outgoing package. */
export async function material (workspace: string, file: string): Promise<Material> {
  const parts = checkedName(file)
  if (!workspace || !path.isAbsolute(workspace) || await realpath(workspace) !== workspace) {
    throw new Error('The original workspace is no longer available.')
  }
  let absolute = workspace
  for (const part of parts) {
    absolute = path.join(absolute, part)
    const info = await lstat(absolute)
    if (info.isSymbolicLink() || (!info.isDirectory() && !info.isFile())) throw new Error('Only regular files can be selected.')
  }
  if (await realpath(absolute) !== absolute) throw new Error('The selected file has moved.')
  const handle = await open(absolute, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0))
  try {
    const info = await handle.stat()
    if (!info.isFile() || info.nlink !== 1 || info.size > MAX_FILE) throw new Error('Select an unlinked text file up to 48 KiB.')
    const actual = await lstat(absolute)
    if (actual.dev !== info.dev || actual.ino !== info.ino || await realpath(absolute) !== absolute) throw new Error('The selected file has moved.')
    const data = Buffer.alloc(info.size + 1)
    const { bytesRead } = await handle.read(data, 0, data.length, 0)
    if (bytesRead !== info.size) throw new Error('The selected file changed while preparing the package.')
    const content = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(data.subarray(0, bytesRead))
    if (content.includes('\0') || publicText(content, MAX_FILE) !== content) {
      throw new Error('Sensitive or binary material cannot be delegated.')
    }
    return { file, content, baseline: digest(content), mode: info.mode & 0o777 }
  } finally {
    await handle.close()
  }
}

export async function readMaterials (workspace: string | undefined, files: string[]): Promise<Material[]> {
  if (!files.length) return []
  if (!workspace || files.length > 8 || new Set(files.map(f => f.toLowerCase())).size !== files.length) {
    throw new Error('Select a workspace and up to eight unique files.')
  }
  const selection: Material[] = []
  let size = 0
  for (const file of files) {
    const item = await material(workspace, file)
    size += Buffer.byteLength(item.content)
    if (size > MAX_PACKAGE) throw new Error('The selected package exceeds 96 KiB.')
    selection.push(item)
  }
  return selection
}

/** CLI outputs are never paths to follow or patches to execute. Only exact
 * text replacements in approved materials can create an independent draft. */
export function proposedEdits (text: string, materials: Material[]) {
  const raw = JSON.parse(text.trim().replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/, ''))
  if (!raw || typeof raw.report !== 'string' || !raw.report.trim() || !Array.isArray(raw.edits) ||
    !raw.edits.length || raw.edits.length > 24) throw new Error('Expected a short report and 1–24 edits.')
  const edits: Array<{ file: string; line: number; before: string; after: string }> = []
  const staged = new Map<string, { material: Material; after: string }>()
  for (const edit of raw.edits) {
    const item = materials.find(m => m.file === edit?.file)
    if (!item || typeof edit.before !== 'string' || !edit.before || typeof edit.after !== 'string') throw new Error('Invalid proposal scope.')
    const current = staged.get(item.file)?.after ?? item.content
    const start = current.indexOf(edit.before)
    if (start < 0 || current.lastIndexOf(edit.before) !== start) throw new Error('A proposed replacement does not match exactly once.')
    const after = current.slice(0, start) + edit.after + current.slice(start + edit.before.length)
    if (Buffer.byteLength(after) > MAX_FILE || after.includes('\0') || publicText(after, MAX_FILE) !== after) throw new Error('Unsafe proposal.')
    if (current !== after) {
      // Do not forward unaffected material, arbitrary JSON properties, or
      // CLI-generated paths. Line numbers are relative to each successive edit.
      edits.push({ file: item.file, line: current.slice(0, start).split('\n').length, before: edit.before, after: edit.after })
      staged.set(item.file, { material: item, after })
    }
  }
  const changes = [...staged.values()].filter(change => change.material.content !== change.after)
  if (!changes.length) throw new Error('No changes proposed.')
  const review = JSON.stringify(edits.filter(edit => changes.some(item => item.material.file === edit.file)))
  if (Buffer.byteLength(review) > 12 * 1024) throw new Error('Draft is too large for an exact review.')
  return { report: publicText(raw.report, 6000), changes, review }
}

export class TeamFiles {
  private readonly base: string
  private readonly journal: TeamJournal
  private readonly applying = new Set<string>()
  constructor (directory: string, journal: TeamJournal) {
    this.base = path.join(directory, 'team-work')
    this.journal = journal
  }

  private root (id: string) { return path.join(this.base, digest(id)) }
  private draft (root: string, task: string, file: string) {
    return path.join(this.root(root), 'drafts', digest(task), digest(file))
  }

  private sessionPath (root: string, assignment: string) {
    return path.join(this.root(root), 'sessions', digest(assignment))
  }

  async existingDirectory (root: string, assignment: string) {
    const cwd = this.sessionPath(root, assignment)
    const canonical = await realpath(cwd)
    if (canonical !== path.join(await realpath(this.base), digest(root), 'sessions', digest(assignment)) ||
      !(await lstat(canonical)).isDirectory()) throw new Error('Invalid session directory.')
    return canonical
  }

  async workingDirectory (root: string, assignment: string): Promise<string> {
    const cwd = this.sessionPath(root, assignment)
    await mkdir(cwd, { recursive: true, mode: 0o700 })
    const canonical = await this.existingDirectory(root, assignment)
    this.journal.retained(root)
    return canonical
  }

  async stage (root: string, taskId: string, changes: ReturnType<typeof proposedEdits>['changes'], signal: AbortSignal) {
    const items: TeamArtifact[] = []
    for (const change of changes) {
      signal.throwIfAborted()
      const { file, baseline } = change.material
      const destination = this.draft(root, taskId, file)
      await mkdir(path.dirname(destination), { recursive: true, mode: 0o700 })
      await writeFile(destination, change.after, { flag: 'wx', mode: 0o600 })
      items.push({ taskId, file, baseline, version: digest(change.after), status: 'staged' })
    }
    signal.throwIfAborted()
    for (const item of items) this.journal.stage(root, item)
    return items
  }

  private async inspect (request: TeamFileRequest) {
    const { conversationId, rootId, taskId, file, version } = request
    const workspace = this.journal.workspace(conversationId, rootId)
    const page = this.journal.read(conversationId, rootId, -1)
    const item = page?.artifacts.find(entry => entry.taskId === taskId && entry.file === file && entry.version === version)
    if (!page || !item || !workspace) throw new Error('This proposal is no longer available.')
    const current = await material(workspace, item.file)
    const after = await readFile(this.draft(rootId, taskId, item.file), 'utf8')
    if (digest(after) !== item.version) throw new Error('Proposal version changed.')
    return { item, current, after, workspace, reviewable: ['completed', 'partial'].includes(page.run.status) }
  }

  async preview (request: TeamFileRequest): Promise<TeamFilePreview> {
    const { item, current, after } = await this.inspect(request)
    const status = item.status === 'applied'
      ? current.baseline === item.version ? 'applied' : 'reverted'
      : current.baseline === item.version ? 'matched' : current.baseline === item.baseline ? item.status : 'changed'
    return { before: current.content, after, status }
  }

  async apply (request: TeamFileRequest, confirm: (file: string) => Promise<boolean>): Promise<boolean> {
    const first = await this.inspect(request)
    const file = path.join(first.workspace, first.item.file)
    if (!first.reviewable || this.applying.has(file) || first.current.baseline !== first.item.baseline ||
      first.item.status !== 'staged' || !this.journal.accepted(request.conversationId, request.rootId, request.taskId)) return false
    this.applying.add(file)
    const temporary = file + '.worldbase-' + randomUUID()
    try {
      if (!await confirm(file)) return false
      const { current, item, after, workspace } = await this.inspect(request)
      if (workspace !== first.workspace || item.status !== 'staged' || current.baseline !== item.baseline) return false
      await writeFile(temporary, after, { flag: 'wx', mode: current.mode })
      if ((await material(workspace, item.file)).baseline !== item.baseline) return false
      if (!this.journal.workspace(request.conversationId, request.rootId)) return false
      await rename(temporary, file)
      this.journal.applied(request.rootId, item)
      return true
    } finally {
      this.applying.delete(file)
      await rm(temporary, { force: true }).catch(() => {})
    }
  }

  async release (root: string) {
    await rm(this.root(root), { force: true, recursive: true })
  }
}
