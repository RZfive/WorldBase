import { mkdirSync } from 'node:fs'
import path from 'node:path'
import { openSqliteDatabase, type SqliteDatabase } from '../sqlite-database.js'
import type { LocalAgentKind } from '../../shared/local-agent-types.js'
import { isSideChatId } from '../../shared/conversation-metadata.js'
import {
  isSubagentProgress, MAX_REVIEW_FILES, subagentActive, subagentRoot, type SubagentOptions, type SubagentProgress
} from '../../shared/subagents.js'
import {
  acceptedTask, currentAssignments, needsAttention, reviewingPackage, TEAM_QUIET_MS, teamBusy, teamQueued, validTransition,
  type TeamActive, type TeamArtifact, type TeamInboxItem, type TeamSeen, type TeamPage, type TeamRecord, type TeamRun, type TeamRunStatus
} from '../../shared/team.js'

export type PublicFrame = {
  kind: string
  streamId: string
  seq: number
  ts?: string
  task?: unknown
  taskId?: unknown
  callId?: unknown
  content?: unknown
  items?: unknown
}
interface SessionInfo {
  conversationId: string
  sessionId: string
  senderId: number
  label: string
  options: SubagentOptions
  workspace?: string
  project?: string
  /** Present only on Bot-owned streams, which can survive a window reload. */
  botTitle?: string
}

// Match only a complete, non-literal expression. A second credential on the
// same line still needs inspection. Review excerpts often have line numbers.
function codeReference (key: string, offset: number, text: string, source: boolean) {
  const prefix = text.slice(Math.max(0, offset - 160), offset)
  const tail = text.slice(offset, offset + 160)
  if (source && prefix.endsWith('.') && /^[\w$]+[ \t]*={2,3}[ \t]*(?:""|'')(?=[\s)};,|&]|$)/.test(tail)) return true
  // An empty-string condition is common in Go. Do not exempt assignments,
  // nonempty literals, or other fields following the condition.
  if (source && /\b(?:if|case)[ \t]+$/.test(prefix) &&
    /^[a-zA-Z_]\w*[ \t]*==[ \t]*""[ \t]*(?:\{|:|\|\||&&)/.test(tail)) return true
  if (!key.startsWith('token')) return false
  if (source && /^token[ \t]*:[ \t]*0(?=[ \t]*[,}])/.test(tail) &&
    /\buseRef\(\{[^{}\r\n]*$/.test(prefix)) return true
  const start = source ? prefix.slice(prefix.lastIndexOf('\n') + 1).replace(/^[ \t]*\d{1,7}[ \t]+/, '') : prefix
  if (/(?:^|\n)[+ -]?[ \t]*const[ \t]+$/.test(start)) {
    if (/^token[ \t]*=[ \t]*(?:\+\+)?[a-zA-Z_$][\w$]*\.current[ \t]*;/.test(tail)) return true
    return source && /^token[ \t]*=[ \t]*(?:\+\+[\w$]+(?:\.[\w$]+|\[[\w$]+\])|[a-zA-Z_$][\w$]*\.token)[ \t]*;/.test(tail)
  }
  return /(?:^|\n)[+ -]?[ \t]*if[ \t]*\([ \t]*$/.test(start) &&
    /^token[ \t]*===[ \t]+[a-zA-Z_$][\w$]*\.current[ \t]*\)/.test(tail)
}

function maskAssignments (text: string, source: boolean): string {
  // Start each possible key only once, including in long identifiers.
  const key = /(?:(?<![\w-])[\w-]*(?:token|password|secret|api[_-]?key)|authorization|cookie)["']?\s*[:=]\s*/giu
  const value = /(?:"[^"]*"|'[^']*'|[^\s,;]+)/uy
  let masked = ''
  let from = 0
  for (let match = key.exec(text); match; match = key.exec(text)) {
    // Resume immediately after an exempt key. Consuming its unquoted value
    // would swallow adjacent fields in expressions like a.Token==""&&b.Secret=…
    if (codeReference(match[0], match.index, text, source)) continue
    value.lastIndex = key.lastIndex
    if (!value.test(text)) continue
    masked += text.slice(from, key.lastIndex) + '[redacted]'
    from = value.lastIndex
    key.lastIndex = from
  }
  return masked + text.slice(from)
}

function maskedText (value: string, source: boolean): string {
  const text = value
    .replace(/-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z ]*PRIVATE KEY-----|$)/giu, '[redacted]')
    .replace(/\b(?:sk-[\w-]{12,}|gh[pousr]_[\w-]{12,}|github_pat_[\w-]+|AKIA[0-9A-Z]{16}|Bearer\s+\S+)/giu,
      (match, offset, text) => source && /^bearer[ \t]+token$/i.test(match) &&
        /(?:^|\n)[ \t]*(?:\d+[ \t]+)?\/\/[ \t][^\r\n]*$/.test(text.slice(Math.max(0, offset - 240), offset))
        ? match : '[redacted]')
  return maskAssignments(text, source)
    .replace(/(https?:\/\/)[^/\s]+@/giu, '$1[redacted]@')
}

