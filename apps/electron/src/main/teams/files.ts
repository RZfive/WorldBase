import { createHash, randomUUID } from 'node:crypto'
import { constants } from 'node:fs'
import { lstat, mkdir, open, readFile, realpath, rename, rm, writeFile } from 'node:fs/promises'
import path from 'node:path'
import type { TeamArtifact, TeamFilePreview, TeamFileRequest } from '../../shared/team.js'
import { MAX_REVIEW_FILES } from '../../shared/subagents.js'
import { publicText, sensitiveMaterialLine, type TeamJournal } from './journal.js'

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

type Selection = ReturnType<typeof selection> & { index: number }
type MaterialMode = 'draft' | 'single' | 'review'

function groupSelections (files: string[], mode: MaterialMode) {
  const groups = new Map<string, Selection[]>()
  for (const [index, name] of files.entries()) {
    const item = { ...selection(name), index }
    const key = item.file.normalize('NFC').toLowerCase()
    const group = groups.get(key)
    if (!group) groups.set(key, [item])
    else if (mode !== 'review' || group[0].file !== item.file) {
      throw new MaterialError('Use unique paths. Multiple ranges require the same exact file name in a read-only review.')
    } else group.push(item)
  }
  return groups
}

/** Coalesce adjacent and overlapping intervals only. Never fill a gap.
 * Preserve the original index for diagnostics and package ordering. */
function union (ranges: Selection[]) {
  const result: Selection[] = []
  for (const range of [...ranges].sort((a, b) => a.start - b.start)) {
    const last = result.at(-1)
    if (last && range.start <= last.end + 1) {
      last.end = Math.max(last.end, range.end)
      last.index = Math.min(last.index, range.index)
    } else result.push({ ...range })
  }
  return result
}

/** A retry may split an approved interval but cannot add lines or get a
 * fresh attempt by restating the same coverage in a different order. */
export function narrowsSelection (before: string[], after: string[]) {
  if (!after.length || after.length > MAX_REVIEW_FILES) return false
  const coverage = (names: string[]) => [...groupSelections(names, 'review').values()].flatMap(union)
  const contains = (outer: Selection[], inner: Selection[]) => inner.every(next =>
    outer.some(item => item.file === next.file && item.start <= next.start && item.end >= next.end))
  const original = coverage(before)
  const next = coverage(after)
  return contains(original, next) && !contains(next, original)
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

class SensitiveSource extends MaterialError {
  readonly line: number
  constructor (line: number) {
    super('Sensitive material at source line ' + line + '. Check the file locally before delegating.')
    this.line = line
  }
}

type CapturedSource = { content: string; size: number; sensitiveLine?: number }
type ReviewSources = ReadonlyMap<string, CapturedSource>

/** The Rust root may produce evidence before it spawns its first child.
 * Keep it private to this turn, never in the journal or a workspace file.
 * Only a handle previously issued on this stream can resolve to text. */
export class ReviewOutputs {
  private readonly sources = new Map<string, CapturedSource>()
  private bytes = 0
  private owner?: string

  capture (root: string, workspace: string, content: string) {
    if (!root || (this.owner && root !== this.owner) || content.length > 2 * MAX_SOURCE) return
    let data
    try { data = JSON.parse(content) } catch { return }
    const id = data?.reviewMaterial
    const text = data?.stdout
    if (typeof id !== 'string' || !/^wb-output:[0-9a-f]{32}$/.test(id) || this.sources.has(id) ||
      typeof data.workspace_root !== 'string' || !path.isAbsolute(data.workspace_root) ||
      path.toNamespacedPath(data.workspace_root) !== path.toNamespacedPath(workspace) ||
      data.status !== 'completed' || data.exitCode !== 0 || data.error || data.timedOut || data.background ||
      data.outputTruncated !== false || data.outputFileTruncated || data.stdoutTruncated ||
      data.truncated || data.stdoutFile != null || data.stdoutTail != null ||
      typeof text !== 'string' || !text.trim() || /[\0\uFFFD]/.test(text)) return
    const size = Buffer.byteLength(text)
    if (size > MAX_SOURCE) return
    // Scan the complete stdout, including lines outside the requested range.
    // Keep only the location of a blocked source for the existing gap report.
    const sensitiveLine = sensitiveMaterialLine(text)
    const source = sensitiveLine ? { sensitiveLine, size: 0, content: '' } : { size, content: text }
    this.owner = root
    this.sources.set(id, source)
    this.bytes += source.size
    for (const [key, old] of this.sources) {
      if (this.sources.size <= 128 && this.bytes <= 2 * MAX_SOURCE) break
      this.sources.delete(key)
      this.bytes -= old.size
    }
  }

  forRoot (root?: string): ReviewSources | undefined {
    return root && root === this.owner ? this.sources : undefined
  }

  clear () {
    this.sources.clear()
    this.bytes = 0
    this.owner = undefined
  }
}

/** No directory walking, shell patterns, hidden files, links or devices.
 * Read once. The exact bytes inspected before approval form the outgoing package. */
async function readSource (workspace: string, file: string, mode: MaterialMode, outputs?: ReviewSources) {
  if (file.startsWith('wb-output:')) {
    if (mode !== 'review') throw new MaterialError('Command output is for read-only reports only.')
    const source = outputs?.get(file)
    if (!source) throw new MaterialError('Command output is unavailable for this turn. Use a current reviewMaterial reference or existing source lines.')
    if (source.sensitiveLine) throw new SensitiveSource(source.sensitiveLine)
    return { content: source.content, mode: 0o400 }
  }
  const readOnly = mode !== 'draft'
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
    if (content.includes('\0')) throw new MaterialError('Binary material cannot be delegated.')
    const blocked = sensitiveMaterialLine(content)
    if (blocked) throw new SensitiveSource(blocked)
    return { content, mode: info.mode & 0o777 }
  } finally {
    await handle.close()
  }
}

