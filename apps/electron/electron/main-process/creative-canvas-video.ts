import { createHash, randomUUID } from 'node:crypto'
import { createReadStream } from 'node:fs'
import fs from 'node:fs/promises'
import path from 'node:path'
import { Readable } from 'node:stream'
import type { AIProvider, AIProvidersConfig } from '../../src/main/settings/settings-store.js'
import {
  buildCreativeCanvasVideoAssetUrl,
  CREATIVE_CANVAS_VIDEO_CHANNELS,
  CREATIVE_CANVAS_VIDEO_SCHEME,
  type CreativeCanvasVideoJob,
  type CreativeCanvasVideoRequest,
  type CreativeCanvasVideoStatus
} from '../../src/shared/creative-canvas-video.js'
import { hasGenerationCapability, isArkVideoBaseUrl } from '../../src/shared/generation-models.js'
import { mainState } from './state.js'

export { CREATIVE_CANVAS_VIDEO_SCHEME }

const STORAGE_DIRECTORY_NAME = 'creative-canvas-video'
const JOBS_DIRECTORY_NAME = 'jobs'
const SOURCES_DIRECTORY_NAME = 'sources'
const ASSETS_DIRECTORY_NAME = 'assets'

const MAX_ID_LENGTH = 128
const MAX_PROVIDER_ID_LENGTH = 200
const MAX_MODEL_LENGTH = 200
const MAX_PROMPT_CHARACTERS = 2_000
const MAX_PROMPT_BYTES = 12_000
const MIN_DURATION_SECONDS = 4
const MAX_DURATION_SECONDS = 12
const MAX_SOURCE_IMAGE_BYTES = 20 * 1024 * 1024
const MAX_SOURCE_DATA_URL_CHARACTERS = Math.ceil(MAX_SOURCE_IMAGE_BYTES * 4 / 3) + 64
const MAX_VIDEO_BYTES = 256 * 1024 * 1024
const MAX_API_RESPONSE_BYTES = 1024 * 1024

const DEFAULT_INITIAL_POLL_DELAY_MS = 2_000
const DEFAULT_MAX_POLL_DELAY_MS = 30_000
const DEFAULT_OVERALL_TIMEOUT_MS = 30 * 60_000
const DEFAULT_REQUEST_TIMEOUT_MS = 60_000

const ID_PATTERN = /^[A-Za-z0-9_-]{1,128}$/
const REMOTE_ID_PATTERN = /^[A-Za-z0-9_-]{1,256}$/
const SHA256_PATTERN = /^[a-f0-9]{64}$/
const MODEL_PATTERN = /^[A-Za-z0-9._:/@+-]{1,200}$/
const REQUEST_KEYS = new Set([
  'id',
  'projectId',
  'nodeId',
  'providerId',
  'model',
  'prompt',
  'sourceDataUrl',
  'duration'
])

const SOURCE_MIME_BY_EXTENSION: Record<string, string> = {
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  webp: 'image/webp'
}

const SOURCE_EXTENSION_BY_MIME: Record<string, string> = {
  'image/png': 'png',
  'image/jpeg': 'jpg',
  'image/webp': 'webp'
}

const VIDEO_MIME_BY_EXTENSION: Record<string, string> = {
  mp4: 'video/mp4',
  webm: 'video/webm',
  mov: 'video/quicktime'
}

const VIDEO_EXTENSION_BY_MIME: Record<string, string> = {
  'video/mp4': 'mp4',
  'video/webm': 'webm',
  'video/quicktime': 'mov'
}

type TimerHandle = ReturnType<typeof setTimeout>
type FetchLike = (input: string | URL | Request, init?: RequestInit) => Promise<Response>
type LoggerLike = Pick<Console, 'warn' | 'error'>

type JobPhase =
  | 'accepted'
  | 'submitting'
  | 'polling'
  | 'downloading'
  | 'done'
  | 'failed'

interface StoredCreativeCanvasVideoJob {
  version: 1
  id: string
  projectId: string
  nodeId: string
  providerId: string
  model: string
  prompt: string
  duration?: number
  status: CreativeCanvasVideoStatus
  phase: JobPhase
  remoteId?: string
  src?: string
  error?: string
  sourceFile: string
  sourceMime: string
  sourceSha256: string
  outputFile?: string
  outputMime?: string
  createdAt: string
  updatedAt: string
  deadlineAt: string
  submissionStartedAt?: string
  nextPollAt?: string
  pollAttempts: number
}

interface ResolvedArkProvider {
  providerId: string
  baseUrl: string
  apiKey: string
  model: string
}

interface ValidatedVideoRequest {
  request: CreativeCanvasVideoRequest
  sourceMime: string
  sourceBytes: Buffer
  sourceSha256: string
}

interface RemotePollResult {
  status: 'queued' | 'running' | 'succeeded'
  videoUrl?: string
}

export interface CreativeCanvasVideoServiceOptions {
  userDataPath: string
  getProviders: () => AIProvidersConfig
  fetch?: FetchLike
  now?: () => number
  randomId?: () => string
  logger?: LoggerLike
  autoSchedule?: boolean
  initialPollDelayMs?: number
  maxPollDelayMs?: number
  overallTimeoutMs?: number
  requestTimeoutMs?: number
}

export interface CreativeCanvasVideoIpcOptions {
  userDataPath?: string
  getProviders?: () => AIProvidersConfig
  ipcMain?: {
    handle: (channel: string, listener: (event: unknown, ...args: unknown[]) => unknown) => void
  }
  fetch?: FetchLike
  now?: () => number
  randomId?: () => string
  logger?: LoggerLike
  autoSchedule?: boolean
  initialPollDelayMs?: number
  maxPollDelayMs?: number
  overallTimeoutMs?: number
  requestTimeoutMs?: number
}

export interface CreativeCanvasVideoProtocolOptions {
  userDataPath?: string
  protocol?: {
    handle: (scheme: string, handler: (request: Request) => Response | Promise<Response>) => void
  }
}

export function creativeCanvasVideoPollDelayMs (
  attempt: number,
  initialDelayMs = DEFAULT_INITIAL_POLL_DELAY_MS,
  maxDelayMs = DEFAULT_MAX_POLL_DELAY_MS
): number {
  const safeAttempt = Number.isFinite(attempt) ? Math.max(1, Math.floor(attempt)) : 1
  const exponent = Math.min(safeAttempt - 1, 30)
  return Math.min(maxDelayMs, initialDelayMs * (2 ** exponent))
}

class RemoteRequestError extends Error {
  readonly status: number
  readonly transient: boolean

  constructor (message: string, status: number, transient: boolean) {
    super(message)
    this.name = 'RemoteRequestError'
    this.status = status
    this.transient = transient
  }
}

