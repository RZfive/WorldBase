import { randomUUID } from 'node:crypto'
import { ipcMain, type BrowserWindow, type IpcMainEvent } from 'electron'
import type { ScheduledTaskPermission } from '../../shared/scheduled-task-permission.js'
import { onRendererGone } from '../renderer-lifetime.js'

interface PermissionRequest {
  requestKind: string
  streamId: string
  payload: Record<string, unknown>
  signal?: AbortSignal
}

interface Pending {
  scheduleId: string
  conversationId: string
  card: Omit<ScheduledTaskPermission, 'pendingCount'>
  finish: (approved: boolean) => void
}

const MAX_WAIT_MS = 5 * 60 * 1000

function nonempty (value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0
}

/** Only the first request is visible and actionable. Chat approvals, review
 * modes and session-wide grants never participate in these decisions. */
export class ScheduledTaskPermissions {
  private readonly queue = new Map<string, Pending>()
  private owner?: BrowserWindow
  private detach?: () => void

  async handle (win: BrowserWindow | null, request: PermissionRequest): Promise<{ approved: boolean }> {
    const { requestKind, streamId, payload, signal } = request
    const { permissionId, scheduleId, conversationId, taskName, toolName, argsSummary, deadlineMs } = payload
    const denied = { approved: false }
    if (!nonempty(permissionId) || !nonempty(scheduleId) || !nonempty(conversationId) ||
        streamId !== 'worldbase-scheduler-' + scheduleId) return denied
    const pending = this.queue.get(permissionId)
    if (requestKind === 'scheduler.permissionClosed') {
      if (pending && pending.scheduleId === scheduleId && pending.conversationId === conversationId) {
        pending.finish(false)
      }
      return denied
    }
    if (requestKind !== 'scheduler.permission' || pending || signal?.aborted ||
        !win || win.isDestroyed() || win.webContents.isDestroyed() ||
        !nonempty(taskName) || !nonempty(toolName) || typeof argsSummary !== 'string' ||
        typeof deadlineMs !== 'number' || !Number.isSafeInteger(deadlineMs) || deadlineMs <= 0) return denied

    if (this.owner && this.owner !== win) this.cancelAll()
    if (!this.owner) this.attach(win)
    const wait = Math.min(deadlineMs, MAX_WAIT_MS)
    const card = { cardId: randomUUID(), taskName, toolName, argsSummary, expiresAt: Date.now() + wait }
    return await new Promise(resolve => {
      const cancel = () => finish(false)
      const finish = (approved: boolean) => {
        if (this.queue.get(permissionId)?.card !== card) return
        this.queue.delete(permissionId)
        clearTimeout(timer)
        signal?.removeEventListener('abort', cancel)
        // Retire the card before returning the one-use decision to Rust.
        const delivered = this.publish()
        resolve({ approved: approved && delivered && !signal?.aborted && Date.now() < card.expiresAt })
      }
      const timer = setTimeout(cancel, wait)
      timer.unref?.()
      this.queue.set(permissionId, { scheduleId, conversationId, card, finish })
      signal?.addEventListener('abort', cancel, { once: true })
      this.publish()
    })
  }

  private attach (win: BrowserWindow) {
    this.owner = win
    const sender = win.webContents
    const owns = (event: IpcMainEvent) => !win.isDestroyed() && !sender.isDestroyed() &&
      event.sender === sender && event.senderFrame === sender.mainFrame
    const respond = (event: IpcMainEvent, reply?: { cardId?: string; approved?: boolean }) => {
      if (!owns(event)) return
      const first = this.queue.values().next().value
      if (first && first.card.cardId === reply?.cardId) first.finish(reply.approved === true)
    }
    // The scheduler can fire before the main window has mounted its listener.
    const subscribe = (event: IpcMainEvent, mounted: boolean) => {
      if (!owns(event)) return
      if (mounted) this.publish()
      else this.cancelAll()
    }
    ipcMain.on('scheduler:permissionResponse', respond)
    ipcMain.on('scheduler:permissionListener', subscribe)
    win.once('closed', this.cancelAll)
    const release = onRendererGone(sender, this.cancelAll)
    this.detach = () => {
      this.owner = undefined
      this.detach = undefined
      release()
      win.removeListener('closed', this.cancelAll)
      ipcMain.removeListener('scheduler:permissionResponse', respond)
      ipcMain.removeListener('scheduler:permissionListener', subscribe)
    }
  }

  private cancelAll = () => {
    this.detach?.()
    for (const item of this.queue.values()) item.finish(false)
  }

  private publish (): boolean {
    const win = this.owner
    if (!win) return false
    const first = this.queue.values().next().value
    try {
      if (win.isDestroyed() || win.webContents.isDestroyed()) {
        this.cancelAll()
        return false
      }
      win.webContents.send('scheduler:permissionChanged', first
        ? { ...first.card, pendingCount: this.queue.size } : null)
    } catch {
      this.cancelAll()
      return false
    }
    if (!first) this.detach?.()
    return true
  }
}
