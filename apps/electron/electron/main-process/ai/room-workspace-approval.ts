import { ipcMain, type IpcMainEvent, type WebContents } from 'electron'
import { randomUUID } from 'node:crypto'
import { offerTeamReview } from '../../../src/main/teams/phone.js'
import type { TeamApproval } from '../../../src/main/teams/local.js'
import type { AuthRequestPayload, RoomApprovalRequest } from '../../../src/shared/agent-workspace-types.js'

export async function requestRoomWorkspaceApproval (
  sender: WebContents,
  sessionId: string,
  conversationId: string | undefined,
  approval: RoomApprovalRequest | TeamApproval,
  signal: AbortSignal,
  pendingRoomGrants?: Set<() => void>,
  onAutomatic?: () => void
): Promise<boolean> {
  if (sender.isDestroyed() || signal.aborted) return false
  const request: AuthRequestPayload = {
    requestId: randomUUID(),
    sessionId,
    conversationId,
    ...(approval.purpose === 'team_package'
      ? { purpose: approval.purpose, title: approval.title, detail: approval.detail }
      : approval)
  }
  return await new Promise<boolean>(resolve => {
    let settled = false
    let revoke: (() => void) | undefined
    let unwatch: (() => void) | undefined
    const finish = (approved: boolean, mobile = false): boolean => {
      if (settled) return false
      settled = true
      unwatch?.()
      revoke?.()
      ipcMain.removeListener('auth:response', onResponse)
      sender.removeListener('destroyed', cancel)
      sender.removeListener('render-process-gone', cancel)
      sender.removeListener('did-start-navigation', onNavigation)
      sender.removeListener('did-navigate', cancel)
      signal.removeEventListener('abort', cancel)
      try {
        if (sender.isDestroyed() || signal.aborted) {
          if (!sender.isDestroyed()) sender.send('auth:resolved', { requestId: request.requestId, approved: false })
          resolve(false)
          return false
        }
        sender.send('auth:resolved', { requestId: request.requestId, approved })
        if (mobile && approval.purpose === 'team_package') approval.fromPhone?.()
        resolve(approved)
        return true
      } catch {
        resolve(false)
        return false
      }
    }
    const cancel = () => finish(false)
    const onNavigation = (details: { isMainFrame: boolean; isSameDocument: boolean }) => {
      if (details.isMainFrame && !details.isSameDocument) cancel()
    }
    const onResponse = (event: IpcMainEvent, payload?: { requestId?: string; approved?: boolean }) => {
      if (event.sender !== sender || payload?.requestId !== request.requestId ||
        event.senderFrame !== sender.mainFrame) return
      finish(payload.approved === true)
    }
    ipcMain.on('auth:response', onResponse)
    sender.once('destroyed', cancel)
    sender.once('render-process-gone', cancel)
    sender.on('did-start-navigation', onNavigation)
    sender.once('did-navigate', cancel)
    signal.addEventListener('abort', cancel, { once: true })
    try {
      if (approval.purpose === 'team_package') {
        unwatch = approval.onPolicyGrant?.(() => finish(true))
      } else if (pendingRoomGrants) {
        const grant = () => {
          if (finish(true)) onAutomatic?.()
        }
        pendingRoomGrants.add(grant)
        unwatch = () => { pendingRoomGrants.delete(grant) }
      }
      if (approval.purpose === 'team_package' && approval.phoneReview) {
        revoke = offerTeamReview(approval.title, approval.phoneReview, allowed => finish(allowed, true))
      }
      sender.send('auth:request', request)
    } catch {
      cancel()
    }
  })
}
