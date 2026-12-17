import type { AudioGenerationAdapter } from './generation-models'

export const CREATIVE_CANVAS_AUDIO_SCHEME = 'creative-audio'
export const CREATIVE_CANVAS_AUDIO_CHANNELS = {
  generate: 'creative-canvas:audio:generate',
  retry: 'creative-canvas:audio:retry',
  list: 'creative-canvas:audio:list'
} as const

export const STUDIO_SPEECH_VOICES = ['alloy', 'nova', 'onyx', 'shimmer', 'echo', 'fable'] as const
export type StudioSpeechVoice = string
export const DEFAULT_ARK_AGENT_PLAN_SPEAKER = 'zh_female_gaolengyujie_uranus_bigtts'
export const STUDIO_SPEECH_TEXT_LIMIT = 4096

export function defaultStudioSpeechVoice (model: string | undefined, adapter?: AudioGenerationAdapter): StudioSpeechVoice {
  if (adapter === 'ark-agent-plan') return DEFAULT_ARK_AGENT_PLAN_SPEAKER
  if (model && /(?:^|\/)(?:gpt-4o-mini-tts(?:-\d{4}-\d{2}-\d{2})?|tts-1(?:-hd)?(?:-1106)?)$/i.test(model)) {
    return STUDIO_SPEECH_VOICES[0]
  }
  return ''
}

export function normalizeStudioSpeechVoice (voice: string | undefined, model: string | undefined, adapter?: AudioGenerationAdapter): StudioSpeechVoice {
  const defaultVoice = defaultStudioSpeechVoice(model, adapter)
  if (voice === undefined) return defaultVoice
  if (!voice.trim()) return ''
  if (adapter === 'ark-agent-plan' && STUDIO_SPEECH_VOICES.includes(voice as typeof STUDIO_SPEECH_VOICES[number])) {
    return defaultVoice
  }
  if (adapter !== 'ark-agent-plan' && voice === DEFAULT_ARK_AGENT_PLAN_SPEAKER) return defaultVoice
  return voice
}

export interface CreativeCanvasAudioRequest {
  id: string
  providerId: string
  model: string
  title: string
  folder?: string
  text: string
  voice: StudioSpeechVoice
}

export type CreativeCanvasAudioGeneration = Pick<CreativeCanvasAudioRequest, 'providerId' | 'model' | 'text' | 'voice'>

export interface CreativeCanvasAudioAsset {
  id: string
  title: string
  src: string
  folder?: string
  generation?: CreativeCanvasAudioGeneration
  autoRepair?: 'voice'
}

export interface CreativeCanvasAudioJob {
  id: string
  title: string
  status: 'running' | 'success' | 'error'
  error?: string
  providerId?: string
  /** The failed request is still available in this application's memory. */
  canRetry?: boolean
  repair?: 'voice'
  autoRepair?: 'voice'
}

export interface CreativeCanvasAudioLibrary {
  assets: CreativeCanvasAudioAsset[]
  runningIds: string[]
  jobs: CreativeCanvasAudioJob[]
}
