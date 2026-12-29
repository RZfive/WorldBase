import { spawn } from 'node:child_process'
import { realpath } from 'node:fs/promises'
import { stopProcessTree } from '../system-capabilities/agent-sandbox.js'
import type { LocalAgentProfile, LocalCliRunOptions } from '../../shared/local-agent-types.js'
import type { LocalAgentRegistry } from './registry.js'
import { parseLocalAgentCliLine, type WorkerProgress } from './cli-parser.js'
import { cliCommand } from './sandbox.js'
import { startClaudeRelay } from './claude-relay.js'
import { invalidLeafEvent, leafCommand } from '../teams/leaf-command.js'

const NON_TEAM_TIMEOUT_MS = 20 * 60 * 1000
const MAX_OUTPUT_CHARS = 24_000
const MAX_STDERR_CHARS = 4_000
const MAX_EVENT_CHARS = 1_000_000

export interface LocalAgentRunRequest extends LocalCliRunOptions {
  groupId: string
  agentId: string
  prompt: string
  workspaceRoot: string
  contextDirectory?: string
  /** Omit to continue a room's persisted conversation. A scoped caller may
   * only resume this exact binding, or pass null to start fresh. */
  resumeOnlySessionId?: string | null
  /** A question to a retained worker must never fork a new CLI session. */
  requireResume?: boolean
  allowWorkspaceWrites: boolean
  /** Only for a host-approved, text-only package in a private empty cwd. */
  isolatedPackage?: boolean
  reviewStage?: 'receipt' | 'report'
  /** Text workers report only validated stages and counts, never partial content. */
  onWorkerProgress?: (progress: WorkerProgress) => void
  abortSignal?: AbortSignal
  onEvent?: (event: { kind: 'progress' | 'tool' | 'thinking'; detail: string; sessionId?: string }) => void
}

export interface LocalAgentRunResult {
  text: string
  sessionId?: string
}

/** A fixed public reason can cross the host boundary. Keep provider messages,
 * stdout and stderr private even when the CLI exits unsuccessfully. */
export class TextWorkerError extends Error {
  static fromExit (stderr: string, exitCode: number | null) {
    return Object.assign(new TextWorkerError(textWorkerExitReason(stderr)), { exitCode })
  }
}

