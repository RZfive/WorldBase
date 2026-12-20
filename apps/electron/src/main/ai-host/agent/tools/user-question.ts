import { type BrowserWindow, ipcMain } from 'electron'
import { onRendererGone } from '../../../renderer-lifetime.js'
import type { SessionState } from '../agent-core.js'

/**
 * One question presented to the user. Each question carries 1-N suggested options;
 * the renderer always shows an additional "其他" free-text fallback so the user
 * can override the suggestions even when the agent thought the list was exhaustive.
 */
export interface AskUserQuestion {
  id: string
  question: string
  options: string[]
}

/**
 * One answer returned by the user. `selectedOption` carries one of the suggested
 * options when the user picked a chip; `customAnswer` carries the free-text the
 * user typed into the "其他" box when they overrode the suggestions.
 */
export interface AskUserAnswer {
  questionId: string
  selectedOption: string | null
  customAnswer: string | null
}

/**
 * Request a batch of clarification answers from the user via an inline panel
 * above the chat input. Returns the answer list, or null if the user cancels
 * or the agent is aborted before the user replies.
 */
export async function requestUserQuestions (
  getMainWindow: (() => BrowserWindow | null) | undefined,
  getSessionState: (() => SessionState) | undefined,
  getAbortSignal: (() => AbortSignal | undefined) | undefined,
  questions: AskUserQuestion[]
): Promise<AskUserAnswer[] | null> {
  const win = getMainWindow?.() ?? null
  if (!win || win.isDestroyed() || win.webContents.isDestroyed()) return null

  return new Promise((resolve) => {
    const requestId = `ask_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`
    const conversationId = getSessionState?.().conversationId
    const sessionId = getSessionState?.().sessionId

    win.webContents.send('askUser:request', { requestId, conversationId, sessionId, questions })

    let settled = false
    type Handler = (_event: Electron.IpcMainEvent, data: { requestId: string; answers: AskUserAnswer[] | null }) => void
    let handler: Handler | null = null
    let abortSignal: AbortSignal | undefined
    let abortListener: (() => void) | null = null
    let timeout: NodeJS.Timeout | null = null
    let detach: (() => void) | undefined

    function cleanup () {
      detach?.()
      if (handler) {
        ipcMain.removeListener('askUser:response', handler)
        handler = null
      }
      if (abortSignal && abortListener) {
        abortSignal.removeEventListener('abort', abortListener)
        abortListener = null
      }
      if (timeout) {
        clearTimeout(timeout)
        timeout = null
      }
    }

    const finish = (answers: AskUserAnswer[] | null) => {
      if (settled) return
      settled = true
      cleanup()
      // The panel must not outlive the tool call: Rust abandons host tool
      // requests after its own timeout and the model keeps running, so a
      // panel left on screen would collect answers no one reads. Tell the
      // renderer to drop it whenever we settle without a user reply.
      if (answers === null && win && !win.isDestroyed() && !win.webContents.isDestroyed()) {
        try {
          win.webContents.send('askUser:cancelled', { requestId })
        } catch { /* renderer already disconnected */ }
      }
      resolve(answers)
    }

    handler = (_event, data) => {
      if (data.requestId !== requestId) return
      finish(data.answers)
    }
    ipcMain.on('askUser:response', handler)
    detach = onRendererGone(win.webContents, () => finish(null))
    if (settled) return

    abortSignal = getAbortSignal?.()
    if (abortSignal?.aborted) {
      finish(null)
      return
    }
    abortListener = () => finish(null)
    abortSignal?.addEventListener('abort', abortListener, { once: true })

    // Stay below Rust's 1800s host-tool timeout so this handler always
    // settles first and the panel never becomes a zombie.
    timeout = setTimeout(() => finish(null), 1_500_000)
  })
}
