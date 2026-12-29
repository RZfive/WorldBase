import { minimalEnvironment, sandboxCommand, systemShell, stopProcessTree } from '../system-capabilities/agent-sandbox.js'
import { protectedAgentPath, readOnlyFlags, safeAgentRoot, verifyAgentFile } from '../system-capabilities/agent-files.js'
import { fetchPublicEndpoint } from '../system-capabilities/public-endpoint.js'
import { spawn } from 'node:child_process'
import type { ChildProcess } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import type {
  BotAcceptanceCheck,
  BotAcceptanceCheckKind,
  BotAcceptanceCheckResult,
  BotAcceptanceRunResult,
  BotCommandCheck,
  BotHttpCheck
} from '../../shared/bot-acceptance-types.js'

const MAX_FILE_BYTES = 1024 * 1024
const MAX_COMMAND_OUTPUT_BYTES = 64 * 1024
const MAX_HTTP_BODY_BYTES = 256 * 1024
const MAX_DESCRIPTION_CHARS = 200
const MAX_COMMAND_CHARS = 4000
const MAX_CONTAINS_CHARS = 1000
const DEFAULT_COMMAND_TIMEOUT_SECONDS = 30
const DEFAULT_HTTP_TIMEOUT_SECONDS = 15
const VALID_KINDS: ReadonlySet<string> = new Set(['file_exists', 'file_contains', 'json_equals', 'command', 'http'])
const REGEX_FLAG_PATTERN = /^[ims]*$/
const FORCE_SETTLE_DELAY_MS = 500

interface CheckOutcome {
  passed: boolean
  detail: string
}

interface RunContext {
  workspaceRoot: string
  roots: string[]
  signal?: AbortSignal
  fetchImpl?: typeof fetch
}

