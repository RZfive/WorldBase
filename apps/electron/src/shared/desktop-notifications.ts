import type { ThemePalette } from './theme-palette.js'

/** Only navigation and presentation data cross the boundary to the status panel. */
export interface DesktopTarget {
  kind: 'conversation' | 'group' | 'bot' | 'report' | 'settings' | 'studio'
  id: string
  reportId?: string
  receiptId?: string
  refresh?: boolean
}

/** Only the main process can initiate a Bot proposal. Never publish the
 * objective to the status panel, activity snapshots, or notification history. */
export type DesktopOpenRequest = DesktopTarget | { kind: 'bot-create'; objective: string }

export interface DesktopActivity {
  target: DesktopTarget
  title: string
  attention?: 'auth' | 'password' | 'ask' | 'intervention'
  unread?: boolean
  mentioned?: boolean
  running?: boolean
  failed?: boolean
  detail?: string
  updatedAt?: number
  startedAt?: number
}

export interface DesktopPreferences {
  badge: boolean
  tray: boolean
  background: boolean
  quietUntil: number
  shortcut: string
  showTitles: boolean
  notifyWaiting: boolean
  notifyFailure: boolean
}

export interface DesktopQuickChat {
  id: string
  turnId: string
  messages: { role: 'user' | 'assistant'; text: string }[]
  running: boolean
  error?: string
  unsaved?: boolean
}

export interface DesktopSnapshot {
  preferences: DesktopPreferences
  platform: 'darwin' | 'win32' | 'linux'
  locale: 'zh-CN' | 'en-US'
  theme: 'system' | 'light' | 'dark'
  themePalette: ThemePalette
  rows: DesktopActivity[]
  badgeCount: number
  attentionCount: number
  unreadCount: number
  runningCount: number
  /** Only the dedicated quick panel receives message text. */
  quick?: DesktopQuickChat
}

interface DesktopControls {
  getState(): Promise<DesktopSnapshot>
  configure(patch: Partial<DesktopPreferences>): Promise<DesktopSnapshot>
  onChange(callback: (state: DesktopSnapshot) => void): () => void
}

export interface DesktopNotificationsAPI extends DesktopControls {
  publish(rows: DesktopActivity[], visibleId: string | null): void
  onOpen(callback: (target: DesktopOpenRequest) => void): () => void
  onHistoryChanged(callback: (id: string) => void): () => void
  show(mode: 'tasks' | 'chat'): void
  test(): void
  openSystemSettings(): Promise<void>
  viewed(target: DesktopTarget): void
}

export interface DesktopPanelAPI extends DesktopControls {
  onVisible(callback: (visible: boolean, mode: 'tasks' | 'chat') => void): () => void
  hide(): void
  resize(height: number, composer?: readonly [x: number, bottom: number, width: number, height: number]): void
  open(target: DesktopTarget): void
  send(text: string, conversationId?: string): Promise<void>
  retrySave(id: string, turnId: string): Promise<void>
  read(conversationId: string, turnId: string): void
}

export function desktopTargetKey (target: DesktopTarget): string {
  return target.kind + ':' + target.id
}

export function desktopGroup (item: DesktopActivity): 'attention' | 'unread' | 'running' | undefined {
  if (item.attention) return 'attention'
  if (item.unread || item.mentioned) return 'unread'
  if (item.running) return 'running'
}

/** Count destinations, never the sum of individual triggers or subagent runs. */
export function mergeDesktopActivities (rows: DesktopActivity[]): DesktopActivity[] {
  const active = new Map<string, DesktopActivity>()
  for (const item of rows) {
    if (!desktopGroup(item)) continue
    const key = desktopTargetKey(item.target)
    const other = active.get(key)
    if (!other) {
      active.set(key, item)
      continue
    }
    const [newer, older] = (item.updatedAt ?? 0) >= (other.updatedAt ?? 0) ? [item, other] : [other, item]
    // A new run or approval may coexist with an unopened result. Preserve
    // its exact destination until the corresponding receipt is acknowledged.
    const result = [newer, older].find(row => row.unread &&
      (row.target.reportId || row.target.receiptId || row.target.refresh))
    active.set(key, {
      ...newer,
      target: result?.target ?? newer.target,
      failed: result?.failed ?? (newer.unread ? newer.failed : older.failed),
      title: newer.title || older.title,
      attention: newer.attention ?? older.attention,
      mentioned: newer.mentioned || older.mentioned,
      unread: newer.unread || older.unread,
      running: newer.running || older.running,
      detail: newer.detail || older.detail,
      startedAt: newer.startedAt ?? older.startedAt
    })
  }
  return [...active.values()].sort((a, b) => (b.updatedAt ?? 0) - (a.updatedAt ?? 0))
}

export function desktopCounts (rows: DesktopActivity[]) {
  const counts = { attentionCount: 0, unreadCount: 0, runningCount: 0, badgeCount: 0 }
  for (const row of mergeDesktopActivities(rows)) {
    const group = desktopGroup(row)
    if (group === 'attention') counts.attentionCount++
    if (group === 'unread') counts.unreadCount++
    if (group === 'running') counts.runningCount++
  }
  counts.badgeCount = counts.attentionCount + counts.unreadCount
  return counts
}
