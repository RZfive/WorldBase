import { mkdtempSync, realpathSync, rm } from 'node:fs'
import { minimalEnvironment, sandboxCommand, systemShell, stopProcessTree } from '../../../src/main/system-capabilities/agent-sandbox.js'
import os from 'node:os'
import path from 'node:path'
import { randomUUID } from 'node:crypto'
import * as pty from 'node-pty'
import { broadcastToAppWindows } from '../windows.js'
import { buildTerminalSnapshot } from './terminal-ansi.js'

/**
 * TerminalManager — 主进程 PTY 会话池
 *
 * 工作区终端 tab 通过 IPC 在这里创建/读写会话；Rust 宿主请求
 * `terminal_automation` 按 `conversationId` 路由到发起会话自己的激活终端，
 * Agent 专用 PTY 对用户可见。手动创建的终端永远不能成为自动化目标。
 */

const SCROLLBACK_CHAR_LIMIT = 200_000
const MAX_SESSIONS = 12

export interface TerminalSessionCreateOptions {
  cwd?: string
  cols?: number
  rows?: number
  /** Brightness of the creating xterm canvas; selects the spawn-time COLORFGBG. */
  colorScheme?: 'dark' | 'light'
  /** Owning chat conversation id for per-conversation AI terminal isolation. */
  conversationId?: string
}

export interface TerminalSessionInfo {
  id: string
  cwd: string
  cols: number
  rows: number
  active: boolean
  exited: boolean
  exitCode: number | null
  createdAt: number
  /** Owning chat conversation id, when bound to a conversation workspace. */
  conversationId?: string
}

export interface TerminalAttachResult {
  info: TerminalSessionInfo
  rawScrollback: string
}

export interface TerminalSnapshotRequest {
  lines?: number
  maxChars?: number
}

export interface TerminalSnapshot extends TerminalSessionInfo {
  text: string
  truncated: boolean
}

export interface TerminalWriteRequest {
  text: string
  execute?: boolean
  waitMs?: number
  maxChars?: number
}

export interface TerminalWriteResult {
  ok: boolean
  sessionId: string
  wrote: number
  output?: TerminalSnapshot
}

interface InternalSession {
  automated: boolean
  /** Identity and lifetime of the owning full-access run, supplied by the host only. */
  fullTerminal?: AbortSignal
  unbind?: () => void
  info: TerminalSessionInfo
  pty: pty.IPty | null
  scrollback: string
}

function resolveShell (): string {
  if (process.platform === 'win32') return process.env.COMSPEC || 'cmd.exe'
  return process.env.SHELL || '/bin/zsh'
}

function normalizeConversationId (conversationId?: string | null): string | undefined {
  const trimmed = typeof conversationId === 'string' ? conversationId.trim() : ''
  return trimmed || undefined
}

const NO_CONVERSATION_TERMINAL_ERROR =
  'No active terminal session for this conversation. Call open_workspace_tab(kind="terminal") first, or use run_shell_command for non-interactive shell commands.'

export class TerminalManager {
  private sessions = new Map<string, InternalSession>()
  private activeSessionId: string | null = null
  private conversationActiveSessions = new Map<string, string>()
  private temporaryRoots = new Map<string, string>()

  listSessions (): TerminalSessionInfo[] {
    return [...this.sessions.values()].map(session => ({ ...session.info }))
  }

  getSession (id: string): TerminalSessionInfo | null {
    const session = this.sessions.get(id)
    return session ? { ...session.info } : null
  }

  getActiveSession (): TerminalSessionInfo | null {
    if (!this.activeSessionId) return null
    return this.getSession(this.activeSessionId)
  }

  getActiveSessionForConversation (conversationId: string): TerminalSessionInfo | null {
    const owner = normalizeConversationId(conversationId)
    if (!owner) return null
    const id = this.conversationActiveSessions.get(owner)
    if (!id) return null
    const info = this.getSession(id)
    if (!info || info.exited || !this.sessions.get(id)?.automated) return null
    return info
  }

  attachSession (id: string): TerminalAttachResult | null {
    const session = this.sessions.get(id)
    if (!session) return null
    return {
      info: { ...session.info },
      rawScrollback: session.scrollback
    }
  }