function isRecord (value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function errorMessage (error: unknown): string {
  if (error instanceof Error) return error.message || error.name
  return String(error)
}

function errorCode (error: unknown): string {
  if (error && typeof error === 'object' && typeof (error as { code?: unknown }).code === 'string') {
    return (error as { code: string }).code
  }
  return ''
}

function normalizeDescription (value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined
  const trimmed = value.trim()
  if (!trimmed) return undefined
  return trimmed.length > MAX_DESCRIPTION_CHARS ? trimmed.slice(0, MAX_DESCRIPTION_CHARS) : trimmed
}

function optionalTrimmedString (value: unknown): { ok: boolean; value?: string } {
  if (value === undefined || value === null) return { ok: true }
  if (typeof value !== 'string') return { ok: false }
  const trimmed = value.trim()
  return trimmed ? { ok: true, value: trimmed } : { ok: true }
}

function optionalContainsString (value: unknown): { ok: boolean; value?: string } {
  if (value === undefined || value === null) return { ok: true }
  if (typeof value !== 'string') return { ok: false }
  if (value.length > MAX_CONTAINS_CHARS) return { ok: false }
  return value.length > 0 ? { ok: true, value } : { ok: true }
}

/** Timeouts are clamped into range and rounded to whole seconds. */
function normalizeTimeoutSeconds (value: unknown, fallback: number, min: number, max: number): number | null {
  if (value === undefined || value === null) return fallback
  if (typeof value !== 'number' || !Number.isFinite(value)) return null
  return Math.min(max, Math.max(min, Math.round(value)))
}

/** Exit codes and HTTP statuses must be exact integers in range. */
function normalizeStrictInteger (value: unknown, fallback: number, min: number, max: number): number | null {
  if (value === undefined || value === null) return fallback
  if (typeof value !== 'number' || !Number.isInteger(value)) return null
  if (value < min || value > max) return null
  return value
}

export function normalizeBotAcceptanceCheck (value: unknown, index = 0): BotAcceptanceCheck | null {
  if (!isRecord(value)) return null
  const raw = value
  if (typeof raw.kind !== 'string' || !VALID_KINDS.has(raw.kind)) return null
  const kind = raw.kind as BotAcceptanceCheckKind
  let id = typeof raw.id === 'string' ? raw.id.trim() : ''
  if (!id) id = `check_${index}`
  const description = normalizeDescription(raw.description)
  const identity = description ? { id, description } : { id }

  switch (kind) {
    case 'file_exists': {
      if (typeof raw.path !== 'string') return null
      const filePath = raw.path.trim()
      if (!filePath) return null
      return { ...identity, kind: 'file_exists', path: filePath }
    }
    case 'file_contains': {
      if (typeof raw.path !== 'string') return null
      const filePath = raw.path.trim()
      if (!filePath) return null
      if (typeof raw.pattern !== 'string' || !raw.pattern.trim()) return null
      let flags = ''
      if (raw.flags !== undefined && raw.flags !== null) {
        if (typeof raw.flags !== 'string') return null
        flags = raw.flags.trim()
        if (!REGEX_FLAG_PATTERN.test(flags)) return null
      }
      try {
        new RegExp(raw.pattern, flags)
      } catch {
        return null
      }
      return { ...identity, kind: 'file_contains', path: filePath, pattern: raw.pattern, flags }
    }
    case 'json_equals': {
      if (typeof raw.path !== 'string') return null
      const filePath = raw.path.trim()
      if (!filePath) return null
      const jsonPathResult = optionalTrimmedString(raw.jsonPath)
      if (!jsonPathResult.ok) return null
      const value = raw.value === undefined ? null : raw.value
      return {
        ...identity,
        kind: 'json_equals',
        path: filePath,
        ...(jsonPathResult.value ? { jsonPath: jsonPathResult.value } : {}),
        value
      }
    }
    case 'command': {
      if (typeof raw.command !== 'string') return null
      const command = raw.command.trim()
      if (!command || command.length > MAX_COMMAND_CHARS) return null
      const cwdResult = optionalTrimmedString(raw.cwd)
      if (!cwdResult.ok) return null
      const timeoutSeconds = normalizeTimeoutSeconds(raw.timeoutSeconds, DEFAULT_COMMAND_TIMEOUT_SECONDS, 1, 120)
      if (timeoutSeconds === null) return null
      const expectExitCode = normalizeStrictInteger(raw.expectExitCode, 0, 0, 255)
      if (expectExitCode === null) return null
      const stdoutResult = optionalContainsString(raw.stdoutContains)
      if (!stdoutResult.ok) return null
      return {
        ...identity,
        kind: 'command',
        command,
        ...(cwdResult.value ? { cwd: cwdResult.value } : {}),
        expectExitCode,
        ...(stdoutResult.value !== undefined ? { stdoutContains: stdoutResult.value } : {}),
        timeoutSeconds
      }
    }
    case 'http': {
      if (typeof raw.url !== 'string') return null
      const url = raw.url.trim()
      if (!url) return null
      try {
        const parsed = new URL(url)
        if (parsed.username || parsed.password) return null
        if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null
      } catch {
        return null
      }
      let method: 'GET' | 'HEAD' = 'GET'
      if (raw.method !== undefined && raw.method !== null) {
        if (typeof raw.method !== 'string') return null
        const upper = raw.method.trim().toUpperCase()
        if (upper !== 'GET' && upper !== 'HEAD') return null
        method = upper
      }
      const timeoutSeconds = normalizeTimeoutSeconds(raw.timeoutSeconds, DEFAULT_HTTP_TIMEOUT_SECONDS, 1, 60)
      if (timeoutSeconds === null) return null
      const expectStatus = normalizeStrictInteger(raw.expectStatus, 200, 100, 599)
      if (expectStatus === null) return null
      const bodyResult = optionalContainsString(raw.bodyContains)
      if (!bodyResult.ok) return null
      return {
        ...identity,
        kind: 'http',
        url,
        method,
        expectStatus,
        ...(bodyResult.value !== undefined ? { bodyContains: bodyResult.value } : {}),
        timeoutSeconds
      }
    }
    default:
      return null
  }
}

export function normalizeBotAcceptanceChecks (value: unknown): BotAcceptanceCheck[] {
  if (!Array.isArray(value)) return []
  const checks: BotAcceptanceCheck[] = []
  const usedIds = new Set<string>()
  const explicitIds = new Set<string>()
  for (const item of value) {
    if (isRecord(item) && typeof item.id === 'string' && item.id.trim()) explicitIds.add(item.id.trim())
  }
  for (let index = 0; index < value.length; index += 1) {
    const item = value[index]
    const explicitId = isRecord(item) && typeof item.id === 'string' ? item.id.trim() : ''
    const check = normalizeBotAcceptanceCheck(item, index)
    if (!check) continue
    if (!explicitId) {
      let candidate = check.id
      let suffix = 2
      while (usedIds.has(candidate) || explicitIds.has(candidate)) {
        candidate = `${check.id}_${suffix}`
        suffix += 1
      }
      check.id = candidate
    }
    usedIds.add(check.id)
    checks.push(check)
  }
  return checks
}

function summarizeJsonValue (value: unknown): string {
  let text: string
  try {
    const serialized = JSON.stringify(value)
    text = serialized === undefined ? String(value) : serialized
  } catch {
    text = '[unserializable]'
  }
  return text.length > 160 ? `${text.slice(0, 157)}...` : text
}

export function botAcceptancePromptSection (checks: BotAcceptanceCheck[]): string {
  const list = Array.isArray(checks) ? checks : []
  if (list.length === 0) return ''
  const lines: string[] = [
    '## Acceptance checks',
    'This Bot has structured acceptance checks configured below. The host independently re-runs every check itself when you record a run result with long_term_goal_record_run_result, and for until_verified goals the goal cannot complete until all checks pass. You can also call long_term_goal_run_acceptance_checks to verify the current state proactively. You cannot forge, edit or override check results; your own claims are never accepted as proof that a check passed.',
    'Work until each check really passes:'
  ]
  for (const check of list) {
    const description = check.description ? ` — ${check.description}` : ''
    let summary: string
    switch (check.kind) {
      case 'file_exists':
        summary = `file or directory ${check.path} must exist`
        break
      case 'file_contains':
        summary = `file ${check.path} must match /${check.pattern}/${check.flags ?? ''}`
        break
      case 'json_equals':
        summary = `file ${check.path}${check.jsonPath ? ` at ${check.jsonPath}` : ''} must equal JSON ${summarizeJsonValue(check.value)}`
        break
      case 'command': {
        const parts = [
          `run command \`${check.command}\`${check.cwd ? ` in ${check.cwd}` : ''}, expecting exit code ${check.expectExitCode ?? 0}`
        ]
        if (check.stdoutContains !== undefined) parts.push(`stdout must contain ${JSON.stringify(check.stdoutContains)}`)
        if (check.timeoutSeconds !== undefined) parts.push(`timeout ${check.timeoutSeconds}s`)
        summary = parts.join('; ')
        break
      }
      case 'http': {
        const parts = [
          `HTTP ${check.method ?? 'GET'} ${check.url} must return status ${check.expectStatus ?? 200}`
        ]
        if (check.bodyContains !== undefined) parts.push(`body must contain ${JSON.stringify(check.bodyContains)}`)
        if (check.timeoutSeconds !== undefined) parts.push(`timeout ${check.timeoutSeconds}s`)
        summary = parts.join('; ')
        break
      }
      default:
        summary = 'unknown check'
        break
    }
    lines.push(`- [${check.id}] (${check.kind})${description}: ${summary}`)
  }
  return lines.join('\n')
}

function canonicalPath (targetPath: string): string {
  const absolute = path.resolve(targetPath)
  try {
    return fs.realpathSync(absolute)
  } catch {
    // Target may not exist yet: resolve the nearest existing ancestor so any
    // symlink above it is still followed, then append the remaining segments.
  }
  const tail: string[] = []
  let current = absolute
  while (true) {
    const parent = path.dirname(current)
    if (parent === current) break
    tail.unshift(path.basename(current))
    current = parent
    try {
      const real = fs.realpathSync(current)
      return path.join(real, ...tail)
    } catch {
      // Keep walking up.
    }
  }
  return absolute
}

function isWithinRoot (root: string, candidate: string): boolean {
  const relative = path.relative(root, candidate)
  return relative === '' || (relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative))
}

