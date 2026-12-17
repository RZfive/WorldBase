export interface GenerationCapabilities {
  languageModel?: boolean
  visionUnderstanding?: boolean
  imageGeneration?: boolean
  imageEditing?: boolean
  videoGeneration?: boolean
  videoReferenceInput?: boolean
  audioGeneration?: boolean
  /** If absent, inherit the provider's connection method. */
  videoAdapter?: VideoGenerationAdapter
  audioAdapter?: AudioGenerationAdapter
}

export type VideoGenerationAdapter = 'ark' | 'new-api' | 'openai-compatible'
/** A provider can expose different video schemas on the same /videos endpoint. */
export type VideoModelAdapter = VideoGenerationAdapter | 'maaswan-happywan'
export type AudioGenerationAdapter = 'openai-speech' | 'new-api' | 'ark-agent-plan'

export interface GenerationProvider {
  id: string
  name: string
  models: string[]
  baseUrl?: string
  apiProtocol?: string
  detectedApiProtocol?: string
  modelCapabilities?: Record<string, GenerationCapabilities>
  videoAdapter?: VideoGenerationAdapter
  audioAdapter?: AudioGenerationAdapter
}

export const GENERATION_CAPABILITIES = ['imageGeneration', 'imageEditing', 'videoGeneration', 'audioGeneration'] as const

export type GenerationCapability = (typeof GENERATION_CAPABILITIES)[number]

export interface GenerationModelOption {
  providerId: string
  providerName: string
  model: string
  value: string
  label: string
  videoAdapter?: VideoModelAdapter
  videoReferenceInput?: boolean
  audioAdapter?: AudioGenerationAdapter
}

/** Only infer known output families. A vision or video-understanding model may be text-only. */
export function inferMediaModel (model: string): GenerationCapabilities {
  const id = model.trim().toLowerCase().split('/').pop()!.replace(/[_. ]/g, '-')
  if (/seedance|^ep-[a-z0-9_-]{4,128}$/.test(id) || isHappyWanModel(id) ||
      /^(?:sora|veo|kling|hunyuanvideo|cogvideo[x]?|(?:hunyuan|grok-imagine)-video)(?:-?\d|-|$)/.test(id) ||
      /(?:^|-)(?:t2v|i2v|r2v|v2v|text-to-video|image-to-video)(?:-|$)/.test(id)) {
    return { videoGeneration: true }
  }
  if (/^(?:gpt-4o-mini-tts(?:-\d{4}-\d{2}-\d{2})?|tts-1(?:-hd)?(?:-1106)?)$|seed-?tts/.test(id)) {
    return { audioGeneration: true }
  }
  if (/(?:^|-)(?:image-edit|seededit|inpainting)(?:-|$)/.test(id)) return { imageEditing: true }
  if (/^(?:gpt-image|nano-?banana|gemini-.+-image|(?:doubao-)?seedream-[45])(?:-|$)/.test(id)) {
    return { imageGeneration: true, imageEditing: true }
  }
  if (/^(?:dall-e|imagen|qwen-image|(?:doubao-)?seedream|flux[12]?|stable-diffusion|sdxl|grok-imagine-image|cogview)(?:-?\d|-|$)/.test(id) ||
      /(?:^|-)(?:text-to-image|t2i)(?:-|$)/.test(id)) return { imageGeneration: true }
  return {}
}

export function hasGenerationCapability (model: string, capability: GenerationCapability, explicit?: GenerationCapabilities): boolean {
  if (explicit?.[capability] !== undefined) return explicit[capability] === true
  // Ark endpoint IDs don't encode the model family. Keep the legacy video
  // fallback only when no other purpose has been assigned to this endpoint.
  if (capability === 'videoGeneration' && /(?:^|\/)ep-/i.test(model) &&
      (explicit?.languageModel || explicit?.imageGeneration || explicit?.imageEditing || explicit?.audioGeneration)) return false
  return inferMediaModel(model)[capability] === true
}

/** Use the active provider as the legacy fallback, never the entire saved catalog. */
export function enabledGenerationProviders<T extends GenerationProvider> (config?: {
  providers: T[]
  activeProviderId: string
  enabledProviderIds: string[]
} | null): T[] {
  if (!config) return []
  const { providers, activeProviderId, enabledProviderIds } = config
  const ids = new Set(enabledProviderIds?.length ? enabledProviderIds : [activeProviderId])
  const enabled = providers.filter(provider => ids.has(provider.id))
  const active = enabled.findIndex(provider => provider.id === activeProviderId)
  if (active > 0) enabled.unshift(...enabled.splice(active, 1))
  return enabled
}

export function supportsVideoReferenceInput (_model: string, capabilities?: GenerationCapabilities): boolean {
  return capabilities?.videoReferenceInput === true
}

export function isGenerationModel (model: string, capabilities?: GenerationCapabilities): boolean {
  return GENERATION_CAPABILITIES.some(key => hasGenerationCapability(model, key, capabilities))
}

export function isLanguageModel (model: string, capabilities?: GenerationCapabilities): boolean {
  return capabilities?.languageModel ?? !isGenerationModel(model, capabilities)
}

export function languageModels (provider: Pick<GenerationProvider, 'models' | 'modelCapabilities'>): string[] {
  return provider.models.filter(model => isLanguageModel(model, provider.modelCapabilities?.[model]))
}

