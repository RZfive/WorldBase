import { minimalEnvironment, sandboxCommand, runSandboxProbe } from '../system-capabilities/agent-sandbox.js'
import { cliCommand, cliProbeDirectory, cliStateDirectory } from './sandbox.js'
import fs from 'node:fs'
import path from 'node:path'
import type { LocalAgentKind, LocalAgentProfile, LocalAgentSession, LocalAgentSessionSummary } from '../../shared/local-agent-types.js'
import { localWorkerKindFromId } from '../../shared/local-agent-types.js'
import { parseLocalAgentSessions } from './session-parser.js'
import { listCodexSessions } from './codex-sessions.js'

const LOCAL_AGENT_PREFIX = 'local_cli_'

export function localAgentId (kind: LocalAgentKind): string {
  return `${LOCAL_AGENT_PREFIX}${kind}`
}

export function localAgentKindFromId (id: string): LocalAgentKind | null {
  if (!id.startsWith(LOCAL_AGENT_PREFIX)) return null
  const kind = id.slice(LOCAL_AGENT_PREFIX.length)
  return kind === 'codex' || kind === 'claude' || kind === 'opencode' ? kind : null
}

function localSessionKind (id: string): LocalAgentKind | null {
  return localAgentKindFromId(id) || localWorkerKindFromId(id)
}

const CATALOG: Array<Omit<LocalAgentProfile, 'executablePath' | 'available' | 'version'>> = [
  {
    agentId: localAgentId('codex'),
    kind: 'codex',
    name: 'Codex CLI',
    description: 'OpenAI Codex coding agent; JSONL events and resumable sessions.',
    supportsResume: true,
    supportsStructuredEvents: true,
    supportsSessionDiscovery: true
  },
  {
    agentId: localAgentId('claude'),
    kind: 'claude',
    name: 'Claude Code CLI',
    description: 'Claude Code coding agent; JSON events and resumable sessions.',
    supportsResume: true,
    supportsStructuredEvents: true,
    supportsSessionDiscovery: true
  },
  {
    agentId: localAgentId('opencode'),
    kind: 'opencode',
    name: 'OpenCode CLI',
    description: 'OpenCode coding agent; JSON events and resumable sessions.',
    supportsResume: true,
    supportsStructuredEvents: true,
    supportsSessionDiscovery: true
  }
]

async function executableVersion (executablePath: string, data: string): Promise<string | undefined> {
  try {
    const cwd = cliProbeDirectory(data)
    const command = sandboxCommand(cwd, 'read-only', executablePath, ['--version'])
    const stdout = await runSandboxProbe(command, 5000)
    return stdout.trim().split('\n')[0]?.trim() || undefined
  } catch {
    return undefined
  }
}

export class LocalAgentRegistry {
  readonly cliData: string
  private readonly sessionFile: string
  private readonly retiredSessionFile: string
  private readonly sessionTaskFile: string
  private discoveryPromise?: Promise<LocalAgentProfile[]>
  private readonly activeRuns = new Set<string>()
  private readonly pendingSessionReleases = new Set<string>()

  constructor (userDataPath: string) {
    const dir = path.join(userDataPath, 'local-agents')
    fs.mkdirSync(dir, { recursive: true })
    if (fs.lstatSync(dir).isSymbolicLink()) throw new Error('Unsafe local agent directory.')
    this.cliData = fs.realpathSync(dir)
    this.sessionFile = path.join(dir, 'sessions.json')
    this.retiredSessionFile = path.join(dir, 'retired-sessions.json')
    this.sessionTaskFile = path.join(dir, 'session-tasks.json')
  }

  cliState (groupId: string, agentId: string, workspaceRoot: string): string {
    return cliStateDirectory(this.cliData, groupId, agentId, workspaceRoot)
  }

  async discover (selectedIds?: ReadonlySet<string>): Promise<LocalAgentProfile[]> {
    // Probing launches a CLI with --version. A scoped run must not run
    // executables outside its selection, even during discovery.
    if (selectedIds) return await this.probe(CATALOG.filter(profile => selectedIds.has(profile.agentId)))
    this.discoveryPromise ||= this.probe()
    try {
      return await this.discoveryPromise
    } finally {
      this.discoveryPromise = undefined
    }
  }

  /** During Bot planning, check installation without launching any CLI, even with --version. */
  installedNames (): Array<Pick<LocalAgentProfile, 'agentId' | 'name' | 'kind'>> {
    return CATALOG.filter(profile => this.findExecutable(profile.kind)).map(({ agentId, name, kind }) => ({ agentId, name, kind }))
  }

  private findExecutable (kind: LocalAgentKind): string {
    for (const entry of (minimalEnvironment().PATH || '').split(path.delimiter)) {
      if (!path.isAbsolute(entry)) continue
      const candidate = path.join(entry, process.platform === 'win32' ? `${kind}.exe` : kind)
      try {
        fs.accessSync(candidate, fs.constants.X_OK)
        if (fs.statSync(candidate).isFile()) return candidate
      } catch {
        continue
      }
    }
    return ''
  }

