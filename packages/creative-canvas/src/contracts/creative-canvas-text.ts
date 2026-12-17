export const CANVAS_TEXT_CHANNEL = 'creative-canvas:text'

export interface CanvasTextRequest {
  providerId: string
  model: string
  instruction: string
  input: string
  /** One explicitly selected image or paused video frame for visual feedback. */
  frame?: string
}

export type CanvasTextResult = { ok: true; text: string } | { ok: false; error: string }
