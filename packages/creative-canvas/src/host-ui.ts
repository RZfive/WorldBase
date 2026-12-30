import type { CanvasTextRequest, CanvasTextResult } from './contracts/creative-canvas-text'
import { inject } from 'vue'
import type { Component, InjectionKey, Ref } from 'vue'
import type { CanvasAgentEvent, CanvasAgentRequest, CanvasAgentResult, CanvasAgentToolResult } from './contracts/creative-canvas-agent'
import type { CreativeCanvasAudioAsset, CreativeCanvasAudioJob, CreativeCanvasAudioLibrary, CreativeCanvasAudioRequest } from './contracts/creative-canvas-audio'
import type { CreativeCanvasVideoJob, CreativeCanvasVideoRequest } from './contracts/creative-canvas-video'
import type { GenerationProvider } from './contracts/generation-models'
import type { ImageLibraryData, ImageLibraryFolderCard, ImageLibraryPage, ImageLibraryQuery, ImageStudioGenerateRequest, ImageStudioGenerateResponse, ImageStudioTask } from './contracts/image-studio-types'
import type { StudioImageQueue } from './studio-image-queue.ts'

export { createStudioImageQueue, type StudioImageQueue } from './studio-image-queue.ts'
export { deliverCanvas, readCanvas } from './desktop-canvas.ts'
export type { StudioLanguageModelOption, StudioModelOption } from './ui/image-studio-utils'
export type { CanvasConversationTurn } from './document'

export interface CanvasProviderOption extends GenerationProvider {
  activeModel: string
  temperature?: number
  modelTuning?: Record<string, { active: string; choices: string[] }>
}

export interface CanvasProvidersConfig {
  providers: CanvasProviderOption[]
  activeProviderId: string
  enabledProviderIds: string[]
}

type FileOperationResult = { success?: boolean; canceled?: boolean; filePath?: string }
type ExportResult = FileOperationResult & { count?: number; failed?: number; error?: string }

export interface CanvasServices {
  getProviders: () => Promise<CanvasProvidersConfig>
  onProvidersChanged: (callback: (config: CanvasProvidersConfig) => void) => () => void
  requestCanvasText: (request: CanvasTextRequest) => Promise<CanvasTextResult>
  runCreativeCanvasAgent: (request: CanvasAgentRequest, onEvent: (event: CanvasAgentEvent) => CanvasAgentToolResult | void | Promise<CanvasAgentToolResult | void>) => Promise<CanvasAgentResult>
  stopCreativeCanvasAgent: (id: string) => Promise<void>
  generateStudioImage: (request: ImageStudioGenerateRequest) => Promise<ImageStudioGenerateResponse>
  submitCreativeCanvasVideo: (request: CreativeCanvasVideoRequest) => Promise<CreativeCanvasVideoJob>
  listCreativeCanvasVideos: () => Promise<CreativeCanvasVideoJob[]>
  retryCreativeCanvasVideo: (id: string, repair?: CreativeCanvasVideoJob['repair']) => Promise<CreativeCanvasVideoJob>
  retryCreativeCanvasAudio: (id: string, repair?: CreativeCanvasAudioJob['repair']) => Promise<CreativeCanvasAudioAsset>
  generateCreativeCanvasAudio: (request: CreativeCanvasAudioRequest) => Promise<CreativeCanvasAudioAsset>
  listCreativeCanvasAudio: () => Promise<CreativeCanvasAudioLibrary>
  saveImageToFile: (dataUrl: string, defaultName?: string) => Promise<FileOperationResult>
  queryImageLibrary: (query: ImageLibraryQuery) => Promise<ImageLibraryPage>
  getImageLibraryData: (id: string) => Promise<ImageLibraryData | null>
  deleteImageLibrary: (ids: string[]) => Promise<{ removed: number }>
  setImageLibraryFolder: (ids: string[], folder?: string) => Promise<{ updated: number }>
  setImageLibraryTags: (id: string, tags: string[]) => Promise<{ ok: boolean }>
  listImageLibraryFolders: () => Promise<ImageLibraryFolderCard[]>
  createImageLibraryFolder: (name: string) => Promise<ImageLibraryFolderCard[]>
  exportImageLibraryFolder: (folder: string) => Promise<ExportResult>
  exportSelectedLibraryImages: (ids: string[]) => Promise<ExportResult>
  renameImageLibraryFolder: (oldName: string, newName: string) => Promise<{ updated: number }>
  deleteImageLibraryFolder: (folder: string) => Promise<{ updated: number }>
  onImageLibraryChanged: (callback: (payload: { source?: string }) => void) => () => void
  optimizeImagePrompt: (request: { providerId: string; model: string; prompt: string; isNegative?: boolean }) => Promise<{ ok: boolean; optimizedPrompt?: string; error?: string }>
  drainPendingStudioImageTasks: () => Promise<ImageStudioGenerateRequest[]>
  loadStudioImageTasks: () => Promise<ImageStudioTask[]>
  saveStudioImageTasks: (tasks: ImageStudioTask[]) => Promise<void>
  onStudioImageTasksAdded: (callback: (payload: { count: number }) => void) => () => void
}

export interface CanvasHost {
  ui: Record<
    'CanvasTranscriptTurn' | 'ChatInput' | 'ProviderModelDropdown' | 'UiButton' | 'UiButtonGroup' | 'UiCollapsible' | 'UiCollapsibleContent' |
    'UiCollapsibleTrigger' | 'UiDialogFrame' | 'UiDialogSurface' |
    'UiFloatingSurface' | 'UiIcon' | 'UiIconText' | 'UiInput' | 'UiNativeSelect' | 'UiNumberStepper' |
    'UiPopover' | 'UiPopoverContent' | 'UiPopoverTrigger' | 'UiRadio' | 'UiScrollArea' | 'UiTextarea',
    Component
  > & { CanvasAgentAttention?: Component }
  services: Partial<CanvasServices>
  /** When supplied, the host owns the queue across workbench mounts. */
  imageQueue?: StudioImageQueue
  /** Optional host acknowledgment while the task queue is actually visible. */
  observeQueue?: () => () => void
}

export const canvasHostKey: InjectionKey<CanvasHost> = Symbol('creative-canvas-host')
export const studioPageActiveKey: InjectionKey<Readonly<Ref<boolean>>> = Symbol('studio page active')

export function useCanvasHost (): CanvasHost {
  const host = inject(canvasHostKey)
  if (!host) throw new Error('Creative Canvas host was not provided')
  return host
}
