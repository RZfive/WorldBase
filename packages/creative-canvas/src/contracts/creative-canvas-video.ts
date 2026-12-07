/** Shared IPC and playback contract for Creative Canvas Seedance video jobs. */

export const CREATIVE_CANVAS_VIDEO_SCHEME = 'creative-video'

export const CREATIVE_CANVAS_VIDEO_CHANNELS = {
  submit: 'creative-canvas:video:submit',
  list: 'creative-canvas:video:list',
  retry: 'creative-canvas:video:retry'
} as const

export type CreativeCanvasVideoStatus = 'queued' | 'running' | 'success' | 'error'

/** A renderer request accepted by the main-process video job service. */
export interface CreativeCanvasVideoRequest {
  id: string
  projectId: string
  nodeId: string
  providerId: string
  model: string
  prompt: string
  sourceDataUrl: string
  duration?: number
}

/** Durable public state of one Creative Canvas video job. */
export interface CreativeCanvasVideoJob {
  id: string
  projectId: string
  nodeId: string
  status: CreativeCanvasVideoStatus
  remoteId?: string
  src?: string
  error?: string
}

export function buildCreativeCanvasVideoAssetUrl (assetId: string): string {
  return `${CREATIVE_CANVAS_VIDEO_SCHEME}://asset/${encodeURIComponent(assetId)}`
}
