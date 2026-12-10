import { randomUUID } from 'node:crypto'
import type { AIProvidersConfig } from '../../src/main/settings/settings-store.js'
import { STUDIO_SPEECH_TEXT_LIMIT, STUDIO_SPEECH_VOICES } from '../../src/shared/creative-canvas-audio.js'
import type { CreativeCanvasAudioAsset, CreativeCanvasAudioRequest } from '../../src/shared/creative-canvas-audio.js'
import { MAX_VIDEO_REFERENCE_IMAGES, OPENAI_VIDEO_DURATIONS, QUICK_MEDIA_PROJECT_ID, normalizeVideoSettings, videoModelIssue } from '../../src/shared/creative-canvas-video.js'
import type { CreativeCanvasVideoJob, CreativeCanvasVideoRequest } from '../../src/shared/creative-canvas-video.js'
import { generationModels } from '../../src/shared/generation-models.js'

interface MediaHostOperations {
  providers: AIProvidersConfig
  generateAudio?: (request: CreativeCanvasAudioRequest) => Promise<CreativeCanvasAudioAsset>
  submitVideo?: (request: CreativeCanvasVideoRequest) => Promise<CreativeCanvasVideoJob>
  readLibraryImage: (id: string) => Promise<string | undefined>
}

const COMMON_FIELDS = ['kind', 'prompt', 'providerId', 'model', 'title']
const VIDEO_FIELDS = ['duration', 'ratio', 'resolution', 'seed', 'generateAudio', 'firstFrameId', 'lastFrameId', 'referenceImageIds']
const LIBRARY_ID = /^[A-Za-z0-9_-]{1,128}$/
const VIDEO_IMAGE_HEADER = /^data:image\/(?:png|jpeg|webp);base64,/
const MAX_ENCODED_IMAGE = Math.ceil(20 * 1024 * 1024 * 4 / 3) + 64
const MAX_ENCODED_INPUTS = 45 * 1024 * 1024 * 4 / 3 + 64 * MAX_VIDEO_REFERENCE_IMAGES

function optionalText (value: unknown, length: number, name: string): string | undefined {
  if (value === undefined) return
  if (typeof value !== 'string' || !value.trim() || value.length > length || /[\u0000-\u001f\u007f]/.test(value)) throw new Error(`Invalid ${name}.`)
  return value.trim()
}

function libraryId (value: unknown): string {
  if (typeof value !== 'string' || !LIBRARY_ID.test(value)) throw new Error('Use image IDs from the Studio asset library, not URLs or paths.')
  return value
}