class CreativeCanvasVideoService {
  private readonly rootDirectory: string
  private readonly jobsDirectory: string
  private readonly sourcesDirectory: string
  private readonly assetsDirectory: string
  private readonly getProviders: () => AIProvidersConfig
  private readonly fetchImpl: FetchLike
  private readonly now: () => number
  private readonly randomId: () => string
  private readonly logger: LoggerLike
  private readonly autoSchedule: boolean
  private readonly initialPollDelayMs: number
  private readonly maxPollDelayMs: number
  private readonly overallTimeoutMs: number
  private readonly requestTimeoutMs: number
  private storageReady: Promise<void> | null = null
  private readonly timers = new Map<string, TimerHandle>()
  private readonly activeJobs = new Map<string, Promise<void>>()
  private readonly jobLocks = new Map<string, Promise<unknown>>()

  constructor (options: CreativeCanvasVideoServiceOptions) {
    this.rootDirectory = path.join(options.userDataPath, STORAGE_DIRECTORY_NAME)
    this.jobsDirectory = path.join(this.rootDirectory, JOBS_DIRECTORY_NAME)
    this.sourcesDirectory = path.join(this.rootDirectory, SOURCES_DIRECTORY_NAME)
    this.assetsDirectory = path.join(this.rootDirectory, ASSETS_DIRECTORY_NAME)
    this.getProviders = options.getProviders
    this.fetchImpl = options.fetch ?? ((input, init) => globalThis.fetch(input, init))
    this.now = options.now ?? Date.now
    this.randomId = options.randomId ?? randomUUID
    this.logger = options.logger ?? console
    this.autoSchedule = options.autoSchedule !== false
    this.initialPollDelayMs = positiveInteger(options.initialPollDelayMs, DEFAULT_INITIAL_POLL_DELAY_MS)
    this.maxPollDelayMs = positiveInteger(options.maxPollDelayMs, DEFAULT_MAX_POLL_DELAY_MS)
    this.overallTimeoutMs = positiveInteger(options.overallTimeoutMs, DEFAULT_OVERALL_TIMEOUT_MS)
    this.requestTimeoutMs = positiveInteger(options.requestTimeoutMs, DEFAULT_REQUEST_TIMEOUT_MS)
  }

  async submit (rawRequest: unknown): Promise<CreativeCanvasVideoJob> {
    let providers: AIProvidersConfig
    try {
      providers = this.getProviders()
    } catch {
      throw new Error('Provider settings are not initialized.')
    }

    const validated = validateCreativeCanvasVideoRequest(rawRequest, providers)
    await this.ensureStorage()

    const job = await this.withJobLock(validated.request.id, async () => {
      const existing = await this.readJob(validated.request.id)
      if (existing) {
        if (!sameAcceptedRequest(existing, validated.request, validated.sourceSha256)) {
          throw new Error('This video job id is already in use for a different request.')
        }
        return existing
      }

      const sourceExtension = SOURCE_EXTENSION_BY_MIME[validated.sourceMime]
      const sourceFile = `${validated.request.id}.${sourceExtension}`
      await this.atomicWriteBuffer(
        path.join(this.sourcesDirectory, sourceFile),
        validated.sourceBytes
      )

      const now = this.now()
      const stored: StoredCreativeCanvasVideoJob = {
        version: 1,
        id: validated.request.id,
        projectId: validated.request.projectId,
        nodeId: validated.request.nodeId,
        providerId: validated.request.providerId,
        model: validated.request.model,
        prompt: validated.request.prompt,
        ...(validated.request.duration === undefined ? {} : { duration: validated.request.duration }),
        status: 'queued',
        phase: 'accepted',
        sourceFile,
        sourceMime: validated.sourceMime,
        sourceSha256: validated.sourceSha256,
        createdAt: new Date(now).toISOString(),
        updatedAt: new Date(now).toISOString(),
        deadlineAt: new Date(now + this.overallTimeoutMs).toISOString(),
        pollAttempts: 0
      }
      await this.writeJob(stored)
      return stored
    })

    this.queueJob(job.id, 0)
    return toPublicJob(job)
  }

  async list (): Promise<CreativeCanvasVideoJob[]> {
    await this.ensureStorage()
    await this.resumeQueuedJobs()
    const jobs = await this.readAllJobs()
    return jobs.map(toPublicJob)
  }

  async retry (rawJobId: unknown): Promise<CreativeCanvasVideoJob> {
    const jobId = validateJobId(rawJobId, 'video job id')
    await this.ensureStorage()
    const previous = await this.readJob(jobId)
    if (!previous) throw new Error('The video job to retry was not found.')
    if (previous.status === 'queued' || previous.status === 'running') {
      throw new Error('The video job is still active; wait for it to finish before retrying.')
    }

    const sourcePath = path.join(this.sourcesDirectory, previous.sourceFile)
    const sourceBytes = await fs.readFile(sourcePath).catch(() => null)
    if (!sourceBytes || sourceBytes.byteLength === 0 || sourceBytes.byteLength > MAX_SOURCE_IMAGE_BYTES) {
      throw new Error('The original first-frame image is unavailable for retry.')
    }
    const sourceSha256 = sha256(sourceBytes)
    if (sourceSha256 !== previous.sourceSha256 || !hasExpectedImageMagic(sourceBytes, previous.sourceMime)) {
      throw new Error('The original first-frame image failed its integrity check.')
    }

    const newId = validateJobId(this.randomId(), 'new video job id')
    if (newId === previous.id) throw new Error('Retry generated an invalid video job id.')
    const request: CreativeCanvasVideoRequest = {
      id: newId,
      projectId: previous.projectId,
      nodeId: previous.nodeId,
      providerId: previous.providerId,
      model: previous.model,
      prompt: previous.prompt,
      sourceDataUrl: `data:${previous.sourceMime};base64,${sourceBytes.toString('base64')}`
    }
    if (previous.duration !== undefined) request.duration = previous.duration
    return await this.submit(request)
  }

  async resumeQueuedJobs (): Promise<void> {
    await this.ensureStorage()
    const jobs = await this.readAllJobs()
    for (const job of jobs) {
      if (job.status === 'success' || job.status === 'error') continue
      if (this.activeJobs.has(job.id)) continue

      await this.withJobLock(job.id, async () => {
        const current = await this.readJob(job.id)
        if (!current || current.status === 'success' || current.status === 'error') return
        if (this.activeJobs.has(current.id)) return

        if (this.now() >= Date.parse(current.deadlineAt)) {
          await this.failJob(current, 'The video job exceeded its overall time limit before it could be resumed.')
          return
        }

        if (current.phase === 'submitting' && !current.remoteId) {
          await this.failJob(
            current,
            'The remote submission state is unknown after recovery. It was not resubmitted automatically; use Retry to start a fresh job.'
          )
          return
        }

        if (current.phase === 'downloading' && !current.outputFile) {
          current.phase = 'polling'
          current.nextPollAt = new Date(this.now()).toISOString()
          current.updatedAt = new Date(this.now()).toISOString()
          await this.writeJob(current)
        }

        const sourcePath = path.join(this.sourcesDirectory, current.sourceFile)
        if (!await fileExists(sourcePath)) {
          await this.failJob(current, 'The persisted first-frame image is missing; the job was not resumed.')
          return
        }

        const nextPollAt = nextScheduledAt(current, this.now())
        this.queueJob(current.id, Math.max(0, nextPollAt - this.now()))
      })
    }
  }

