import type { ConversationStorageDetails } from '../../shared/storage-management.js'
import fs from 'node:fs'
import { createHash } from 'node:crypto'
import path from 'node:path'
import { isCompanionThread } from '../../shared/companion.js'
import type { ChatMessage, Conversation, ConversationListEntry } from './chat-history.js'
import { restoreLoggedTurnDurations } from './chat-turn-durations.js'
import { eligible, projectHistory, type WebHistory } from './web-chat-history.js'
import { projectBriefHistory, type BriefHistory, type BriefHistoryRequest } from './companion-brief-history.js'
import { conversationGroupingProject, normalizeAuthMode, validateConversationMetadata, type ConversationMetadataPatch } from '../../shared/conversation-metadata.js'

const CATALOG_FILE = 'catalog.json'

/** Time budget for the one-time grouping-root heal inside a single list(). */
const GROUPING_HEAL_BUDGET_MS = 3_000

function getMessageContentText (message: ChatMessage): string {
  const contentText = typeof message.content === 'string'
    ? message.content.trim()
    : message.content
      .filter(part => part.type === 'text')
      .map(part => part.text || '')
      .join(' ')
      .trim()

  const blockText = (message.blocks || [])
    .flatMap((block) => {
      switch (block.kind) {
        case 'content':
          return typeof block.content === 'string'
            ? [block.content]
            : block.content.filter(part => part.type === 'text').map(part => part.text || '')
        case 'attachment':
          return [block.fileName, block.previewText]
        case 'error':
          return [block.message]
        case 'auth_request':
          return [block.title, block.detail]
        default:
          return []
      }
    })
    .join(' ')
    .trim()

  return [message.speakerName, contentText, blockText]
    .filter(Boolean)
    .join(' ')
    .replace(/\s+/g, ' ')
    .trim()
}

function buildConversationIndex (messages: ChatMessage[]): Pick<ConversationListEntry, 'previewText'> {
  const searchSegments = messages.map(getMessageContentText).filter(Boolean)
  const latestPreview = [...searchSegments].reverse().find(Boolean) || ''
  const previewText = latestPreview ? (latestPreview.length > 96 ? `${latestPreview.slice(0, 96)}...` : latestPreview) : undefined
  // Only used to create/update the catalog entry. It is intentionally bounded
  // and never includes screenshots or the full conversation payload.
  return { previewText }
}

function sharedMessages (a: ChatMessage[], b: ChatMessage[]): number {
  let count = 0
  while (count < a.length && count < b.length) {
    const left = a[count]
    const right = b[count]
    if (left.id !== right.id || left.role !== right.role || left.content !== right.content) break
    count++
  }
  return count
}


function measureAttachments (messages: ChatMessage[]): ConversationStorageDetails {
  const details = { messageCount: messages.length, attachmentCount: 0, attachmentBytes: 0 }
  function include (value: object) {
    details.attachmentCount++
    details.attachmentBytes += Buffer.byteLength(JSON.stringify(value))
  }
  for (const message of messages) {
    if (message?.role !== 'user') continue
    // The composer mirrors images from content into display blocks. Match each
    // copy once so two intentional uploads of the same image still count twice.
    const images = new Map<string, number>()
    function inspect (content: ChatMessage['content'], fromBlock: boolean) {
      if (!Array.isArray(content)) return
      for (const part of content) {
        const url = part?.image_url?.url
        if (part?.type !== 'image_url' || typeof url !== 'string' || !/^data:image\/[^,]+,./i.test(url)) continue
        const copies = images.get(url) ?? 0
        if (!fromBlock) images.set(url, copies + 1)
        else if (copies) {
          images.set(url, copies - 1)
          continue
        }
        include(part)
      }
    }
    inspect(message.content, false)
    if (!Array.isArray(message.blocks)) continue
    for (const block of message.blocks) {
      if (block?.kind === 'attachment') include(block)
      if (block?.kind === 'content') inspect(block.content, true)
    }
  }
  return details
}

