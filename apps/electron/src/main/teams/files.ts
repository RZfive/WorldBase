import { createHash, randomUUID } from 'node:crypto'
import { constants } from 'node:fs'
import { lstat, mkdir, open, readFile, realpath, rename, rm, writeFile } from 'node:fs/promises'
import path from 'node:path'
import type { TeamArtifact, TeamFilePreview, TeamFileRequest } from '../../shared/team.js'
import { MAX_REVIEW_FILES } from '../../shared/subagents.js'
import { publicText, type TeamJournal } from './journal.js'

const MAX_PACKAGE = 96 * 1024
const MAX_FILE = 48 * 1024
const MAX_SOURCE = 1024 * 1024
const MAX_REVIEW = 512 * 1024
const MAX_PARTS = 8

/** Only these messages may leave the host. A native fs error can contain
 * absolute paths, and a decoding error can contain part of the input. */
export class MaterialError extends Error {
  readonly canNarrow: boolean
  constructor (message: string, canNarrow = false) {
    super(message)
    this.canNarrow = canNarrow
  }
}

function selection (name: string) {
  const match = /#L([1-9]\d{0,6})-L([1-9]\d{0,6})$/.exec(name)
  if (!match) return { file: name, start: 1, end: Infinity }
  const start = Number(match[1])
  const end = Number(match[2])
  if (end < start) throw new MaterialError('Use an inclusive line range such as #L10-L40.')
  return { file: name.slice(0, match.index), start, end }
}

/** A failed preflight has no approval to reuse. The direct reviewer may
 * remove files or shorten their ranges, never add a path or expand a range. */
export function narrowsSelection (before: string[], after: string[]) {
  const original = before.map(selection)
  return after.length > 0 && after.length <= before.length && after.every(name => {
    const next = selection(name)
    return original.some(item => item.file === next.file && item.start <= next.start && item.end >= next.end)
  }) && (after.length < before.length || after.some(name => !before.includes(name)))
}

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
    throw new MaterialError('Use individual workspace-relative paths with forward slashes, without globs or directories.')
  }
  const parts = file.split('/')
  if (parts.some(part => !part || part.startsWith('.') || part.trim() !== part || part.endsWith('.') ||
    /^(node_modules|credentials?|private|secrets?|auth|tokens?|passwd|id_rsa|id_ed25519|keychain|api[_-]?keys?)(\.|$)/i.test(part))) {
    throw new MaterialError('Hidden, credential and dependency paths cannot be shared.')
  }
  if (!/\.(?:diff|patch|md|mdx|txt|json|csv|tsv|yaml|yml|toml|xml|js|jsx|mjs|cjs|tsx?|css|scss|html?|vue|svelte|py|rb|go|java|rs|c|cpp|h|swift|kt|dart|sql|sh)$/i.test(file)) {
    throw new MaterialError('Unsupported text file extension.')
  }
  return parts
}

/** No directory walking, shell patterns, hidden files, links or devices.
 * Read once. The exact bytes inspected before approval form the outgoing package. */
export async function material (workspace: string, name: string, mode: 'draft' | 'single' | 'review' = 'draft'): Promise<Material> {
  const { file, start, end } = selection(name)
  const readOnly = mode !== 'draft'
  if (!readOnly && (end !== Infinity || /\.(diff|patch)$/i.test(file))) {
    throw new MaterialError('Line ranges and diff or patch files are for read-only reports only.')
  }
  const parts = checkedName(file)
  if (!workspace || !path.isAbsolute(workspace) || await realpath(workspace) !== workspace) {
    throw new MaterialError('The original workspace is no longer available.')
  }
  let absolute = workspace
  for (const part of parts) {
    absolute = path.join(absolute, part)
    const info = await lstat(absolute)
    if (info.isSymbolicLink() || (!info.isDirectory() && !info.isFile())) throw new MaterialError('Only regular files without links can be selected.')
  }
  if (await realpath(absolute) !== absolute) throw new MaterialError('The selected file has moved.')
  const handle = await open(absolute, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0))
  try {
    const info = await handle.stat()
    if (!info.isFile() || info.nlink !== 1) throw new MaterialError('Only regular files without links can be selected.')
    if (info.size > MAX_SOURCE) throw new MaterialError('Source exceeds the 1 MiB inspection limit.')
    if (!readOnly && info.size > MAX_FILE) throw new MaterialError('A draft file cannot exceed 48 KiB.')
    const actual = await lstat(absolute)
    if (actual.dev !== info.dev || actual.ino !== info.ino || await realpath(absolute) !== absolute) throw new MaterialError('The selected file has moved.')
    const data = Buffer.alloc(info.size + 1)
    const { bytesRead } = await handle.read(data, 0, data.length, 0)
    if (bytesRead !== info.size) throw new MaterialError('The selected file changed during preparation.')
    let content: string
    try {
      content = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(data.subarray(0, bytesRead))
    } catch {
      throw new MaterialError('Only UTF-8 text can be shared.')
    }
    // Inspect the entire source before extracting lines. A selector must
    // never bypass a blocked file or split a credential across boundaries.
    if (content.includes('\0') || publicText(content, MAX_SOURCE) !== content) {
      throw new MaterialError('Sensitive or binary material cannot be delegated.')
    }
    if (end !== Infinity || (mode !== 'review' && bytesRead > MAX_FILE)) {
      let line = 1
      let from = 0
      let to = content.length
      for (let i = 0; i < content.length; i++) {
        if (content[i] !== '\n' || i === content.length - 1) continue
        if (line === end) to = i + 1
        if (++line === start) from = i + 1
      }
      if (start > line || (end !== Infinity && end > line)) {
        throw new MaterialError(`Range exceeds ${line} lines. Select existing lines using #L1-L${line} syntax.`, true)
      }
      // Detach a short selection from a potentially large source string.
      content = Buffer.from(content.slice(from, to)).toString('utf8')
      const size = Buffer.byteLength(content)
      if (mode !== 'review' && size > MAX_FILE) {
        throw new MaterialError(`${size} B exceeds 48 KiB (${line} source lines). Select a smaller #Lstart-Lend range.`, true)
      }
    }
    if (readOnly && !content.trim()) throw new MaterialError('Selected material is empty.')
    return { file: name, content, baseline: digest(content), mode: info.mode & 0o777 }
  } finally {
    await handle.close()
  }
}