  setActive (id: string | null, conversationId?: string | null): void {
    const target = id !== null ? this.sessions.get(id) : undefined
    if (id !== null && !target) return
    const requestedOwner = normalizeConversationId(conversationId)
    if (target) {
      // Never allow a session owned by conversation A to be rebound onto
      // conversation B.
      if (target.info.conversationId && requestedOwner && target.info.conversationId !== requestedOwner) {
        return
      }
      const owner = target.info.conversationId ?? requestedOwner
      if (owner) {
        if (!target.info.conversationId) target.info.conversationId = owner
        if (target.automated && !target.info.exited) {
          this.conversationActiveSessions.set(owner, target.info.id)
        }
      }
      this.activeSessionId = target.info.id
    } else if (requestedOwner) {
      this.conversationActiveSessions.delete(requestedOwner)
    } else {
      this.activeSessionId = null
    }
    this.syncActiveFlags()
  }

  ensureSessionForConversation (
    conversationId: string,
    options: Omit<TerminalSessionCreateOptions, 'conversationId'> = {},
    fullTerminal?: AbortSignal
  ): { session: TerminalSessionInfo; created: boolean } {
    const owner = normalizeConversationId(conversationId)
    if (!owner) {
      throw new Error('conversationId is required to ensure a conversation terminal session')
    }
    fullTerminal?.throwIfAborted()
    if (options.cwd !== undefined && !path.isAbsolute(options.cwd)) throw new Error('Agent terminals require absolute paths.')
    let requestedCwd = options.cwd ? realpathSync(options.cwd) : this.temporaryRoots.get(owner)
    if (!requestedCwd) {
      requestedCwd = realpathSync(mkdtempSync(path.join(os.tmpdir(), 'wb-terminal-')))
      this.temporaryRoots.set(owner, requestedCwd)
    }
    if (realpathSync(requestedCwd) !== requestedCwd) throw new Error('Terminal directory changed.')
    for (const candidate of this.sessions.values()) {
      if (candidate.automated && candidate.fullTerminal === fullTerminal && candidate.info.conversationId === owner &&
        !candidate.info.exited && candidate.info.cwd === requestedCwd) {
        this.conversationActiveSessions.set(owner, candidate.info.id)
        this.syncActiveFlags()
        return { session: { ...candidate.info }, created: false }
      }
    }
    const session = this.openSession({ ...options, cwd: requestedCwd, conversationId: owner }, true, fullTerminal)
    return { session, created: true }
  }

  /** A previously opened terminal may belong to an earlier workspace.
   * Bind cancellation only after matching the host-owned conversation root. */
  bindAutomation (conversationId: string, cwd?: string, signal?: AbortSignal, fullTerminal?: AbortSignal): void {
    signal?.throwIfAborted()
    const active = this.getActiveSessionForConversation(conversationId)
    const expected = cwd ? realpathSync(cwd) : this.temporaryRoots.get(conversationId)
    if (!active || !expected || active.cwd !== expected || realpathSync(active.cwd) !== expected) {
      throw new Error('Open an agent terminal in the current workspace first.')
    }
    const session = this.sessions.get(active.id)!
    if (session.fullTerminal !== fullTerminal) throw new Error('Open a new agent terminal for this access mode.')
    if (fullTerminal) {
      fullTerminal.throwIfAborted()
      return // The owning run holds this terminal's only cancellation binding.
    }
    if (signal) {
      session.unbind?.()
      const stop = () => this.kill(active.id)
      signal.addEventListener('abort', stop, { once: true })
      session.unbind = () => signal.removeEventListener('abort', stop)
    }
  }

  createSession (options: TerminalSessionCreateOptions = {}): TerminalSessionInfo {
    return this.openSession(options, false)
  }