export type ReviewGap = { index: number; reason: 'sensitive' | 'range'; line: number; detail: string }

async function selectedSource (workspace: string, group: Selection[], mode: MaterialMode, gaps?: ReviewGap[], outputs?: ReviewSources) {
  const { file } = group[0]
  if (mode === 'draft' && (group[0].end !== Infinity || /\.(diff|patch)$/i.test(file))) {
    throw new MaterialError('Line ranges and diff or patch files are for read-only reports only.')
  }
  const source = await readSource(workspace, file, mode, outputs).catch(error => {
    if (!(error instanceof SensitiveSource) || !gaps) throw error
    for (const { index } of group) gaps.push({ index, reason: 'sensitive', line: error.line, detail: error.message })
  })
  if (!source) return []
  // Resolve only requested boundaries in one pass over the immutable source.
  const offsets = new Map<number, number>([[1, 0]])
  const boundaries = new Set(group.flatMap(r => [r.start, r.end + 1]))
  const text = source.content
  let lines = 1
  for (let i = 0; i < text.length - 1; i++) {
    if (text[i] !== '\n') continue
    lines++
    if (boundaries.has(lines)) offsets.set(lines, i + 1)
  }
  const valid = group.filter(({ index, end }) => {
    if (end === Infinity || end <= lines) return true
    const detail = 'Range exceeds ' + lines + ' lines. Select existing lines using #L1-L' + lines + ' syntax.'
    if (!gaps) throw new MaterialError(detail, true)
    gaps.push({ index, reason: 'range', line: lines, detail })
    return false
  })
  return union(valid).map(({ start, end, index }) => {
    const content = end === Infinity ? text : Buffer.from(text.slice(offsets.get(start), offsets.get(end + 1))).toString('utf8')
    const size = Buffer.byteLength(content)
    if (mode !== 'review' && size > MAX_FILE) {
      throw new MaterialError(size + ' B exceeds 48 KiB (' + lines + ' source lines). Select a smaller #Lstart-Lend range.', true)
    }
    if (mode !== 'draft' && !content.trim()) throw new MaterialError('Selected material is empty.')
    const name = end === Infinity ? file : file + '#L' + start + '-L' + end
    return { index, item: { file: name, content, baseline: digest(content), mode: source.mode } }
  })
}