// Older histories only carry the folder snapshot. An explicit sidebar root
// stays independent of any directory currently being previewed.
function resolveWorkspaceRoot (conversation: Conversation): Pick<ConversationListEntry, 'workspaceRootPath' | 'workspaceRootName'> | undefined {
  if (conversation.workspaceRootPath) {
    return { workspaceRootPath: conversation.workspaceRootPath, workspaceRootName: conversation.workspaceRootName }
  }
  const folderTab = conversation.workspace?.tabs?.find(tab => tab.kind === 'folder')
  const tabState = folderTab?.state as Record<string, unknown> | undefined
  const fromTab = typeof tabState?.rootPath === 'string' ? tabState.rootPath.trim() : ''
  const fromLegacy = typeof conversation.folderWorkspace?.rootPath === 'string' ? conversation.folderWorkspace.rootPath.trim() : ''
  const rootPath = fromTab || fromLegacy
  if (!rootPath) return undefined
  const tabName = typeof tabState?.rootName === 'string' ? tabState.rootName.trim() : ''
  const legacyName = typeof conversation.folderWorkspace?.rootName === 'string' ? conversation.folderWorkspace.rootName.trim() : ''
  const rootName = tabName || legacyName || rootPath.split(/[\\/]/).filter(Boolean).pop() || rootPath
  return { workspaceRootPath: rootPath, workspaceRootName: rootName }
}

function inheritGroupingRoot (row: ConversationListEntry, source?: ConversationListEntry): void {
  if (row.workspaceRootPath || !source?.workspaceRootPath) return
  row.workspaceRootPath = source.workspaceRootPath
  if (source.workspaceRootName) row.workspaceRootName = source.workspaceRootName
}

function indexCatalog (rows: ConversationListEntry[]): Map<string, ConversationListEntry> {
  const byId = new Map(rows.map(row => [row.id, row]))
  // Old forks made with the folder closed lost their directory. Only recover
  // an unassigned fork if the parent still reflects its state at fork time.
  // Visiting shallow forks first also recovers chains without reading histories.
  const missing = rows.filter(row => row.forkedFromConversationId && row.forkedAt && !row.projectId && !row.workspaceRootPath)
  for (const fork of missing.sort((a, b) => (a.forkDepth ?? 0) - (b.forkDepth ?? 0))) {
    const parent = byId.get(fork.forkedFromConversationId!)
    if (parent && !parent.projectId && parent.updatedAt <= fork.forkedAt!) inheritGroupingRoot(fork, parent)
  }
  return byId
}

// Grouping root comparisons treat /a/b/ and /a/b as the same directory and
// ignore case (macOS/Windows default filesystems).
function normalizeRootKey (value: string): string {
  return value.replace(/[\\/]+$/, '').toLowerCase()
}

/** Working directories of the conversation's terminal tabs, normalized. */
function terminalWorkingDirectories (conversation: Conversation): string[] {
  const tabs = conversation.workspace?.tabs
  if (!Array.isArray(tabs)) return []
  const directories: string[] = []
  for (const tab of tabs) {
    if (tab.kind !== 'terminal') continue
    const cwd = tab.state?.cwd
    if (typeof cwd === 'string' && cwd.trim()) directories.push(normalizeRootKey(cwd))
  }
  return directories
}

/**
 * Worker-owned history storage. The conversation directory has two layers:
 * - catalog.json: lightweight list rows for the sidebar
 * - <id>.json: full messages, read only after a conversation is opened
 */
export class ChatHistoryStorage {
  private dir: string
  private summaries: Map<string, ConversationListEntry> | null = null
  private readonly metadataDir: string
  private readonly catalogPath: string
  private webRead?: { stamp: string; snapshot: WebHistory; timer: NodeJS.Timeout }

  constructor (userDataPath: string) {
    this.dir = path.join(userDataPath, 'conversations')
    this.catalogPath = path.join(this.dir, CATALOG_FILE)
    this.metadataDir = path.join(this.dir, 'metadata')
    if (!fs.existsSync(this.dir)) fs.mkdirSync(this.dir, { recursive: true })
    fs.mkdirSync(this.metadataDir, { recursive: true })
  }

