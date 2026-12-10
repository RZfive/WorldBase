import type { ImageStudioMode } from '../contracts/image-studio-types.js'
import { generationModels, isLanguageModel } from '../contracts/generation-models.js'
import type { CanvasProviderOption as ProviderOption, CanvasProvidersConfig as ProvidersConfig } from '../host-ui.js'

/** Aspect ratio preset with candidate pixel sizes. */
export interface SizePreset {
  value: string
  label: string
}

export interface RatioPreset {
  label: string
  /** Candidate pixel sizes (`WxH`) offered for this ratio. */
  sizes: string[]
  /** Candidate pixel sizes with a human-readable resolution tier label. */
  sizePresets: SizePreset[]
  /** Default size selected when this ratio is chosen. */
  defaultSize: string
}

export const MIN_DIMENSION = 560
export const MAX_DIMENSION = 3840
const MAX_TOTAL_PIXELS = 3840 * 2160

const PRESET_REFERENCE_DIMENSIONS = [
  { label: '1K', shortSide: 1024 },
  { label: '2K', shortSide: 1440 },
  { label: '4K', shortSide: 2160 }
] as const
const DEFAULT_REFERENCE_DIMENSION = 1024

const RATIO_DEFINITIONS = [
  { label: '1:1', width: 1, height: 1 },
  { label: '3:2', width: 3, height: 2 },
  { label: '2:3', width: 2, height: 3 },
  { label: '16:9', width: 16, height: 9 },
  { label: '9:16', width: 9, height: 16 },
  { label: '4:3', width: 4, height: 3 },
  { label: '3:4', width: 3, height: 4 },
  { label: '4:7', width: 4, height: 7 }
] as const

function roundToMultipleOf16 (value: number): number {
  return Math.round(value / 16) * 16
}

function buildPresetSize (widthRatio: number, heightRatio: number, referenceDimension: number): string | null {
  const shortSide = Math.min(widthRatio, heightRatio)
  const scale = referenceDimension / shortSide
  const width = roundToMultipleOf16(widthRatio * scale)
  const height = roundToMultipleOf16(heightRatio * scale)

  if (width < MIN_DIMENSION || width > MAX_DIMENSION || height < MIN_DIMENSION || height > MAX_DIMENSION || width * height > MAX_TOTAL_PIXELS) {
    return null
  }

  return `${width}x${height}`
}

export const RATIO_PRESETS: RatioPreset[] = RATIO_DEFINITIONS.map((ratio) => {
  const seen = new Set<string>()
  const sizePresets = PRESET_REFERENCE_DIMENSIONS
    .map<SizePreset | null>(({ label, shortSide }) => {
      const value = buildPresetSize(ratio.width, ratio.height, shortSide)
      return value ? { label, value } : null
    })
    .filter((preset): preset is SizePreset => preset !== null)
    .filter((preset) => {
      if (seen.has(preset.value)) return false
      seen.add(preset.value)
      return true
    })

  const sizes = sizePresets.map(preset => preset.value)

  const defaultSize = buildPresetSize(ratio.width, ratio.height, DEFAULT_REFERENCE_DIMENSION) ?? sizes[0]

  return {
    label: ratio.label,
    sizes,
    sizePresets,
    defaultSize
  }
})

/** A flattened provider+model option usable in a single dropdown. */
export interface StudioModelOption {
  providerId: string
  providerName: string
  model: string
  /** Combined value `${providerId}::${model}`. */
  value: string
  label: string
  videoAdapter?: import('../contracts/generation-models').VideoGenerationAdapter
  videoReferenceInput?: boolean
  audioAdapter?: import('../contracts/generation-models').AudioGenerationAdapter
}

export interface StudioLanguageModelOption extends StudioModelOption {
  supportsVision: boolean
}

export function isTextModel (provider: ProviderOption, model: string): boolean {
  return isLanguageModel(model, provider.modelCapabilities?.[model])
}

const MODE_CAPABILITY: Record<ImageStudioMode, 'imageGeneration' | 'imageEditing'> = {
  generate: 'imageGeneration',
  edit: 'imageEditing'
}

function prioritizeProviders (config: ProvidersConfig): ProviderOption[] {
  const activeProvider = config.providers.find(provider => provider.id === config.activeProviderId)
  if (!activeProvider) return config.providers
  return [activeProvider, ...config.providers.filter(provider => provider.id !== activeProvider.id)]
}

/**
 * Build the list of selectable provider+model options for the given mode,
 * keeping only models flagged with the matching capability.
 */
export function buildModelOptions (config: ProvidersConfig | null, mode: ImageStudioMode): StudioModelOption[] {
  if (!config) return []
  return generationModels(prioritizeProviders(config), MODE_CAPABILITY[mode])
}

export function buildTextModelOptions (config: ProvidersConfig | null): StudioModelOption[] {
  if (!config) return []

  const options: StudioModelOption[] = []
  for (const provider of prioritizeProviders(config)) {
    const orderedModels = provider.activeModel && provider.models.includes(provider.activeModel)
      ? [provider.activeModel, ...provider.models.filter(model => model !== provider.activeModel)]
      : provider.models

    for (const model of orderedModels) {
      if (!isTextModel(provider, model)) continue
      options.push({
        providerId: provider.id,
        providerName: provider.name,
        model,
        value: `${provider.id}::${model}`,
        label: `${provider.name} · ${model}`
      })
    }
  }

  return options
}

export function buildCanvasLanguageModelOptions (config: ProvidersConfig | null): StudioLanguageModelOption[] {
  if (!config) return []
  const providers = new Map(config.providers.map(provider => [provider.id, provider]))
  return buildTextModelOptions(config).map(option => ({
    ...option,
    supportsVision: providers.get(option.providerId)?.modelCapabilities?.[option.model]?.visionUnderstanding === true,
  }))
}

/** Validate and normalize a custom `WxH` size; returns null when invalid. */
export function normalizeCustomSize (width: number, height: number): string | null {
  if (!Number.isFinite(width) || !Number.isFinite(height)) return null
  const w = Math.round(width)
  const h = Math.round(height)
  if (w < MIN_DIMENSION || w > MAX_DIMENSION || h < MIN_DIMENSION || h > MAX_DIMENSION) return null
  if (w % 16 !== 0 || h % 16 !== 0) return null
  if (w * h > MAX_TOTAL_PIXELS) return null
  return `${w}x${h}`
}

/** Read a File into a base64 data URL. */
export function fileToDataUrl (file: File, fallbackErrorMessage: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader()
    reader.onload = () => resolve(String(reader.result))
    reader.onerror = () => reject(reader.error ?? new Error(fallbackErrorMessage))
    reader.readAsDataURL(file)
  })
}