  async processJobNow (jobId: string): Promise<void> {
    const timer = this.timers.get(jobId)
    if (timer) {
      clearTimeout(timer)
      this.timers.delete(jobId)
    }
    await this.startJob(jobId)
  }

  private async executeJob (jobId: string): Promise<void> {
    await this.withJobLock(jobId, async () => {
      const job = await this.readJob(jobId)
      if (!job || job.status === 'success' || job.status === 'error') return

      if (this.now() >= Date.parse(job.deadlineAt)) {
        await this.failJob(job, 'The video job exceeded its overall time limit.')
        return
      }

      if (job.phase === 'accepted') {
        await this.submitRemoteJob(job)
        return
      }

      if (job.phase === 'submitting') {
        await this.failJob(
          job,
          'The remote submission state is unknown after recovery. It was not resubmitted automatically; use Retry to start a fresh job.'
        )
        return
      }

      if (job.phase === 'downloading') {
        job.phase = 'polling'
        job.status = 'running'
        job.nextPollAt = new Date(this.now()).toISOString()
        job.updatedAt = new Date(this.now()).toISOString()
        await this.writeJob(job)
        return
      }

      if (job.phase === 'polling') {
        await this.pollRemoteJob(job)
      }
    })
  }

  private async submitRemoteJob (job: StoredCreativeCanvasVideoJob): Promise<void> {
    let provider: ResolvedArkProvider
    try {
      provider = resolveArkProvider(this.getProviders(), job.providerId, job.model)
    } catch (error) {
      await this.failJob(job, safeErrorMessage(error))
      return
    }

    let sourceBytes: Buffer
    try {
      sourceBytes = await this.readSourceForJob(job)
    } catch (error) {
      await this.failJob(job, safeErrorMessage(error))
      return
    }

    const submissionStartedAt = new Date(this.now()).toISOString()
    job.phase = 'submitting'
    job.submissionStartedAt = submissionStartedAt
    job.updatedAt = submissionStartedAt
    await this.writeJob(job)

    let remoteId: string
    try {
      remoteId = await this.submitRemoteTask(provider, job, sourceBytes)
    } catch (error) {
      const reason = safeErrorMessage(error, provider.apiKey)
      if (error instanceof RemoteRequestError && error.status >= 400) {
        await this.failJob(job, `Ark video submission failed: ${reason}`)
      } else {
        await this.failJob(
          job,
          `The remote submission outcome is unknown. It was not retried automatically; use Retry to start a fresh job. ${reason}`
        )
      }
      return
    }

    const now = this.now()
    job.remoteId = remoteId
    job.status = 'running'
    job.phase = 'polling'
    job.pollAttempts = 0
    job.nextPollAt = new Date(now + this.pollDelay(1)).toISOString()
    job.updatedAt = new Date(now).toISOString()
    await this.writeJob(job)
  }

  private async pollRemoteJob (job: StoredCreativeCanvasVideoJob): Promise<void> {
    let provider: ResolvedArkProvider
    try {
      provider = resolveArkProvider(this.getProviders(), job.providerId, job.model)
    } catch (error) {
      await this.failJob(job, safeErrorMessage(error))
      return
    }

    if (!job.remoteId || !REMOTE_ID_PATTERN.test(job.remoteId)) {
      await this.failJob(job, 'The persisted remote video task id is invalid; polling was stopped.')
      return
    }

    let pollResult: RemotePollResult
    try {
      pollResult = await this.queryRemoteTask(provider, job.remoteId)
    } catch (error) {
      const reason = safeErrorMessage(error, provider.apiKey)
      if (error instanceof RemoteRequestError && error.transient && this.now() < Date.parse(job.deadlineAt)) {
        job.pollAttempts += 1
        job.nextPollAt = new Date(this.now() + this.pollDelay(job.pollAttempts)).toISOString()
        job.updatedAt = new Date(this.now()).toISOString()
        await this.writeJob(job)
        this.logger.warn(`[creative-canvas-video] Poll deferred for job ${job.id}: ${reason}`)
        return
      }
      await this.failJob(job, `Seedance polling failed: ${reason}`)
      return
    }

    if (pollResult.status === 'queued' || pollResult.status === 'running') {
      const now = this.now()
      job.status = pollResult.status
      job.pollAttempts += 1
      job.nextPollAt = new Date(now + this.pollDelay(job.pollAttempts)).toISOString()
      job.updatedAt = new Date(now).toISOString()
      await this.writeJob(job)
      return
    }

    if (!pollResult.videoUrl) {
      await this.failJob(job, 'Seedance reported success without a playable video URL.')
      return
    }

    job.phase = 'downloading'
    job.status = 'running'
    job.updatedAt = new Date(this.now()).toISOString()
    await this.writeJob(job)

    try {
      const downloaded = await this.downloadVideo(job.id, pollResult.videoUrl)
      const completedAt = new Date(this.now()).toISOString()
      job.outputFile = downloaded.fileName
      job.outputMime = downloaded.mimeType
      job.phase = 'done'
      job.status = 'success'
      job.src = buildCreativeCanvasVideoAssetUrl(job.id)
      delete job.error
      delete job.nextPollAt
      job.updatedAt = completedAt
      await this.writeJob(job)
    } catch (error) {
      const reason = safeErrorMessage(error)
      if (error instanceof RemoteRequestError && error.transient && this.now() < Date.parse(job.deadlineAt)) {
        job.phase = 'polling'
        job.status = 'running'
        job.pollAttempts += 1
        job.nextPollAt = new Date(this.now() + this.pollDelay(job.pollAttempts)).toISOString()
        job.updatedAt = new Date(this.now()).toISOString()
        await this.writeJob(job)
        this.logger.warn(`[creative-canvas-video] Download deferred for job ${job.id}: ${reason}`)
        return
      }
      await this.failJob(job, `Video download failed: ${reason}`)
    }
  }

  private async submitRemoteTask (
    provider: ResolvedArkProvider,
    job: StoredCreativeCanvasVideoJob,
    sourceBytes: Buffer
  ): Promise<string> {
    const content: Array<Record<string, unknown>> = [
      {
        type: 'text',
        text: `${job.prompt}${job.duration === undefined ? '' : ` --duration ${job.duration}`}`
      },
      {
        type: 'image_url',
        image_url: {
          url: `data:${job.sourceMime};base64,${sourceBytes.toString('base64')}`
        },
        role: 'first_frame'
      }
    ]
    const response = await this.fetchWithTimeout(
      `${provider.baseUrl}/contents/generations/tasks`,
      {
        method: 'POST',
        redirect: 'error',
        headers: {
          Authorization: `Bearer ${provider.apiKey}`,
          'Content-Type': 'application/json',
          Accept: 'application/json'
        },
        body: JSON.stringify({
          model: provider.model,
          content
        })
      }
    )
    const body = await readResponseJson(response, provider.apiKey)
    if (!response.ok) {
      throw new RemoteRequestError(
        apiErrorMessage(body, response.status, provider.apiKey),
        response.status,
        isTransientHttpStatus(response.status)
      )
    }
    const rawId = recordValue(body, 'id')
    if (typeof rawId !== 'string' || !REMOTE_ID_PATTERN.test(rawId)) {
      throw new RemoteRequestError('Ark accepted the request but returned no valid task id.', response.status, false)
    }
    return rawId
  }