  private openSession (options: TerminalSessionCreateOptions, automated: boolean, fullTerminal?: AbortSignal): TerminalSessionInfo {
    if (this.sessions.size >= MAX_SESSIONS) {
      // Drop the oldest exited session first; otherwise refuse.
      const exited = [...this.sessions.values()].filter(session => session.info.exited)
      if (exited.length > 0) {
        this.disposeSession(exited[0].info.id, false)
      } else {
        throw new Error('Too many terminal sessions open')
      }
    }

    const cwd = this.resolveCwd(options.cwd)
    const cols = Math.min(500, Math.max(20, Math.floor(options.cols || 80)))
    const rows = Math.min(200, Math.max(5, Math.floor(options.rows || 24)))
    const id = randomUUID()
    const conversationId = normalizeConversationId(options.conversationId)

    const isolated = automated && !fullTerminal
    const shell = isolated
      ? sandboxCommand(cwd, 'workspace', systemShell(), process.platform === 'win32' ? ['/d'] : ['-i'])
      : { binary: resolveShell(), args: [] }
    const ptyProcess = pty.spawn(shell.binary, shell.args, {
      name: 'xterm-256color',
      cwd,
      cols,
      rows,
      env: {
        ...(isolated ? minimalEnvironment() : process.env),
        TERM: 'xterm-256color',
        COLORTERM: 'truecolor',
        // 如实声明画布明暗（15;0=浅字深底，0;15=深字浅底），覆盖从宿主终端
        // 泄漏进来的旧值，自适应 shell 主题与 vim 等据此选择文字颜色。会话
        // 中途切换主题时 env 无法改写，程序靠 OSC 11 查询拿到实时背景色；
        // 不自适应的主题由渲染端 minimumContrastRatio 兜底。
        COLORFGBG: options.colorScheme === 'light' ? '0;15' : '15;0'
      } as Record<string, string>
    })

    const session: InternalSession = {
      automated,
      fullTerminal,
      info: {
        id,
        cwd,
        cols,
        rows,
        active: false,
        exited: false,
        exitCode: null,
        createdAt: Date.now(),
        ...(conversationId ? { conversationId } : {})
      },
      pty: ptyProcess,
      scrollback: ''
    }
    this.sessions.set(id, session)
    if (fullTerminal) {
      const stop = () => this.kill(id)
      fullTerminal.addEventListener('abort', stop, { once: true })
      session.unbind = () => fullTerminal.removeEventListener('abort', stop)
    }
    if (automated && conversationId) {
      this.conversationActiveSessions.set(conversationId, id)
      this.syncActiveFlags()
    }

    ptyProcess.onData(data => {
      session.scrollback = appendCapped(session.scrollback, data, SCROLLBACK_CHAR_LIMIT)
      broadcastToAppWindows(`terminal:data:${id}`, { sessionId: id, data })
    })
    ptyProcess.onExit(({ exitCode }) => {
      session.unbind?.()
      session.info.exited = true
      session.info.exitCode = exitCode
      session.pty = null
      broadcastToAppWindows(`terminal:exit:${id}`, { sessionId: id, exitCode })
      if (this.activeSessionId === id) this.activeSessionId = null
      const owner = session.info.conversationId
      if (owner && this.conversationActiveSessions.get(owner) === id) {
        this.promoteNextConversationSession(owner)
      }
      this.syncActiveFlags()
    })

    return { ...session.info }
  }

  write (id: string, data: string): void {
    const session = this.sessions.get(id)
    if (!session) throw new Error('Terminal session not found')
    if (session.info.exited || !session.pty) throw new Error('Terminal session has exited')
    session.pty.write(data)
  }

  resize (id: string, cols: number, rows: number): void {
    const session = this.sessions.get(id)
    if (!session) return
    const safeCols = Math.min(500, Math.max(20, Math.floor(cols)))
    const safeRows = Math.min(200, Math.max(5, Math.floor(rows)))
    session.info.cols = safeCols
    session.info.rows = safeRows
    try {
      session.pty?.resize(safeCols, safeRows)
    } catch {
      // Resizing a mid-exit PTY can throw; the next session is unaffected.
    }
  }

  kill (id: string): void {
    this.disposeSession(id, true)
  }

  killConversationSessions (conversationId: string): void {
    const owner = normalizeConversationId(conversationId)
    if (!owner) return
    for (const [id, session] of [...this.sessions.entries()]) {
      if (session.info.conversationId === owner) {
        this.disposeSession(id, true)
      }
    }
    this.conversationActiveSessions.delete(owner)
    this.releaseTemporaryRoot(owner)
  }

  private releaseTemporaryRoot (owner: string): void {
    const directory = this.temporaryRoots.get(owner)
    this.temporaryRoots.delete(owner)
    if (directory) rm(directory, { recursive: true, force: true }, () => {})
  }

