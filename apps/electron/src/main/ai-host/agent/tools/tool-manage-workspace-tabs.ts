import type { WorkspaceTabControlRequest, WorkspaceTabControlResult } from '../../../../shared/workspace-control-types.js'
import type { ToolDefinition } from '../../../ai-harness/contracts.js'
import { resetImplicitPageTarget } from './tool-active-page.js'

interface ToolServices {
  requestWorkspaceTabControl?: (request: WorkspaceTabControlRequest) => Promise<WorkspaceTabControlResult>
  /** Chat conversation this run belongs to (see ToolServices in tools/index.ts). */
  conversationId?: string
}

interface ManageWorkspaceTabsArgs {
  action: string
  tab_id?: string
  kind?: string
  url?: string
  cwd?: string
  file_path?: string
}

export interface Tool {
  definition: ToolDefinition
  handler: (args: Record<string, unknown>, onProgress?: (stage: string, detail?: string) => void) => Promise<unknown>
}

const TAB_KINDS = ['folder', 'document', 'browser', 'terminal', 'project'] as const

export function toolManageWorkspaceTabs (services: ToolServices): Tool {
  return {
    definition: {
      name: 'manage_workspace_tabs',
      description: 'List, activate or close workspace tabs in this conversation. List returns ids, kinds, titles and locations, including background browser tabs and captured popups with openerTabId. Check pageState, visible, userControl and blockedDialog. For blocked confirmation or prompt, stop and ask the user to take control. Do not replay the action. Use tab_id with the page tools to target a specific tab. Activating a browser tab changes the automation target in the background. Set reveal=true only when the user requests to see or take over that tab. Activating a terminal retargets read_active_terminal and write_active_terminal. Closing a terminal ends its session. Use open_workspace_tab to create a new tab.',
      parameters: {
        type: 'object',
        properties: {
          action: {
            type: 'string',
            enum: ['list', 'activate', 'close'],
            description: 'What to do with the workspace tabs.'
          },
          reveal: {
            type: 'boolean',
            description: 'For activate only. Show this browser tab to the user on explicit request. Defaults to false.'
          },
          tab_id: {
            type: 'string',
            description: 'Exact tab id from open_workspace_tab or a previous "list" result. Wins over kind/matchers.'
          },
          kind: {
            type: 'string',
            enum: [...TAB_KINDS],
            description: 'Tab kind filter; with url/cwd/file_path it locates one specific tab, without them it targets the first tab of that kind.'
          },
          url: {
            type: 'string',
            description: 'browser only: match an existing tab by URL (same rule as open dedupe).'
          },
          cwd: {
            type: 'string',
            description: 'terminal only: match an existing terminal tab by working directory.'
          },
          file_path: {
            type: 'string',
            description: 'document only: match an existing document tab by file path.'
          }
        },
        required: ['action']
      }
    },
    handler: async (args, onProgress) => {
      const {
        action,
        tab_id: tabId,
        kind,
        url,
        cwd,
        file_path: filePath
      } = args as unknown as ManageWorkspaceTabsArgs
      if (action !== 'list' && action !== 'activate' && action !== 'close') {
        throw new Error('manage_workspace_tabs: action must be "list", "activate" or "close"')
      }
      if (kind && !(TAB_KINDS as readonly string[]).includes(kind)) {
        throw new Error(`manage_workspace_tabs: kind must be one of ${TAB_KINDS.join(', ')}`)
      }
      if (action !== 'list' && !tabId?.trim() && !kind) {
        throw new Error(`manage_workspace_tabs: ${action} requires tab_id (from a previous list) or kind`)
      }

      if (args.reveal !== undefined && (typeof args.reveal !== 'boolean' || action !== 'activate')) {
        throw new Error('manage_workspace_tabs: reveal is a boolean for activate only')
      }
      const roundTrip = services.requestWorkspaceTabControl
      if (!roundTrip) {
        throw new Error('Electron host service unavailable for manage_workspace_tabs')
      }

      const request: WorkspaceTabControlRequest = { action }
      if (args.reveal === true) request.reveal = true
      if (services.conversationId) request.conversationId = services.conversationId
      if (typeof tabId === 'string' && tabId.trim()) request.tabId = tabId.trim()
      if (typeof kind === 'string' && kind.trim()) request.kind = kind.trim()
      if (typeof url === 'string' && url.trim()) request.url = url.trim()
      if (typeof cwd === 'string' && cwd.trim()) request.cwd = cwd.trim()
      if (typeof filePath === 'string' && filePath.trim()) request.filePath = filePath.trim()

      onProgress?.(
        action === 'list' ? 'Listing workspace tabs...' : `${action === 'activate' ? 'Switching to' : 'Closing'} workspace tab...`,
        request.tabId || request.kind || ''
      )
      const result = await roundTrip(request)
      if (result.ok && action === 'activate') {
        const selected = result.tab?.id || request.tabId
        resetImplicitPageTarget(services, !result.tab || ['browser', 'project'].includes(result.tab.kind) ? selected : undefined)
      } else if (result.ok && action === 'close') {
        const active = result.tabs?.find(tab => tab.active && ['browser', 'project'].includes(tab.kind))
        resetImplicitPageTarget(services, active?.id, result.tab?.id || request.tabId)
      }
      return result
    }
  }
}
