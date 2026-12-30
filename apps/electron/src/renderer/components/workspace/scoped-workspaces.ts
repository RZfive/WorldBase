import { reactive } from 'vue'
import type { ConversationWorkspaceState } from '../../../main/settings/chat-history'
import type { WorkspaceTabControlRequest } from '../../../shared/workspace-control-types'
import type { WorkspaceTabInstance } from './tab-registry'
import { applyWorkspaceControlToSnapshot, openWorkspaceTabInSnapshot, type WorkspaceBrowserSurface } from './workspace-store'

export function createScopedWorkspaces () {
  const workspaces = reactive(new Map<string, { snapshot: ConversationWorkspaceState; visible: boolean }>())
  const browserSurfaces = reactive(new Map<string, WorkspaceBrowserSurface>())

  function register (id: string) {
    if (!workspaces.has(id)) workspaces.set(id, { snapshot: {}, visible: false })
  }

  function get (id: string) {
    return workspaces.get(id)
  }

  function tabs (id: string): WorkspaceTabInstance[] {
    return (get(id)?.snapshot.tabs ?? []).filter((tab): tab is WorkspaceTabInstance => Boolean(tab.id))
  }

  function open (id: string, kind: string, payload?: Record<string, unknown>) {
    const workspace = get(id)
    if (!workspace) return
    const activeId = workspace.snapshot.activeTabId
    openWorkspaceTabInSnapshot(workspace.snapshot, kind, payload)
    const opened = tabs(id).find(tab => tab.id === workspace.snapshot.activeTabId)
    if (kind === 'browser' && payload?.openerTabId && activeId) {
      // A site's window.open must never redirect the next implicit action.
      workspace.snapshot.activeTabId = activeId
      return opened
    }
    workspace.visible = true
    return opened
  }

  function pageTab (id: string, tabId = get(id)?.snapshot.activeTabId) {
    return tabs(id).find((tab): tab is WorkspaceTabInstance & { kind: 'browser' | 'project' } =>
      tab.id === tabId && (tab.kind === 'browser' || tab.kind === 'project'))
  }

  function popupOwner (webContentsId: number) {
    for (const [tabId, surface] of browserSurfaces) {
      if (surface.handle?.getWebContentsId?.() !== webContentsId) continue
      for (const id of workspaces.keys()) {
        if (pageTab(id, tabId)) return id
      }
    }
    return null
  }

  function control (id: string, request: WorkspaceTabControlRequest) {
    const workspace = get(id)
    const previousTabs = tabs(id)
    const { state, result } = applyWorkspaceControlToSnapshot(workspace?.snapshot, request)
    if (workspace && request.action !== 'list') {
      workspace.snapshot = state ?? { width: workspace.snapshot.width }
      workspace.visible = Boolean(state && (request.action === 'activate' || workspace.visible))
    }
    const closed = request.action === 'close' ? previousTabs.find(tab => !result.tabs?.some(remaining => remaining.id === tab.id)) : undefined
    return { result, closed }
  }

  return { register, get, tabs, open, pageTab, popupOwner, browserSurfaces, control, remove: (id: string) => workspaces.delete(id) }
}