  snapshot (id: string, request: TerminalSnapshotRequest = {}): TerminalSnapshot {
    const session = this.sessions.get(id)
    if (!session) throw new Error('Terminal session not found')
    const { text, truncated } = buildTerminalSnapshot(session.scrollback, request)
    return { ...session.info, text, truncated }
  }

  /** AI entry point (conversation-scoped): reads this conversation's active terminal without ever falling back to another conversation. */
  readTerminalForConversation (conversationId: string, request: TerminalSnapshotRequest = {}): TerminalSnapshot {
    const active = this.getActiveSessionForConversation(conversationId)
    if (!active) throw new Error(NO_CONVERSATION_TERMINAL_ERROR)
    return this.snapshot(active.id, request)
  }

  /** AI entry point (conversation-scoped): writes to this conversation's active terminal without ever falling back to another conversation. */
  async writeTerminalForConversation (conversationId: string, request: TerminalWriteRequest): Promise<TerminalWriteResult> {
    const active = this.getActiveSessionForConversation(conversationId)
    if (!active) throw new Error(NO_CONVERSATION_TERMINAL_ERROR)
    return await this.writeSession(active.id, request)
  }

  private async writeSession (id: string, request: TerminalWriteRequest): Promise<TerminalWriteResult> {
    const session = this.sessions.get(id)
    if (!session) throw new Error('Terminal session not found')
    // Empty text types nothing: the call is a wait-only poll for output of an
    // already-running command (matches the Rust tool contract).
    const text = request.text ? (request.execute ? `${request.text}\r` : request.text) : ''
    const before = session.scrollback.length
    if (text) this.write(id, text)

    const waitMs = Math.min(120_000, Math.max(0, Math.floor(request.waitMs ?? 0)))
    if (waitMs === 0) {
      return { ok: true, sessionId: id, wrote: text.length }
    }

    await new Promise<void>(resolve => { setTimeout(resolve, waitMs) })
    const raw = session.scrollback.slice(before)
    const { text: output, truncated } = buildTerminalSnapshot(raw, { maxChars: request.maxChars })
    return {
      ok: true,
      sessionId: id,
      wrote: text.length,
      output: { ...session.info, text: output, truncated }
    }
  }

  disposeAll (): void {
    for (const id of [...this.sessions.keys()]) {
      this.disposeSession(id, true)
    }
    for (const owner of this.temporaryRoots.keys()) this.releaseTemporaryRoot(owner)
  }

  private syncActiveFlags (): void {
    for (const session of this.sessions.values()) {
      const owner = session.info.conversationId
      session.info.active = session.automated && owner
        ? this.conversationActiveSessions.get(owner) === session.info.id
        : this.activeSessionId === session.info.id
    }
  }

  private promoteNextConversationSession (owner: string): void {
    let latest: InternalSession | null = null
    for (const candidate of this.sessions.values()) {
      if (candidate.automated && candidate.info.conversationId === owner && !candidate.info.exited) {
        if (!latest || candidate.info.createdAt >= latest.info.createdAt) {
          latest = candidate
        }
      }
    }
    if (latest) {
      this.conversationActiveSessions.set(owner, latest.info.id)
    } else {
      this.conversationActiveSessions.delete(owner)
    }
  }

  private disposeSession (id: string, broadcast: boolean): void {
    const session = this.sessions.get(id)
    if (!session) return
    session.unbind?.()
    try {
      const terminal = session.pty
      if (terminal && session.automated) {
        stopProcessTree({ pid: terminal.pid, kill: () => { terminal.kill(); return true } })
      } else terminal?.kill()
    } catch {
      // Already dead.
    }
    session.pty = null
    session.info.exited = true
    this.sessions.delete(id)
    if (this.activeSessionId === id) this.activeSessionId = null
    const owner = session.info.conversationId
    if (owner && this.conversationActiveSessions.get(owner) === id) {
      this.promoteNextConversationSession(owner)
    }
    this.syncActiveFlags()
    if (broadcast) {
      broadcastToAppWindows(`terminal:exit:${id}`, { sessionId: id, exitCode: null })
    }
  }

  private resolveCwd (requested?: string): string {
    const fallback = os.homedir()
    if (!requested || !path.isAbsolute(requested)) return fallback
    return requested
  }
}

function appendCapped (current: string, chunk: string, limit: number): string {
  const next = current + chunk
  if (next.length <= limit) return next
  return next.slice(next.length - limit)
}
