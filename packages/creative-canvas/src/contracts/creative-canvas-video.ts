import { isHappyWanModel, type GenerationModelOption, type VideoModelAdapter } from './generation-models.ts'

export const CREATIVE_CANVAS_VIDEO_SCHEME = 'creative-video'
export const QUICK_MEDIA_PROJECT_ID = 'quick'

export const CREATIVE_CANVAS_VIDEO_CHANNELS = {
  submit: 'creative-canvas:video:submit',
  list: 'creative-canvas:video:list',
  retry: 'creative-canvas:video:retry'
} as const

export type CreativeCanvasVideoStatus = 'queued' | 'running' | 'success' | 'error'
export const VIDEO_RATIOS = ['adaptive', '16:9', '9:16', '1:1', '4:3', '3:4', '21:9'] as const
export const VIDEO_RESOLUTIONS = ['480p', '720p', '1080p'] as const
export const VIDEO_INPUT_MODES = ['text', 'frames', 'references', 'video-references'] as const
export const VIDEO_REFERENCE_TASK_TYPES = ['auto', 'reference', 'edit', 'extend'] as const
export const MAX_VIDEO_REFERENCE_IMAGES = 30
export const MAX_VIDEO_REFERENCE_VIDEOS = 10
export const VIDEO_MIN_DURATION = 4
export const VIDEO_MAX_DURATION = 30
export const OPENAI_VIDEO_DURATIONS = [4, 8, 12] as const

export interface CanvasVideoSettings {
  mode: typeof VIDEO_INPUT_MODES[number]
  duration: number
  referenceTaskType?: typeof VIDEO_REFERENCE_TASK_TYPES[number]
  motion?: string
  ratio?: typeof VIDEO_RATIOS[number]
  resolution?: typeof VIDEO_RESOLUTIONS[number]
  seed?: number
  generateAudio?: boolean
}

export function seedanceVariant (model: string): string {
  return /(?:^|[-/])seedance[-_.](.+)$/i.exec(model)?.[1].toLowerCase().replace(/[._]/g, '-') ?? ''
}

export function maxVideoReferenceImages (model: string): number {
  if (isHappyWanModel(model)) return MAX_VIDEO_REFERENCE_IMAGES
  const variant = seedanceVariant(model)
  if (/^2-5-flash(?:-|$)/.test(variant)) return 10
  if (/^2-5(?:-|$)/.test(variant)) return 30
  return 9
}

export function maxVideoReferenceVideos (model: string): number {
  const variant = seedanceVariant(model)
  if (/^2-5-flash(?:-|$)/.test(variant)) return 5
  if (/^2-5(?:-|$)/.test(variant)) return 10
  return 3
}

export function maxVideoDuration (model: string, adapter?: VideoModelAdapter): number {
  if (adapter === 'new-api' || adapter === 'maaswan-happywan') return VIDEO_MAX_DURATION
  if (adapter === 'openai-compatible') return OPENAI_VIDEO_DURATIONS[2]
  const variant = seedanceVariant(model)
  if (/^2-5(?:-|$)/.test(variant)) return VIDEO_MAX_DURATION
  if (/^2-0(?:-|$)/.test(variant)) return 15
  return 12
}

export function supportsOmniReferenceTaskType (model: string): boolean {
  return /^2-5(?:-|$)/.test(seedanceVariant(model))
}

/** Match the input mode first. Editable parameters such as duration and
 * resolution are validated separately and shouldn't switch providers. */
export function videoModelsForInput (
  models: readonly GenerationModelOption[],
  mode: CanvasVideoSettings['mode'],
  hasLastFrame = false
): GenerationModelOption[] {
  return models.filter(option => !videoModelIssue(option.model, {
    mode, hasLastFrame: mode === 'frames' && hasLastFrame,
    videoAdapter: option.videoAdapter, supportsVideoReferenceInput: option.videoReferenceInput
  }))
}