// Match only known diagnostics in the bounded stderr tail. Never attach the
// original line, filesystem path, option value or credential to an error.
function textWorkerExitReason (stderr: string): string {
  if (/\b(?:EPERM|EACCES|EROFS|ENOENT|ENOSPC|ENOTDIR)\b[^\r\n]*[/\\](?:tmp|temp|wb-task-[\w-]+)[/\\]claude-\d+\b/i.test(stderr) ||
      /\b(?:cannot|failed to) (?:create|access) (?:the )?temp(?:orary)? dir(?:ectory)?\b/i.test(stderr)) {
    return 'The local CLI temporary directory is unavailable.'
  }
  if (/\b(?:sandbox-exec:|sandbox_apply:|cannot start sandbox\b|sandbox backend unavailable\b)/i.test(stderr)) {
    return 'The local CLI sandbox could not start.'
  }
  if (/\b(?:not logged in|please run \/login|authentication required|could not resolve authentication method|(?:missing|invalid|no) API key)\b/i.test(stderr) ||
      /\b(?:ANTHROPIC_API_KEY|OPENAI_API_KEY|CODEX_API_KEY|API key) (?:is )?(?:not set|required|missing)\b/i.test(stderr)) {
    return 'The local CLI needs valid credentials.'
  }
  if (/\b(?:unknown|unrecognized|unsupported|unexpected) (?:option|argument|flag)s?\b/i.test(stderr) ||
      /\boption ['"]--[\w-]+[^\r\n]*argument [^\r\n]*is invalid\b/i.test(stderr)) {
    return 'The local CLI does not support the requested options.'
  }
  return 'Local text worker did not exit normally.'
}

export function commandFor (profile: LocalAgentProfile, prompt: string, sessionId: string | undefined, allowWorkspaceWrites: boolean, contextDirectory?: string, options?: LocalCliRunOptions): { args: string[]; stdin?: string } {
  if (sessionId && !/^[a-zA-Z0-9][\w.-]{0,191}$/.test(sessionId)) throw new Error('Invalid session binding.')
  const model = options?.modelId ? [`--model=${options.modelId}`] : []
  const effort = options?.reasoningEffort
  if (profile.kind === 'codex') {
    return {
      args: [
        '-c', `sandbox_mode="${allowWorkspaceWrites ? 'workspace-write' : 'read-only'}"`,
        '-a', 'never', 'exec', ...(sessionId ? ['resume'] : []), '--json', '--skip-git-repo-check',
        ...model, ...(effort ? ['-c', `model_reasoning_effort=${JSON.stringify(effort)}`] : []),
        ...(sessionId ? ['--', sessionId] : []), '-'
      ],
      stdin: prompt
    }
  }
  if (profile.kind === 'claude') {
    return {
      args: [
        '-p', '--output-format', 'stream-json', '--verbose', '--permission-prompts', 'none',
        '--permission-mode', allowWorkspaceWrites ? 'acceptEdits' : 'default',
        ...(allowWorkspaceWrites ? [] : ['--tools', 'Read,Glob,Grep', '--strict-mcp-config', '--disallowedTools', 'mcp__*']),
        ...model, ...(effort ? [`--effort=${effort}`] : []),
        ...(contextDirectory ? ['--add-dir', contextDirectory] : []),
        ...(sessionId ? ['--resume', sessionId] : [])
      ],
      stdin: prompt
    }
  }
  return {
    args: [
      'run', '--format', 'json', '--dir', '.',
      ...model, ...(effort ? [`--variant=${effort}`] : []),
      ...(allowWorkspaceWrites ? [] : ['--agent', 'build']),
      ...(sessionId ? ['--session', sessionId] : [])
    ],
    stdin: prompt
  }
}

function appendBounded (previous: string, next: string, maximum: number): string {
  return `${previous}${next}`.slice(-maximum)
}

export async function runLocalAgent (request: LocalAgentRunRequest, registry: LocalAgentRegistry): Promise<LocalAgentRunResult> {
  request.abortSignal?.throwIfAborted()
  const profile = await registry.get(request.agentId)
  if (!profile || !profile.available || !profile.executablePath) {
    throw new Error(`Local agent is unavailable: ${request.agentId}`)
  }
  const workspaceRoot = await realpath(request.workspaceRoot)
  request.abortSignal?.throwIfAborted()
  // Check the binding after all async preparation and immediately before the
  // synchronous reservation. Never use a caller-supplied ID to select a session.
  let previous = registry.getSession(request.groupId, request.agentId, workspaceRoot)
  if (request.requireResume && (!request.resumeOnlySessionId || previous?.sessionId !== request.resumeOnlySessionId)) {
    throw new TextWorkerError('The retained CLI session is unavailable.')
  }
  if (previous && request.resumeOnlySessionId !== undefined && previous.sessionId !== request.resumeOnlySessionId) {
    registry.forgetSession(request.groupId, request.agentId, workspaceRoot)
    previous = null
  }
  const release = registry.reserveRun(request.groupId, request.agentId, workspaceRoot)
  let relay: Awaited<ReturnType<typeof startClaudeRelay>>
  try {
    const state = registry.cliState(request.groupId, request.agentId, workspaceRoot)
    if (request.isolatedPackage && profile.kind === 'claude') relay = await startClaudeRelay()
    request.abortSignal?.throwIfAborted()
    return await executeLocalAgent(request, profile, workspaceRoot, state, previous?.sessionId, sessionId => {
      registry.saveSession(request.groupId, request.agentId, workspaceRoot, sessionId)
    }, relay)
  } finally {
    relay?.close()
    release()
  }
}

async function executeLocalAgent (
  request: LocalAgentRunRequest,
  profile: LocalAgentProfile,
  workspaceRoot: string,
  state: string,
  previousSessionId: string | undefined,
  saveSession: (sessionId: string) => void,
  relay?: Awaited<ReturnType<typeof startClaudeRelay>>
): Promise<LocalAgentRunResult> {
  const command = request.isolatedPackage
    ? leafCommand(profile.kind, request.prompt, previousSessionId, request.modelId || relay?.model, request.reviewStage)
    : commandFor(profile, request.prompt, previousSessionId, request.allowWorkspaceWrites, request.contextDirectory, request)
  const sandbox = cliCommand(profile.kind, profile.executablePath, command.args, workspaceRoot, state, {
    writable: request.allowWorkspaceWrites, leaf: request.isolatedPackage, credentials: !relay
  })
  const { env } = sandbox
  if (relay) Object.assign(env, relay.env)
  if (profile.kind === 'opencode' && !request.isolatedPackage) {
    let permission: Record<string, unknown> = {}
    try {
      const configured = JSON.parse(env.OPENCODE_PERMISSION || '{}')
      if (configured && typeof configured === 'object' && !Array.isArray(configured)) permission = configured
    } catch {
      permission = {}
    }
    if (!request.allowWorkspaceWrites) {
      permission = {
        '*': 'deny', read: 'allow', glob: 'allow', grep: 'allow', list: 'allow',
        edit: 'deny', bash: 'deny', task: 'deny'
      }
    }
    if (request.contextDirectory) {
      const external = permission.external_directory
      permission.external_directory = {
        ...(external && typeof external === 'object' ? external : { '*': typeof external === 'string' ? external : 'ask' }),
        [`${request.contextDirectory}/*`]: 'allow'
      }
    }
    env.OPENCODE_PERMISSION = JSON.stringify(permission)
    if (!request.allowWorkspaceWrites) {
      // Agent-specific rules take precedence over global permissions. Scope
      // the same restrictions to this child, including resumed sessions.
      let config
      try {
        config = JSON.parse(env.OPENCODE_CONFIG_CONTENT || '{}')
      } catch {
        throw new Error('Invalid OPENCODE_CONFIG_CONTENT. Expected a JSON object.')
      }
      if (!config || typeof config !== 'object' || Array.isArray(config)) {
        throw new Error('Invalid OPENCODE_CONFIG_CONTENT. Expected a JSON object.')
      }
      config.agent = { ...config.agent, build: { ...config.agent?.build, permission } }
      env.OPENCODE_CONFIG_CONTENT = JSON.stringify(config)
    }
  }
  const child = spawn(sandbox.binary, sandbox.args, {
    cwd: sandbox.cwd,
    env,
    detached: process.platform !== 'win32',
    stdio: ['pipe', 'pipe', 'pipe'],
    windowsHide: true
  })
  if (process.platform !== 'win32') child.once('exit', () => stopProcessTree(child))
  let settled = false
  let stdoutBuffer = ''
  let discardLine = false
  let stderr = ''
  let response = ''
  let completedResponse = ''
  let sessionId = previousSessionId
  let failure: Error | undefined
  let killTimer: ReturnType<typeof setTimeout> | undefined
  const stop = (error: Error) => {
    if (killTimer) return
    failure = error
    stopProcessTree(child, 'SIGTERM')
    killTimer = setTimeout(() => stopProcessTree(child, 'SIGKILL'), 1500)
  }
  const abort = () => {
    const reason = request.abortSignal?.reason
    // An AbortController aborted without a reason carries a DOMException whose
    // message is "This operation was aborted". That tells the room nothing,
    // so keep it out of the chat and report the stop in the Agent's terms.
    const explained = reason instanceof Error && reason.name !== 'AbortError'
    stop(explained ? reason : new Error('Local Agent turn stopped.'))
  }
  // A team worker can remain silent while its provider buffers a long
  // response. Only an explicit abort, a protocol violation or the worker's
  // own terminal event ends that run. Quiet time belongs to the display.
  const timer = request.isolatedPackage ? undefined
    : setTimeout(() => stop(new Error(`Local agent timed out: ${profile.name}`)), NON_TEAM_TIMEOUT_MS)
  const consume = (line: string) => {
    if (request.isolatedPackage && (line.length > MAX_EVENT_CHARS || invalidLeafEvent(profile.kind, line))) {
      stop(new TextWorkerError('The CLI returned an invalid or disallowed text worker event.'))
      return
    }
    if (line.length > MAX_EVENT_CHARS || killTimer) return
    const event = parseLocalAgentCliLine(profile.kind, line, request.isolatedPackage)
    if (!event) return
    if (request.isolatedPackage && event.toolName) {
      stop(new TextWorkerError('A text-only local worker attempted to use a tool.'))
      return
    }
    if (event.sessionId && event.sessionId !== sessionId) {
      if ((request.isolatedPackage && sessionId) || !/^[a-zA-Z0-9][\w.-]{0,191}$/.test(event.sessionId)) {
        stop(new TextWorkerError('The CLI changed its session binding.'))
        return
      }
      if (!request.isolatedPackage) saveSession(event.sessionId)
      sessionId = event.sessionId
    }
    if (request.isolatedPackage && profile.kind === 'claude' &&
      (event.truncated || (event.responseComplete && (event.text?.length ?? 0) > MAX_OUTPUT_CHARS))) {
      failure ||= new TextWorkerError('Claude Code reached a response limit. No complete report received. Request a shorter report or narrow the scope.')
      return
    }
    if (event.error) failure ||= request.isolatedPackage ? new TextWorkerError('The CLI reported a model request failure.')
      : new Error(`${profile.name}: ${event.error.slice(0, MAX_STDERR_CHARS)}`)
    if (request.isolatedPackage && !failure && event.workerProgress) {
      // A failed progress notification must not be treated as a malformed
      // CLI event. Keep validating the stream and require a real result.
      try { request.onWorkerProgress?.(event.workerProgress) } catch { /* optional display */ }
    }
    if (event.thinking) request.onEvent?.({ kind: 'thinking', detail: event.thinking.slice(0, MAX_OUTPUT_CHARS), sessionId })
    if (event.text) {
      if (event.responseComplete) completedResponse = event.text.slice(-MAX_OUTPUT_CHARS)
      else response = appendBounded(response, `${event.text}\n`, MAX_OUTPUT_CHARS)
    }
    if (event.toolName) {
      const detail = [event.toolName, event.detail].filter(Boolean).join(': ').slice(0, 400)
      request.onEvent?.({ kind: 'tool', detail, sessionId })
    }
  }

  return await new Promise<LocalAgentRunResult>((resolve, reject) => {
    const finish = (callback: () => void) => {
      if (settled) return
      settled = true
      if (timer) clearTimeout(timer)
      if (killTimer) clearTimeout(killTimer)
      request.abortSignal?.removeEventListener('abort', abort)
      callback()
    }
    child.once('error', error => finish(() => reject(error)))
    child.stdin.on('error', error => {
      if ((error as NodeJS.ErrnoException).code !== 'EPIPE') stop(error)
    })
    child.stderr.setEncoding('utf8').on('data', (chunk: string) => {
      stderr = appendBounded(stderr, chunk, MAX_STDERR_CHARS)
    })
    child.stdout.setEncoding('utf8').on('data', (chunk: string) => {
      try {
        const lines = (stdoutBuffer + chunk).split('\n')
        stdoutBuffer = lines.pop() || ''
        for (const line of lines) {
          if (!discardLine) consume(line)
          discardLine = false
        }
        if (stdoutBuffer.length > MAX_EVENT_CHARS || discardLine) {
          if (request.isolatedPackage) stop(new TextWorkerError('Oversized text worker event.'))
          discardLine = true
          stdoutBuffer = ''
        }
      } catch (error) {
        stop(error instanceof Error ? error : new Error(String(error)))
      }
    })
    child.once('close', (code, signal) => {
      try {
        if (!discardLine && stdoutBuffer.trim()) consume(stdoutBuffer)
      } catch (error) {
        finish(() => reject(error))
        return
      }
      finish(() => {
        if (failure) return reject(failure)
        if (code !== 0) {
          if (request.isolatedPackage) {
            return reject(TextWorkerError.fromExit(stderr, code))
          }
          return reject(new Error(`${profile.name} exited (${code ?? signal}): ${stderr.trim()}`))
        }
        // A Claude assistant message may precede an interrupted stream.
        // Only its terminal result can complete an isolated assignment.
        if (request.isolatedPackage && profile.kind === 'claude' && !completedResponse.trim()) {
          return reject(new TextWorkerError('Claude Code returned no final result.'))
        }
        const output = completedResponse.trim() || response.trim()
        if (!output) return reject(request.isolatedPackage ? new TextWorkerError('The CLI returned no assistant text.')
          : new Error(`${profile.name} returned no assistant text.`))
        if (request.isolatedPackage && sessionId && !previousSessionId) {
          try { saveSession(sessionId) } catch (error) { return reject(error) }
        }
        resolve({ text: output, sessionId })
      })
    })
    request.abortSignal?.addEventListener('abort', abort, { once: true })
    if (request.abortSignal?.aborted) abort()
    else request.onEvent?.({ kind: 'progress', detail: `Started ${profile.name}`, sessionId })
    if (relay) {
      // Older launchers do not know about the one-port relay. Do not send
      // any task material unless this launch has performed its handshake.
      const guard = setTimeout(() => {
        if (!settled) stop(new TextWorkerError('The local model relay did not start. Update the sandbox launcher.'))
      }, 5000)
      child.once('close', () => clearTimeout(guard))
      void relay.ready.then(() => {
        clearTimeout(guard)
        if (!settled && !failure && !child.stdin.destroyed) child.stdin.end(command.stdin)
      })
    } else child.stdin.end(command.stdin)
  })
}