function resolveAllowedPath (
  rawPath: string,
  context: RunContext
): { ok: true; path: string } | { ok: false; detail: string } {
  const base = path.isAbsolute(rawPath)
    ? path.resolve(rawPath)
    : path.resolve(context.workspaceRoot, rawPath)
  const canonical = canonicalPath(base)
  if (protectedAgentPath(base) || protectedAgentPath(canonical)) return { ok: false, detail: 'protected path' }
  if (!context.roots.some(root => isWithinRoot(root, canonical))) {
    return { ok: false, detail: 'path escapes allowed roots' }
  }
  return { ok: true, path: canonical }
}

function readFilePrefix (filePath: string, maxBytes: number): { buffer: Buffer; truncated: boolean } {
  const fd = fs.openSync(filePath, readOnlyFlags)
  try {
    verifyAgentFile(filePath, fs.fstatSync(fd))
    const buffer = Buffer.alloc(maxBytes)
    let total = 0
    while (total < maxBytes) {
      const read = fs.readSync(fd, buffer, total, maxBytes - total, total)
      if (read <= 0) break
      total += read
    }
    let truncated = false
    if (total >= maxBytes) {
      const extra = Buffer.alloc(1)
      truncated = fs.readSync(fd, extra, 0, 1, total) > 0
    }
    return { buffer: buffer.subarray(0, total), truncated }
  } finally {
    fs.closeSync(fd)
  }
}