  private async queryRemoteTask (
    provider: ResolvedArkProvider,
    remoteId: string
  ): Promise<RemotePollResult> {
    const response = await this.fetchWithTimeout(
      `${provider.baseUrl}/contents/generations/tasks/${encodeURIComponent(remoteId)}`,
      {
        method: 'GET',
        redirect: 'error',
        headers: {
          Authorization: `Bearer ${provider.apiKey}`,
          Accept: 'application/json'
        }
      }
    )
    const body = await readResponseJson(response, provider.apiKey)
    if (!response.ok) {
      throw new RemoteRequestError(
        apiErrorMessage(body, response.status, provider.apiKey),
        response.status,
        isTransientHttpStatus(response.status)
      )
    }

    const rawStatus = recordValue(body, 'status')
    const status = typeof rawStatus === 'string' ? rawStatus.trim().toLowerCase() : ''
    if (status === 'queued') return { status: 'queued' }
    if (status === 'running') return { status: 'running' }
    if (status === 'succeeded') {
      const rawContent = body && typeof body === 'object' && !Array.isArray(body)
        ? (body as Record<string, unknown>).content
        : undefined
      const videoUrl = rawContent && typeof rawContent === 'object' && !Array.isArray(rawContent)
        ? (rawContent as Record<string, unknown>).video_url
        : undefined
      if (typeof videoUrl !== 'string' || !isSafeRemoteVideoUrl(videoUrl)) {
        throw new RemoteRequestError('Seedance completed without a valid HTTPS video URL.', response.status, false)
      }
      return { status: 'succeeded', videoUrl }
    }
    if (status === 'failed' || status === 'cancelled' || status === 'canceled' || status === 'expired') {
      const detail = apiErrorMessage(body, response.status, provider.apiKey)
      throw new RemoteRequestError(`Seedance task ${status}: ${detail}`, response.status, false)
    }
    throw new RemoteRequestError(
      `Seedance returned an unsupported task status${status ? `: ${status.slice(0, 80)}` : '.'}`,
      response.status,
      false
    )
  }

  private async downloadVideo (
    assetId: string,
    videoUrl: string
  ): Promise<{ fileName: string; mimeType: string }> {
    const response = await this.fetchWithTimeout(videoUrl, {
      method: 'GET',
      redirect: 'error',
      headers: { Accept: 'video/mp4,video/webm,video/quicktime' }
    })
    if (!response.ok) {
      throw new RemoteRequestError(
        `video download returned HTTP ${response.status}`,
        response.status,
        isTransientHttpStatus(response.status)
      )
    }

    const mimeType = normalizeVideoMime(response.headers.get('content-type'))
    if (!mimeType) {
      throw new RemoteRequestError('video download returned an unsupported content type', response.status, false)
    }
    const contentLength = Number(response.headers.get('content-length'))
    if (Number.isFinite(contentLength) && contentLength > MAX_VIDEO_BYTES) {
      throw new RemoteRequestError('video download exceeds the 256 MiB safety limit', response.status, false)
    }
    if (!response.body) {
      throw new RemoteRequestError('video download returned an empty body', response.status, true)
    }

    const extension = VIDEO_EXTENSION_BY_MIME[mimeType]
    const fileName = `${assetId}.${extension}`
    const destination = path.join(this.assetsDirectory, fileName)
    const temporary = path.join(this.assetsDirectory, `.${assetId}.${randomUUID()}.download`)
    const handle = await fs.open(temporary, 'wx', 0o600)
    const reader = response.body.getReader()
    let totalBytes = 0
    let prefix = Buffer.alloc(0)
    let streamComplete = false
    try {
      while (true) {
        const chunk = await reader.read()
        if (chunk.done) {
          streamComplete = true
          break
        }
        const buffer = Buffer.from(chunk.value)
        totalBytes += buffer.byteLength
        if (totalBytes > MAX_VIDEO_BYTES) {
          throw new RemoteRequestError('video download exceeds the 256 MiB safety limit', response.status, false)
        }
        if (prefix.byteLength < 16) {
          prefix = Buffer.concat([prefix, buffer.subarray(0, 16 - prefix.byteLength)])
        }
        await handle.write(buffer)
      }
      if (totalBytes === 0) {
        throw new RemoteRequestError('video download returned an empty body', response.status, true)
      }
      if (!hasExpectedVideoMagic(prefix, mimeType)) {
        throw new RemoteRequestError('video download content does not match its declared video type', response.status, false)
      }
      await handle.sync()
    } finally {
      if (!streamComplete) {
        await reader.cancel().catch(() => undefined)
      }
      await handle.close().catch(() => undefined)
    }

    try {
      await fs.rename(temporary, destination)
    } catch (error) {
      await fs.rm(temporary, { force: true }).catch(() => undefined)
      throw error
    }
    return { fileName, mimeType }
  }

  private async readSourceForJob (job: StoredCreativeCanvasVideoJob): Promise<Buffer> {
    const sourcePath = path.join(this.sourcesDirectory, job.sourceFile)
    const sourceBytes = await fs.readFile(sourcePath).catch(() => null)
    if (!sourceBytes || sourceBytes.byteLength === 0) {
      throw new Error('The persisted first-frame image is missing.')
    }
    if (sourceBytes.byteLength > MAX_SOURCE_IMAGE_BYTES) {
      throw new Error('The persisted first-frame image exceeds the allowed size.')
    }
    if (sha256(sourceBytes) !== job.sourceSha256 || !hasExpectedImageMagic(sourceBytes, job.sourceMime)) {
      throw new Error('The persisted first-frame image failed its integrity check.')
    }
    return sourceBytes
  }

  private async failJob (job: StoredCreativeCanvasVideoJob, message: string): Promise<void> {
    job.status = 'error'
    job.phase = 'failed'
    job.error = message.slice(0, 500)
    job.updatedAt = new Date(this.now()).toISOString()
    delete job.nextPollAt
    await this.writeJob(job)
  }

  private pollDelay (attempt: number): number {
    return creativeCanvasVideoPollDelayMs(attempt, this.initialPollDelayMs, this.maxPollDelayMs)
  }

  private queueJob (jobId: string, delayMs: number): void {
    if (!this.autoSchedule || this.timers.has(jobId) || this.activeJobs.has(jobId)) return
    const timer = setTimeout(() => {
      this.timers.delete(jobId)
      void this.startJob(jobId)
    }, Math.max(0, delayMs))
    const unrefable = timer as unknown as { unref?: () => void }
    unrefable.unref?.()
    this.timers.set(jobId, timer)
  }