  private async probe (catalog = CATALOG): Promise<LocalAgentProfile[]> {
    return await Promise.all(catalog.map(async profile => {
      const executablePath = this.findExecutable(profile.kind)
      return {
        ...profile,
        executablePath,
        available: Boolean(executablePath),
        version: executablePath ? await executableVersion(executablePath, this.cliData) : undefined
      }
    }))
  }

  async get (agentId: string): Promise<LocalAgentProfile | null> {
    const kind = localSessionKind(agentId)
    return kind ? (await this.discover(new Set([localAgentId(kind)]))).find(profile => profile.kind === kind) || null : null
  }

  async discoverSessions (agentId: string, workspaceRoot: string): Promise<LocalAgentSessionSummary[]> {
    const profile = await this.get(agentId)
    if (!profile?.available || !profile.supportsSessionDiscovery) return []
    const args = profile.kind === 'claude'
      ? ['agents', '--json', '--all', '--cwd', workspaceRoot]
      : ['session', 'list', '--format', 'json', '--max-count', '100']
    let stdout: string
    const state = this.cliState('', profile.agentId, workspaceRoot)
    try {
      if (profile.kind === 'codex') {
        stdout = await listCodexSessions(profile.executablePath, workspaceRoot, state)
      } else {
        const command = cliCommand(profile.kind, profile.executablePath, args, workspaceRoot, state)
        stdout = await runSandboxProbe(command, 10000, 2 * 1024 * 1024)
      }
    } catch (error) {
      const failure = error as { code?: string | number; stderr?: string; message?: string }
      const detail = failure.stderr?.trim().slice(-1000) || failure.code || failure.message || 'unknown error'
      throw new Error(`${profile.name} could not list sessions: ${detail}`)
    }
    const root = fs.realpathSync(workspaceRoot)
    const claimed = new Set(Object.values(this.readSessions()).filter(session => localSessionKind(session.agentId) === profile.kind).map(session => session.sessionId))
    const retired = new Set(this.readRetiredSessions())
    return parseLocalAgentSessions(profile.kind, stdout).filter(session => {
      if (claimed.has(session.sessionId) || retired.has(session.sessionId) || !session.cwd) return false
      try {
        return fs.realpathSync(session.cwd) === root
      } catch {
        return false
      }
    })
  }

  getSession (groupId: string, agentId: string, cwd: string): LocalAgentSession | null {
    return this.readSessions()[this.sessionKey(groupId, agentId, cwd)] || null
  }

  saveSession (groupId: string, agentId: string, cwd: string, sessionId: string): void {
    const kind = localSessionKind(agentId)
    sessionId = sessionId.trim()
    if (!groupId || !kind || !sessionId) throw new Error('Invalid local Agent session.')
    if (this.isSessionRetired(sessionId)) throw new Error('This CLI session was cleared and cannot be resumed.')
    const key = this.sessionKey(groupId, agentId, cwd)
    const sessions = this.readSessions()
    if (Object.entries(sessions).some(([entry, value]) => entry !== key && localSessionKind(value.agentId) === kind && value.sessionId === sessionId)) {
      throw new Error('This session is already assigned to another room or workspace.')
    }
    sessions[key] = {
      agentId,
      sessionId,
      updatedAt: new Date().toISOString()
    }
    this.writeSessions(sessions)
  }

  getSessionTask (groupId: string, agentId: string, cwd: string): string | null {
    return this.readSessionTasks()[this.sessionKey(groupId, agentId, cwd)] || null
  }

  saveSessionTask (groupId: string, agentId: string, cwd: string, task: string): void {
    if (!groupId || !localSessionKind(agentId)) throw new Error('Invalid local Agent task context.')
    const tasks = this.readSessionTasks()
    tasks[this.sessionKey(groupId, agentId, cwd)] = task.slice(0, 12_000)
    this.writeSessionTasks(tasks)
  }

  forgetSession (groupId: string, agentId: string, cwd: string): void {
    const key = this.sessionKey(groupId, agentId, cwd)
    if (this.activeRuns.has(key)) throw new Error('A local Agent is still running.')
    const sessions = this.readSessions()
    const sessionId = sessions[key]?.sessionId
    if (sessionId) {
      delete sessions[key]
      this.writeSessions(sessions)
      const retired = new Set(this.readRetiredSessions())
      retired.add(sessionId)
      this.writeRetiredSessions([...retired].slice(-1000))
    }
    const tasks = this.readSessionTasks()
    if (Object.hasOwn(tasks, key)) {
      delete tasks[key]
      this.writeSessionTasks(tasks)
    }
  }

  releaseWorkerSessions (groupId: string, workerId: string): void {
    if (!localWorkerKindFromId(workerId)) throw new Error('Invalid local worker ID.')
    this.releaseSessions([groupId, workerId], false)
  }