type JsonPathSegment = { kind: 'key'; key: string } | { kind: 'index'; index: number }

function parseJsonPath (rawPath: string): JsonPathSegment[] | null {
  const input = rawPath.trim()
  if (!input) return []
  const segments: JsonPathSegment[] = []
  let i = 0
  let hasSegment = false
  let allowBareKey = true
  if (input[i] === '$') {
    i += 1
    hasSegment = true
    if (i < input.length && input[i] !== '.' && input[i] !== '[') return null
  }
  while (i < input.length) {
    const ch = input[i]
    if (ch === '.') {
      if (!hasSegment) return null
      i += 1
      if (i >= input.length) return null
      if (input[i] === '.' || input[i] === '[') return null
      allowBareKey = true
      continue
    }
    if (ch === '[') {
      i += 1
      while (i < input.length && /\s/.test(input[i])) i += 1
      if (i >= input.length) return null
      if (input[i] === "'" || input[i] === '"') {
        const quote = input[i]
        i += 1
        let key = ''
        let closed = false
        while (i < input.length) {
          const c = input[i]
          if (c === '\\') {
            if (i + 1 >= input.length) return null
            key += input[i + 1]
            i += 2
            continue
          }
          if (c === quote) {
            closed = true
            i += 1
            break
          }
          key += c
          i += 1
        }
        if (!closed) return null
        while (i < input.length && /\s/.test(input[i])) i += 1
        if (input[i] !== ']') return null
        i += 1
        segments.push({ kind: 'key', key })
      } else {
        let token = ''
        while (i < input.length && input[i] !== ']') {
          token += input[i]
          i += 1
        }
        if (i >= input.length) return null
        i += 1
        token = token.trim()
        if (!/^\d+$/.test(token)) return null
        const index = Number(token)
        if (!Number.isSafeInteger(index)) return null
        segments.push({ kind: 'index', index })
      }
      hasSegment = true
      allowBareKey = false
      continue
    }
    if (!allowBareKey) return null
    let key = ''
    while (i < input.length && input[i] !== '.' && input[i] !== '[') {
      key += input[i]
      i += 1
    }
    key = key.trim()
    if (!key) return null
    segments.push({ kind: 'key', key })
    hasSegment = true
    allowBareKey = false
  }
  return segments
}

function getJsonPathValue (
  root: unknown,
  segments: JsonPathSegment[]
): { found: boolean; value?: unknown } {
  let current: unknown = root
  for (const segment of segments) {
    if (segment.kind === 'key') {
      if (current === null || typeof current !== 'object' || Array.isArray(current)) return { found: false }
      if (!Object.prototype.hasOwnProperty.call(current, segment.key)) return { found: false }
      current = (current as Record<string, unknown>)[segment.key]
    } else {
      if (!Array.isArray(current) || segment.index < 0 || segment.index >= current.length) return { found: false }
      current = current[segment.index]
    }
  }
  return { found: true, value: current }
}

/** Canonical JSON form: object key order ignored, array order kept, and
 * non-finite numbers follow JSON semantics (null). */