export async function generateCreativeMediaFromHarness (payload: Record<string, unknown>, operations: MediaHostOperations) {
  const { kind, prompt: rawPrompt } = payload
  if (kind !== 'audio' && kind !== 'video') throw new Error('Media generation requires kind audio or video.')
  const fields = new Set([...COMMON_FIELDS, ...(kind === 'video' ? VIDEO_FIELDS : ['voice'])])
  if (Object.keys(payload).some(key => !fields.has(key))) throw new Error('Unsupported media generation field.')
  if (typeof rawPrompt !== 'string' || !rawPrompt.trim() || rawPrompt.length > (kind === 'audio' ? STUDIO_SPEECH_TEXT_LIMIT : 4000)) {
    throw new Error('Supply nonempty narration or a video prompt within the generation limit.')
  }
  const prompt = rawPrompt.trim()
  const providerId = optionalText(payload.providerId, 200, 'provider ID')
  const modelId = optionalText(payload.model, 256, 'model ID')
  const title = optionalText(payload.title, 160, 'title') ?? prompt.replace(/\s+/g, ' ').replace(/[\u0000-\u001f\u007f]/g, '').slice(0, 100)
  const { providers, activeProviderId, enabledProviderIds } = operations.providers
  const enabled = new Set(enabledProviderIds.length ? enabledProviderIds : [activeProviderId])
  const models = generationModels(providers.filter(provider => enabled.has(provider.id) && provider.apiKey?.trim()), kind === 'audio' ? 'audioGeneration' : 'videoGeneration')
    .filter(model => (!providerId || model.providerId === providerId) && (!modelId || model.model === modelId))
    .sort((first, second) => Number(second.providerId === activeProviderId) - Number(first.providerId === activeProviderId))
  if (!models.length) throw new Error(`Configure a compatible ${kind} generation model and API key on an enabled provider.`)
  const id = randomUUID()

  if (kind === 'audio') {
    if (!operations.generateAudio) throw new Error('The speech generation service is not available.')
    const voice = payload.voice === undefined ? STUDIO_SPEECH_VOICES[0] : STUDIO_SPEECH_VOICES.find(candidate => candidate === payload.voice)
    if (!voice) throw new Error('Select a supported Studio voice.')
    const { providerId, model } = models[0]
    const asset = await operations.generateAudio({ id, providerId, model, title, text: prompt, voice })
    return { kind, status: 'success', assetId: asset.id }
  }

  if (!operations.submitVideo) throw new Error('The video generation service is not available.')
  if (Array.from(prompt).length > 2000) throw new Error('The video prompt must be at most 2,000 characters.')
  const first = payload.firstFrameId === undefined ? undefined : libraryId(payload.firstFrameId)
  const last = payload.lastFrameId === undefined ? undefined : libraryId(payload.lastFrameId)
  const rawReferences = payload.referenceImageIds
  if (rawReferences !== undefined && (!Array.isArray(rawReferences) || !rawReferences.length || rawReferences.length > MAX_VIDEO_REFERENCE_IMAGES)) {
    throw new Error(`Supply 1–${MAX_VIDEO_REFERENCE_IMAGES} Studio library IDs as video references.`)
  }
  const references = Array.isArray(rawReferences) ? rawReferences.map(libraryId) : []
  if ((last && !first) || (references.length && first) || new Set(references).size !== references.length) {
    throw new Error('Use a first frame with an optional last frame, or a separate list of unique reference images.')
  }
  const settings = normalizeVideoSettings({
    mode: first ? 'frames' : references.length ? 'references' : 'text',
    duration: payload.duration === undefined ? 5 : payload.duration,
    ratio: payload.ratio, resolution: payload.resolution, seed: payload.seed, generateAudio: payload.generateAudio,
  })
  if (!settings) throw new Error('Invalid video generation options.')
  const durationFor = (option: typeof models[number]) =>
    payload.duration === undefined && option.videoAdapter === 'openai-compatible' ? OPENAI_VIDEO_DURATIONS[0] : settings.duration
  const modelIssue = (option: typeof models[number]) => videoModelIssue(option.model, {
    ...settings, duration: durationFor(option), hasLastFrame: Boolean(last), referenceImageCount: references.length,
    videoAdapter: option.videoAdapter
  })
  const selected = models.find(option => !modelIssue(option))
  if (!selected) throw new Error(modelIssue(models[0]) ?? 'No video model supports these inputs.')

  const inputs = new Map<string, string>()
  let encodedLength = 0
  for (const imageId of new Set([...(first ? [first] : []), ...(last ? [last] : []), ...references])) {
    const data = await operations.readLibraryImage(imageId)
    if (!data || !VIDEO_IMAGE_HEADER.test(data) || data.length > MAX_ENCODED_IMAGE) {
      throw new Error(`Library image ${imageId} is missing or not a supported PNG, JPEG or WebP input.`)
    }
    encodedLength += data.length
    if (encodedLength > MAX_ENCODED_INPUTS) throw new Error('The video inputs exceed the combined size limit.')
    inputs.set(imageId, data)
  }
  const job = await operations.submitVideo({
    id, projectId: QUICK_MEDIA_PROJECT_ID, nodeId: id, providerId: selected.providerId, model: selected.model, prompt, title: title || undefined,
    sourceDataUrl: first ? inputs.get(first) : undefined, lastFrameDataUrl: last ? inputs.get(last) : undefined,
    referenceImageDataUrls: references.length ? references.map(imageId => inputs.get(imageId)!) : undefined,
    duration: durationFor(selected), ratio: settings.ratio, resolution: settings.resolution, seed: settings.seed, generateAudio: settings.generateAudio,
  })
  return { kind, status: job.status, jobId: job.id, ...(job.error ? { error: job.error } : {}) }
}