  private startJob (jobId: string): Promise<void> {
    const existing = this.activeJobs.get(jobId)
    if (existing) return existing
    const running = this.executeJob(jobId)
      .catch(() => {
        this.logger.error(`[creative-canvas-video] Job ${jobId} stopped unexpectedly.`)
      })
      .finally(() => {
        this.activeJobs.delete(jobId)
        if (this.autoSchedule) void this.scheduleNextStep(jobId)
      })
    this.activeJobs.set(jobId, running)
    return running
  }

  private async scheduleNextStep (jobId: string): Promise<void> {
    const job = await this.readJob(jobId)
    if (!job || job.status === 'success' || job.status === 'error') return
    const nextPollAt = nextScheduledAt(job, this.now())
    this.queueJob(jobId, Math.max(0, nextPollAt - this.now()))
  }

  private async fetchWithTimeout (
    input: string | URL | Request,
    init: RequestInit
  ): Promise<Response> {
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), this.requestTimeoutMs)
    const unrefable = timer as unknown as { unref?: () => void }
    unrefable.unref?.()
    try {
      return await this.fetchImpl(input, { ...init, signal: controller.signal })
    } catch (error) {
      if (error instanceof RemoteRequestError) throw error
      throw new RemoteRequestError(
        controller.signal.aborted ? 'remote request timed out' : safeErrorMessage(error),
        0,
        true
      )
    } finally {
      clearTimeout(timer)
    }
  }

  private async withJobLock<T> (jobId: string, action: () => Promise<T>): Promise<T> {
    const previous = this.jobLocks.get(jobId) ?? Promise.resolve()
    const next = previous.catch(() => undefined).then(action)
    this.jobLocks.set(jobId, next)
    void next.finally(() => {
      if (this.jobLocks.get(jobId) === next) this.jobLocks.delete(jobId)
    }).catch(() => undefined)
    return next
  }

  private async readAllJobs (): Promise<StoredCreativeCanvasVideoJob[]> {
    await this.ensureStorage()
    const entries = await fs.readdir(this.jobsDirectory, { withFileTypes: true })
    const jobs: StoredCreativeCanvasVideoJob[] = []
    for (const entry of entries) {
      if (!entry.isFile() || !entry.name.endsWith('.json')) continue
      const job = await this.readJob(entry.name.slice(0, -'.json'.length))
      if (job) jobs.push(job)
    }
    return jobs.sort((a, b) => Date.parse(a.createdAt) - Date.parse(b.createdAt))
  }

  private async readJob (jobId: string): Promise<StoredCreativeCanvasVideoJob | null> {
    if (!ID_PATTERN.test(jobId)) return null
    let raw: string
    try {
      raw = await fs.readFile(path.join(this.jobsDirectory, `${jobId}.json`), 'utf8')
    } catch {
      return null
    }
    try {
      return parseStoredJob(JSON.parse(raw))
    } catch {
      return null
    }
  }

  private async writeJob (job: StoredCreativeCanvasVideoJob): Promise<void> {
    await this.ensureStorage()
    await this.atomicWriteBuffer(
      path.join(this.jobsDirectory, `${job.id}.json`),
      Buffer.from(`${JSON.stringify(job, null, 2)}\n`, 'utf8')
    )
  }

  private async atomicWriteBuffer (destination: string, bytes: Buffer): Promise<void> {
    const temporary = `${destination}.${randomUUID()}.tmp`
    try {
      await fs.writeFile(temporary, bytes, { mode: 0o600, flag: 'wx' })
      await fs.rename(temporary, destination)
    } catch (error) {
      await fs.rm(temporary, { force: true }).catch(() => undefined)
      throw error
    }
  }

  private ensureStorage (): Promise<void> {
    if (!this.storageReady) {
      this.storageReady = (async () => {
        await fs.mkdir(this.jobsDirectory, { recursive: true, mode: 0o700 })
        await fs.mkdir(this.sourcesDirectory, { recursive: true, mode: 0o700 })
        await fs.mkdir(this.assetsDirectory, { recursive: true, mode: 0o700 })
      })().catch((error) => {
        this.storageReady = null
        throw error
      })
    }
    return this.storageReady
  }
}

export { CreativeCanvasVideoService }

export async function registerCreativeCanvasVideoIpc (
  options: CreativeCanvasVideoIpcOptions = {}
): Promise<void> {
  let ipcMain = options.ipcMain
  let userDataPath = options.userDataPath
  if (!ipcMain || !userDataPath) {
    const electron = await import('electron')
    ipcMain ??= electron.ipcMain as unknown as NonNullable<CreativeCanvasVideoIpcOptions['ipcMain']>
    userDataPath ??= electron.app.getPath('userData')
  }

  const service = new CreativeCanvasVideoService({
    userDataPath,
    getProviders: options.getProviders ?? defaultProviderConfig,
    fetch: options.fetch,
    now: options.now,
    randomId: options.randomId,
    logger: options.logger,
    autoSchedule: options.autoSchedule,
    initialPollDelayMs: options.initialPollDelayMs,
    maxPollDelayMs: options.maxPollDelayMs,
    overallTimeoutMs: options.overallTimeoutMs,
    requestTimeoutMs: options.requestTimeoutMs
  })

  ipcMain.handle(CREATIVE_CANVAS_VIDEO_CHANNELS.submit, async (_event, rawRequest) => {
    return await service.submit(rawRequest)
  })
  ipcMain.handle(CREATIVE_CANVAS_VIDEO_CHANNELS.list, async () => {
    return await service.list()
  })
  ipcMain.handle(CREATIVE_CANVAS_VIDEO_CHANNELS.retry, async (_event, rawJobId) => {
    return await service.retry(rawJobId)
  })

  await service.resumeQueuedJobs()
}

export async function registerCreativeCanvasVideoProtocol (
  options: CreativeCanvasVideoProtocolOptions = {}
): Promise<void> {
  let protocol = options.protocol
  let userDataPath = options.userDataPath
  if (!protocol || !userDataPath) {
    const electron = await import('electron')
    protocol ??= electron.protocol as unknown as NonNullable<CreativeCanvasVideoProtocolOptions['protocol']>
    userDataPath ??= electron.app.getPath('userData')
  }

  const assetsDirectory = path.join(
    userDataPath,
    STORAGE_DIRECTORY_NAME,
    ASSETS_DIRECTORY_NAME
  )
  protocol.handle(CREATIVE_CANVAS_VIDEO_SCHEME, async (request) => {
    return await serveCreativeCanvasVideoAsset(request, assetsDirectory)
  })
}

function defaultProviderConfig (): AIProvidersConfig {
  if (!mainState.settingsStore) {
    throw new Error('Provider settings are not initialized.')
  }
  return mainState.settingsStore.getProviders()
}

