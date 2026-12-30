import type { BrowserAutomationDownloads } from './page-automation-types.js'

export interface BrowserUploadRequest {
  requestId: string
  webContentsId: number
  origin: string
  selector: string
  files: string[]
}

export interface BrowserUploadResult {
  ok: boolean
  files?: string[]
  error?: string
}

export interface BrowserDialogBlocked {
  webContentsId: number
  type: 'alert' | 'confirm' | 'prompt'
  origin: string
}

export type BrowserSitePrompt =
  | { requestId: string; cancelled: true }
  | { requestId: string; cancelled: false; origin: string; question: string; defaultValue: string }

export interface BrowserControlAPI {
  onPageAutomationCancel: (callback: (payload: { requestId: string }) => void) => () => void
  uploadBrowserFiles: (request: BrowserUploadRequest) => Promise<BrowserUploadResult>
  cancelBrowserUpload: (requestId: string) => void
  getBrowserDownloads: (webContentsId: number) => Promise<BrowserAutomationDownloads>
  setBrowserManualControl: (webContentsId: number, manual: boolean) => Promise<void>
  onBrowserDialogBlocked: (callback: (payload: BrowserDialogBlocked) => void) => () => void
  onBrowserSitePrompt: (callback: (payload: BrowserSitePrompt) => void) => () => void
  answerBrowserSitePrompt: (requestId: string, value: string | null) => void
}
