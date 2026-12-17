import { createHash, randomUUID } from 'node:crypto'
import { constants, createReadStream } from 'node:fs'
import fs from 'node:fs/promises'
import path from 'node:path'
import { Readable } from 'node:stream'
import type { AIProvidersConfig } from '../../src/main/settings/settings-store.js'
import {
  buildCreativeCanvasVideoAssetUrl,
  CREATIVE_CANVAS_VIDEO_CHANNELS,
  CREATIVE_CANVAS_VIDEO_SCHEME,
  MAX_VIDEO_REFERENCE_IMAGES,
  MAX_VIDEO_REFERENCE_VIDEOS,
  OPENAI_VIDEO_DURATIONS,
  VIDEO_MAX_DURATION,
  VIDEO_MIN_DURATION,
  VIDEO_RATIOS,
  VIDEO_REFERENCE_TASK_TYPES,
  VIDEO_RESOLUTIONS,
  seedanceVariant,
  supportsOmniReferenceTaskType,
  videoModelIssue,
  type CanvasVideoSettings,
  type CreativeCanvasVideoJob,
  type CreativeCanvasVideoRequest,
  type CreativeCanvasVideoStatus
} from '../../src/shared/creative-canvas-video.js'
import { enabledGenerationProviders, generationApiBaseUrl, hasGenerationCapability, isArkVideoBaseUrl, resolveVideoGenerationAdapter, supportsVideoReferenceInput, videoModelAdapter } from '../../src/shared/generation-models.js'
import type { VideoGenerationAdapter, VideoModelAdapter } from '../../src/shared/generation-models.js'
import { mainState } from './state.js'
import { ambiguousVideoRepair } from './ai/repair-advisor.js'
import { clearModelFailure, recordModelFailure } from './ai/model-calibration.js'
import { ConfirmedRepairs, repairFingerprint, unacceptedParameters } from './creative-canvas-repairs.js'

export { CREATIVE_CANVAS_VIDEO_SCHEME }

const STORAGE_DIRECTORY_NAME = 'creative-canvas-video'
const JOBS_DIRECTORY_NAME = 'jobs'
const SOURCES_DIRECTORY_NAME = 'sources'
const ASSETS_DIRECTORY_NAME = 'assets'

const MAX_PROVIDER_ID_LENGTH = 200
const MAX_MODEL_LENGTH = 200
const MAX_PROMPT_CHARACTERS = 2_000
const MAX_PROMPT_BYTES = 12_000
const MAX_SOURCE_IMAGE_BYTES = 20 * 1024 * 1024
const MAX_TOTAL_SOURCE_BYTES = 45 * 1024 * 1024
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
  'title',
  'folder',
  'prompt',
  'sourceDataUrl',
  'lastFrameDataUrl',
  'referenceImageDataUrls',
  'referenceVideoJobIds',
  'duration',
  'referenceTaskType',
  'ratio',
  'resolution',
  'seed',
  'generateAudio'
])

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

type VideoJobRequest = Omit<CreativeCanvasVideoRequest, 'sourceDataUrl' | 'lastFrameDataUrl' | 'referenceImageDataUrls'>
type VideoSourceRole = 'first_frame' | 'last_frame' | 'reference_image'
interface StoredReferenceVideoSource { jobId: string; url: string }

interface VideoSource {
  role: VideoSourceRole
  mimeType: string
  sha256: string
}

interface BufferedVideoSource extends VideoSource {
  bytes: Buffer
}

interface StoredVideoSource extends VideoSource {
  fileName: string
}

interface StoredCreativeCanvasVideoJob extends VideoJobRequest {
  version: 1 | 2 | 3
  adapter: VideoGenerationAdapter
  providerBaseUrl?: string
  status: CreativeCanvasVideoStatus
  phase: JobPhase
  remoteId?: string
  src?: string
  error?: string
  remoteVideoUrl?: string
  referenceVideoSources: StoredReferenceVideoSource[]
  sources: StoredVideoSource[]
  outputFile?: string
  outputMime?: string
  createdAt: string
  updatedAt: string
  deadlineAt: string
  submissionStartedAt?: string
  nextPollAt?: string
  pollAttempts: number
  autoRepair?: CreativeCanvasVideoJob['autoRepair']
  // Digest of the exact transition and submitting account. Never expose it
  // to the renderer or attribute a result to a different polling account.
  repairDigest?: string
}

interface ResolvedVideoProvider {
  providerId: string
  baseUrl: string
  apiKey: string
  model: string
  adapter: VideoGenerationAdapter
  modelAdapter: VideoModelAdapter
  supportsVideoReferenceInput: boolean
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
  readonly rejected: boolean

  constructor (message: string, status: number, transient: boolean, rejected = false) {
    super(message)
    this.name = 'RemoteRequestError'
    this.status = status
    this.transient = transient
    this.rejected = rejected
  }
}

// Never accept a replacement value from IPC or from provider text. Only an
// unambiguous parameter rejection can suggest a single, bounded change.
function videoRepair (job: StoredCreativeCanvasVideoJob): {
  field: NonNullable<CreativeCanvasVideoJob['repair']>
  patch: Partial<CanvasVideoSettings>
} | undefined {
  if (job.status !== 'error' || !job.providerBaseUrl || !job.error) return
  const message = job.error.match(/^.+? video (?:submission failed|polling failed: .+? task fail(?:ed|ure)): (.+)$/i)?.[1]
  if (!message || /HTTP (?!400\b|422\b)\d{3}|auth|permission|quota|api[-_ ]?key|billing|policy|moderation|rate limit|reference (?:image|video)|input image|first frame|鉴权|权限|余额|审核|限流|参考图|参考视频|首帧/i.test(message)) return
  if (!/invalid|unsupported|not (?:supported|allowed|valid)|does not support|out of range|only support|must be|unexpected|unknown (?:parameter|field)|不支持|仅支持|无效|非法|超出|必须|不允许|错误/i.test(message)) return
  const fields = {
    duration: /\b(?:duration|seconds)\b|时长/i,
    resolution: /\bresolution\b|分辨率/i,
    ratio: /\b(?:aspect[-_ ]?)?ratio\b|宽高比|画幅|比例/i,
    seed: /\bseed\b|随机种子/i,
    generateAudio: /\bgenerate[-_ ]?audio\b|生成音频|生成声音/i,
  }
  const rejected = Object.entries(fields).filter(([, pattern]) => pattern.test(message))
  if (rejected.length !== 1) return
  const adapter = videoModelAdapter(job.adapter, job.providerBaseUrl, job.model)
  switch (rejected[0][0]) {
    case 'duration': {
      const duration = defaultVideoDuration(job)
      if (job.duration !== undefined && job.duration > 0 && job.duration !== duration) {
        return { field: 'duration', patch: { duration } }
      }
      break
    }
    case 'resolution':
      if (job.resolution && job.resolution !== '720p' && adapter !== 'openai-compatible') {
        return { field: 'resolution', patch: { resolution: '720p' } }
      }
      break
    case 'ratio':
      if (!job.ratio || job.ratio === 'adaptive' || job.referenceTaskType === 'edit' || job.referenceTaskType === 'extend') break
      if (adapter === 'ark') return { field: 'ratio', patch: { ratio: undefined } }
      if (job.ratio !== '16:9') return { field: 'ratio', patch: { ratio: '16:9' } }
      break
    case 'seed':
      if (job.seed !== undefined) return { field: 'seed', patch: { seed: undefined } }
      break
    case 'generateAudio':
      if (job.generateAudio !== undefined) return { field: 'generateAudio', patch: { generateAudio: undefined } }
  }
}