  private filePath (id: string): string {
    if (typeof id !== 'string' || !/^[a-zA-Z0-9_-]+$/.test(id)) throw new Error('Invalid conversation id')
    return path.join(this.dir, `${id}.json`)
  }

  private metadataPath (id: string): string {
    return path.join(this.metadataDir, path.basename(this.filePath(id)))
  }

  private readMetadata (id: string): { patch: ConversationMetadataPatch; updatedAt: string } | null {
    const file = this.metadataPath(id)
    if (!fs.existsSync(file)) return null
    try {
      const record = JSON.parse(fs.readFileSync(file, 'utf-8'))
      if (typeof record.updatedAt !== 'string') return null
      // Unknown saved modes must not silently expose an older auto approval.
      if (record.patch?.authMode != null && record.patch.authMode !== 'full') record.patch.authMode = normalizeAuthMode(record.patch.authMode)
      return { patch: validateConversationMetadata(record.patch), updatedAt: record.updatedAt }
    } catch { return null }
  }

  private applyMetadata<T extends ConversationListEntry> (value: T, record: ReturnType<ChatHistoryStorage['readMetadata']>): T {
    if (record) {
      for (const [key, field] of Object.entries(record.patch)) {
        if (field === null) delete (value as Record<string, unknown>)[key]
        else (value as Record<string, unknown>)[key] = field
      }
      if (record.updatedAt > value.updatedAt) value.updatedAt = record.updatedAt
    }
    // Legacy fallback only when no patch ever wrote projectId — a patch may
    // have explicitly cleared it, and re-deriving would resurrect the value.
    if (!record || !('projectId' in record.patch)) {
      const projectId = conversationGroupingProject(value)
      if (projectId) value.projectId = projectId
    }
    if (value.authMode !== undefined && (value.authMode !== 'full' || value.groupId || value.channelBindingId)) {
      value.authMode = normalizeAuthMode(value.authMode, !!value.groupId)
    }
    return value
  }

  private writeAtomic (file: string, value: unknown): void {
    const temporary = `${file}.tmp`
    try {
      fs.writeFileSync(temporary, JSON.stringify(value), { encoding: 'utf-8', mode: 0o600 })
      fs.renameSync(temporary, file)
    } finally { fs.rmSync(temporary, { force: true }) }
  }