function canonicalJsonValue (value: unknown, seen: Set<object>): unknown {
  if (value === undefined) return null
  if (typeof value === 'number') return Number.isFinite(value) ? value : null
  if (typeof value === 'bigint' || typeof value === 'function' || typeof value === 'symbol') {
    throw new Error(`value is not a JSON value (${typeof value})`)
  }
  if (value === null || typeof value !== 'object') return value
  const maybeToJson = value as { toJSON?: unknown }
  if (typeof maybeToJson.toJSON === 'function') {
    return canonicalJsonValue((maybeToJson as { toJSON: () => unknown }).toJSON(), seen)
  }
  if (seen.has(value)) throw new Error('value contains a circular reference')
  seen.add(value)
  try {
    if (Array.isArray(value)) {
      return value.map(item => (item === undefined || typeof item === 'function' || typeof item === 'symbol'
        ? null
        : canonicalJsonValue(item, seen)))
    }
    const output: Record<string, unknown> = {}
    const record = value as Record<string, unknown>
    for (const key of Object.keys(record).sort()) {
      const entry = record[key]
      if (entry === undefined || typeof entry === 'function' || typeof entry === 'symbol') continue
      output[key] = canonicalJsonValue(entry, seen)
    }
    return output
  } finally {
    seen.delete(value)
  }
}

function jsonValuesEqual (actual: unknown, expected: unknown): boolean {
  const left = JSON.stringify(canonicalJsonValue(actual, new Set()))
  const right = JSON.stringify(canonicalJsonValue(expected, new Set()))
  return left === right
}

function snippetText (text: string, maxChars = 200): string {
  const compact = text.replace(/\s+/g, ' ').trim()
  return compact.length > maxChars ? `${compact.slice(0, maxChars)}...` : compact
}

