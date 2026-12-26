import type { WorkspaceTabDefinition } from './tab-registry'

export const MIN_CHAT_MAIN_WIDTH = 360
export const MIN_WORKSPACE_WIDTH = 300
export const DEFAULT_WORKSPACE_WIDTH = 480
// A fresh managed team needs room for two levels and legible edge labels.
// This is a display preference only. The shared split remains untouched.
export const TEAM_WORKSPACE_WIDTH = 732
export function teamWorkspaceWidth (requested: number, onlyTeam: boolean, resized: boolean) {
  return onlyTeam && !resized && requested === DEFAULT_WORKSPACE_WIDTH ? TEAM_WORKSPACE_WIDTH : requested
}
export const MAX_WORKSPACE_WIDTH = 7680

type WidthDefinition = Pick<WorkspaceTabDefinition, 'minWidth' | 'maxWidth' | 'defaultWidth'>

/** The preferred width survives a narrow window or an expanding sidebar. Only an
 * explicit divider adjustment should replace it with the current visible width. */
export function workspaceWidths (
  requested: number,
  hostWidth: number,
  definition?: WidthDefinition | null,
  compact = false
) {
  const minimum = compact ? 260 : (definition?.minWidth ?? MIN_WORKSPACE_WIDTH)
  const maximum = definition?.maxWidth ?? MAX_WORKSPACE_WIDTH
  const fallback = compact ? 360 : (definition?.defaultWidth ?? DEFAULT_WORKSPACE_WIDTH)
  const preferred = Math.min(maximum, Math.max(minimum,
    Number.isFinite(requested) && requested > 0 ? Math.round(requested) : fallback))
  // The host excludes the dock and conversation list. Before mount and while
  // hidden its width is unknown, so use the preferred size until measured.
  const available = hostWidth > 0 ? Math.round(hostWidth) : maximum + MIN_CHAT_MAIN_WIDTH
  const max = Math.min(maximum, Math.max(compact ? minimum : 0, available - MIN_CHAT_MAIN_WIDTH))
  const min = Math.min(minimum, max)
  return { min, max, preferred, width: Math.min(max, preferred) }
}