  releaseRoomSessions (groupId: string): void {
    this.releaseSessions([groupId], true)
  }

  /** Cancelling a Bot signals its child processes before they have exited.
   * Block reuse until the last process has released its session. */
  releaseRoomSessionsWhenIdle (groupId: string): void {
    const prefix = `${JSON.stringify([groupId]).slice(0, -1)},`
    if ([...this.activeRuns].some(key => key.startsWith(prefix))) {
      this.pendingSessionReleases.add(groupId)
      return
    }
    this.releaseRoomSessions(groupId)
    this.pendingSessionReleases.delete(groupId)
  }

  isSessionRetired (sessionId: string): boolean {
    return this.readRetiredSessions().includes(sessionId.trim())
  }

  private releaseSessions (identity: string[], retireSessions: boolean): void {
    const prefix = `${JSON.stringify(identity).slice(0, -1)},`
    if ([...this.activeRuns].some(key => key.startsWith(prefix))) throw new Error('A local Agent is still running.')
    const sessions = this.readSessions()
    const keys = Object.keys(sessions).filter(key => key.startsWith(prefix))
    if (keys.length && retireSessions) {
      const retired = new Set(this.readRetiredSessions())
      for (const key of keys) {
        const sessionId = sessions[key]?.sessionId
        if (sessionId) retired.add(sessionId)
      }
      this.writeRetiredSessions([...retired].slice(-1000))
    }
    for (const key of keys) delete sessions[key]
    if (keys.length) this.writeSessions(sessions)
    const tasks = this.readSessionTasks()
    const taskKeys = Object.keys(tasks).filter(key => key.startsWith(prefix))
    for (const key of taskKeys) delete tasks[key]
    if (taskKeys.length) this.writeSessionTasks(tasks)
  }

  reserveRun (groupId: string, agentId: string, cwd: string): () => void {
    if (this.pendingSessionReleases.has(groupId)) throw new Error('This workspace is releasing its local Agent sessions.')
    const key = this.sessionKey(groupId, agentId, cwd)
    if (this.activeRuns.has(key)) throw new Error('This local Agent is already working in the room.')
    this.activeRuns.add(key)
    return () => {
      this.activeRuns.delete(key)
      if (this.pendingSessionReleases.has(groupId)) this.releaseRoomSessionsWhenIdle(groupId)
    }
  }

  bindSession (groupId: string, agentId: string, cwd: string, sessionId: string): void {
    const key = this.sessionKey(groupId, agentId, cwd)
    if (this.activeRuns.has(key)) {
      throw new Error('Stop the current local Agent turn before changing its session.')
    }
    this.saveSession(groupId, agentId, cwd, sessionId)
    const tasks = this.readSessionTasks()
    if (Object.hasOwn(tasks, key)) {
      delete tasks[key]
      this.writeSessionTasks(tasks)
    }
  }

  private sessionKey (groupId: string, agentId: string, cwd: string): string {
    return JSON.stringify([groupId, agentId, path.resolve(cwd)])
  }

  private writeSessions (sessions: Record<string, LocalAgentSession>): void {
    const temporary = `${this.sessionFile}.${process.pid}.tmp`
    fs.writeFileSync(temporary, JSON.stringify(sessions, null, 2), 'utf-8')
    fs.renameSync(temporary, this.sessionFile)
  }

  private readSessionTasks (): Record<string, string> {
    try {
      const parsed = JSON.parse(fs.readFileSync(this.sessionTaskFile, 'utf-8')) as unknown
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {}
      return Object.fromEntries(Object.entries(parsed).filter((entry): entry is [string, string] => typeof entry[1] === 'string'))
    } catch {
      return {}
    }
  }

  private writeSessionTasks (tasks: Record<string, string>): void {
    const temporary = `${this.sessionTaskFile}.${process.pid}.tmp`
    fs.writeFileSync(temporary, JSON.stringify(tasks, null, 2), 'utf-8')
    fs.renameSync(temporary, this.sessionTaskFile)
  }

  private readRetiredSessions (): string[] {
    try {
      const parsed = JSON.parse(fs.readFileSync(this.retiredSessionFile, 'utf-8')) as unknown
      return Array.isArray(parsed)
        ? parsed.filter((value): value is string => typeof value === 'string' && Boolean(value.trim()))
        : []
    } catch {
      return []
    }
  }

  private writeRetiredSessions (sessionIds: string[]): void {
    const temporary = `${this.retiredSessionFile}.${process.pid}.tmp`
    fs.writeFileSync(temporary, JSON.stringify(sessionIds, null, 2), 'utf-8')
    fs.renameSync(temporary, this.retiredSessionFile)
  }

  private readSessions (): Record<string, LocalAgentSession> {
    try {
      const parsed = JSON.parse(fs.readFileSync(this.sessionFile, 'utf-8')) as Record<string, LocalAgentSession>
      return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {}
    } catch {
      return {}
    }
  }
}