function runCommandCheck (
  check: BotCommandCheck,
  cwd: string,
  externalSignal?: AbortSignal
): Promise<CheckOutcome> {
  const timeoutSeconds = check.timeoutSeconds ?? DEFAULT_COMMAND_TIMEOUT_SECONDS
  const expectExitCode = check.expectExitCode ?? 0
  if (externalSignal?.aborted) return Promise.resolve({ passed: false, detail: 'cancelled' })
  const timeoutMs = Math.max(1, Math.round(Math.max(0, timeoutSeconds) * 1000))
  return new Promise<CheckOutcome>(resolve => {
    let settled = false
    let timedOut = false
    let cancelled = false
    let child: ChildProcess | undefined
    let killTimer: ReturnType<typeof setTimeout> | undefined
    let forceTimer: ReturnType<typeof setTimeout> | undefined
    const stdoutChunks: Buffer[] = []
    const stderrChunks: Buffer[] = []
    let stdoutBytes = 0
    let stderrBytes = 0

    const onAbort = (): void => {
      cancelled = true
      if (child) stopProcessTree(child)
      if (!forceTimer) {
        forceTimer = setTimeout(() => settle(false, 'cancelled'), FORCE_SETTLE_DELAY_MS)
      }
    }

    const cleanup = (): void => {
      if (killTimer) clearTimeout(killTimer)
      if (forceTimer) clearTimeout(forceTimer)
      externalSignal?.removeEventListener('abort', onAbort)
    }

    function settle (passed: boolean, detail: string): void {
      if (settled) return
      settled = true
      cleanup()
      resolve({ passed, detail })
    }

    if (externalSignal?.aborted) {
      settle(false, 'cancelled')
      return
    }

    killTimer = setTimeout(() => {
      timedOut = true
      if (child) stopProcessTree(child)
      forceTimer = setTimeout(
        () => settle(false, `timed out after ${timeoutSeconds}s`),
        FORCE_SETTLE_DELAY_MS
      )
    }, timeoutMs)
    externalSignal?.addEventListener('abort', onAbort, { once: true })

    try {
      const command = sandboxCommand(cwd, 'read-only', systemShell(),
        process.platform === 'win32' ? ['/d', '/q'] : ['-s'])
      child = spawn(command.binary, command.args, {
        cwd: command.cwd,
        env: minimalEnvironment(),
        stdio: ['pipe', 'pipe', 'pipe'],
        detached: process.platform !== 'win32',
        windowsHide: true
      })
    } catch (error) {
      settle(false, `failed to start command: ${errorMessage(error)}`)
      return
    }

    // Keep check text and any embedded credentials off the launcher command line.
    child.stdin?.on('error', error => {
      if ((error as NodeJS.ErrnoException).code !== 'EPIPE' && child) {
        stopProcessTree(child)
        settle(false, 'failed to send command')
      }
    })
    child.stdin?.end(check.command + (process.platform === 'win32' ? '\r\nexit %errorlevel%\r\n' : '\n'))
    child.stdout?.on('data', (chunk: Buffer | string) => {
      const buffer = typeof chunk === 'string' ? Buffer.from(chunk) : chunk
      const remaining = MAX_COMMAND_OUTPUT_BYTES - stdoutBytes
      if (remaining <= 0) return
      const slice = buffer.length > remaining ? buffer.subarray(0, remaining) : buffer
      stdoutChunks.push(slice)
      stdoutBytes += slice.length
    })
    child.stderr?.on('data', (chunk: Buffer | string) => {
      const buffer = typeof chunk === 'string' ? Buffer.from(chunk) : chunk
      const remaining = MAX_COMMAND_OUTPUT_BYTES - stderrBytes
      if (remaining <= 0) return
      const slice = buffer.length > remaining ? buffer.subarray(0, remaining) : buffer
      stderrChunks.push(slice)
      stderrBytes += slice.length
    })

    child.on('error', error => {
      if (cancelled || externalSignal?.aborted) {
        settle(false, 'cancelled')
        return
      }
      if (timedOut) {
        settle(false, `timed out after ${timeoutSeconds}s`)
        return
      }
      settle(false, `failed to start command: ${errorMessage(error)}`)
    })

    if (process.platform !== 'win32') child.once('exit', () => { if (child) stopProcessTree(child) })
    child.on('close', (code, signal) => {
      if (cancelled || externalSignal?.aborted) {
        settle(false, 'cancelled')
        return
      }
      if (timedOut) {
        settle(false, `timed out after ${timeoutSeconds}s`)
        return
      }
      const stdout = Buffer.concat(stdoutChunks).toString('utf8')
      const stderr = Buffer.concat(stderrChunks).toString('utf8')
      const actualCode = code === null ? (signal ? `signal ${signal}` : 'unknown') : String(code)
      const parts = [`exit code ${actualCode} (expected ${expectExitCode})`]
      // A failed launcher must not satisfy a check expecting a non-zero exit.
      let passed = code !== null && code === expectExitCode &&
        !(code !== 0 && /^(?:Error:|sandbox-exec:|bwrap:)/im.test(stderr))
      if (check.stdoutContains !== undefined && !stdout.includes(check.stdoutContains)) {
        passed = false
        parts.push(`stdout does not contain ${JSON.stringify(check.stdoutContains)}`)
      }
      const rawOutput = [stdout.trim(), stderr.trim()].filter(Boolean).join(' | ')
      if (rawOutput) parts.push(`output: ${snippetText(rawOutput)}`)
      settle(passed, parts.join('; '))
    })
  })
}

function combineAbortSignals (timeoutSignal: AbortSignal, external?: AbortSignal): AbortSignal {
  if (!external) return timeoutSignal
  const anyFn = (AbortSignal as unknown as { any?: (signals: AbortSignal[]) => AbortSignal }).any
  if (typeof anyFn === 'function') return anyFn.call(AbortSignal, [timeoutSignal, external])
  const controller = new AbortController()
  const abort = (): void => controller.abort()
  if (external.aborted || timeoutSignal.aborted) {
    controller.abort()
    return controller.signal
  }
  external.addEventListener('abort', abort, { once: true })
  timeoutSignal.addEventListener('abort', abort, { once: true })
  return controller.signal
}

async function readResponseTextLimited (response: Response, maxBytes: number): Promise<string> {
  const body = response.body
  if (body && typeof body.getReader === 'function') {
    const reader = body.getReader()
    const chunks: Uint8Array[] = []
    let total = 0
    try {
      while (total < maxBytes) {
        const { done, value } = await reader.read()
        if (done) break
        if (!value || value.length === 0) continue
        const remaining = maxBytes - total
        const slice = value.length > remaining ? value.subarray(0, remaining) : value
        chunks.push(slice)
        total += slice.length
      }
    } finally {
      try {
        await reader.cancel()
      } catch {
        // Stream may already be closed or errored.
      }
    }
    const combined = new Uint8Array(total)
    let offset = 0
    for (const chunk of chunks) {
      combined.set(chunk, offset)
      offset += chunk.length
    }
    return new TextDecoder().decode(combined)
  }
  if (typeof response.text === 'function') {
    const text = await response.text()
    return Buffer.byteLength(text) > maxBytes ? Buffer.from(text).subarray(0, maxBytes).toString('utf8') : text
  }
  return ''
}