export function publicText (value: string, limit = 1024): string {
  return maskedText(value, false).slice(0, limit)
}

/** Keep the more specific source rules out of chat, instructions and logs.
 * Return only the location, never the value that triggered the check. */
export function sensitiveMaterialLine (value: string): number | undefined {
  const masked = maskedText(value, true)
  if (masked === value) return
  let line = 1
  for (let i = 0; i < value.length && value[i] === masked[i]; i++) {
    if (value[i] === '\n') line++
  }
  return line
}

// Select fields explicitly. Future provider metadata and raw tool values must
// not enter the public activity history by accident.
function publicTask (source: SubagentProgress, first: boolean): SubagentProgress {
  const { taskId, parentTaskId, index, status, phase, toolCount, elapsedMs, inputTokens, outputTokens, totalCost, assignment, step } = source
  const task: SubagentProgress = {
    taskId, parentTaskId, index, status, phase, toolCount, elapsedMs, inputTokens, outputTokens, totalCost,
    description: publicText(source.description, 160)
  }
  if (assignment) {
    const review = assignment.review
    task.assignment = {
      id: assignment.id, attempt: assignment.attempt, executor: assignment.executor,
      scope: publicText(assignment.scope), acceptance: publicText(assignment.acceptance),
      materials: assignment.materials?.slice(0, MAX_REVIEW_FILES).map(s => publicText(s, 512)),
      review: review && { reviewer: review.reviewer, decision: review.decision, evidence: publicText(review.evidence, 2048) }
    }
  }
  if (step) {
    task.step = {
      callId: step.callId, name: publicText(step.name, 120), state: step.state, exitCode: step.exitCode,
      summary: step.summary && publicText(step.summary, 160), artifact: step.artifact && publicText(step.artifact)
    }
  }
  if (source.prompt && first) task.prompt = publicText(source.prompt, 6000)
  if (source.result && !assignment?.review) task.result = publicText(source.result, 24000)
  if (source.error) task.error = publicText(source.error, 2000)
  if (source.instruction) task.instruction = publicText(source.instruction, 2000)
  if (source.tool) task.tool = publicText(source.tool, 120)
  if (source.toolSummary) task.toolSummary = publicText(source.toolSummary, 160)
  if (source.model) task.model = publicText(source.model, 180)
  return task
}

export interface RetainedBinding {
  taskId: string
  assignment: string
  executor: LocalAgentKind
  model?: string
  sessionId: string
}
type ChangeListener = (conversationId: string, rootId: string) => void

/** The main process is the only writer. Root ownership comes from the chat
 * route, never a renderer-supplied task id. Separate from transient side chats. */
export class TeamJournal {
  private readonly db: SqliteDatabase
  private readonly active = new Map<string, TeamSession>()
  private readonly notify: ChangeListener

