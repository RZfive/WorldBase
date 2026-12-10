export interface GenerationCapabilities {
  languageModel?: boolean
  visionUnderstanding?: boolean
  imageGeneration?: boolean
  imageEditing?: boolean
  videoGeneration?: boolean
  videoReferenceInput?: boolean
  audioGeneration?: boolean
}

export type VideoGenerationAdapter = 'ark' | 'new-api' | 'openai-compatible'
export type AudioGenerationAdapter = 'openai-speech' | 'new-api'

export interface GenerationProvider {
  id: string
  name: string
  models: string[]
  baseUrl?: string
  apiProtocol?: string
  modelCapabilities?: Record<string, GenerationCapabilities>
  videoAdapter?: VideoGenerationAdapter
  audioAdapter?: AudioGenerationAdapter
}

export const GENERATION_CAPABILITIES = ['imageGeneration', 'imageEditing', 'videoGeneration', 'audioGeneration'] as const

export type GenerationCapability = (typeof GENERATION_CAPABILITIES)[number]

export function inferMediaModel (model: string): Pick<GenerationCapabilities, 'videoGeneration' | 'audioGeneration'> {
  if (/seedance/i.test(model) || /^ep-[a-z0-9_-]{4,128}$/i.test(model)) return { videoGeneration: true }
  if (/(?:^|\/)(?:gpt-4o-mini-tts(?:-\d{4}-\d{2}-\d{2})?|tts-1(?:-hd)?(?:-1106)?)$/i.test(model)) return { audioGeneration: true }
  return {}
}

export function hasGenerationCapability (model: string, capability: GenerationCapability, explicit?: GenerationCapabilities): boolean {
  if (explicit?.[capability] !== undefined) return explicit[capability] === true
  return capability === 'videoGeneration' || capability === 'audioGeneration'
    ? inferMediaModel(model)[capability] === true
    : false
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

export function normalizeAudioGenerationAdapter (value: unknown): AudioGenerationAdapter | undefined {
  if (value === 'new-api') return value
  if (value === 'openai-speech' || value === 'openai-compatible') return 'openai-speech'
}

export function resolveAudioGenerationAdapter (value: unknown, chatProtocol?: string): AudioGenerationAdapter | undefined {
  return normalizeAudioGenerationAdapter(value) ?? (chatProtocol === 'anthropic' ? undefined : 'openai-speech')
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
    const adapter = resolveVideoGenerationAdapter(provider.videoAdapter, provider.baseUrl)
    return adapter === 'ark' ? isArkVideoBaseUrl(provider.baseUrl) : Boolean(adapter && generationApiBaseUrl(provider.baseUrl))
  }
  if (capability === 'audioGeneration') {
    return Boolean(resolveAudioGenerationAdapter(provider.audioAdapter, provider.apiProtocol) &&
      (!provider.baseUrl || generationApiBaseUrl(provider.baseUrl)))
  }
  return true
}

export function generationModels (providers: readonly GenerationProvider[], capability: GenerationCapability) {
  return providers.flatMap(provider => {
    const videoAdapter = resolveVideoGenerationAdapter(provider.videoAdapter, provider.baseUrl)
    return provider.models.filter(model => supportsGeneration(provider, model, capability)).map(model => ({
      providerId: provider.id, providerName: provider.name, model, value: `${provider.id}::${model}`, label: `${provider.name} · ${model}`,
      ...(capability === 'videoGeneration' ? {
        videoAdapter,
        videoReferenceInput: (!videoAdapter || videoAdapter === 'ark') && supportsVideoReferenceInput(model, provider.modelCapabilities?.[model])
      } : {})
    }))
  })
}
