import { pageTextForModel } from '../../shared/page-automation-security.js'
import type { ActiveSurfaceContext } from './types.js'
import { isLightAppId } from '../../shared/lightapps.js'
import type { ActiveCodeViewContext } from '../../shared/folder-workspace-types.js'
import type { ActivePageAutomationContext } from '../../shared/page-automation-types.js'
import type { ActiveTerminalContext } from '../../shared/terminal-types.js'

// Send only the live facts. The Rust catalog supplies tool guidance and
// places these snapshots outside its stable prompt prefix.
export function activeSurfaceContext (
  page?: ActivePageAutomationContext, terminal?: ActiveTerminalContext,
  code?: ActiveCodeViewContext, lightAppId?: string
): ActiveSurfaceContext | undefined {
  if (!page && !terminal && isLightAppId(lightAppId)) return { lightAppId }
  if (!page && !terminal && !code?.filePath) return undefined
  return {
    page: page ? JSON.stringify({
      kind: page.kind,
      title: page.title && pageTextForModel(page.title).slice(0, 200),
      url: page.url && pageTextForModel(page.url).slice(0, 1024),
      tab_id: page.appId?.startsWith('wsb-') ? page.appId.slice(4) : undefined
    }) : undefined,
    terminal: terminal ? JSON.stringify({ cwd: terminal.cwd }) : undefined,
    code: code?.filePath ? JSON.stringify({
      file: code.filePath, lines: code.lineCount, truncated: code.truncated, selection: code.selection
    }) : undefined
  }
}