  private readCatalog (): ConversationListEntry[] | null {
    if (!fs.existsSync(this.catalogPath)) return null
    try {
      const value = JSON.parse(fs.readFileSync(this.catalogPath, 'utf-8'))
      if (!Array.isArray(value)) return null
      return value
        .filter(item => item && typeof item.id === 'string' && typeof item.updatedAt === 'string')
        .map(item => {
          const { searchText: _searchText, messages: _messages, documentWorkspace: _documents, folderWorkspace: _folder, workspace: _workspace, ...catalogItem } = item
          return this.applyMetadata({ ...catalogItem }, this.readMetadata(item.id))
        })
        .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))
    } catch { return null }
  }

  private writeCatalog (): void {
    if (!this.summaries) return
    const rows = [...this.summaries.values()]
      .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))
      .map(({ folderWorkspace: _folder, workspace: _workspace, ...row }) => row)
    this.writeAtomic(this.catalogPath, rows)
    // Mark the catalog as workspaceRoot-aware so the one-time migration in
    // list() only ever runs for installs whose catalog predates the field.
    try {
      if (!fs.existsSync(this.migrationMarkerPath())) {
        fs.writeFileSync(this.migrationMarkerPath(), new Date().toISOString(), 'utf-8')
      }
    } catch { /* best-effort marker */ }
  }

  private summary (conversation: Conversation, index = buildConversationIndex(conversation.messages || [])): ConversationListEntry {
    const { messages: _messages, documentWorkspace: _documents, folderWorkspace: _folder, workspace: _workspace, ...metadata } = conversation
    return { ...metadata, ...index, ...resolveWorkspaceRoot(conversation) }
  }

  /** One-time migration for installations created before catalog.json. */
  private rebuildCatalogFromConversationFiles (): ConversationListEntry[] {
    const convos: ConversationListEntry[] = []
    const files = fs.readdirSync(this.dir).filter(file => file.endsWith('.json') && file !== CATALOG_FILE)
    for (const file of files) {
      try {
        const rawConversation = JSON.parse(fs.readFileSync(path.join(this.dir, file), 'utf-8')) as Conversation
        if (!rawConversation || typeof rawConversation.id !== 'string' || typeof rawConversation.updatedAt !== 'string') continue
        convos.push(this.summary(this.applyMetadata(rawConversation, this.readMetadata(rawConversation.id))))
      } catch {
        // Ignore corrupted or temporary files.
      }
    }
    this.summaries = indexCatalog(convos)
    this.writeCatalog()
    return convos.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))
  }

  /** Display only. Never load messages, resolve paths, or expand the set of memory scopes. */
  memoryFolderNames (scopeIds: string[]): Record<string, string> {
    const names: Record<string, string> = {}
    if (!this.summaries) return names
    const wanted = new Set(scopeIds)
    const seen = new Set<string>()
    for (const row of this.summaries.values()) {
      if (!wanted.size) break
      const root = row.workspaceRootPath
      if (!root || typeof root !== 'string' || seen.has(root) || !path.isAbsolute(root) ||
          row.groupId || row.channelBindingId || isCompanionThread(row.id)) continue
      seen.add(root)
      const name = path.basename(root).trim()
      if (!name || name === '.' || name === '..' || /[\p{Cc}\p{Cf}\\/]/u.test(name)) continue
      // Keep byte order and alphabet in sync with worldbase_memory::folder_scope_id.
      const bytes = createHash('sha256').update(root).digest().subarray(0, 16)
      let key = 'folder-'
      for (const byte of bytes) key += String.fromCharCode(97 + (byte >> 4), 97 + (byte & 15))
      if (wanted.delete(key)) names[key] = name
    }
    return names
  }

  /** List only lightweight catalog rows. Full conversation files are not read. */
  list (): ConversationListEntry[] {
    if (!this.summaries) {
      const catalog = this.readCatalog()
      if (catalog) {
        // One-time migration: catalog rows created before workspaceRootPath
        // promotion lack the field, so the project sidebar would leave every
        // existing folder-workspace conversation ungrouped. Rebuild once.
        if (!fs.existsSync(this.migrationMarkerPath())) {
          try {
            const migrated = this.rebuildCatalogFromConversationFiles()
            fs.writeFileSync(this.migrationMarkerPath(), new Date().toISOString(), 'utf-8')
            return migrated
          } catch {
            // Fall through to the plain catalog read.
          }
        }
        this.summaries = indexCatalog(catalog)
        this.healGroupingRoots()
      } else return this.rebuildCatalogFromConversationFiles()
    }
    return [...this.summaries.values()].sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))
  }

  private migrationMarkerPath (): string {
    return path.join(this.dir, '.workspace-root-migrated')
  }

  private healMarkerPath (): string {
    return path.join(this.dir, '.grouping-root-healed')
  }

  private readHealConversation (id: string): Conversation | null {
    try {
      const file = this.filePath(id)
      if (!fs.existsSync(file)) return null
      return JSON.parse(fs.readFileSync(file, 'utf-8')) as Conversation
    } catch { return null }
  }

  /**
   * One-time repair for project groupings wiped before saves kept the grouping
   * root sticky (see inheritGroupingRoot): a full save captured while the
   * folder tab was closed cleared workspaceRootPath from the catalog, and the
   * conversation left its directory group after a restart. Conservative by
   * construction — a row is re-rooted only when every terminal tab in its
   * workspace snapshot agrees on one directory and that directory is already
   * the grouping root of another row, so existing groups can be rejoined but
   * new ones are never invented.
   *
   * The scan reads full histories and is therefore budgeted: an oversized
   * library heals across successive launches instead of delaying the first
   * sidebar read. The completion marker is only written when the scan ran to
   * the end.
   */
  private healGroupingRoots (): void {
    if (fs.existsSync(this.healMarkerPath())) return
    const startedAt = Date.now()
    let complete = true
    try {
      const rows = this.summaries ? [...this.summaries.values()] : []
      const knownRoots = new Map<string, { rootPath: string; rootName?: string }>()
      for (const row of rows) {
        if (!row.workspaceRootPath) continue
        knownRoots.set(normalizeRootKey(row.workspaceRootPath), {
          rootPath: row.workspaceRootPath,
          ...(row.workspaceRootName ? { rootName: row.workspaceRootName } : {})
        })
      }
      let changed = false
      for (const row of rows) {
        if (Date.now() - startedAt > GROUPING_HEAL_BUDGET_MS) { complete = false; break }
        if (row.workspaceRootPath) continue
        const conversation = this.readHealConversation(row.id)
        if (!conversation) continue
        const folderRoot = resolveWorkspaceRoot(conversation)
        if (folderRoot) {
          row.workspaceRootPath = folderRoot.workspaceRootPath
          row.workspaceRootName = folderRoot.workspaceRootName
          changed = true
          continue
        }
        const directories = [...new Set(terminalWorkingDirectories(conversation))]
        if (directories.length !== 1) continue
        const match = knownRoots.get(directories[0])
        if (!match) continue
        row.workspaceRootPath = match.rootPath
        row.workspaceRootName = match.rootName || match.rootPath.split(/[\\/]/).filter(Boolean).pop() || match.rootPath
        changed = true
      }
      if (changed) this.writeCatalog()
    } finally {
      if (complete) {
        try { fs.writeFileSync(this.healMarkerPath(), new Date().toISOString(), 'utf-8') } catch { /* best-effort marker */ }
      }
    }
  }

  /** Read one full conversation after the user opens it. */
  get (id: string, options?: { includeTurnDurations?: boolean }): Conversation | null {
    const fp = this.filePath(id)
    if (!fs.existsSync(fp)) return null
    try {
      const conversation = JSON.parse(fs.readFileSync(fp, 'utf-8')) as Conversation
      inheritGroupingRoot(conversation, this.summaries?.get(id))
      if (options?.includeTurnDurations && conversation.id === id && !conversation.groupId) {
        restoreLoggedTurnDurations(conversation, path.join(this.dir, '..', 'ai-logs', path.basename(fp)))
      }
      return this.applyMetadata(conversation, this.readMetadata(id))
    } catch { return null }
  }

  // Project inside the history worker. Polls of a long answer must not
  // transfer all embedded screenshots and attachment data to the main process.
  readWebChat (id: string): WebHistory | null {
    if (id === 'catalog' || isCompanionThread(id) || !/^[a-z0-9_-]{1,256}$/i.test(id)) return null
    try {
      const fp = this.filePath(id)
      const meta = this.metadataPath(id)
      const signature = (file: string) => {
        const stat = fs.lstatSync(file, { bigint: true })
        if (!stat.isFile()) throw new Error('Not a regular conversation')
        return [stat.ino, stat.size, stat.mtimeNs, stat.ctimeNs].join('-')
      }
      if (!fs.lstatSync(this.dir).isDirectory() || !fs.lstatSync(this.metadataDir).isDirectory()) return null
      const stamp = [id, signature(fp), fs.existsSync(meta) ? signature(meta) : ''].join('/')
      if (this.webRead?.stamp === stamp) return this.webRead.snapshot
      const row = this.get(id)
      if (!row || row.id !== id || !Array.isArray(row.messages) || !eligible(row)) return null
      const snapshot = projectHistory({ ...row, ...resolveWorkspaceRoot(row) })
      // Keep only one recent text projection. A new file, metadata change
      // or delete is checked before every read, including same-size edits.
      clearTimeout(this.webRead?.timer)
      const timer = setTimeout(() => { this.webRead = undefined }, 10_000)
      timer.unref()
      this.webRead = { stamp, snapshot, timer }
      return snapshot
    } catch { return null }
  }

  // No catalog rebuild or repair while preparing a brief. Keep screenshots,
  // tool logs and full transcripts inside the serialized history worker.
  readCompanionBrief (request: BriefHistoryRequest, busyIds: string[]): BriefHistory {
    const unavailable = { conversations: [], handoffs: [], incomplete: true }
    if (!isCompanionThread(request?.companionId)) return unavailable
    try {
      if (!fs.lstatSync(this.dir).isDirectory() || !fs.lstatSync(this.metadataDir).isDirectory()) return unavailable
      const catalog = this.summaries ? [...this.summaries.values()] : this.readCatalog()
      if (!catalog) return unavailable
      let remaining = 64 * 1024 * 1024
      return projectBriefHistory(request, busyIds, catalog, id => {
        const file = fs.lstatSync(this.filePath(id))
        if (!file.isFile() || file.size > Math.min(remaining, 32 * 1024 * 1024)) return null
        const metadata = this.metadataPath(id)
        if (fs.existsSync(metadata) && !fs.lstatSync(metadata).isFile()) return null
        remaining -= file.size
        return this.get(id)
      })
    } catch { return unavailable }
  }

  /** Read only the selected history file, without catalog migration or metadata reconciliation. */
  storageDetails (id: string): ConversationStorageDetails | null {
    const file = this.filePath(id)
    if (file === this.catalogPath) return null
    try {
      if (!fs.lstatSync(this.dir).isDirectory() || !fs.lstatSync(file).isFile()) return null
      const conversation = JSON.parse(fs.readFileSync(file, 'utf8')) as Conversation
      if (conversation?.id !== id || !Array.isArray(conversation.messages)) return null
      return measureAttachments(conversation.messages)
    } catch { return null }
  }

  private write (conversation: Conversation): void {
    this.writeAtomic(this.filePath(conversation.id), conversation)
  }

  private upsertSummary (summary: ConversationListEntry): void {
    if (!this.summaries) this.list()
    this.summaries!.set(summary.id, summary)
    this.writeCatalog()
  }

  // The terminal owns the original Rust transcript. The desktop copy follows
  // it until the user continues or edits messages here. If both clients add
  // messages, keep the desktop branch and route subsequent CLI turns to a
  // stable sibling identified by the first divergent terminal message.
  importCli (incoming: Conversation): string | undefined {
    if (isCompanionThread(incoming.id)) return
    if (!this.summaries) this.list()
    let id = incoming.id
    let start = 0
    while (true) {
      const file = this.filePath(id)
      if (!fs.existsSync(file)) {
        const fresh = { ...incoming, id }
        this.write(fresh)
        this.upsertSummary(this.summary(fresh))
        return id
      }
      if (!fs.lstatSync(file).isFile()) throw new Error('Invalid desktop transcript')
      const current = this.get(id)
      if (!current || current.id !== id || !Array.isArray(current.messages)) throw new Error('Unreadable desktop transcript')
      const shared = sharedMessages(incoming.messages, current.messages)
      if (shared === current.messages.length) {
        // Retain any desktop-specific settings, annotations and titles.
        const extended = {
          ...current,
          messages: [...current.messages, ...incoming.messages.slice(shared)],
          title: current.manualTitle ? current.title : incoming.title,
          updatedAt: incoming.updatedAt > current.updatedAt ? incoming.updatedAt : current.updatedAt
        }
        this.write(extended)
        this.upsertSummary(this.summary(extended))
        return id
      }
      if (shared === incoming.messages.length) return // Already continued on desktop.
      const next = Math.max(shared, start)
      if (next >= incoming.messages.length) return
      id = incoming.id + '_' + incoming.messages[next].id!.slice(4)
      start = next + 1
    }
  }

  /**
   * Compare and append inside the serialized history worker. A delayed
   * browser reply must not undo a local edit, undo a delete, or replace
   * attachments and workspace metadata with its text-only projection.
   */
  appendIfCurrent (id: string, updatedAt: string, count: number, lastId: string | undefined, messages: ChatMessage[], outcome?: ChatMessage['webReplyStatus'], selection?: { providerId: string, selectedModel: string }): ConversationListEntry | null {
    if (isCompanionThread(id)) return null
    const current = this.get(id)
    if (!current || current.id !== id || current.groupId || current.channelBindingId ||
        current.updatedAt !== updatedAt || current.messages.length !== count ||
        current.messages.at(-1)?.id !== lastId) return null
    current.messages.push(...messages)
    const last = current.messages.at(-1)
    if (outcome && last) last.webReplyStatus = outcome
    // Apply a confirmed phone model change in the same serialized write as
    // its prompt. A newer desktop selection will have failed the guard above.
    return this.save(current, selection)
  }

  save (conversation: Conversation, selection?: { providerId: string, selectedModel: string }): ConversationListEntry {
    // The last desktop write may have been queued *before* the worker
    // imported a newer CLI turn. Preserve that turn under the same sibling
    // id we would have chosen if the two writes arrived in reverse order.
    if (/^cli-[0-9a-f-]{36}(?:_\d+)?$/.test(conversation.id)) {
      const prior = this.get(conversation.id)
      if (prior?.messages.length && prior.messages.every(m => /^cli-\d+$/.test(m.id ?? ''))) {
        const shared = sharedMessages(prior.messages, conversation.messages)
        const first = prior.messages[shared]
        if (first && shared < conversation.messages.length) {
          const id = prior.id.split('_')[0] + '_' + first.id!.slice(4)
          if (id !== prior.id && !fs.existsSync(this.filePath(id))) {
            const preserved = { ...prior, id }
            this.write(preserved)
            this.upsertSummary(this.summary(preserved))
          }
        } else if (first) {
          // A delayed settings-only save had not seen the new messages.
          conversation.messages = [...conversation.messages, ...prior.messages.slice(shared)]
        }
      }
    }
    this.applyMetadata(conversation, this.readMetadata(conversation.id))
    if (selection) {
      conversation.providerId = selection.providerId
      conversation.selectedModel = selection.selectedModel
    }
    conversation.updatedAt = new Date().toISOString()
    const summary = this.summary(conversation)
    if (!summary.workspaceRootPath) {
      if (!this.summaries) this.list()
      const previous = this.summaries?.get(summary.id) ??
        (summary.forkedFromConversationId ? this.summaries?.get(summary.forkedFromConversationId) : undefined)
      inheritGroupingRoot(summary, previous)
    }
    inheritGroupingRoot(conversation, summary)
    this.write(conversation)
    fs.rmSync(this.metadataPath(conversation.id), { force: true })
    this.upsertSummary(summary)
    return summary
  }

  updateMetadata (id: string, input: ConversationMetadataPatch): ConversationListEntry | null {
    const patch = validateConversationMetadata(input)
    if (!fs.existsSync(this.filePath(id))) return null
    if (!this.summaries) this.list()
    const summary = this.summaries?.get(id)
    if (!summary) return null
    const record = {
      patch: { ...this.readMetadata(id)?.patch, ...patch },
      updatedAt: new Date().toISOString()
    }
    const updated = this.applyMetadata({ ...summary }, record)
    // Persist a group downgrade so clearing groupId cannot revive a stale review mode.
    if (updated.authMode && updated.authMode !== (record.patch.authMode ?? summary.authMode)) record.patch.authMode = updated.authMode
    this.writeAtomic(this.metadataPath(id), record)
    this.summaries!.set(id, updated)
    this.writeCatalog()
    return updated
  }

  rename (id: string, title: string): boolean {
    const fp = this.filePath(id)
    if (!fs.existsSync(fp)) return false
    const nextTitle = title.trim()
    if (!nextTitle) return false
    try {
      const conversation = this.get(id)
      if (!conversation) return false
      conversation.title = nextTitle
      conversation.manualTitle = true
      this.write(conversation)
      fs.rmSync(this.metadataPath(id), { force: true })
      if (!this.summaries) this.list()
      const cached = this.summaries?.get(id)
      if (cached) {
        this.summaries!.set(id, { ...cached, title: nextTitle, manualTitle: true })
        this.writeCatalog()
      }
      return true
    } catch { return false }
  }

  delete (id: string): boolean {
    const fp = this.filePath(id)
    if (!fs.existsSync(fp)) return false
    fs.unlinkSync(fp)
    fs.rmSync(this.metadataPath(id), { force: true })
    if (!this.summaries) this.list()
    this.summaries?.delete(id)
    this.writeCatalog()
    return true
  }
}