function validateCreativeCanvasVideoRequest (
  rawRequest: unknown,
  providers: AIProvidersConfig
): ValidatedVideoRequest {
  if (!isPlainRecord(rawRequest)) throw new Error('The video request must be an object.')
  for (const key of Object.keys(rawRequest)) {
    if (!REQUEST_KEYS.has(key)) throw new Error(`Unsupported video request field: ${key.slice(0, 80)}`)
  }

  const id = validateJobId(rawRequest.id, 'video job id')
  const projectId = validateJobId(rawRequest.projectId, 'project id')
  const nodeId = validateJobId(rawRequest.nodeId, 'node id')
  const providerId = validateBoundedString(rawRequest.providerId, 'provider id', MAX_PROVIDER_ID_LENGTH)
  const model = validateModel(rawRequest.model)
  const prompt = validatePrompt(rawRequest.prompt)
  const duration = validateDuration(rawRequest.duration)
  const source = validateSourceDataUrl(rawRequest.sourceDataUrl)
  resolveArkProvider(providers, providerId, model)

  const request: CreativeCanvasVideoRequest = {
    id,
    projectId,
    nodeId,
    providerId,
    model,
    prompt,
    sourceDataUrl: rawRequest.sourceDataUrl as string
  }
  if (duration !== undefined) request.duration = duration
  return {
    request,
    sourceMime: source.mimeType,
    sourceBytes: source.bytes,
    sourceSha256: sha256(source.bytes)
  }
}

function validateJobId (value: unknown, label: string): string {
  if (typeof value !== 'string' || !ID_PATTERN.test(value)) {
    throw new Error(`Invalid ${label}. Use 1-128 letters, digits, hyphens, or underscores.`)
  }
  return value
}

function validateBoundedString (value: unknown, label: string, maxLength: number): string {
  if (typeof value !== 'string') throw new Error(`Invalid ${label}.`)
  const trimmed = value.trim()
  if (!trimmed || trimmed.length > maxLength || /[\u0000-\u001f\u007f]/.test(trimmed)) {
    throw new Error(`Invalid ${label}.`)
  }
  return trimmed
}

function validateModel (value: unknown): string {
  if (typeof value !== 'string') throw new Error('Invalid video model.')
  const model = value.trim()
  if (!MODEL_PATTERN.test(model) || model.length > MAX_MODEL_LENGTH) {
    throw new Error('Invalid video model.')
  }
  return model
}

function validatePrompt (value: unknown): string {
  if (typeof value !== 'string') throw new Error('The video prompt must be text.')
  const prompt = value.trim()
  if (!prompt) throw new Error('The video prompt is required.')
  if (Array.from(prompt).length > MAX_PROMPT_CHARACTERS || Buffer.byteLength(prompt, 'utf8') > MAX_PROMPT_BYTES) {
    throw new Error(`The video prompt must be at most ${MAX_PROMPT_CHARACTERS} characters and ${MAX_PROMPT_BYTES} bytes.`)
  }
  if (/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/.test(prompt)) {
    throw new Error('The video prompt contains unsupported control characters.')
  }
  return prompt
}

function validateDuration (value: unknown): number | undefined {
  if (value === undefined) return undefined
  if (typeof value !== 'number' || !Number.isInteger(value) ||
      value < MIN_DURATION_SECONDS || value > MAX_DURATION_SECONDS) {
    throw new Error(`Video duration must be an integer from ${MIN_DURATION_SECONDS} to ${MAX_DURATION_SECONDS} seconds.`)
  }
  return value
}

function validateSourceDataUrl (value: unknown): { mimeType: string; bytes: Buffer } {
  if (typeof value !== 'string') throw new Error('The first-frame image must be a base64 data URL.')
  if (value.length > MAX_SOURCE_DATA_URL_CHARACTERS) {
    throw new Error('The first-frame image exceeds the 20 MiB decoded size limit.')
  }
  const match = /^data:(image\/(?:png|jpeg|webp));base64,([A-Za-z0-9+/]+={0,2})$/.exec(value)
  if (!match) {
    throw new Error('The first-frame image must be a base64 PNG, JPEG, or WebP data URL.')
  }
  const mimeType = match[1]
  const base64 = match[2]
  if (base64.length % 4 !== 0) throw new Error('The first-frame image has invalid base64 padding.')
  const bytes = Buffer.from(base64, 'base64')
  if (bytes.byteLength === 0 || bytes.byteLength > MAX_SOURCE_IMAGE_BYTES) {
    throw new Error('The first-frame image exceeds the 20 MiB decoded size limit.')
  }
  if (bytes.toString('base64') !== base64) throw new Error('The first-frame image has invalid base64 content.')
  if (!hasExpectedImageMagic(bytes, mimeType)) {
    throw new Error('The first-frame image bytes do not match the declared image type.')
  }
  return { mimeType, bytes }
}

function resolveArkProvider (
  providers: AIProvidersConfig,
  providerId: string,
  model: string
): ResolvedArkProvider {
  const provider = providers.providers.find(item => item.id === providerId)
  if (!provider) throw new Error('The selected video provider is not configured.')
  const baseUrl = normalizeArkBaseUrl(provider.baseUrl)
  if (!baseUrl) {
    throw new Error('The selected provider is not a configured Ark/Seedance provider.')
  }
  if (!provider.models.includes(model)) {
    throw new Error('The selected video model is not configured on this provider.')
  }
  if (!hasGenerationCapability(model, 'videoGeneration', provider.modelCapabilities?.[model])) {
    throw new Error('The selected model is not a Seedance model or enabled for video generation.')
  }
  if (typeof provider.apiKey !== 'string' || !provider.apiKey.trim() || /\s/.test(provider.apiKey)) {
    throw new Error('The selected Ark provider has no usable API key.')
  }
  return {
    providerId: provider.id,
    baseUrl,
    apiKey: provider.apiKey,
    model
  }
}

function normalizeArkBaseUrl (value: string): string | null {
  return isArkVideoBaseUrl(value) ? `${new URL(value).origin}/api/v3` : null
}

function sameAcceptedRequest (
  stored: StoredCreativeCanvasVideoJob,
  request: CreativeCanvasVideoRequest,
  sourceSha256: string
): boolean {
  return stored.projectId === request.projectId &&
    stored.nodeId === request.nodeId &&
    stored.providerId === request.providerId &&
    stored.model === request.model &&
    stored.prompt === request.prompt &&
    stored.duration === request.duration &&
    stored.sourceSha256 === sourceSha256
}

