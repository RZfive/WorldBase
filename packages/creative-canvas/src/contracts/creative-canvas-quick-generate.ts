import type { StudioSpeechVoice } from './creative-canvas-audio.js'
import type { CanvasVideoSettings } from './creative-canvas-video.js'
import type { ImageStudioGenerateRequest, ImageStudioImageQuality, ImageStudioOutputFormat } from './image-studio-types.js'

export interface QuickMediaReference {
  id: string
  title: string
  src: string
}

export interface QuickMediaPreview extends QuickMediaReference {
  kind: 'image' | 'video' | 'audio'
  thumbSrc?: string
  generation?: QuickMediaGeneration
  status?: 'queued' | 'running' | 'success' | 'error'
  error?: string
}

type SavedModel = Pick<ImageStudioGenerateRequest, 'providerId' | 'model' | 'prompt'>

export type QuickMediaGeneration = SavedModel & (
  | ({ kind: 'image'; autoRepair?: string[] } & Pick<ImageStudioGenerateRequest, 'mode' | 'size' | 'aspectRatio' | 'quality' | 'outputFormat' | 'negativePrompt' | 'n'>)
  | { kind: 'video'; settings: CanvasVideoSettings }
  | { kind: 'audio'; voice: StudioSpeechVoice }
)

interface QuickMediaInput {
  model: string
  prompt: string
}

export type QuickMediaDraft = QuickMediaInput & (
  | {
      kind: 'image'
      size: string
      aspectRatio?: string
      quality?: ImageStudioImageQuality
      outputFormat?: ImageStudioOutputFormat
      negativePrompt?: string
      count: number
      references: string[]
    }
  | { kind: 'video'; settings: CanvasVideoSettings; firstFrameId?: string; lastFrameId?: string; references: string[] }
  | { kind: 'audio'; voice: StudioSpeechVoice }
)
