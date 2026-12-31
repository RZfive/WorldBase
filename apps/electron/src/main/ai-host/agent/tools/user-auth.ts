import { automaticallyApproves } from '../../../../shared/conversation-metadata.js'
import { randomUUID } from 'node:crypto'
import { type BrowserWindow, ipcMain } from 'electron'
import { onRendererGone } from '../../../renderer-lifetime.js'
import type { AuthRequestPayload, AuthReviewStatus } from '../../../../shared/agent-workspace-types.js'
import { BOT_DECISION_TIMEOUT_MS, isBotWorkspaceId } from '../../../../shared/bot-workspace.js'
import type { SessionState } from '../agent-core.js'

/**
 * Request a sudo password from the user via an inline conversation block.
 * Returns the password string the user typed, or null if cancelled / aborted.
 * The password is never forwarded to the AI model.
 */
export async function requestSudoPassword (
  getMainWindow: (() => BrowserWindow | null) | undefined,
  getSessionState: (() => SessionState) | undefined,
  getAbortSignal: (() => AbortSignal | undefined) | undefined,
  command: string
): Promise<string | null> {
  const win = getMainWindow?.() ?? null
  if (!win || win.isDestroyed() || win.webContents.isDestroyed() || getAbortSignal?.()?.aborted ||
    automaticallyApproves(getSessionState?.().authMode)) return null

  return new Promise((resolve) => {
    const requestId = 'sudo_' + randomUUID()
    const conversationId = getSessionState?.().conversationId
    const sessionId = getSessionState?.().sessionId

    win.webContents.send('auth:sudo-request', { requestId, conversationId, sessionId, command })

    let settled = false
    type SudoResponseHandler = (_event: Electron.IpcMainEvent, data: { requestId: string; password: string | null }) => void
    let handler: SudoResponseHandler | null = null
    let abortSignal: AbortSignal | undefined
    let abortListener: (() => void) | null = null
    let detach: (() => void) | undefined

    function cleanup () {
      detach?.()
      if (handler) {
        ipcMain.removeListener('auth:sudo-response', handler)
        handler = null
      }
      if (abortSignal && abortListener) {
        abortSignal.removeEventListener('abort', abortListener)
        abortListener = null
      }
    }

    const finish = (password: string | null) => {
      if (settled) return
      settled = true
      cleanup()
      resolve(password)
    }

    handler = (_event, data) => {
      if (_event.sender !== win.webContents || _event.senderFrame !== win.webContents.mainFrame || data?.requestId !== requestId) return
      finish(typeof data.password === 'string' ? data.password : null)
    }
    ipcMain.on('auth:sudo-response', handler)
    detach = onRendererGone(win.webContents, () => finish(null))
    if (settled) return

    abortSignal = getAbortSignal?.()
    if (abortSignal?.aborted) {
      finish(null)
      return
    }
    abortListener = () => finish(null)
    abortSignal?.addEventListener('abort', abortListener, { once: true })
  })
}

/** High-risk host tools and explicit rule prompts always require the person in review mode. */
export async function requestUserAuth (
  getMainWindow: (() => BrowserWindow | null) | undefined,
  getSessionState: (() => SessionState) | undefined,
  getAbortSignal: (() => AbortSignal | undefined) | undefined,
  title: string,
  detail: string,
  manualOnly = false
): Promise<boolean> {
  const win = getMainWindow?.()
  if (!win) return false
  const { sessionId, conversationId } = getSessionState?.() ?? {}
  return await waitForToolAuthorization({
    win,
    request: { requestId: 'auth_' + randomUUID(), conversationId, sessionId, title, detail, ...(manualOnly ? { reviewStatus: 'manual' as const } : {}) },
    signal: getAbortSignal?.(),
    mode: () => getSessionState?.().authMode ?? 'strict'
  })
}

interface ToolAuthorization {
  win: BrowserWindow
  request: AuthRequestPayload
  signal?: AbortSignal
  mode?: () => SessionState['authMode']
  onStatus?: (listener: (status: AuthReviewStatus & { approved?: boolean }) => void) => void
  onWaiting?: (pending: () => boolean) => void
}