function parseStoredJob (value: unknown): StoredCreativeCanvasVideoJob | null {
  if (!isPlainRecord(value) || value.version !== 1) return null
  const id = value.id
  const projectId = value.projectId
  const nodeId = value.nodeId
  const providerId = value.providerId
  const model = value.model
  const prompt = value.prompt
  const status = value.status
  const phase = value.phase
  const sourceFile = value.sourceFile
  const sourceMime = value.sourceMime
  const sourceSha256 = value.sourceSha256
  const createdAt = value.createdAt
  const updatedAt = value.updatedAt
  const deadlineAt = value.deadlineAt
  if (
    typeof id !== 'string' || !ID_PATTERN.test(id) ||
    typeof projectId !== 'string' || !ID_PATTERN.test(projectId) ||
    typeof nodeId !== 'string' || !ID_PATTERN.test(nodeId) ||
    typeof providerId !== 'string' || !providerId ||
    typeof model !== 'string' || !MODEL_PATTERN.test(model) ||
    typeof prompt !== 'string' || !prompt ||
    !isJobStatus(status) ||
    !isJobPhase(phase) ||
    typeof sourceFile !== 'string' ||
    typeof sourceMime !== 'string' || !SOURCE_EXTENSION_BY_MIME[sourceMime] ||
    sourceFile !== `${id}.${SOURCE_EXTENSION_BY_MIME[sourceMime]}` ||
    typeof sourceSha256 !== 'string' || !SHA256_PATTERN.test(sourceSha256) ||
    typeof createdAt !== 'string' || !Number.isFinite(Date.parse(createdAt)) ||
    typeof updatedAt !== 'string' || !Number.isFinite(Date.parse(updatedAt)) ||
    typeof deadlineAt !== 'string' || !Number.isFinite(Date.parse(deadlineAt)) ||
    typeof value.pollAttempts !== 'number' || !Number.isInteger(value.pollAttempts) || value.pollAttempts < 0
  ) {
    return null
  }

  const duration = value.duration
  if (duration !== undefined &&
      (typeof duration !== 'number' || !Number.isInteger(duration) ||
       duration < MIN_DURATION_SECONDS || duration > MAX_DURATION_SECONDS)) {
    return null
  }
  const remoteId = value.remoteId
  if (remoteId !== undefined && (typeof remoteId !== 'string' || !REMOTE_ID_PATTERN.test(remoteId))) return null
  const outputFile = value.outputFile
  if (outputFile !== undefined && (typeof outputFile !== 'string' || !isSafeAssetFile(outputFile, id))) return null
  const outputMime = value.outputMime
  if (outputMime !== undefined && (typeof outputMime !== 'string' || !VIDEO_EXTENSION_BY_MIME[outputMime])) return null
  const nextPollAt = value.nextPollAt
  if (nextPollAt !== undefined && (typeof nextPollAt !== 'string' || !Number.isFinite(Date.parse(nextPollAt)))) return null
  const submissionStartedAt = value.submissionStartedAt
  if (submissionStartedAt !== undefined &&
      (typeof submissionStartedAt !== 'string' || !Number.isFinite(Date.parse(submissionStartedAt)))) return null
  const error = value.error
  if (error !== undefined && typeof error !== 'string') return null

  const job: StoredCreativeCanvasVideoJob = {
    version: 1,
    id,
    projectId,
    nodeId,
    providerId,
    model,
    prompt,
    status,
    phase,
    sourceFile,
    sourceMime,
    sourceSha256,
    createdAt,
    updatedAt,
    deadlineAt,
    pollAttempts: value.pollAttempts
  }
  if (typeof duration === 'number') job.duration = duration
  if (typeof remoteId === 'string') job.remoteId = remoteId
  if (typeof outputFile === 'string') job.outputFile = outputFile
  if (typeof outputMime === 'string') job.outputMime = outputMime
  if (typeof nextPollAt === 'string') job.nextPollAt = nextPollAt
  if (typeof submissionStartedAt === 'string') job.submissionStartedAt = submissionStartedAt
  if (typeof error === 'string') job.error = error
  if (job.status === 'success' && job.outputFile) {
    job.src = buildCreativeCanvasVideoAssetUrl(job.id)
  }
  return job
}

function toPublicJob (job: StoredCreativeCanvasVideoJob): CreativeCanvasVideoJob {
  const result: CreativeCanvasVideoJob = {
    id: job.id,
    projectId: job.projectId,
    nodeId: job.nodeId,
    status: job.status
  }
  if (job.remoteId) result.remoteId = job.remoteId
  if (job.status === 'success') result.src = job.src ?? buildCreativeCanvasVideoAssetUrl(job.id)
  if (job.error) result.error = job.error
  return result
}

function isJobStatus (value: unknown): value is CreativeCanvasVideoStatus {
  return value === 'queued' || value === 'running' || value === 'success' || value === 'error'
}

function isJobPhase (value: unknown): value is JobPhase {
  return value === 'accepted' || value === 'submitting' || value === 'polling' ||
    value === 'downloading' || value === 'done' || value === 'failed'
}

function isSafeAssetFile (fileName: string, assetId: string): boolean {
  const extension = fileName.startsWith(`${assetId}.`) ? fileName.slice(assetId.length + 1) : ''
  return Boolean(extension && VIDEO_MIME_BY_EXTENSION[extension])
}

function hasExpectedImageMagic (bytes: Buffer, mimeType: string): boolean {
  if (mimeType === 'image/png') {
    return bytes.length >= 8 && bytes.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))
  }
  if (mimeType === 'image/jpeg') {
    return bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff
  }
  if (mimeType === 'image/webp') {
    return bytes.length >= 12 &&
      bytes.toString('ascii', 0, 4) === 'RIFF' &&
      bytes.toString('ascii', 8, 12) === 'WEBP'
  }
  return false
}

function hasExpectedVideoMagic (prefix: Buffer, mimeType: string): boolean {
  if (mimeType === 'video/webm') {
    return prefix.length >= 4 &&
      prefix[0] === 0x1a && prefix[1] === 0x45 && prefix[2] === 0xdf && prefix[3] === 0xa3
  }
  return prefix.length >= 8 && prefix.toString('ascii', 4, 8) === 'ftyp'
}

function normalizeVideoMime (value: string | null): string | null {
  const mimeType = (value || '').split(';', 1)[0].trim().toLowerCase()
  return VIDEO_EXTENSION_BY_MIME[mimeType] ? mimeType : null
}

function isSafeRemoteVideoUrl (value: string): boolean {
  let url: URL
  try {
    url = new URL(value)
  } catch {
    return false
  }
  if (url.protocol !== 'https:' || url.username || url.password) return false
  const hostname = url.hostname.toLowerCase().replace(/^\[|\]$/g, '')
  if (hostname === 'localhost' || hostname.endsWith('.local')) return false
  const ipv4 = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(hostname)
  if (ipv4) {
    const octets = ipv4.slice(1).map(Number)
    if (octets.some(octet => octet > 255)) return false
    const [a, b] = octets
    if (
      a === 0 || a === 10 || a === 127 ||
      (a === 100 && b >= 64 && b <= 127) ||
      (a === 169 && b === 254) ||
      (a === 172 && b >= 16 && b <= 31) ||
      (a === 192 && b === 168) ||
      (a === 198 && (b === 18 || b === 19)) ||
      a >= 224
    ) {
      return false
    }
  }
  if (hostname === '::1' || hostname.startsWith('fe80:') || hostname.startsWith('fc') || hostname.startsWith('fd')) {
    return false
  }
  return true
}