  constructor (userData: string, notify: ChangeListener = () => {}) {
    mkdirSync(userData, { recursive: true })
    this.notify = notify
    this.db = openSqliteDatabase(path.join(userData, 'team-runs.sqlite'))
    this.db.exec('PRAGMA journal_mode=WAL; PRAGMA foreign_keys=ON; PRAGMA synchronous=NORMAL; PRAGMA secure_delete=ON;')
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS team_runs (
        root TEXT PRIMARY KEY, conversation TEXT NOT NULL, label TEXT NOT NULL,
        started INTEGER NOT NULL, updated INTEGER NOT NULL, last_order INTEGER NOT NULL DEFAULT 0,
        status TEXT NOT NULL, mode TEXT NOT NULL, slots INTEGER NOT NULL, workspace TEXT,
        report TEXT, retained INTEGER NOT NULL DEFAULT 0, lost_writer INTEGER NOT NULL DEFAULT 0,
        project TEXT, shared_slots INTEGER, reviewed_order INTEGER NOT NULL DEFAULT -1
      );
      CREATE INDEX IF NOT EXISTS team_by_update ON team_runs(mode, updated DESC);
      CREATE INDEX IF NOT EXISTS team_by_chat ON team_runs(conversation, started DESC);
      CREATE TABLE IF NOT EXISTS team_events (
        id INTEGER PRIMARY KEY AUTOINCREMENT, root TEXT NOT NULL REFERENCES team_runs(root) ON DELETE CASCADE,
        seq INTEGER NOT NULL, at INTEGER NOT NULL, item TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS team_by_order ON team_events(root, id);
      CREATE UNIQUE INDEX IF NOT EXISTS team_by_sequence ON team_events(root, seq) WHERE seq >= 0;
      CREATE TABLE IF NOT EXISTS team_bindings (
        root TEXT NOT NULL REFERENCES team_runs(root) ON DELETE CASCADE,
        task TEXT NOT NULL, assignment TEXT NOT NULL, executor TEXT NOT NULL, model TEXT,
        session TEXT NOT NULL, busy INTEGER NOT NULL DEFAULT 0,
        PRIMARY KEY (root,assignment), UNIQUE (root,task)
      );
      CREATE TABLE IF NOT EXISTS team_files (
        root TEXT NOT NULL REFERENCES team_runs(root) ON DELETE CASCADE, task TEXT NOT NULL, file TEXT NOT NULL,
        baseline TEXT NOT NULL, version TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'staged',
        PRIMARY KEY (root,task,file)
      );
    `)
    const columns = new Set(this.db.prepare('PRAGMA table_info(team_runs)').all().map(column => column.name))
    if (!columns.has('lost_writer')) this.db.exec('ALTER TABLE team_runs ADD COLUMN lost_writer INTEGER NOT NULL DEFAULT 0')
    if (!columns.has('shared_slots')) this.db.exec('ALTER TABLE team_runs ADD COLUMN shared_slots INTEGER')
    if (!columns.has('project')) this.db.exec('ALTER TABLE team_runs ADD COLUMN project TEXT')
    if (!columns.has('reviewed_order')) this.db.exec('ALTER TABLE team_runs ADD COLUMN reviewed_order INTEGER NOT NULL DEFAULT -1')
    // No child process can be identified by its old PID or stream id. Do
    // not infer a successful finish, restore approval or silently relaunch it.
    for (const { root } of this.db.prepare("SELECT root FROM team_runs WHERE status='live'").all()) {
      this.end(String(root), 'interrupted')
    }
    for (const row of this.db.prepare('SELECT root,task FROM team_bindings WHERE busy=1').all()) {
      this.contact(String(row.root), String(row.task), 'followupFailed')
    }
  }

  start (info: SessionInfo): TeamSession {
    if (!info.conversationId || isSideChatId(info.conversationId)) throw new Error('Cannot persist a temporary chat')
    return new TeamSession(this, info)
  }

  begin (root: string, session: TeamSession): void {
    const info = session.info
    const now = Date.now()
    const project = info.workspace || info.project
    this.db.prepare('INSERT INTO team_runs(root,conversation,label,started,updated,status,mode,slots,shared_slots,workspace,project) VALUES(?,?,?,?,?,?,?,?,?,?,?)')
      .run(root, info.conversationId, publicText(info.label, 160), now, now, 'live', info.options.mode, info.options.maxParallel, info.options.sharedMaxParallel ?? null,
        info.workspace ?? null, info.botTitle ? publicText(info.botTitle, 96) : project ? publicText(path.basename(project), 96) : null)
    this.active.set(root, session)
  }

  // An automatic run can start with internal work and add a local assignment
  // later. Expose it in the managed inbox only when the first one arrives.
  markManaged (root: string, session: TeamSession): void {
    if (this.active.get(root) !== session) return
    this.db.prepare("UPDATE team_runs SET mode='team' WHERE root=? AND status='live'").run(root)
  }

  append (root: string, record: Omit<TeamRecord, 'order'>): void {
    const { at, seq, ...item } = record
    // Keep the event and its pagination cursor together across a crash.
    const changed = this.db.transaction(() => {
      const inserted = this.db.prepare('INSERT OR IGNORE INTO team_events(root,seq,at,item) VALUES(?,?,?,?)')
        .run(root, seq, at, JSON.stringify(item))
      if (!inserted.changes) return false
      this.db.prepare('UPDATE team_runs SET updated=?,last_order=? WHERE root=?')
        .run(Date.now(), inserted.lastInsertRowid, root)
      return true
    })()
    if (!changed) return
    const session = this.active.get(root)
    if (session) this.notify(session.info.conversationId, root)
  }

  end (root: string, status: Exclude<TeamRunStatus, 'live'>, report?: string): void {
    this.db.transaction(() => {
      this.db.prepare('UPDATE team_runs SET status=?,report=? WHERE root=?').run(status, report ? publicText(report, 18000) : null, root)
      this.append(root, { at: Date.now(), seq: -1, callId: '', action: status === 'interrupted' ? 'interrupted' : 'finished', detail: status })
    })()
    this.active.delete(root)
  }

  session (sessionId: string): TeamSession | undefined {
    return [...this.active.values()].find(active => active.info.sessionId === sessionId)
  }

  detach (session: TeamSession) {
    if (!session.root || this.active.get(session.root) !== session || session.closed) return
    // Reattaching restores control but cannot revive the old renderer's
    // transcript writer. Keep this bit across restarts and follow-up actions.
    this.db.prepare('UPDATE team_runs SET lost_writer=1 WHERE root=?').run(session.root)
    session.detached = true
    this.notify(session.info.conversationId, session.root)
  }

  attach (conversationId: string, root: string, senderId: number, available?: (id: string) => boolean) {
    const session = this.active.get(root)
    if (!session || session.closed || session.info.conversationId !== conversationId ||
        session.info.options.mode !== 'team' || !session.detached || available && !available(session.info.sessionId)) return null
    session.info.senderId = senderId
    session.detached = false
    this.notify(conversationId, root)
    return session.info.sessionId
  }

  live (): TeamActive[] {
    return [...this.active].filter(([, s]) => s.info.options.mode === 'team').map(([rootId, session]) => {
      const tasks = session.roster()
      const busy = tasks.filter(task => teamBusy(task) || reviewingPackage(task))
      const now = Date.now()
      const quiet = busy.filter(t => session.quiet(t.taskId, now)).length
      return {
        rootId, conversationId: session.info.conversationId, label: publicText(session.info.label, 120),
        attention: tasks.filter(needsAttention).length, running: busy.length - quiet, quiet,
        members: tasks.length,
        queued: tasks.filter(teamQueued).length,
        waiting: tasks.filter(t => t.phase === 'waitingChildren').length
      }
    })
  }

  /** Include unresolved items regardless of age and a small recent history.
   * This index never parses the events or opens a project directory. */
  inbox (): TeamInboxItem[] {
    const active = new Map(this.live().map(run => [run.rootId, run]))
    const rows = this.db.prepare(`
      WITH recent AS (SELECT root FROM team_runs WHERE mode='team' ORDER BY updated DESC,rowid DESC LIMIT 30)
      SELECT root,conversation,label,project,updated,status,last_order,reviewed_order,
        (lost_writer=1 AND report IS NOT NULL) AS background_report,
        CASE WHEN retained=1 AND status!='live' THEN
          (SELECT COUNT(*) FROM team_files WHERE root=team_runs.root AND status='staged')
        ELSE 0 END AS staged
      FROM team_runs WHERE mode='team' AND (
        status='live' OR root IN recent OR (reviewed_order<last_order AND
          (status IN ('interrupted','failed','partial') OR (lost_writer=1 AND report IS NOT NULL) OR
          (retained=1 AND EXISTS(SELECT 1 FROM team_files WHERE root=team_runs.root AND status='staged')))))
      ORDER BY updated DESC,rowid DESC`).all()
    return rows.map(row => {
      const rootId = String(row.root)
      const status = row.status as TeamRunStatus
      const staged = Number(row.staged)
      const backgroundReport = !!row.background_report
      const live = active.get(rootId)
      const attention = live?.attention ?? 0
      const pending = status === 'live' ? attention > 0 : Number(row.reviewed_order) < Number(row.last_order) &&
        (staged > 0 || backgroundReport || ['interrupted', 'failed', 'partial'].includes(status))
      return {
        rootId, conversationId: String(row.conversation), label: String(row.label),
        project: row.project ? String(row.project) : undefined,
        updatedAt: Number(row.updated), lastOrder: Number(row.last_order),
        ...(live && { members: live.members, queued: live.queued, quiet: live.quiet, waiting: live.waiting }),
        running: live?.running ?? 0, attention, status, pending, staged, backgroundReport
      }
    }).sort((a, b) => Number(b.pending) - Number(a.pending) ||
      Number(b.status === 'live') - Number(a.status === 'live') || b.updatedAt - a.updatedAt)
  }

  // Seen is not a verdict. A later receipt reopens the item. Pending live
  // authorizations can only be settled via the dedicated consent flow.
  acknowledge (request: TeamSeen): boolean {
    if (!request || !Number.isSafeInteger(request.lastOrder)) return false
    const changed = this.db.prepare(`UPDATE team_runs SET reviewed_order=last_order
      WHERE mode='team' AND status!='live' AND root=? AND conversation=? AND last_order=? AND reviewed_order<last_order`)
      .run(request.rootId, request.conversationId, request.lastOrder)
    if (changed.changes) this.notify(request.conversationId, request.rootId)
    return !!changed.changes
  }

  list (conversationId: string, senderId: number): TeamRun[] {
    const rows = this.db.prepare(`SELECT root, label, started, updated, mode, slots, shared_slots, status, last_order, retained,
      (lost_writer=1 AND report IS NOT NULL) AS background_report,
      (SELECT COUNT(*) FROM team_bindings WHERE root=team_runs.root) AS contacts
      FROM team_runs WHERE conversation=? ORDER BY started DESC, rowid DESC`).all(conversationId)
    return rows.map(row => this.summary(row, senderId))
  }

  private summary (row: Record<string, unknown>, senderId: number): TeamRun {
    const rootId = String(row.root)
    const active = this.active.get(rootId)
    const attached = active && !active.detached && (active.info.senderId === senderId || (senderId >= 0 && !!active.info.botTitle))
    return {
      rootId, label: String(row.label), createdAt: Number(row.started), updatedAt: Number(row.updated),
      mode: row.mode as TeamRun['mode'], maxParallel: Number(row.slots),
      ...(row.shared_slots ? { sharedMaxParallel: Number(row.shared_slots) } : {}),
      status: row.status as TeamRunStatus, lastOrder: Number(row.last_order),
      sessionId: attached ? active.info.sessionId : undefined, retained: !!row.retained,
      backgroundReport: row.background_report ? true : undefined,
      contactCount: !active && row.retained && row.contacts ? Number(row.contacts) : undefined
    }
  }

  read (conversation: string, root: string, sender: number, after = 0): TeamPage | null {
    const row = this.db.prepare('SELECT *, (lost_writer=1 AND report IS NOT NULL) AS background_report FROM team_runs WHERE conversation=? AND root=?').get(conversation, root)
    if (!row) return null
    const run = this.summary(row, sender)
    if (row.report) run.report = String(row.report)
    const records = this.db.prepare('SELECT * FROM team_events WHERE root=? AND id>? ORDER BY id LIMIT 128')
      .all(root, Math.max(0, after)).map(entry => ({
        order: Number(entry.id), at: Number(entry.at), seq: Number(entry.seq), ...JSON.parse(String(entry.item))
      })) as TeamRecord[]
    const artifacts = this.db.prepare('SELECT task AS taskId,file,baseline,version,status FROM team_files WHERE root=? ORDER BY rowid')
      .all(root) as unknown as TeamArtifact[]
    const retainedTasks = run.retained && run.status !== 'live'
      ? this.db.prepare('SELECT task,model,busy FROM team_bindings WHERE root=?').all(root).map(row => ({
        taskId: String(row.task), model: row.model ? String(row.model) : undefined, busy: !!row.busy
      })) : []
    return { run, records, artifacts, retainedTasks, more: !!records.length && records.at(-1)!.order < run.lastOrder }
  }

  recordAction (sessionId: string, owner: string, action: TeamRecord['action'], detail?: string): void {
    const root = subagentRoot(owner) ?? owner
    const session = this.active.get(root)
    if (session?.info.sessionId === sessionId) session.action(owner, action, detail)
  }

  bind (root: string, binding: RetainedBinding): void {
    const task = this.active.get(root)?.lastTask(binding.taskId)
    if (!task?.assignment || task.assignment.id !== binding.assignment ||
      task.assignment.executor !== binding.executor || !subagentActive(task.status)) return
    this.db.prepare(`INSERT OR REPLACE INTO team_bindings(root,task,assignment,executor,model,session)
      VALUES(?,?,?,?,?,?)`).run(root, binding.taskId, binding.assignment, binding.executor, binding.model ?? null, binding.sessionId)
  }

  binding (conversation: string, root: string, task: string): RetainedBinding | undefined {
    const row = this.db.prepare(`
      SELECT b.* FROM team_bindings AS b JOIN team_runs AS r ON b.root=r.root
      WHERE r.conversation=? AND r.root=? AND r.retained=1 AND r.mode='team' AND r.status<>'live' AND b.task=?
    `).get(conversation, root, task)
    if (!row || subagentRoot(task) !== root) return
    return {
      taskId: task, assignment: String(row.assignment), executor: row.executor as LocalAgentKind,
      model: row.model ? String(row.model) : undefined, sessionId: String(row.session)
    }
  }

  unbind (root: string, assignment: string): void {
    this.db.prepare('DELETE FROM team_bindings WHERE root=? AND assignment=?').run(root, assignment)
    const row = this.db.prepare('SELECT conversation FROM team_runs WHERE root=?').get(root)
    if (row) this.notify(String(row.conversation), root)
  }

  contact (root: string, task: string, action: 'followup' | 'answered' | 'followupFailed' | 'followupStopped', content?: string) {
    this.db.transaction(() => {
      const busy = action === 'followup' ? 1 : 0
      const updated = this.db.prepare('UPDATE team_bindings SET busy=? WHERE root=? AND task=? AND busy<>?')
        .run(busy, root, task, busy)
      if (!updated.changes) return
      this.append(root, { at: Date.now(), seq: -1, callId: '', owner: task, action, detail: content && publicText(content, 8000) })
      const row = this.db.prepare('SELECT conversation FROM team_runs WHERE root=?').get(root)
      if (row) this.notify(String(row.conversation), root)
    })()
  }

  retained (root: string): void {
    this.db.prepare('UPDATE team_runs SET retained=1 WHERE root=?').run(root)
  }

  stage (root: string, item: TeamArtifact): void {
    if (!this.active.has(root) || subagentRoot(item.taskId) !== root) throw new Error('Assignment is no longer active.')
    this.db.prepare('INSERT INTO team_files(root,task,file,baseline,version) VALUES(?,?,?,?,?)')
      .run(root, item.taskId, item.file, item.baseline, item.version)
  }

  workspace (conversation: string, root: string): string | null {
    const row = this.db.prepare('SELECT workspace FROM team_runs WHERE root=? AND conversation=? AND retained=1').get(root, conversation)
    return typeof row?.workspace === 'string' ? row.workspace : null
  }

  accepted (conversation: string, root: string, task: string): boolean {
    if (subagentRoot(task) !== root || !this.workspace(conversation, root)) return false
    // Check every link. A draft from an accepted leaf is obsolete if its
    // manager was sent back for rework. Never rely on a renderer verdict.
    let id = task
    for (let depth = 0; depth < 2; depth++) {
      const row = this.db.prepare(`
        SELECT item FROM team_events WHERE root=? AND json_extract(item,'$.task.taskId')=? ORDER BY id DESC LIMIT 1
      `).get(root, id)
      if (!row) return false
      const last = (JSON.parse(String(row.item)) as TeamRecord).task
      const review = last?.assignment?.review
      if (!last || last.status !== 'completed' || review?.decision !== 'accept' || review.reviewer !== (last.parentTaskId ?? root)) return false
      if (!last.parentTaskId) return true
      id = last.parentTaskId
    }
    return false
  }

  applied (root: string, item: TeamArtifact): void {
    const run = this.db.transaction(() => {
      const saved = this.db.prepare("UPDATE team_files SET status='applied' WHERE root=? AND task=? AND file=? AND version=?")
        .run(root, item.taskId, item.file, item.version)
      if (!saved.changes) return
      this.append(root, { seq: -1, callId: '', owner: item.taskId, at: Date.now(), action: 'adopted', detail: item.file + ' @ ' + item.version.slice(0, 12) })
      return this.db.prepare('SELECT conversation FROM team_runs WHERE root=?').get(root)
    })()
    if (run) this.notify(String(run.conversation), root)
  }

  release (conversation: string, root: string): boolean {
    if (this.active.has(root) || this.db.prepare('SELECT 1 FROM team_bindings WHERE root=? AND busy=1').get(root)) return false
    const changed = this.db.transaction(() => {
      const result = this.db.prepare('UPDATE team_runs SET retained=0,workspace=NULL WHERE conversation=? AND root=? AND retained=1')
        .run(conversation, root)
      if (!result.changes) return false
      this.db.prepare('DELETE FROM team_bindings WHERE root=?').run(root)
      this.db.prepare("UPDATE team_files SET status='missing' WHERE root=? AND status='staged'").run(root)
      return true
    })()
    if (changed) this.notify(conversation, root)
    return changed
  }

  remove (conversation: string): void {
    for (const [root, session] of this.active) {
      if (session.info.conversationId !== conversation) continue
      session.close()
      this.active.delete(root)
    }
    this.db.prepare('DELETE FROM team_runs WHERE conversation=?').run(conversation)
  }

  close (): void { this.db.close() }
}

export class TeamSession {
  private readonly journal: TeamJournal
  private readonly lifetime = new AbortController()
  get signal (): AbortSignal { return this.lifetime.signal }
  readonly info: SessionInfo
  private readonly last = new Map<string, SubagentProgress>()
  private readonly seen = new Map<string, number>()

  quiet (id: string, now: number): boolean { return now - (this.seen.get(id) ?? now) >= TEAM_QUIET_MS }
  private readonly attempts = new Map<string, SubagentProgress>()
  private readonly watchers = new Set<() => void>()
  private lastSeq = -1
  root?: string
  closed = false
  partialReport?: string
  detached = false
  detach?: () => void
  constructor (journal: TeamJournal, info: SessionInfo) {
    this.journal = journal
    this.info = { ...info }
  }

  observe (frame: PublicFrame): void {
    if (this.closed || !Number.isSafeInteger(frame.seq) || frame.seq <= this.lastSeq || !frame.streamId ||
        (this.root && this.root !== frame.streamId)) return
    const at = Date.parse(frame.ts || '') || Date.now()
    const callId = typeof frame.callId === 'string' ? frame.callId : ''
    const record: Omit<TeamRecord, 'order'> = { at, seq: frame.seq, callId }
    if (frame.kind === 'subagent_update' && isSubagentProgress(frame.task)) {
      const task = frame.task
      if (subagentRoot(task.taskId) !== frame.streamId || !callId ||
          task.parentTaskId !== (task.taskId.includes(':subagent:2:') ? task.taskId.split(':subagent:2:')[0] : undefined)) return
      const previous = this.last.get(task.taskId)
      if (!validTransition(previous, task) || !previous && task.assignment?.review) return
      if (!previous && task.assignment) {
        const { id, attempt } = task.assignment
        const prior = this.attempts.get(id)
        if (attempt === 1 ? id !== task.taskId || prior :
          !prior || prior.parentTaskId !== task.parentTaskId || prior.assignment?.attempt !== attempt - 1 ||
          prior.assignment.review?.decision !== 'retry' || prior.assignment.executor !== task.assignment.executor) return
        if (task.assignment.executor !== 'worldbase' && (this.info.options.mode === 'auto' || this.info.options.mode === 'parallel')) {
          // Do not change the model's original run policy or the saved settings.
          this.info.options = { ...this.info.options, mode: 'team' }
          if (this.root) this.journal.markManaged(this.root, this)
        }
      }
      if (!this.root) {
        this.journal.begin(frame.streamId, this)
        this.root = frame.streamId
      }
      if (task.assignment) this.attempts.set(task.assignment.id, task)
      this.last.set(task.taskId, task)
      this.seen.set(task.taskId, at)
      record.task = publicTask(task, !previous)
    } else if (frame.kind === 'subagent_todo_update' && typeof frame.taskId === 'string' &&
      this.last.has(frame.taskId) && Array.isArray(frame.items)) {
      record.owner = frame.taskId
      record.todo = frame.items.slice(0, 100).filter(i => typeof i?.title === 'string' && typeof i?.status === 'string')
        .map(i => ({ title: publicText(i.title, 240), status: publicText(i.status, 32) }))
    } else if (frame.kind === 'steered' && this.root && typeof frame.content === 'string') {
      record.owner = this.root
      record.action = 'received'
      record.detail = publicText(frame.content, 1600)
    } else return
    if (!this.root) return
    this.lastSeq = frame.seq
    this.journal.append(this.root, record)
    for (const check of this.watchers) check()
  }

  /** Nested frames are relayed through the lead. A child host request can
   * arrive first. Wait for the authenticated root stream to confirm ownership. */
  async pendingPackage (taskId: string, signal: AbortSignal): Promise<SubagentProgress | undefined> {
    if (this.closed || signal.aborted) return
    return await new Promise(resolve => {
      const finish = (task?: SubagentProgress) => {
        clearTimeout(timer)
        this.watchers.delete(check)
        signal.removeEventListener('abort', cancel)
        resolve(task)
      }
      const cancel = () => finish()
      const timer = setTimeout(cancel, 5000)
      const check = () => {
        const task = this.last.get(taskId)
        if (this.closed || task && !subagentActive(task.status)) return cancel()
        if (task?.phase === 'awaitingApproval' || task?.phase === 'preparing' || task?.phase === 'reviewApproved') finish(task)
      }
      signal.addEventListener('abort', cancel, { once: true })
      this.watchers.add(check)
      check()
    })
  }

  /** Only a new, authenticated native decision can settle an open approval.
   * Do not replay an old decision on a later mode change or unrelated frame. */
  onReviewApproved (taskId: string, grant: () => void) {
    let last = this.last.get(taskId)
    const check = () => {
      const next = this.last.get(taskId)
      if (last === next || this.closed) return
      last = next
      if (next?.status === 'queued' && next.phase === 'reviewApproved') grant()
    }
    this.watchers.add(check)
    return () => { this.watchers.delete(check) }
  }

  bind (binding: RetainedBinding) {
    if (this.root && !this.closed) this.journal.bind(this.root, binding)
  }

  unbind (id: string) {
    if (this.root && !this.closed) this.journal.unbind(this.root, id)
  }

  lastTask (taskId: string) { return this.last.get(taskId) }

  roster () { return currentAssignments([...this.last.values()]) }

  action (owner: string, action: TeamRecord['action'], detail?: string): void {
    if (!this.root || this.closed || owner !== this.root && subagentRoot(owner) !== this.root) return
    const at = Date.now()
    if (action === 'reviewPart' || action === 'workerProgress') this.seen.set(owner, at)
    this.journal.append(this.root, { owner, action, callId: '', seq: -1, at, detail: detail && publicText(detail, 1600) })
  }

  finish (status: Exclude<TeamRunStatus, 'live'>, report?: string): void {
    if (this.closed) return
    if (this.root) {
      if (status === 'completed' && this.roster().some(task => task.assignment && !acceptedTask(task))) status = 'partial'
      if (status === 'partial' && report?.trim()) this.partialReport = publicText(report, 18000)
      this.journal.end(this.root, status, report)
    }
    this.close()
  }

  close (): void {
    if (this.closed) return
    this.detach?.()
    this.closed = true
    this.lifetime.abort()
    for (const check of this.watchers) check()
  }
}