export async function material (workspace: string, name: string, mode: MaterialMode = 'draft'): Promise<Material> {
  const [result] = await selectedSource(workspace, [{ ...selection(name), index: 0 }], mode)
  return result.item
}

/** Only a first, read-only review may explicitly collect gaps. Strict readers,
 * drafts, retries, invalid paths, links and binary sources still fail closed. */
export async function readMaterials (workspace: string | undefined, files: string[], mode: MaterialMode = 'single', signal?: AbortSignal, gaps?: ReviewGap[], outputs?: ReviewSources): Promise<Material[]> {
  if (!files.length) return []
  if (!workspace) throw new MaterialError('A workspace is required for materials.')
  const maxFiles = mode === 'review' ? MAX_REVIEW_FILES : 8
  if (files.length > maxFiles) throw new MaterialError('Select at most ' + maxFiles + ' entries including line ranges.')
  const items: { index: number; item: Material }[] = []
  const issues: string[] = []
  const limit = mode === 'review' ? MAX_REVIEW : MAX_PACKAGE
  let size = 0
  for (const group of groupSelections(files, mode).values()) {
    signal?.throwIfAborted()
    try {
      const ranges = await selectedSource(workspace, group, mode, mode === 'review' ? gaps : undefined, outputs)
      for (const entry of ranges) {
        size += Buffer.byteLength(entry.item.content)
        if (size <= limit) items.push(entry)
      }
    } catch (error) {
      const reason = error instanceof MaterialError ? error : new MaterialError('File missing or unreadable in this workspace.')
      const message = 'materials[' + group[0].index + '] ' + reason.message
      if (!reason.canNarrow) throw new MaterialError(message)
      issues.push(message)
    }
  }
  if (size > limit) issues.push('Selected text exceeds ' + limit / 1024 + ' KiB (' + size + ' B). Use fewer files or shorter ranges.')
  if (issues.length) throw new MaterialError(issues.join(' '), mode !== 'draft')
  gaps?.sort((a, b) => a.index - b.index)
  if (!items.length && gaps?.length) throw gapError(gaps)
  return items.sort((a, b) => a.index - b.index).map(entry => entry.item)
}

export function gapError (gaps: ReviewGap[]) {
  const gap = gaps.find(g => g.reason === 'sensitive') ?? gaps[0]
  return new MaterialError('materials[' + gap.index + '] ' + gap.detail, gap.reason === 'range')
}

export type MaterialPart = Pick<Material, 'file' | 'content'>

/** Render an approved read-only snapshot with source line references. The
 * selection, consent digest and editable text always use the original bytes.
 * Only use numbering when it fits the existing call count and size limits. */
export function numberedReview (materials: Material[], plain: MaterialPart[][]): MaterialPart[][] | undefined {
  const size = materials.reduce((sum, m) => sum + Buffer.byteLength(m.content), 0)
  for (const step of [1, 8]) {
    let overhead = 0
    const annotated: MaterialPart[] = []
    for (const { file, content } of materials) {
      let line = selection(file).start
      const rendered = content.replace(/(?:^|(?<=\n))(?!$)/g, (_, offset) => {
        const n = line++
        return n % step === 0 || offset === 0 ? 'L' + n + '|' : ''
      })
      overhead += Buffer.byteLength(rendered) - Buffer.byteLength(content)
      if (overhead > 0.15 * size || size + overhead > MAX_REVIEW) break
      annotated.push({ file, content: rendered })
    }
    if (annotated.length !== materials.length) continue
    try {
      const parts = reviewParts(annotated)
      if (parts.length <= plain.length) return parts
    } catch (error) {
      if (!(error instanceof MaterialError)) throw error
    }
  }
}

/** Pack complete lines without splitting a UTF-8 sequence or losing a byte.
 * The plan is fixed before consent. No more files are opened between turns. */
export function reviewParts (materials: MaterialPart[]): MaterialPart[][] {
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
    if (Buffer.byteLength(after) > MAX_FILE || after.includes('\0') || sensitiveMaterialLine(after)) throw new Error('Unsafe proposal.')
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