export async function readMaterials (workspace: string | undefined, files: string[], mode: 'draft' | 'single' | 'review' = 'single', signal?: AbortSignal): Promise<Material[]> {
  if (!files.length) return []
  if (!workspace) throw new MaterialError('A workspace is required for materials.')
  const maxFiles = mode === 'review' ? MAX_REVIEW_FILES : 8
  if (files.length > maxFiles || new Set(files.map(f => selection(f).file.normalize('NFC').toLowerCase())).size !== files.length) {
    throw new MaterialError(`Select at most ${maxFiles} unique files, one range per file.`)
  }
  const items: Material[] = []
  const issues: string[] = []
  const limit = mode === 'review' ? MAX_REVIEW : MAX_PACKAGE
  let size = 0
  for (const [index, file] of files.entries()) {
    signal?.throwIfAborted()
    try {
      const item = await material(workspace, file, mode)
      size += Buffer.byteLength(item.content)
      if (size <= limit) items.push(item)
    } catch (error) {
      const reason = error instanceof MaterialError ? error : new MaterialError('File missing or unreadable in this workspace.')
      const message = `materials[${index}] ${reason.message}`
      if (!reason.canNarrow) throw new MaterialError(message)
      issues.push(message)
    }
  }
  if (size > limit) issues.push(`Selected text exceeds ${limit / 1024} KiB (${size} B). Use fewer files or shorter ranges.`)
  if (issues.length) throw new MaterialError(issues.join(' '), mode !== 'draft')
  return items
}

export type MaterialPart = Pick<Material, 'file' | 'content'>

/** Pack complete lines without splitting a UTF-8 sequence or losing a byte.
 * The plan is fixed before consent. No more files are opened between turns. */
export function reviewParts (materials: Material[]): MaterialPart[][] {
  const parts: MaterialPart[][] = [[]]
  let used = 0
  function append (piece: MaterialPart) {
    const size = Buffer.byteLength(piece.content)
    if (size > MAX_FILE) throw new MaterialError('A single line exceeds 48 KiB. Select shorter lines.', true)
    if (used + size > MAX_PACKAGE || parts.at(-1)!.length >= 8) {
      if (parts.length >= MAX_PARTS) throw new MaterialError('Review needs over 8 parts. Choose fewer files or shorter ranges.', true)
      parts.push([])
      used = 0
    }
    parts.at(-1)!.push(piece)
    used += size
  }
  for (const [index, item] of materials.entries()) {
    if (Buffer.byteLength(item.content) <= MAX_FILE) {
      append(item)
      continue
    }
    // A range that spans several parts retains the source line numbers.
    const selected = selection(item.file)
    const bytes = Buffer.from(item.content)
    let start = 0
    let first = selected.start
    while (start < bytes.length) {
      let end = Math.min(start + MAX_FILE, bytes.length)
      if (end < bytes.length) {
        end = bytes.lastIndexOf(10, end - 1) + 1
        if (end <= start) throw new MaterialError(`materials[${index}] line ${first} exceeds 48 KiB. Select shorter lines.`, true)
      }
      const content = bytes.toString('utf8', start, end)
      let last = first
      for (let i = start; i < end - 1; i++) if (bytes[i] === 10) last++
      append({ file: `${selected.file}#L${first}-L${last}`, content })
      start = end
      first = last + 1
    }
  }
  return parts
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