async function readResponseJson (response: Response, apiKey: string): Promise<unknown> {
  const contentLength = Number(response.headers.get('content-length'))
  if (Number.isFinite(contentLength) && contentLength > MAX_API_RESPONSE_BYTES) {
    throw new RemoteRequestError('remote response exceeded the safety limit', response.status, false)
  }
  let text: string
  try {
    text = await response.text()
  } catch {
    throw new RemoteRequestError(
      'the remote response body could not be read',
      response.status,
      true
    )
  }
  if (Buffer.byteLength(text, 'utf8') > MAX_API_RESPONSE_BYTES) {
    throw new RemoteRequestError('remote response exceeded the safety limit', response.status, false)
  }
  if (!text.trim()) return {}
  try {
    return JSON.parse(text)
  } catch {
    throw new RemoteRequestError(
      redactSecret(`remote response was not valid JSON (HTTP ${response.status})`, apiKey),
      response.status,
      isTransientHttpStatus(response.status)
    )
  }
}

function apiErrorMessage (body: unknown, status: number, apiKey: string): string {
  let message = ''
  if (isPlainRecord(body)) {
    const error = body.error
    if (typeof error === 'string') {
      message = error
    } else if (isPlainRecord(error) && typeof error.message === 'string') {
      message = error.message
    } else if (typeof body.message === 'string') {
      message = body.message
    } else if (typeof body.msg === 'string') {
      message = body.msg
    }
  }
  if (!message) message = `HTTP ${status}`
  return redactSecret(message, apiKey).slice(0, 300)
}

function isTransientHttpStatus (status: number): boolean {
  return status === 408 || status === 409 || status === 425 || status === 429 || status >= 500
}

function safeErrorMessage (error: unknown, apiKey?: string): string {
  const raw = error instanceof Error ? error.message : String(error)
  return redactSecret(raw || 'unknown remote error', apiKey).slice(0, 300)
}

function redactSecret (message: string, apiKey?: string): string {
  let result = message
  if (apiKey) result = result.split(apiKey).join('[redacted]')
  return result
    .replace(/(Bearer\s+)[^\s]+/gi, '$1[redacted]')
    .replace(/(api[_-]?key["'\s:=]+)[^\s,"'}]+/gi, '$1[redacted]')
}

function recordValue (value: unknown, key: string): unknown {
  return isPlainRecord(value) ? value[key] : undefined
}

function isPlainRecord (value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value)
}

function sha256 (bytes: Buffer): string {
  return createHash('sha256').update(bytes).digest('hex')
}

function positiveInteger (value: number | undefined, fallback: number): number {
  return typeof value === 'number' && Number.isInteger(value) && value > 0 ? value : fallback
}

function nextScheduledAt (job: StoredCreativeCanvasVideoJob, fallback: number): number {
  const next = job.nextPollAt ? Date.parse(job.nextPollAt) : fallback
  return Math.min(Number.isFinite(next) ? next : fallback, Date.parse(job.deadlineAt))
}

async function fileExists (filePath: string): Promise<boolean> {
  try {
    const stat = await fs.stat(filePath)
    return stat.isFile()
  } catch {
    return false
  }
}

async function serveCreativeCanvasVideoAsset (
  request: Request,
  assetsDirectory: string
): Promise<Response> {
  if (request.method !== 'GET' && request.method !== 'HEAD') {
    return new Response(null, { status: 405, headers: { Allow: 'GET, HEAD' } })
  }

  let url: URL
  try {
    url = new URL(request.url)
  } catch {
    return new Response(null, { status: 400 })
  }
  if (url.protocol !== `${CREATIVE_CANVAS_VIDEO_SCHEME}:` || url.hostname !== 'asset' || url.search || url.hash) {
    return new Response(null, { status: 404 })
  }
  const rawId = url.pathname.replace(/^\/+/, '')
  let assetId: string
  try {
    assetId = decodeURIComponent(rawId)
  } catch {
    return new Response(null, { status: 400 })
  }
  if (!ID_PATTERN.test(assetId) || rawId.includes('/')) return new Response(null, { status: 400 })

  let entries: string[]
  try {
    entries = await fs.readdir(assetsDirectory)
  } catch {
    return new Response(null, { status: 404 })
  }
  const matches = entries.filter(entry => isSafeAssetFile(entry, assetId)).slice(0, 2)
  if (matches.length !== 1) return new Response(null, { status: 404 })
  const fileName = matches[0]
  const extension = fileName.slice(assetId.length + 1)
  const mimeType = VIDEO_MIME_BY_EXTENSION[extension]
  const filePath = path.join(assetsDirectory, fileName)
  let stat
  try {
    stat = await fs.stat(filePath)
  } catch {
    return new Response(null, { status: 404 })
  }
  if (!stat.isFile() || stat.size <= 0) return new Response(null, { status: 404 })

  const commonHeaders = new Headers({
    'Accept-Ranges': 'bytes',
    'Cache-Control': 'private, max-age=31536000, immutable',
    'Content-Type': mimeType,
    'Content-Disposition': 'inline',
    'Access-Control-Allow-Origin': '*'
  })
  const rangeHeader = request.headers.get('range')
  if (!rangeHeader) {
    commonHeaders.set('Content-Length', String(stat.size))
    const body = request.method === 'HEAD'
      ? null
      : Readable.toWeb(createReadStream(filePath)) as unknown as ConstructorParameters<typeof Response>[0]
    return new Response(body, { status: 200, headers: commonHeaders })
  }

  const range = parseByteRange(rangeHeader, stat.size)
  if (!range) {
    commonHeaders.set('Content-Range', `bytes */${stat.size}`)
    commonHeaders.set('Content-Length', '0')
    return new Response(null, { status: 416, headers: commonHeaders })
  }
  const length = range.end - range.start + 1
  commonHeaders.set('Content-Range', `bytes ${range.start}-${range.end}/${stat.size}`)
  commonHeaders.set('Content-Length', String(length))
  const body = request.method === 'HEAD'
    ? null
    : Readable.toWeb(createReadStream(filePath, { start: range.start, end: range.end })) as unknown as ConstructorParameters<typeof Response>[0]
  return new Response(body, { status: 206, headers: commonHeaders })
}

function parseByteRange (
  header: string,
  size: number
): { start: number; end: number } | null {
  const match = /^bytes=(\d*)-(\d*)$/.exec(header.trim())
  if (!match) return null
  const rawStart = match[1]
  const rawEnd = match[2]
  if (!rawStart && !rawEnd) return null
  if (!rawStart) {
    const suffixLength = Number(rawEnd)
    if (!Number.isSafeInteger(suffixLength) || suffixLength <= 0) return null
    const start = Math.max(0, size - suffixLength)
    return { start, end: size - 1 }
  }
  const start = Number(rawStart)
  if (!Number.isSafeInteger(start) || start < 0 || start >= size) return null
  const end = rawEnd ? Number(rawEnd) : size - 1
  if (!Number.isSafeInteger(end) || end < start) return null
  return { start, end: Math.min(end, size - 1) }
}