export function isArkVideoBaseUrl (baseUrl: string): boolean {
  try {
    const url = new URL(baseUrl)
    return url.protocol === 'https:' && !url.username && !url.password && !url.port && !url.search && !url.hash &&
      /^ark\.[a-z0-9-]+\.(?:volces|bytepluses)\.com$/i.test(url.hostname) &&
      ['', '/api/v3'].includes(url.pathname.replace(/\/+$/, ''))
  } catch { return false }
}

export function resolveVideoGenerationAdapter (value: unknown, baseUrl?: string): VideoGenerationAdapter | undefined {
  if (value === 'ark' || value === 'new-api' || value === 'openai-compatible') return value
  return baseUrl && isArkVideoBaseUrl(baseUrl) ? 'ark' : undefined
}

export function isHappyWanModel (model: string): boolean {
  return /^happywan(?:-prime)?$/i.test(model)
}

export function videoModelAdapter (adapter: VideoGenerationAdapter, baseUrl: string | undefined, model: string): VideoModelAdapter {
  if (adapter === 'openai-compatible' && baseUrl && isHappyWanModel(model)) {
    const url = generationApiBaseUrl(baseUrl)
    if (url && /(?:^|\.)maaswan\.cn$/i.test(url.hostname)) return 'maaswan-happywan'
  }
  return adapter
}

export function normalizeAudioGenerationAdapter (value: unknown): AudioGenerationAdapter | undefined {
  if (value === 'new-api') return value
  if (value === 'ark-agent-plan') return value
  if (value === 'openai-speech' || value === 'openai-compatible') return 'openai-speech'
}

export function isArkAgentPlanBaseUrl (baseUrl: string): boolean {
  try {
    const url = new URL(baseUrl.trim())
    return url.protocol === 'https:'
      && !url.username
      && !url.password
      && /^ark\.[a-z0-9-]+\.volces\.com$/i.test(url.hostname)
      && /^\/api\/plan\/v\d+\/?$/i.test(url.pathname)
      && !url.port
      && !url.search
      && !url.hash
  } catch {
    return false
  }
}

export function resolveAudioGenerationAdapter (value: unknown, chatProtocol?: string): AudioGenerationAdapter | undefined {
  return normalizeAudioGenerationAdapter(value) ?? (chatProtocol === 'anthropic' ? undefined : 'openai-speech')
}

/** Prefer a valid model override, then the provider default and legacy inference. */
export function resolveModelVideoAdapter (provider: Pick<GenerationProvider, 'modelCapabilities' | 'videoAdapter' | 'baseUrl'>, model: string): VideoGenerationAdapter | undefined {
  return resolveVideoGenerationAdapter(provider.modelCapabilities?.[model]?.videoAdapter) ??
    resolveVideoGenerationAdapter(provider.videoAdapter, provider.baseUrl)
}

export function resolveModelAudioAdapter (provider: Pick<GenerationProvider, 'modelCapabilities' | 'audioAdapter' | 'apiProtocol' | 'detectedApiProtocol'>, model: string): AudioGenerationAdapter | undefined {
  return normalizeAudioGenerationAdapter(provider.modelCapabilities?.[model]?.audioAdapter) ??
    resolveAudioGenerationAdapter(provider.audioAdapter, provider.apiProtocol || provider.detectedApiProtocol)
}

export function generationApiBaseUrl (baseUrl: string): URL | undefined {
  try {
    const url = new URL(baseUrl.trim())
    const localhost = ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)
    if ((url.protocol !== 'https:' && !(url.protocol === 'http:' && localhost)) ||
        url.username || url.password || url.search || url.hash) return undefined
    url.pathname = url.pathname.replace(/\/+$/, '') || '/v1'
    return url
  } catch { return undefined }
}

export function supportsGeneration (provider: GenerationProvider, model: string, capability: GenerationCapability): boolean {
  if (!hasGenerationCapability(model, capability, provider.modelCapabilities?.[model])) return false
  if (capability === 'videoGeneration' && provider.baseUrl) {
    const adapter = resolveModelVideoAdapter(provider, model)
    return adapter === 'ark' ? isArkVideoBaseUrl(provider.baseUrl) : Boolean(adapter && generationApiBaseUrl(provider.baseUrl))
  }
  if (capability === 'audioGeneration') {
    const adapter = resolveModelAudioAdapter(provider, model)
    if (adapter === 'ark-agent-plan') return Boolean(provider.baseUrl && isArkAgentPlanBaseUrl(provider.baseUrl))
    return Boolean(adapter && (!provider.baseUrl || generationApiBaseUrl(provider.baseUrl)))
  }
  return true
}

export function generationModels (providers: readonly GenerationProvider[], capability: GenerationCapability): GenerationModelOption[] {
  return providers.flatMap(provider => {
    return provider.models.filter(model => supportsGeneration(provider, model, capability)).map(model => {
      const option: GenerationModelOption = {
        providerId: provider.id, providerName: provider.name, model,
        value: `${provider.id}::${model}`, label: `${provider.name} · ${model}`
      }
      if (capability === 'videoGeneration') {
        const videoAdapter = resolveModelVideoAdapter(provider, model)
        option.videoAdapter = videoAdapter && videoModelAdapter(videoAdapter, provider.baseUrl, model)
        option.videoReferenceInput = (!videoAdapter || videoAdapter === 'ark') &&
          supportsVideoReferenceInput(model, provider.modelCapabilities?.[model])
      }
      if (capability === 'audioGeneration') {
        option.audioAdapter = resolveModelAudioAdapter(provider, model)
      }
      return option
    })
  })
}