function defaultVideoDuration (job: StoredCreativeCanvasVideoJob) {
  return job.adapter === 'openai-compatible' ? OPENAI_VIDEO_DURATIONS[0] : 5
}

// Never increase length or pixel count, change composition or enable paid audio.
// Keep the original request intact so repeated submits with the same ID remain
// idempotent, including after the renderer or main process restarts.
function safeVideoCorrection (job: StoredCreativeCanvasVideoJob, field: unknown, apiKey?: string): {
  field: NonNullable<CreativeCanvasVideoJob['autoRepair']>
  patch: Partial<CanvasVideoSettings>
  key?: string
} | undefined {
  if (!job.providerBaseUrl) return
  let patch: Partial<CanvasVideoSettings>
  if (field === 'duration' && job.duration && job.duration > defaultVideoDuration(job)) {
    patch = { duration: defaultVideoDuration(job) }
  } else if (field === 'resolution' && job.resolution === '1080p') {
    patch = { resolution: '720p' }
  } else if (field === 'seed' && job.seed !== undefined) {
    patch = { seed: undefined }
  } else return
  const scope = [job.providerId, job.providerBaseUrl, job.adapter, job.model, videoInputMode(job, job.sources),
    job.sources.some(source => source.role === 'last_frame'), job.referenceTaskType, apiKey]
  return { field, patch, key: apiKey ? repairFingerprint(scope, field, job[field], patch[field]) : undefined }
}

