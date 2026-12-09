export const CREATIVE_CANVAS_AUDIO_SCHEME = 'creative-audio'
export const CREATIVE_CANVAS_AUDIO_CHANNELS = {
  generate: 'creative-canvas:audio:generate',
  list: 'creative-canvas:audio:list'
} as const

export const STUDIO_SPEECH_VOICES = ['alloy', 'nova', 'onyx', 'shimmer', 'echo', 'fable'] as const
export type StudioSpeechVoice = typeof STUDIO_SPEECH_VOICES[number]
export const STUDIO_SPEECH_TEXT_LIMIT = 4096

export interface CreativeCanvasAudioRequest {
  id: string
  providerId: string
  model: string
  title: string
  text: string
  voice: StudioSpeechVoice
}

export type CreativeCanvasAudioGeneration = Pick<CreativeCanvasAudioRequest, 'providerId' | 'model' | 'text' | 'voice'>

export interface CreativeCanvasAudioAsset {
  id: string
  title: string
  src: string
  generation?: CreativeCanvasAudioGeneration
}

export interface CreativeCanvasAudioJob {
  id: string
  title: string
  status: 'running' | 'success' | 'error'
  error?: string
}

export interface CreativeCanvasAudioLibrary {
  assets: CreativeCanvasAudioAsset[]
  runningIds: string[]
  jobs: CreativeCanvasAudioJob[]
}