async function runHttpCheck (check: BotHttpCheck, context: RunContext): Promise<CheckOutcome> {
  const method = check.method ?? 'GET'
  const timeoutSeconds = check.timeoutSeconds ?? DEFAULT_HTTP_TIMEOUT_SECONDS
  const expectStatus = check.expectStatus ?? 200
  if (context.signal?.aborted) return { passed: false, detail: 'cancelled' }
  const timeoutSignal = AbortSignal.timeout(Math.max(1, Math.round(Math.max(0, timeoutSeconds) * 1000)))
  const signal = combineAbortSignals(timeoutSignal, context.signal)
  try {
    if (method !== 'GET' && method !== 'HEAD') throw new Error('Unsupported HTTP method.')
    const response = await fetchPublicEndpoint(check.url, method, signal, context.fetchImpl)
    if (context.signal?.aborted) return { passed: false, detail: 'cancelled' }
    let text = ''
    if (method !== 'HEAD') {
      text = await readResponseTextLimited(response, MAX_HTTP_BODY_BYTES)
    }
    if (context.signal?.aborted) return { passed: false, detail: 'cancelled' }
    const parts = [`status ${response.status} (expected ${expectStatus})`]
    let passed = response.status === expectStatus
    if (check.bodyContains !== undefined && !text.includes(check.bodyContains)) {
      passed = false
      parts.push(`body does not contain ${JSON.stringify(check.bodyContains)}`)
    }
    return { passed, detail: parts.join('; ') }
  } catch (error) {
    if (context.signal?.aborted) return { passed: false, detail: 'cancelled' }
    if (timeoutSignal.aborted) return { passed: false, detail: `timed out after ${timeoutSeconds}s` }
    return { passed: false, detail: `request failed: ${errorMessage(error)}` }
  }
}

async function executeCheck (check: BotAcceptanceCheck, context: RunContext): Promise<CheckOutcome> {
  if (context.signal?.aborted) return { passed: false, detail: 'cancelled' }
  switch (check.kind) {
    case 'file_exists': {
      const resolved = resolveAllowedPath(check.path, context)
      if (!resolved.ok) return { passed: false, detail: resolved.detail }
      try {
        fs.statSync(resolved.path)
        return { passed: true, detail: `exists: ${check.path}` }
      } catch (error) {
        if (errorCode(error) === 'ENOENT' || errorCode(error) === 'ENOTDIR') {
          return { passed: false, detail: `not found: ${check.path}` }
        }
        return { passed: false, detail: `stat failed: ${errorMessage(error)}` }
      }
    }
    case 'file_contains': {
      const resolved = resolveAllowedPath(check.path, context)
      if (!resolved.ok) return { passed: false, detail: resolved.detail }
      let regex: RegExp
      try {
        regex = new RegExp(check.pattern, check.flags ?? '')
      } catch (error) {
        return { passed: false, detail: `invalid pattern: ${errorMessage(error)}` }
      }
      const { buffer } = readFilePrefix(resolved.path, MAX_FILE_BYTES)
      const text = buffer.toString('utf8')
      return regex.test(text)
        ? { passed: true, detail: `pattern matched in ${check.path}` }
        : { passed: false, detail: `pattern not found in ${check.path}` }
    }
    case 'json_equals': {
      const resolved = resolveAllowedPath(check.path, context)
      if (!resolved.ok) return { passed: false, detail: resolved.detail }
      const { buffer, truncated } = readFilePrefix(resolved.path, MAX_FILE_BYTES)
      if (truncated) return { passed: false, detail: `file exceeds ${MAX_FILE_BYTES} bytes limit` }
      let parsed: unknown
      try {
        parsed = JSON.parse(buffer.toString('utf8'))
      } catch (error) {
        return { passed: false, detail: `invalid JSON: ${errorMessage(error)}` }
      }
      const expected = check.value === undefined ? null : check.value
      let actual: unknown = parsed
      let label = 'document'
      const jsonPath = typeof check.jsonPath === 'string' ? check.jsonPath.trim() : ''
      if (jsonPath) {
        const segments = parseJsonPath(jsonPath)
        if (!segments) return { passed: false, detail: `invalid jsonPath: ${jsonPath}` }
        const found = getJsonPathValue(parsed, segments)
        if (!found.found) return { passed: false, detail: `jsonPath not found: ${jsonPath}` }
        actual = found.value
        label = jsonPath
      }
      return jsonValuesEqual(actual, expected)
        ? { passed: true, detail: `${label} equals expected JSON` }
        : { passed: false, detail: `JSON mismatch at ${label}` }
    }
    case 'command': {
      const cwd = check.cwd && check.cwd.trim() ? check.cwd.trim() : '.'
      const resolvedCwd = resolveAllowedPath(cwd, context)
      if (!resolvedCwd.ok) return { passed: false, detail: resolvedCwd.detail }
      return runCommandCheck(check, resolvedCwd.path, context.signal)
    }
    case 'http':
      return runHttpCheck(check, context)
    default:
      return { passed: false, detail: `unsupported check kind: ${String((check as { kind?: unknown }).kind)}` }
  }
}