/** One decision per request, even when the person answers while a review is running. */
export function waitForToolAuthorization ({
  win, request, signal, mode, onStatus, onWaiting
}: ToolAuthorization): Promise<boolean> {
  if (signal?.aborted || win.isDestroyed() || win.webContents.isDestroyed()) return Promise.resolve(false)
  return new Promise(resolve => {
    const { requestId } = request
    const sender = win.webContents
    const manualOnly = request.windowsElevation || request.reviewStatus === 'manual'
    let settled = false
    let poll: ReturnType<typeof setInterval> | undefined
    let deadline: ReturnType<typeof setTimeout> | undefined
    let displayed: AuthReviewStatus | undefined
    let waitingNotified = false
    let detach: (() => void) | undefined

    const finish = (approved: boolean) => {
      if (settled) return
      settled = true
      if (poll) clearInterval(poll)
      if (deadline) clearTimeout(deadline)
      ipcMain.removeListener('auth:response', onResponse)
      win.removeListener('closed', cancel)
      detach?.()
      signal?.removeEventListener('abort', cancel)
      const allow = approved && !signal?.aborted && !win.isDestroyed() && !sender.isDestroyed()
      try {
        if (!sender.isDestroyed()) sender.send('auth:resolved', { requestId, approved: allow })
      } catch {
        resolve(false)
        return
      }
      resolve(allow)
    }
    const cancel = () => finish(false)
    const onResponse = (event: Electron.IpcMainEvent, payload: { requestId?: string; approved?: boolean }) => {
      if (event.sender !== sender || event.senderFrame !== sender.mainFrame || payload?.requestId !== requestId) return
      // A response for the previous mode can arrive before the next poll.
      finish(payload.approved === true && !(request.windowsElevation && automaticallyApproves(mode?.())))
    }
    const display = (reviewStatus?: AuthReviewStatus['reviewStatus'], reviewReason?: AuthReviewStatus['reviewReason']) => {
      if (settled || (displayed && displayed.reviewStatus === reviewStatus && displayed.reviewReason === reviewReason)) return
      displayed = { reviewStatus, reviewReason }
      try {
        sender.send('auth:request', { ...request, ...displayed })
      } catch {
        cancel()
      }
      if (!settled && !waitingNotified && reviewStatus !== 'reviewing') {
        waitingNotified = true
        onWaiting?.(() => !settled)
      }
    }
    ipcMain.on('auth:response', onResponse)
    win.once('closed', cancel)
    detach = onRendererGone(sender, cancel)
    if (settled) return
    signal?.addEventListener('abort', cancel, { once: true })
    // Bot runs can start unattended and hold a per-goal run lock. Use the
    // same deadline as ask_user, even if the renderer never mounts the card.
    if (isBotWorkspaceId(request.conversationId)) {
      deadline = setTimeout(cancel, BOT_DECISION_TIMEOUT_MS)
      deadline.unref?.()
    }
    if (mode) {
      // Legacy and host-owned prompts follow the current session. "manual"
      // only describes how to present the request outside of auto mode.
      // The OS elevation prompt is never a tool-level grant.
      const sync = () => {
        const current = mode()
        if (automaticallyApproves(current)) return finish(!request.windowsElevation)
        display(manualOnly || current === 'review' ? 'manual' : undefined)
      }
      sync()
      if (!settled) poll = setInterval(sync, 200)
    } else if (request.windowsElevation) {
      // A managed elevation can only be approved by the originating renderer.
      display('manual')
      onStatus?.(status => {
        if (typeof status.approved === 'boolean') cancel()
      })
    } else {
      display(request.reviewStatus, request.reviewReason)
      onStatus?.(status => {
        if (typeof status.approved === 'boolean') finish(status.approved)
        else display(status.reviewStatus, status.reviewReason)
      })
    }
  })
}