export function videoModelIssue (model: string, options: Partial<CanvasVideoSettings> & {
  hasLastFrame?: boolean
  referenceImageCount?: number
  referenceVideoCount?: number
  supportsVideoReferenceInput?: boolean
  videoAdapter?: VideoModelAdapter
}): string | undefined {
  const { mode, duration, referenceTaskType, ratio, resolution, seed, generateAudio, hasLastFrame, referenceImageCount, referenceVideoCount, supportsVideoReferenceInput: supportsVideos, videoAdapter } = options
  const textInput = /(?:^|[-_/])(?:t2v|text-to-video)(?:[-_.]|$)/i.test(model)
  const imageInput = /(?:^|[-_/])(?:i2v|image-to-video)(?:[-_.]|$)/i.test(model)
  if (mode && mode !== 'text' && textInput && !imageInput) return 'Choose a text-to-video input for this model.'
  if (mode && mode !== 'frames' && imageInput && !textInput) return 'Choose a first-frame image for this model.'
  if (videoAdapter === 'maaswan-happywan') {
    if (mode === 'video-references' || referenceVideoCount || referenceTaskType) return 'MaaSWan HappyWan does not support video references.'
    if (seed !== undefined) return 'MaaSWan HappyWan does not support specifying a seed.'
    if (duration !== undefined && (!Number.isInteger(duration) || duration < VIDEO_MIN_DURATION || duration > VIDEO_MAX_DURATION)) {
      return `Choose a fixed duration from ${VIDEO_MIN_DURATION} to ${VIDEO_MAX_DURATION} seconds.`
    }
    if ((referenceImageCount ?? 0) > MAX_VIDEO_REFERENCE_IMAGES) return `Choose up to ${MAX_VIDEO_REFERENCE_IMAGES} reference images.`
    return
  }
  if (videoAdapter === 'new-api' || videoAdapter === 'openai-compatible') {
    if (mode === 'references' || mode === 'video-references' || hasLastFrame || referenceTaskType) {
      return 'This video API supports text or a single first-frame image. Choose Ark for additional frames or references.'
    }
    if (generateAudio !== undefined) return 'This video API uses the model’s default audio settings.'
    if (videoAdapter === 'new-api') {
      if (duration === -1) return 'Choose a fixed duration for the New API video model.'
      return
    }
    if (duration !== undefined && !OPENAI_VIDEO_DURATIONS.some(value => value === duration)) return 'OpenAI-compatible video requires a duration of 4, 8 or 12 seconds.'
    if (ratio && ratio !== '16:9' && ratio !== '9:16') return 'OpenAI-compatible video supports 16:9 and 9:16.'
    if (resolution && resolution !== '720p') return 'Choose 720p or the model default for OpenAI-compatible video.'
    if (seed !== undefined) return 'OpenAI-compatible video uses the model’s default seed.'
    return
  }
  const variant = seedanceVariant(model)
  const omniModel = supportsOmniReferenceTaskType(model)
  const seedanceOne = /^1-0(?:-|$)/.test(variant)
  const legacyPro = /^1-(?:0|5)-pro(?:-|$)/.test(variant)
  if (legacyPro && (mode === 'references' || (referenceImageCount ?? 0) > 0)) return `${model} does not support reference images. Choose a Seedance 2.x model or use frame inputs.`
  if (mode === 'video-references' && supportsVideos !== true) return `${model} is not enabled for video-reference input. Choose a video-reference model in provider settings.`
  if (referenceTaskType && !omniModel) return `${model} does not support an explicit omni-reference task type.`
  if (referenceTaskType && mode !== 'video-references') return 'Choose video-reference mode to use an omni-reference task type.'
  if ((mode === 'references' || mode === 'video-references') && referenceImageCount !== undefined && referenceImageCount > maxVideoReferenceImages(model)) {
    return `${model} accepts at most ${maxVideoReferenceImages(model)} reference images.`
  }
  if (mode === 'video-references' && referenceVideoCount !== undefined && referenceVideoCount > maxVideoReferenceVideos(model)) {
    return `${model} accepts at most ${maxVideoReferenceVideos(model)} reference videos.`
  }
  if (duration === -1 && (!omniModel || mode !== 'video-references')) return `${model} does not support automatic reference duration in this input mode.`
  if (duration !== undefined && duration !== -1 && duration > maxVideoDuration(model)) {
    return `${model} accepts a duration up to ${maxVideoDuration(model)} seconds.`
  }
  if (referenceTaskType === 'edit' && duration !== -1) return 'Video edit requires automatic duration (-1).'
  if ((referenceTaskType === 'edit' || referenceTaskType === 'extend') && ratio !== 'adaptive') return `Video ${referenceTaskType} requires adaptive ratio.`
  if ((referenceTaskType === 'edit' || referenceTaskType === 'extend') && !(referenceVideoCount ?? 0)) {
    return `Video ${referenceTaskType} requires at least one reference video.`
  }
  if (/^1-0-pro-fast(?:-|$)/.test(variant) && hasLastFrame) return `${model} does not support a last-frame image.`
  if (seedanceOne && generateAudio !== undefined) return `${model} does not support generateAudio. Remove the audio option or choose an audio-capable model.`
  if (seedanceOne && mode === 'text' && ratio === 'adaptive') return `${model} does not support adaptive ratio for text-to-video. Choose a fixed ratio.`
  if (/^2-5(?:-|$)/.test(variant) && mode === 'frames' && ratio !== undefined && ratio !== 'adaptive') {
    return `${model} only supports adaptive ratio with first-frame or first-and-last-frame inputs.`
  }
  if (resolution === '1080p' && /^(?:2-0-(?:fast|mini)|2-5-flash)(?:-|$)/.test(variant)) return `${model} does not support 1080p. Choose 480p or 720p.`
  if (seed !== undefined && /^2-[05](?:-|$)/.test(variant)) return `${model} does not support specifying a seed. Leave the seed unset.`
  if (seed !== undefined && legacyPro && seed > 0x7fffffff) return `${model} supports a seed from -1 to 2147483647.`
}