function effectiveVideoJob (job: StoredCreativeCanvasVideoJob) {
  const correction = job.autoRepair && safeVideoCorrection(job, job.autoRepair)
  return correction ? { ...job, ...correction.patch } : job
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
  private readonly retrying = new Set<string>()
  private readonly repairs: ConfirmedRepairs

  constructor (options: CreativeCanvasVideoServiceOptions) {
    this.rootDirectory = path.join(options.userDataPath, STORAGE_DIRECTORY_NAME)
    this.repairs = new ConfirmedRepairs(this.rootDirectory)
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
    const { request, sources, provider } = validateCreativeCanvasVideoRequest(rawRequest, this.configuredProviders())
    const referenceVideoSources = await this.resolveVideoReferences(request, provider)
    const useLegacyFormat = provider.adapter === 'ark' && sources.length === 1 && sources[0].role === 'first_frame' &&
      request.ratio === undefined && request.resolution === undefined &&
      request.seed === undefined && request.generateAudio === undefined &&
      /^1-[05](?:-|$)/.test(seedanceVariant(request.model))
    return await this.acceptJob(request, sources, provider, referenceVideoSources.length ? 3 : useLegacyFormat ? 1 : 2, referenceVideoSources)
  }

  private configuredProviders (): AIProvidersConfig {
    try { return this.getProviders() } catch { throw new Error('Provider settings are not initialized.') }
  }

  private async resolveVideoReferences (request: VideoJobRequest, provider: ResolvedVideoProvider): Promise<StoredReferenceVideoSource[]> {
    const ids = request.referenceVideoJobIds ?? []
    if (!ids.length) return []
    const references: StoredReferenceVideoSource[] = []
    for (const id of ids) {
      if (id === request.id) throw new Error('A video job cannot reference itself.')
      const source = await this.readJob(id)
      if (!source || source.adapter !== 'ark' || source.status !== 'success' || !source.remoteVideoUrl) {
        throw new Error(`Reference video ${id} is not a completed, remotely available Ark video.`)
      }
      if (source.providerId !== provider.providerId || (source.providerBaseUrl && source.providerBaseUrl !== provider.baseUrl)) {
        throw new Error('Reference videos must be generated by the selected provider.')
      }
      references.push({ jobId: id, url: source.remoteVideoUrl })
    }
    return references
  }

  private async acceptJob (
    request: VideoJobRequest,
    sources: BufferedVideoSource[],
    provider: ResolvedVideoProvider,
    version: StoredCreativeCanvasVideoJob['version'],
    referenceVideoSources: StoredReferenceVideoSource[] = [],
    allowExisting = true
  ): Promise<CreativeCanvasVideoJob> {
    await this.ensureStorage()

    const job = await this.withJobLock(request.id, async () => {
      const existing = await this.readJob(request.id)
      if (existing) {
        if (!allowExisting) throw new Error('Retry generated a video job id that is already in use.')
        if (acceptedRequestSignature(existing, existing.sources) !== acceptedRequestSignature(request, sources)) {
          throw new Error('This video job id is already in use for a different request.')
        }
        return existing
      }

      const now = this.now()
      const stored: StoredCreativeCanvasVideoJob = {
        ...request,
        version,
        adapter: provider.adapter,
        providerBaseUrl: provider.baseUrl,
        status: 'queued',
        phase: 'accepted',
        sources: [],
        referenceVideoSources: [...referenceVideoSources],
        createdAt: new Date(now).toISOString(),
        updatedAt: new Date(now).toISOString(),
        deadlineAt: new Date(now + this.overallTimeoutMs).toISOString(),
        pollAttempts: 0
      }
      try {
        for (const [index, { role, mimeType, sha256, bytes }] of sources.entries()) {
          const fileName = sourceFileName(request.id, role, mimeType, index)
          await this.atomicWriteBuffer(path.join(this.sourcesDirectory, fileName), bytes)
          stored.sources.push({ role, fileName, mimeType, sha256 })
        }
        await this.writeJob(stored)
      } catch (error) {
        await Promise.all(stored.sources.map(source =>
          fs.rm(path.join(this.sourcesDirectory, source.fileName), { force: true }).catch(() => undefined)
        ))
        throw error
      }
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

  async retry (rawJobId: unknown, repair?: unknown): Promise<CreativeCanvasVideoJob> {
    const jobId = validateJobId(rawJobId, 'video job id')
    if (this.retrying.has(jobId)) throw new Error('A retry of this video job is already in progress.')
    this.retrying.add(jobId)
    try {
      return await this.retryJob(jobId, repair)
    } finally {
      this.retrying.delete(jobId)
    }
  }

  private async retryJob (jobId: string, repair: unknown) {
    await this.ensureStorage()
    const stored = await this.readJob(jobId)
    if (!stored) throw new Error('The video job to retry was not found.')
    const previous = effectiveVideoJob(stored)
    if (previous.status === 'queued' || previous.status === 'running') {
      throw new Error('The video job is still active; wait for it to finish before retrying.')
    }

    const suggestion = repair === undefined ? undefined : videoRepair(previous)
    if (repair !== undefined && repair !== suggestion?.field) throw new Error('This repair does not match the failed video job.')
    const newId = validateJobId(this.randomId(), 'new video job id')
    if (newId === previous.id) throw new Error('Retry generated an invalid video job id.')
    const request = validateVideoJobRequest({ ...previous, ...suggestion?.patch, id: newId })
    const provider = resolveVideoProvider(this.configuredProviders(), request.providerId, request.model)
    if (suggestion && (previous.adapter !== provider.adapter || previous.providerBaseUrl !== provider.baseUrl)) {
      throw new Error('The video provider URL or protocol changed. Review the new settings before submitting.')
    }
    validateModelOptions(request, previous.sources, provider)
    const sources = await this.readSourcesForJob(previous)
    const references = await this.resolveVideoReferences(request, provider)
    const version = provider.adapter === 'ark' ? previous.version : 2
    return await this.acceptJob(request, sources, provider, version, references, false)
  }

  private resolveJobProvider (job: StoredCreativeCanvasVideoJob): ResolvedVideoProvider {
    // Disabling new submissions should not orphan jobs already accepted.
    const provider = resolveVideoProvider(this.configuredProviders(), job.providerId, job.model, 'existing')
    if (job.adapter !== provider.adapter || (job.providerBaseUrl && job.providerBaseUrl !== provider.baseUrl)) {
      throw new Error('The video provider URL or protocol changed. Use Retry to submit a new job with the current settings.')
    }
    return provider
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

        try {
          await this.inspectSourcesForJob(current)
        } catch (error) {
          await this.failJob(current, `${safeErrorMessage(error)} The job was not resumed.`)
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
    let provider: ResolvedVideoProvider
    let sources: BufferedVideoSource[]
    try {
      provider = this.resolveJobProvider(job)
      for (const field of ['duration', 'resolution', 'seed'] as const) {
        const correction = safeVideoCorrection(job, field, provider.apiKey)
        if (!correction?.key || !await this.repairs.has(correction.key)) continue
        job.autoRepair = field
        job.repairDigest = correction.key
        break
      }
      validateModelOptions(effectiveVideoJob(job), job.sources, provider)
      sources = await this.readSourcesForJob(job)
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
      remoteId = await this.submitWithCorrection(provider, job, sources)
    } catch (error) {
      const reason = safeErrorMessage(error, provider.apiKey)
      if (error instanceof RemoteRequestError && error.status >= 400) {
        await this.failJob(job, `${videoAdapterLabel(provider.modelAdapter)} video submission failed: ${reason}`)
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
    job.nextPollAt = new Date(now + this.pollDelay(provider, 0)).toISOString()
    job.updatedAt = new Date(now).toISOString()
    await this.writeJob(job)
  }

  private async submitWithCorrection (
    provider: ResolvedVideoProvider, job: StoredCreativeCanvasVideoJob, sources: BufferedVideoSource[]
  ): Promise<string> {
    try {
      return await this.submitRemoteTask(provider, effectiveVideoJob(job), sources)
    } catch (error) {
      if (!(error instanceof RemoteRequestError) || !error.rejected || job.remoteId || this.now() >= Date.parse(job.deadlineAt)) throw error
      const reason = safeErrorMessage(error, provider.apiKey)
      const suggestion = videoRepair({ ...effectiveVideoJob(job), status: 'error', error: `Provider video submission failed: ${reason}` })
      if (job.autoRepair) {
        if (job.repairDigest) await this.repairs.set(job.repairDigest, false)
        throw error
      }
      const field = suggestion?.field ?? await ambiguousVideoRepair(reason,
        (['duration', 'resolution', 'seed'] as const).filter(key => safeVideoCorrection(job, key)))
      const correction = safeVideoCorrection(job, field, provider.apiKey)
      if (!correction || this.now() >= Date.parse(job.deadlineAt)) throw error
      const current = resolveVideoProvider(this.configuredProviders(), job.providerId, job.model)
      if (provider.baseUrl !== current.baseUrl || provider.apiKey !== current.apiKey || provider.adapter !== current.adapter) throw error
      validateModelOptions({ ...job, ...correction.patch }, job.sources, current)
      job.autoRepair = correction.field
      job.repairDigest = correction.key
      // Persist the submitting state before the one permitted correction.
      // Recovery treats a crash here like any other ambiguous submission.
      await this.writeJob(job)
      return await this.submitRemoteTask(current, effectiveVideoJob(job), sources)
    }
  }

  private async pollRemoteJob (job: StoredCreativeCanvasVideoJob): Promise<void> {
    let provider: ResolvedVideoProvider
    try {
      provider = this.resolveJobProvider(job)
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
        job.nextPollAt = new Date(this.now() + this.pollDelay(provider, job.pollAttempts)).toISOString()
        job.updatedAt = new Date(this.now()).toISOString()
        await this.writeJob(job)
        this.logger.warn(`[creative-canvas-video] Poll deferred for job ${job.id}: ${reason}`)
        return
      }
      await this.failJob(job, `${videoAdapterLabel(provider.modelAdapter)} video polling failed: ${reason}`)
      return
    }

    if (pollResult.status === 'queued' || pollResult.status === 'running') {
      const now = this.now()
      job.status = pollResult.status
      job.pollAttempts += 1
      job.nextPollAt = new Date(now + this.pollDelay(provider, job.pollAttempts)).toISOString()
      job.updatedAt = new Date(now).toISOString()
      await this.writeJob(job)
      return
    }

    if (!pollResult.videoUrl) {
      await this.failJob(job, `${videoAdapterLabel(provider.modelAdapter)} reported success without a playable video URL.`)
      return
    }

    job.phase = 'downloading'
    job.status = 'running'
    job.updatedAt = new Date(this.now()).toISOString()
    await this.writeJob(job)

    try {
      const downloaded = await this.downloadVideo(job.id, pollResult.videoUrl, provider)
      const completedAt = new Date(this.now()).toISOString()
      job.outputFile = downloaded.fileName
      job.outputMime = downloaded.mimeType
      if (provider.adapter === 'ark') job.remoteVideoUrl = pollResult.videoUrl
      job.phase = 'done'
      job.status = 'success'
      clearModelFailure(job)
      job.src = buildCreativeCanvasVideoAssetUrl(job.id)
      delete job.error
      delete job.nextPollAt
      job.updatedAt = completedAt
      await this.writeJob(job)
      const correction = safeVideoCorrection(job, job.autoRepair, provider.apiKey)
      if (correction?.key && correction.key === job.repairDigest) await this.repairs.set(correction.key, true)
    } catch (error) {
      const reason = safeErrorMessage(error, provider.apiKey)
      if (error instanceof RemoteRequestError && error.transient && this.now() < Date.parse(job.deadlineAt)) {
        job.phase = 'polling'
        job.status = 'running'
        job.pollAttempts += 1
        job.nextPollAt = new Date(this.now() + this.pollDelay(provider, job.pollAttempts)).toISOString()
        job.updatedAt = new Date(this.now()).toISOString()
        await this.writeJob(job)
        this.logger.warn(`[creative-canvas-video] Download deferred for job ${job.id}: ${reason}`)
        return
      }
      await this.failJob(job, `Video download failed: ${reason}`)
    }
  }

  private async submitRemoteTask (
    provider: ResolvedVideoProvider,
    job: StoredCreativeCanvasVideoJob,
    sources: BufferedVideoSource[]
  ): Promise<string> {
    if (provider.adapter !== 'ark') return await this.submitCompatibleRemoteTask(provider, job, sources)

    const text = job.version === 1 && job.duration !== undefined ? `${job.prompt} --duration ${job.duration}` : job.prompt
    const content = [
      { type: 'text', text },
      ...sources.map(videoImageContent),
      ...(job.referenceVideoSources ?? []).map(source => ({
        type: 'video_url', video_url: { url: source.url }, role: 'reference_video'
      }))
    ]
    const { body, status } = await this.requestVideoJson(provider, '/contents/generations/tasks', JSON.stringify({
      model: provider.model,
      content,
      duration: job.version >= 2 ? job.duration : undefined,
      omni_reference_task_type: job.referenceVideoSources.length && supportsOmniReferenceTaskType(job.model)
        ? job.referenceTaskType ?? 'auto' : undefined,
      ratio: job.ratio,
      resolution: job.resolution,
      seed: job.seed,
      generate_audio: job.generateAudio
    }))
    const rawId = recordValue(body, 'id')
    if (typeof rawId !== 'string' || !REMOTE_ID_PATTERN.test(rawId)) {
      throw new RemoteRequestError('Ark accepted the request but returned no valid task id.', status, false)
    }
    return rawId
  }

  private async submitCompatibleRemoteTask (
    provider: ResolvedVideoProvider,
    job: StoredCreativeCanvasVideoJob,
    sources: BufferedVideoSource[]
  ): Promise<string> {
    const newApi = provider.adapter === 'new-api'
    const payload = newApi ? newApiVideoBody(job, sources[0])
      : provider.modelAdapter === 'maaswan-happywan' ? happyWanVideoBody(job, sources)
        : openAiVideoBody(job, sources[0])
    const { body, status } = await this.requestVideoJson(provider, newApi ? '/video/generations' : '/videos', payload)
    const task = newApi ? newApiVideoTask(body, status, provider.apiKey) : body
    const rawId = (newApi ? recordValue(task, 'task_id') : undefined) ?? recordValue(task, 'id')
    if (typeof rawId !== 'string' || !REMOTE_ID_PATTERN.test(rawId)) {
      throw new RemoteRequestError(`${videoAdapterLabel(provider.modelAdapter)} accepted the request but returned no valid task id.`, status, false)
    }
    return rawId
  }

  private async queryRemoteTask (
    provider: ResolvedVideoProvider,
    remoteId: string
  ): Promise<RemotePollResult> {
    if (provider.adapter !== 'ark') return await this.queryCompatibleRemoteTask(provider, remoteId)

    const { body, status: httpStatus } = await this.requestVideoJson(provider, `/contents/generations/tasks/${remoteId}`)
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
        throw new RemoteRequestError('Seedance completed without a valid HTTPS video URL.', httpStatus, false)
      }
      return { status: 'succeeded', videoUrl }
    }
    if (status === 'failed' || status === 'cancelled' || status === 'canceled' || status === 'expired') {
      const detail = apiErrorMessage(body, httpStatus, provider.apiKey)
      throw new RemoteRequestError(`Seedance task ${status}: ${detail}`, httpStatus, false)
    }
    throw new RemoteRequestError(
      `Seedance returned an unsupported task status${status ? `: ${status.slice(0, 80)}` : '.'}`,
      httpStatus,
      false
    )
  }

  private async queryCompatibleRemoteTask (
    provider: ResolvedVideoProvider,
    remoteId: string
  ): Promise<RemotePollResult> {
    const newApi = provider.adapter === 'new-api'
    const taskPath = `${newApi ? '/video/generations' : '/videos'}/${remoteId}`
    const { body, status: httpStatus } = await this.requestVideoJson(provider, taskPath)
    const task = newApi ? newApiVideoTask(body, httpStatus, provider.apiKey) : body
    const rawStatus = recordValue(task, 'status')
    const status = typeof rawStatus === 'string' ? rawStatus.trim().toLowerCase() : ''
    if (['queued', 'submitted', 'not_start', 'pending'].includes(status)) return { status: 'queued' }
    if (['in_progress', 'processing', 'running'].includes(status)) return { status: 'running' }
    if (['succeeded', 'completed', 'success'].includes(status)) {
      if (provider.modelAdapter === 'maaswan-happywan') {
        const videoUrl = recordValue(recordValue(task, 'output'), 'video_url')
        if (typeof videoUrl !== 'string' || !isSafeRemoteVideoUrl(videoUrl)) {
          throw new RemoteRequestError('MaaSWan returned no valid HTTPS output.video_url.', httpStatus, false)
        }
        return { status: 'succeeded', videoUrl }
      }
      const videoUrl = newApi
        ? newApiVideoUrl(task, provider.baseUrl) ?? await this.queryNewApiVideoArtifact(provider, remoteId)
        : openAiCompatibleVideoUrl(task, provider.baseUrl) ?? `${provider.baseUrl}${taskPath}/content`
      return { status: 'succeeded', videoUrl }
    }
    if (['failed', 'failure', 'cancelled', 'canceled', 'expired'].includes(status)) {
      const detail = apiErrorMessage(task, httpStatus, provider.apiKey)
      throw new RemoteRequestError(`${videoAdapterLabel(provider.modelAdapter)} task ${status}: ${detail}`, httpStatus, false)
    }
    throw new RemoteRequestError(
      `${videoAdapterLabel(provider.modelAdapter)} returned an unsupported task status${status ? `: ${status.slice(0, 80)}` : '.'}`,
      httpStatus,
      false
    )
  }

  private async queryNewApiVideoArtifact (provider: ResolvedVideoProvider, remoteId: string): Promise<string> {
    const { body, status } = await this.requestVideoJson(provider, `/tasks/${remoteId}/artifacts`)
    const artifacts = recordValue(body, 'artifacts')
    if (Array.isArray(artifacts)) {
      for (const artifact of artifacts) {
        const mimeType = recordValue(artifact, 'mime_type')
        if (recordValue(artifact, 'type') !== 'video' && !(typeof mimeType === 'string' && mimeType.startsWith('video/'))) continue
        const content = recordValue(artifact, 'content_url')
        const url = resolveVideoDownloadUrl(content, provider.baseUrl)
        if (url) return url
      }
    }
    throw new RemoteRequestError('New API completed without a downloadable video.', status, false)
  }

  private async requestVideoJson (provider: ResolvedVideoProvider, endpoint: string, requestBody?: string | FormData) {
    const response = await this.fetchWithTimeout(`${provider.baseUrl}${endpoint}`, {
      method: requestBody === undefined ? 'GET' : 'POST',
      redirect: 'error',
      headers: {
        Authorization: `Bearer ${provider.apiKey}`,
        Accept: 'application/json',
        ...(typeof requestBody === 'string' ? { 'Content-Type': 'application/json' } : {})
      },
      body: requestBody
    })
    const body = await readResponseJson(response, provider.apiKey)
    if (!response.ok) {
      throw new RemoteRequestError(apiErrorMessage(body, response.status, provider.apiKey), response.status, isTransientHttpStatus(response.status),
        requestBody !== undefined && unacceptedParameters(response, body))
    }
    return { body, status: response.status }
  }

  private async downloadVideo (
    assetId: string,
    videoUrl: string,
    provider: ResolvedVideoProvider
  ): Promise<{ fileName: string; mimeType: string }> {
    const acceptVideo = 'video/mp4,video/webm,video/quicktime'
    const headers = { Accept: provider.adapter === 'ark' ? acceptVideo : `${acceptVideo},application/binary,application/octet-stream` }
    const providerOrigin = new URL(provider.baseUrl).origin
    let url = videoUrl
    let response: Response
    for (let redirects = 0; ; redirects += 1) {
      const authenticated = provider.adapter !== 'ark' && new URL(url).origin === providerOrigin
      response = await this.fetchWithTimeout(url, {
        method: 'GET',
        redirect: provider.adapter === 'ark' ? 'error' : 'manual',
        headers: authenticated ? { ...headers, Authorization: `Bearer ${provider.apiKey}` } : headers
      })
      if (![301, 302, 303, 307, 308].includes(response.status)) break
      const location = response.headers.get('location')
      await response.body?.cancel().catch(() => undefined)
      const target = provider.adapter !== 'ark' && resolveVideoDownloadUrl(location, provider.baseUrl, url)
      if (!target || redirects >= 3) throw new RemoteRequestError('video download returned an invalid redirect', response.status, false)
      url = target
    }
    if (!response.ok) {
      await response.body?.cancel().catch(() => undefined)
      throw new RemoteRequestError(
        `video download returned HTTP ${response.status}`,
        response.status,
        isTransientVideoDownloadStatus(response.status)
      )
    }

    const contentType = response.headers.get('content-type')
    const binaryContent = provider.adapter !== 'ark' && /^application\/(?:binary|octet-stream)(?:\s*;|$)/i.test(contentType ?? '')
    const mimeType = normalizeVideoMime(contentType) ?? (binaryContent ? 'video/mp4' : null)
    if (!mimeType) {
      await response.body?.cancel().catch(() => undefined)
      throw new RemoteRequestError('video download returned an unsupported content type', response.status, false)
    }
    const contentLength = Number(response.headers.get('content-length'))
    if (Number.isFinite(contentLength) && contentLength > MAX_VIDEO_BYTES) {
      await response.body?.cancel().catch(() => undefined)
      throw new RemoteRequestError('video download exceeds the 256 MiB safety limit', response.status, false)
    }
    if (!response.body) {
      throw new RemoteRequestError('video download returned an empty body', response.status, true)
    }

    const extension = VIDEO_EXTENSION_BY_MIME[mimeType]
    const fileName = `${assetId}.${extension}`
    const destination = path.join(this.assetsDirectory, fileName)
    const temporary = path.join(this.assetsDirectory, `.${assetId}.${randomUUID()}.download`)
    const reader = response.body.getReader()
    let totalBytes = 0
    let prefix = Buffer.alloc(0)
    try {
      const handle = await fs.open(temporary, 'wx', 0o600)
      try {
        while (true) {
          const chunk = await reader.read().catch(() => {
            throw new RemoteRequestError('video download was interrupted', response.status, true)
          })
          if (chunk.done) break
          const buffer = Buffer.from(chunk.value)
          totalBytes += buffer.byteLength
          if (totalBytes > MAX_VIDEO_BYTES) {
            throw new RemoteRequestError('video download exceeds the 256 MiB safety limit', response.status, false)
          }
          if (prefix.byteLength < 16) prefix = Buffer.concat([prefix, buffer.subarray(0, 16 - prefix.byteLength)])
          await handle.writeFile(buffer)
        }
        if (totalBytes === 0) throw new RemoteRequestError('video download returned an empty body', response.status, true)
        if (!hasExpectedVideoMagic(prefix, mimeType)) {
          throw new RemoteRequestError('video download content does not match its declared video type', response.status, false)
        }
        await handle.sync()
      } finally {
        await handle.close()
      }
      await fs.rename(temporary, destination)
    } catch (error) {
      await fs.rm(temporary, { force: true }).catch(() => undefined)
      throw error
    } finally {
      await reader.cancel().catch(() => undefined)
      reader.releaseLock()
    }
    return { fileName, mimeType }
  }

  private async inspectSourcesForJob (job: StoredCreativeCanvasVideoJob): Promise<number[]> {
    const sizes: number[] = []
    let remainingBytes = MAX_TOTAL_SOURCE_BYTES
    for (const [index, source] of job.sources.entries()) {
      const sourcePath = path.join(this.sourcesDirectory, source.fileName)
      const label = sourceLabel(source.role, index)
      const stat = await fs.lstat(sourcePath).catch(() => null)
      if (!stat?.isFile() || stat.size === 0) {
        throw new Error(`The persisted ${label} is missing, empty, or not a regular file.`)
      }
      validateSourceSize(stat.size, remainingBytes, `persisted ${label}`)
      remainingBytes -= stat.size
      sizes.push(stat.size)
    }
    return sizes
  }

  private async readSourcesForJob (job: StoredCreativeCanvasVideoJob): Promise<BufferedVideoSource[]> {
    const sizes = await this.inspectSourcesForJob(job)
    const sources: BufferedVideoSource[] = []
    for (const [index, { role, mimeType, sha256: expectedHash, fileName }] of job.sources.entries()) {
      const sourcePath = path.join(this.sourcesDirectory, fileName)
      const bytes = await readBoundedSourceFile(sourcePath, sizes[index]).catch(() => null)
      if (!bytes || sha256(bytes) !== expectedHash || !hasExpectedImageMagic(bytes, mimeType)) {
        throw new Error(`The persisted ${sourceLabel(role, index)} failed its integrity check.`)
      }
      sources.push({ role, mimeType, sha256: expectedHash, bytes })
    }
    return sources
  }

  private async failJob (job: StoredCreativeCanvasVideoJob, message: string): Promise<void> {
    job.status = 'error'
    job.phase = 'failed'
    job.error = redactSecret(message).slice(0, 500)
    recordModelFailure(job, job.error)
    job.updatedAt = new Date(this.now()).toISOString()
    delete job.nextPollAt
    await this.writeJob(job)
  }

  private pollDelay (provider: ResolvedVideoProvider, attempt: number): number {
    // MaaSWan recommends waiting 20–30 s initially, then 10–20 s per query.
    if (provider.modelAdapter === 'maaswan-happywan') return attempt === 0 ? 20_000 : 10_000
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
    const signal = AbortSignal.timeout(this.requestTimeoutMs)
    try {
      return await this.fetchImpl(input, { ...init, signal })
    } catch (error) {
      if (error instanceof RemoteRequestError) throw error
      throw new RemoteRequestError(
        signal.aborted ? 'remote request timed out' : safeErrorMessage(error),
        0,
        true
      )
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
      const job = parseStoredJob(JSON.parse(raw))
      return job?.id === jobId ? job : null
    } catch {
      return null
    }
  }

  private async writeJob (job: StoredCreativeCanvasVideoJob): Promise<void> {
    await this.ensureStorage()
    const { sources, ...metadata } = job
    const stored = job.version === 1
      ? { ...metadata, sourceFile: sources[0].fileName, sourceMime: sources[0].mimeType, sourceSha256: sources[0].sha256 }
      : job
    await this.atomicWriteBuffer(
      path.join(this.jobsDirectory, `${job.id}.json`),
      Buffer.from(`${JSON.stringify(stored, null, 2)}\n`, 'utf8')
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

  const submit = (request: unknown) => service.submit(request)
  mainState.submitCreativeCanvasVideo = submit
  mainState.listCreativeCanvasVideos = () => service.list()
  ipcMain.handle(CREATIVE_CANVAS_VIDEO_CHANNELS.submit, (_event, rawRequest) => submit(rawRequest))
  ipcMain.handle(CREATIVE_CANVAS_VIDEO_CHANNELS.list, async () => {
    return await service.list()
  })
  ipcMain.handle(CREATIVE_CANVAS_VIDEO_CHANNELS.retry, async (_event, rawJobId, repair) => {
    return await service.retry(rawJobId, repair)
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
): { request: VideoJobRequest; sources: BufferedVideoSource[]; provider: ResolvedVideoProvider } {
  if (!isPlainRecord(rawRequest)) throw new Error('The video request must be an object.')
  for (const key of Object.keys(rawRequest)) {
    if (!REQUEST_KEYS.has(key)) throw new Error(`Unsupported video request field: ${key.slice(0, 80)}`)
  }

  const request = validateVideoJobRequest(rawRequest)
  if (/data:image\/[^\s,]+;base64,/i.test(request.prompt)) {
    throw new Error('Provide images as video inputs rather than embedding them in the video prompt.')
  }
  const { sourceDataUrl, lastFrameDataUrl, referenceImageDataUrls } = rawRequest
  const referenceVideoJobIds = request.referenceVideoJobIds ?? []
  if (referenceVideoJobIds.length && (sourceDataUrl !== undefined || lastFrameDataUrl !== undefined)) {
    throw new Error('Reference videos cannot be mixed with first- or last-frame images.')
  }
  const inputs: Array<{ role: VideoSourceRole; dataUrl: unknown }> = []
  if (referenceImageDataUrls !== undefined) {
    if (sourceDataUrl !== undefined || lastFrameDataUrl !== undefined) {
      throw new Error('Reference images cannot be mixed with first- or last-frame images.')
    }
    if (!Array.isArray(referenceImageDataUrls) || referenceImageDataUrls.length === 0 ||
        referenceImageDataUrls.length > MAX_VIDEO_REFERENCE_IMAGES) {
      throw new Error(`Supply an array of 1-${MAX_VIDEO_REFERENCE_IMAGES} reference images.`)
    }
    for (const url of referenceImageDataUrls) inputs.push({ role: 'reference_image', dataUrl: url })
  } else if (sourceDataUrl !== undefined) {
    inputs.push({ role: 'first_frame', dataUrl: sourceDataUrl })
    if (lastFrameDataUrl !== undefined) inputs.push({ role: 'last_frame', dataUrl: lastFrameDataUrl })
  } else if (lastFrameDataUrl !== undefined) {
    throw new Error('A last-frame image requires a first-frame image.')
  }
  const provider = resolveVideoProvider(providers, request.providerId, request.model)
  validateModelOptions(request, inputs, provider)

  let remainingBytes = MAX_TOTAL_SOURCE_BYTES
  const sources = inputs.map(({ role, dataUrl }, index) => {
    const source = validateSourceDataUrl(dataUrl, sourceLabel(role, index), remainingBytes)
    remainingBytes -= source.bytes.byteLength
    return { role, ...source, sha256: sha256(source.bytes) }
  })
  return { request, sources, provider }
}

function validateVideoJobRequest (value: Record<string, unknown>): VideoJobRequest {
  const { seed, generateAudio } = value
  if (seed !== undefined &&
      (typeof seed !== 'number' || !Number.isInteger(seed) || seed < -1 || seed > 0xffffffff)) {
    throw new Error('Video seed must be an integer from -1 to 4294967295.')
  }
  if (generateAudio !== undefined && typeof generateAudio !== 'boolean') {
    throw new Error('Video generateAudio must be a boolean.')
  }
  const referenceTaskType = value.referenceTaskType
  if (referenceTaskType !== undefined && !VIDEO_REFERENCE_TASK_TYPES.includes(referenceTaskType as typeof VIDEO_REFERENCE_TASK_TYPES[number])) {
    throw new Error('Invalid video reference task type.')
  }
  const referenceVideoJobIds = value.referenceVideoJobIds
  if (referenceVideoJobIds !== undefined && (!Array.isArray(referenceVideoJobIds) || referenceVideoJobIds.length === 0 ||
      referenceVideoJobIds.length > MAX_VIDEO_REFERENCE_VIDEOS || referenceVideoJobIds.some(id => typeof id !== 'string' || !ID_PATTERN.test(id)) ||
      new Set(referenceVideoJobIds).size !== referenceVideoJobIds.length)) {
    throw new Error(`Supply 1-${MAX_VIDEO_REFERENCE_VIDEOS} unique completed video job IDs as references.`)
  }
  return {
    id: validateJobId(value.id, 'video job id'),
    projectId: validateJobId(value.projectId, 'project id'),
    nodeId: validateJobId(value.nodeId, 'node id'),
    providerId: validateBoundedString(value.providerId, 'provider id', MAX_PROVIDER_ID_LENGTH),
    model: validateModel(value.model),
    ...(value.title === undefined ? {} : { title: validateBoundedString(value.title, 'video title', 160) }),
    ...(value.folder === undefined ? {} : { folder: validateBoundedString(value.folder, 'project folder', 160) }),
    prompt: validatePrompt(value.prompt),
    ...(referenceVideoJobIds === undefined ? {} : { referenceVideoJobIds: [...referenceVideoJobIds] as string[] }),
    duration: validateDuration(value.duration),
    ...(referenceTaskType === undefined ? {} : { referenceTaskType: referenceTaskType as typeof VIDEO_REFERENCE_TASK_TYPES[number] }),
    ratio: validateVideoChoice(value.ratio, VIDEO_RATIOS, 'ratio'),
    resolution: validateVideoChoice(value.resolution, VIDEO_RESOLUTIONS, 'resolution'),
    seed,
    generateAudio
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
  if (value === -1) return value
  if (typeof value !== 'number' || !Number.isInteger(value) ||
      value < VIDEO_MIN_DURATION || value > VIDEO_MAX_DURATION) {
    throw new Error(`Video duration must be -1 or an integer from ${VIDEO_MIN_DURATION} to ${VIDEO_MAX_DURATION} seconds.`)
  }
  return value
}

function validateVideoChoice<Choice extends string> (value: unknown, choices: readonly Choice[], label: string): Choice | undefined {
  if (value === undefined) return undefined
  if (typeof value !== 'string' || !choices.includes(value as Choice)) {
    throw new Error(`Invalid video ${label}. Choose one of: ${choices.join(', ')}.`)
  }
  return value as Choice
}

function sourceLabel (role: VideoSourceRole, index: number): string {
  if (role === 'first_frame') return 'first-frame image'
  if (role === 'last_frame') return 'last-frame image'
  return `reference image ${index + 1}`
}

function sourceFileName (id: string, role: VideoSourceRole, mimeType: string, index: number): string {
  const suffix = role === 'first_frame' ? '' : role === 'last_frame' ? '.last' : `.ref-${index + 1}`
  return `${id}${suffix}.${SOURCE_EXTENSION_BY_MIME[mimeType]}`
}

function validateSourceSize (size: number, remainingBytes: number, label: string): void {
  if (size > MAX_SOURCE_IMAGE_BYTES) throw new Error(`The ${label} exceeds the 20 MiB decoded size limit.`)
  if (size > remainingBytes) throw new Error('The input images exceed the combined 45 MiB decoded size limit. Resize them and try again.')
}

function validateSourceDataUrl (value: unknown, label: string, remainingBytes: number): { mimeType: string; bytes: Buffer } {
  if (typeof value !== 'string') throw new Error(`The ${label} must be a base64 data URL.`)
  if (value.length > MAX_SOURCE_DATA_URL_CHARACTERS) {
    throw new Error(`The ${label} exceeds the 20 MiB decoded size limit.`)
  }
  const match = /^data:(image\/(?:png|jpeg|webp));base64,([A-Za-z0-9+/]+={0,2})$/.exec(value)
  if (!match) {
    throw new Error(`The ${label} must be a base64 PNG, JPEG, or WebP data URL.`)
  }
  const mimeType = match[1]
  const base64 = match[2]
  if (base64.length % 4 !== 0) throw new Error(`The ${label} has invalid base64 padding.`)
  const padding = base64.endsWith('==') ? 2 : base64.endsWith('=') ? 1 : 0
  validateSourceSize(base64.length / 4 * 3 - padding, remainingBytes, label)
  const bytes = Buffer.from(base64, 'base64')
  if (bytes.toString('base64') !== base64) throw new Error(`The ${label} has invalid base64 content.`)
  if (!hasExpectedImageMagic(bytes, mimeType)) {
    throw new Error(`The ${label} bytes do not match the declared image type.`)
  }
  return { mimeType, bytes }
}

function videoInputMode (request: VideoJobRequest, sources: ReadonlyArray<Pick<VideoSource, 'role'>>): CanvasVideoSettings['mode'] {
  return request.referenceVideoJobIds?.length ? 'video-references'
    : sources[0]?.role === 'reference_image' ? 'references' : sources[0]?.role === 'first_frame' ? 'frames' : 'text'
}

function validateModelOptions (
  request: VideoJobRequest,
  sources: ReadonlyArray<Pick<VideoSource, 'role'>>,
  provider: ResolvedVideoProvider
): void {
  const issue = videoModelIssue(request.model, {
    ...request,
    mode: videoInputMode(request, sources),
    hasLastFrame: sources[1]?.role === 'last_frame',
    referenceImageCount: sources.filter(source => source.role === 'reference_image').length,
    referenceVideoCount: request.referenceVideoJobIds?.length ?? 0,
    supportsVideoReferenceInput: provider.supportsVideoReferenceInput,
    videoAdapter: provider.modelAdapter
  })
  if (issue) throw new Error(issue)
}

function resolveVideoProvider (
  providers: AIProvidersConfig,
  providerId: string,
  model: string,
  operation: 'submit' | 'existing' = 'submit'
): ResolvedVideoProvider {
  const candidates = operation === 'existing' ? providers.providers : enabledGenerationProviders(providers)
  const provider = candidates.find(item => item.id === providerId)
  if (!provider) throw new Error('The selected video provider is not configured or is disabled.')
  const adapter = resolveVideoGenerationAdapter(provider.videoAdapter, provider.baseUrl)
  if (!adapter) throw new Error('The selected provider is not a configured Ark/Seedance provider. Select a video protocol in provider settings.')
  const baseUrl = adapter === 'ark'
    ? (isArkVideoBaseUrl(provider.baseUrl) ? `${new URL(provider.baseUrl).origin}/api/v3` : undefined)
    : generationApiBaseUrl(provider.baseUrl)?.href
  if (!baseUrl) {
    throw new Error(`The selected provider does not have a valid ${videoAdapterLabel(adapter)} base URL.`)
  }
  if (!provider.models.includes(model)) {
    throw new Error('The selected video model is not configured on this provider.')
  }
  if (!hasGenerationCapability(model, 'videoGeneration', provider.modelCapabilities?.[model])) {
    throw new Error('The selected model is not enabled for video generation.')
  }
  const apiKey = typeof provider.apiKey === 'string' ? provider.apiKey.trim() : ''
  if (!apiKey || /\s/.test(apiKey)) {
    throw new Error(`The selected ${videoAdapterLabel(adapter)} provider has no usable API key.`)
  }
  return {
    providerId: provider.id,
    baseUrl,
    apiKey,
    model,
    adapter,
    modelAdapter: videoModelAdapter(adapter, baseUrl, model),
    supportsVideoReferenceInput: adapter === 'ark' && supportsVideoReferenceInput(model, provider.modelCapabilities?.[model])
  }
}

function videoAdapterLabel (adapter: VideoModelAdapter): string {
  if (adapter === 'maaswan-happywan') return 'MaaSWan HappyWan'
  if (adapter === 'ark') return 'Ark'
  if (adapter === 'new-api') return 'New API'
  return 'OpenAI-compatible'
}

function newApiVideoBody (job: VideoJobRequest, source?: BufferedVideoSource): string {
  const dimensions = job.ratio || job.resolution ? videoDimensions(job.ratio, job.resolution) : undefined
  return JSON.stringify({
    model: job.model,
    prompt: job.prompt,
    ...(source ? { image: `data:${source.mimeType};base64,${source.bytes.toString('base64')}` } : {}),
    duration: job.duration,
    ...dimensions,
    seed: job.seed,
    response_format: 'url'
  })
}

function videoDimensions (ratio: CanvasVideoSettings['ratio'], resolution: CanvasVideoSettings['resolution']) {
  if (ratio === 'adaptive' && !resolution) return
  const [horizontal, vertical] = (ratio && ratio !== 'adaptive' ? ratio : '16:9').split(':').map(Number)
  const shortEdge = resolution === '480p' ? 480 : resolution === '1080p' ? 1080 : 720
  const scale = shortEdge / Math.min(horizontal, vertical)
  return { width: Math.round(horizontal * scale / 2) * 2, height: Math.round(vertical * scale / 2) * 2 }
}

function videoImageContent (source: BufferedVideoSource) {
  return {
    type: 'image_url',
    image_url: { url: `data:${source.mimeType};base64,${source.bytes.toString('base64')}` },
    role: source.role
  }
}

// https://www.maaswan.cn/docs/api-integration — HappyWan uses JSON even for image inputs.
function happyWanVideoBody (job: VideoJobRequest, sources: BufferedVideoSource[]): string {
  return JSON.stringify({
    model: job.model,
    content: [{ type: 'text', text: job.prompt }, ...sources.map(videoImageContent)],
    duration: job.duration ?? OPENAI_VIDEO_DURATIONS[0],
    resolution: (job.resolution ?? '720p').toUpperCase(),
    ratio: job.ratio ?? '16:9',
    generate_audio: job.generateAudio
  })
}

function openAiVideoBody (job: VideoJobRequest, source?: BufferedVideoSource): FormData {
  const body = new FormData()
  body.set('model', job.model)
  body.set('prompt', job.prompt)
  if (job.duration !== undefined) body.set('seconds', String(job.duration))
  if (job.ratio || job.resolution) body.set('size', job.ratio === '16:9' ? '1280x720' : '720x1280')
  if (source) {
    const image = new Blob([new Uint8Array(source.bytes)], { type: source.mimeType })
    body.set('input_reference', image, `first-frame.${SOURCE_EXTENSION_BY_MIME[source.mimeType]}`)
  }
  return body
}

function newApiVideoTask (body: unknown, status: number, apiKey: string): unknown {
  const code = recordValue(body, 'code')
  if (typeof code === 'string' && code !== 'success') {
    throw new RemoteRequestError(apiErrorMessage(body, status, apiKey), status, false)
  }
  return recordValue(body, 'data') ?? body
}

function newApiVideoUrl (task: unknown, baseUrl: string): string | undefined {
  const url = recordValue(task, 'result_url') || recordValue(task, 'url') || recordValue(task, 'video_url')
  return resolveVideoDownloadUrl(url, baseUrl)
}

function openAiCompatibleVideoUrl (task: unknown, baseUrl: string): string | undefined {
  const url = recordValue(task, 'video_url') || recordValue(task, 'download_url') || recordValue(task, 'content_url')
  return resolveVideoDownloadUrl(url, baseUrl)
}

function resolveVideoDownloadUrl (value: unknown, providerBaseUrl: string, resolveFrom = `${providerBaseUrl}/`): string | undefined {
  if (typeof value !== 'string' || !value.trim()) return
  try {
    const url = new URL(value, resolveFrom)
    if (url.username || url.password) return
    if (url.origin === new URL(providerBaseUrl).origin || isSafeRemoteVideoUrl(url.href)) return url.href
  } catch { return undefined }
}

function acceptedRequestSignature (request: VideoJobRequest, sources: readonly VideoSource[]): string {
  return JSON.stringify([
    request.id, request.projectId, request.nodeId, request.providerId, request.model, request.prompt,
    request.duration, request.referenceTaskType, request.ratio, request.resolution, request.seed, request.generateAudio,
    sources.map(({ role, mimeType, sha256 }) => [role, mimeType, sha256]), request.referenceVideoJobIds, request.title, request.folder
  ])
}

function parseStoredSources (id: string, value: unknown): StoredVideoSource[] | null {
  if (!Array.isArray(value) || value.length > MAX_VIDEO_REFERENCE_IMAGES) return null
  const sources: StoredVideoSource[] = []
  for (const [index, raw] of value.entries()) {
    if (!isPlainRecord(raw)) return null
    const { role, mimeType, fileName, sha256 } = raw
    if (role !== 'first_frame' && role !== 'last_frame' && role !== 'reference_image') return null
    if (typeof mimeType !== 'string' || !Object.hasOwn(SOURCE_EXTENSION_BY_MIME, mimeType) ||
        fileName !== sourceFileName(id, role, mimeType, index) ||
        typeof sha256 !== 'string' || !SHA256_PATTERN.test(sha256)) return null
    sources.push({ role, mimeType, fileName, sha256 })
  }
  if (!sources.length) return sources
  if (sources[0].role === 'reference_image') {
    return sources.every(source => source.role === 'reference_image') ? sources : null
  }
  return sources[0].role === 'first_frame' &&
    (sources.length === 1 || (sources.length === 2 && sources[1].role === 'last_frame')) ? sources : null
}

function parseStoredJob (value: unknown): StoredCreativeCanvasVideoJob | null {
  if (!isPlainRecord(value) || (value.version !== 1 && value.version !== 2 && value.version !== 3)) return null
  const { version, status, phase, createdAt, updatedAt, deadlineAt } = value
  const adapter = value.adapter === undefined ? 'ark' : resolveVideoGenerationAdapter(value.adapter)
  const providerBaseUrl = value.providerBaseUrl
  if (
    !adapter ||
    (providerBaseUrl !== undefined && (typeof providerBaseUrl !== 'string' || generationApiBaseUrl(providerBaseUrl)?.href !== providerBaseUrl)) ||
    !isJobStatus(status) ||
    !isJobPhase(phase) ||
    typeof createdAt !== 'string' || !Number.isFinite(Date.parse(createdAt)) ||
    typeof updatedAt !== 'string' || !Number.isFinite(Date.parse(updatedAt)) ||
    typeof deadlineAt !== 'string' || !Number.isFinite(Date.parse(deadlineAt)) ||
    typeof value.pollAttempts !== 'number' || !Number.isInteger(value.pollAttempts) || value.pollAttempts < 0
  ) {
    return null
  }

  const request = validateVideoJobRequest(value)
  const { id } = request
  if (version === 1 && (value.sources !== undefined || request.referenceTaskType !== undefined || request.ratio !== undefined || request.resolution !== undefined ||
      request.seed !== undefined || request.generateAudio !== undefined || request.referenceVideoJobIds?.length)) return null
  const sources = parseStoredSources(id, version === 1
    ? [{ role: 'first_frame', fileName: value.sourceFile, mimeType: value.sourceMime, sha256: value.sourceSha256 }]
    : value.sources)
  if (!sources) return null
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
  const remoteVideoUrl = value.remoteVideoUrl
  if (remoteVideoUrl !== undefined && (adapter !== 'ark' || typeof remoteVideoUrl !== 'string' || !isSafeRemoteVideoUrl(remoteVideoUrl))) return null
  const referenceVideoSources = parseStoredReferenceVideoSources(value.referenceVideoSources)
  if (!referenceVideoSources || (version < 3 && referenceVideoSources.length) ||
      (request.referenceVideoJobIds ?? []).join('\n') !== referenceVideoSources.map(source => source.jobId).join('\n')) return null

  const job: StoredCreativeCanvasVideoJob = {
    ...request,
    version,
    adapter,
    ...(typeof providerBaseUrl === 'string' ? { providerBaseUrl } : {}),
    status,
    phase,
    sources,
    referenceVideoSources,
    createdAt,
    updatedAt,
    deadlineAt,
    pollAttempts: value.pollAttempts
  }
  if (typeof remoteId === 'string') job.remoteId = remoteId
  if (typeof outputFile === 'string') job.outputFile = outputFile
  if (typeof outputMime === 'string') job.outputMime = outputMime
  if (typeof nextPollAt === 'string') job.nextPollAt = nextPollAt
  if (typeof submissionStartedAt === 'string') job.submissionStartedAt = submissionStartedAt
  if (typeof error === 'string') job.error = error
  if (phase !== 'accepted') job.autoRepair = safeVideoCorrection(job, value.autoRepair)?.field
  if (job.autoRepair && typeof value.repairDigest === 'string' && /^[a-f0-9]{64}$/.test(value.repairDigest)) job.repairDigest = value.repairDigest
  if (typeof remoteVideoUrl === 'string') job.remoteVideoUrl = remoteVideoUrl
  if (job.status === 'success' && job.outputFile) {
    job.src = buildCreativeCanvasVideoAssetUrl(job.id)
  }
  return job
}

function parseStoredReferenceVideoSources (value: unknown): StoredReferenceVideoSource[] | null {
  if (value === undefined) return []
  if (!Array.isArray(value) || value.length > MAX_VIDEO_REFERENCE_VIDEOS) return null
  const references: StoredReferenceVideoSource[] = []
  const seen = new Set<string>()
  for (const item of value) {
    if (!isPlainRecord(item) || typeof item.jobId !== 'string' || !ID_PATTERN.test(item.jobId) ||
        seen.has(item.jobId) || typeof item.url !== 'string' || !isSafeRemoteVideoUrl(item.url)) return null
    seen.add(item.jobId)
    references.push({ jobId: item.jobId, url: item.url })
  }
  return references
}

function toPublicJob (stored: StoredCreativeCanvasVideoJob): CreativeCanvasVideoJob {
  const job = effectiveVideoJob(stored)
  const { prompt, duration, ratio, resolution, seed, generateAudio, referenceTaskType } = job
  const result: CreativeCanvasVideoJob = {
    id: job.id,
    projectId: job.projectId,
    nodeId: job.nodeId,
    providerId: job.providerId,
    model: job.model,
    generation: {
      prompt,
      settings: {
        mode: videoInputMode(job, job.sources), duration: duration ?? defaultVideoDuration(job),
        ...(ratio !== undefined ? { ratio } : {}),
        ...(resolution !== undefined ? { resolution } : {}),
        ...(seed !== undefined ? { seed } : {}),
        ...(generateAudio !== undefined ? { generateAudio } : {}),
        ...(referenceTaskType !== undefined ? { referenceTaskType } : {}),
      },
    },
    status: job.status
  }
  if (job.title) result.title = job.title
  if (job.folder) result.folder = job.folder
  if (job.remoteId) result.remoteId = job.remoteId
  if (job.status === 'success') result.src = job.src ?? buildCreativeCanvasVideoAssetUrl(job.id)
  if (job.outputMime) result.mime = job.outputMime
  if (job.error) result.error = job.error
  if (job.autoRepair) result.autoRepair = job.autoRepair
  const repair = videoRepair(job)
  if (repair) result.repair = repair.field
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
    } else if (typeof body.fail_reason === 'string') {
      message = body.fail_reason
    }
  }
  const param = recordValue(recordValue(body, 'error'), 'param')
  if (typeof param === 'string' && /^(?:duration|seconds|resolution|ratio|aspect_ratio|seed|generate_audio)$/i.test(param)) {
    message = `${param}: ${message}`
  }
  if (!message) message = `HTTP ${status}`
  else if (status >= 400) message = `HTTP ${status}: ${message}`
  return redactSecret(message, apiKey).slice(0, 300)
}

function isTransientHttpStatus (status: number): boolean {
  return status === 408 || status === 409 || status === 425 || status === 429 || status >= 500
}

function isTransientVideoDownloadStatus (status: number): boolean {
  return status === 404 || isTransientHttpStatus(status)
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
    .replace(/data:image\/[^\s,]+;base64,[A-Za-z0-9+/=]*/gi, '[redacted image]')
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

async function readBoundedSourceFile (filePath: string, size: number): Promise<Buffer | null> {
  const file = await fs.open(filePath, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
  try {
    const stat = await file.stat()
    if (!stat.isFile() || stat.size !== size) return null
    const bytes = Buffer.allocUnsafe(size)
    let offset = 0
    while (offset < size) {
      const { bytesRead } = await file.read(bytes, offset, size - offset, offset)
      if (!bytesRead) return null
      offset += bytesRead
    }
    return (await file.stat()).size === size ? bytes : null
  } finally {
    await file.close()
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
    'Access-Control-Allow-Origin': '*',
    'X-Content-Type-Options': 'nosniff'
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