export async function runBotAcceptanceChecks (input: {
  goalId: string
  checks: BotAcceptanceCheck[]
  workspaceRoot: string
  extraWorkspaceFolders?: Array<{ path: string; mode: 'read' | 'read-write' }>
  signal?: AbortSignal
  fetchImpl?: typeof fetch
  now?: () => number
}): Promise<BotAcceptanceRunResult> {
  const workspaceRoot = canonicalPath(input.workspaceRoot)
  const roots = path.isAbsolute(input.workspaceRoot) && safeAgentRoot(workspaceRoot) ? [workspaceRoot] : []
  for (const folder of input.extraWorkspaceFolders ?? []) {
    if (!folder || typeof folder.path !== 'string') continue
    const trimmed = folder.path.trim()
    if (!path.isAbsolute(trimmed)) continue
    const canonical = canonicalPath(trimmed)
    if (safeAgentRoot(canonical) && !roots.includes(canonical)) roots.push(canonical)
  }
  const context: RunContext = {
    workspaceRoot,
    roots,
    signal: input.signal,
    fetchImpl: input.fetchImpl
  }
  const results: BotAcceptanceCheckResult[] = []
  const checks: unknown[] = Array.isArray(input.checks) ? input.checks : []
  for (let index = 0; index < checks.length; index += 1) {
    const rawCheck = checks[index]
    const started = Date.now()
    let checkId = `check_${index}`
    let kind: BotAcceptanceCheckKind = 'file_exists'
    let description: string | undefined
    let outcome: CheckOutcome
    try {
      if (!isRecord(rawCheck)) throw new Error('invalid check entry')
      if (typeof rawCheck.id === 'string' && rawCheck.id.trim()) checkId = rawCheck.id.trim()
      if (typeof rawCheck.description === 'string' && rawCheck.description.trim()) {
        description = rawCheck.description.trim()
      }
      if (typeof rawCheck.kind === 'string' && VALID_KINDS.has(rawCheck.kind)) {
        kind = rawCheck.kind as BotAcceptanceCheckKind
      } else {
        throw new Error(`unsupported check kind: ${String(rawCheck.kind)}`)
      }
      outcome = await executeCheck(rawCheck as unknown as BotAcceptanceCheck, context)
    } catch (error) {
      outcome = { passed: false, detail: `error: ${errorMessage(error)}` }
    }
    const durationMs = Math.max(0, Math.round(Date.now() - started))
    const passed = outcome.passed === true
    const detail = typeof outcome.detail === 'string' && outcome.detail
      ? outcome.detail
      : (passed ? 'passed' : 'failed')
    results.push({
      checkId,
      kind,
      ...(description ? { description } : {}),
      passed,
      detail,
      durationMs
    })
  }
  const passedCount = results.reduce((count, result) => count + (result.passed ? 1 : 0), 0)
  const failedCount = results.length - passedCount
  return {
    passed: failedCount === 0,
    total: results.length,
    passedCount,
    failedCount,
    results,
    checkedAt: new Date(input.now?.() ?? Date.now()).toISOString()
  }
}