// Try only reversible draft changes and re-run the complete model contract.
// A mismatch in inputs, permissions or reference counts must stay visible.
export function videoDraftRepair (model: string, options: Parameters<typeof videoModelIssue>[1] & CanvasVideoSettings) {
  if (!model || !videoModelIssue(model, options)) return
  const { duration, ratio, resolution, seed, videoAdapter, referenceTaskType } = options
  const patch: Partial<CanvasVideoSettings> = {}
  const preferredDuration = videoAdapter === 'openai-compatible'
    ? OPENAI_VIDEO_DURATIONS.reduce((a, b) => Math.abs(duration - a) <= Math.abs(duration - b) ? a : b)
    : Math.min(duration, maxVideoDuration(model, videoAdapter))
  if (referenceTaskType === 'edit' && duration !== -1) patch.duration = -1
  else if (duration > 0 && preferredDuration !== duration) patch.duration = preferredDuration
  if (resolution === '1080p' && videoModelIssue(model, { resolution, videoAdapter })) patch.resolution = '720p'
  if (seed !== undefined && videoModelIssue(model, { seed, videoAdapter })) patch.seed = undefined
  if (referenceTaskType === 'edit' || referenceTaskType === 'extend') {
    if (ratio !== 'adaptive') patch.ratio = 'adaptive'
  } else if (ratio && videoModelIssue(model, { mode: options.mode, ratio, videoAdapter, supportsVideoReferenceInput: options.supportsVideoReferenceInput })) {
    patch.ratio = ratio === 'adaptive' || videoAdapter === 'openai-compatible' ? '16:9' : 'adaptive'
  }
  if (Object.keys(patch).length && !videoModelIssue(model, { ...options, ...patch })) return patch
}

export function normalizeVideoSettings (raw: unknown): CanvasVideoSettings | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return
  const { mode, duration, motion, ratio, resolution, seed, generateAudio, referenceTaskType } = raw as CanvasVideoSettings
  if (!VIDEO_INPUT_MODES.includes(mode) || !Number.isInteger(duration) || (duration !== -1 && (duration < VIDEO_MIN_DURATION || duration > VIDEO_MAX_DURATION))) return
  if (referenceTaskType !== undefined && !VIDEO_REFERENCE_TASK_TYPES.includes(referenceTaskType)) return
  if (motion !== undefined && (typeof motion !== 'string' || motion.length > 300)) return
  if (ratio !== undefined && !VIDEO_RATIOS.includes(ratio)) return
  if (resolution !== undefined && !VIDEO_RESOLUTIONS.includes(resolution)) return
  if (seed !== undefined && (!Number.isInteger(seed) || seed < -1 || seed > 0xffffffff)) return
  if (generateAudio !== undefined && typeof generateAudio !== 'boolean') return
  return { mode, duration, ...(referenceTaskType ? { referenceTaskType } : {}), ...(motion?.trim() ? { motion: motion.trim() } : {}), ratio, resolution, seed, generateAudio }
}

/** A renderer request accepted by the main-process video job service. */
export interface CreativeCanvasVideoRequest {
  id: string
  projectId: string
  nodeId: string
  providerId: string
  model: string
  title?: string
  folder?: string
  prompt: string
  sourceDataUrl?: string
  lastFrameDataUrl?: string
  referenceImageDataUrls?: string[]
  referenceVideoJobIds?: string[]
  duration?: number
  referenceTaskType?: typeof VIDEO_REFERENCE_TASK_TYPES[number]
  ratio?: CanvasVideoSettings['ratio']
  resolution?: CanvasVideoSettings['resolution']
  seed?: number
  generateAudio?: boolean
}

/** Durable public state of one Creative Canvas video job. */
export interface CreativeCanvasVideoJob {
  id: string
  projectId: string
  nodeId: string
  title?: string
  folder?: string
  providerId?: string
  model?: string
  generation?: { prompt: string; settings: CanvasVideoSettings }
  mime?: string
  status: CreativeCanvasVideoStatus
  remoteId?: string
  src?: string
  error?: string
  repair?: 'duration' | 'resolution' | 'ratio' | 'seed' | 'generateAudio'
  autoRepair?: 'duration' | 'resolution' | 'seed'
}

export function buildCreativeCanvasVideoAssetUrl (assetId: string): string {
  return `${CREATIVE_CANVAS_VIDEO_SCHEME}://asset/${encodeURIComponent(assetId)}`
}
