import type { DesktopActivity, DesktopPreferences, DesktopTarget } from '../../src/shared/desktop-notifications.js'

export function validDesktopShortcut (value: string, platform: string): boolean {
  if (!value) return true
  const parts = value.split('+')
  const key = parts.pop()!
  return /^[A-Z0-9]$/.test(key) && parts.some(part => part !== 'Shift') &&
    parts.every(part => part === 'Control' || part === 'Alt' || part === 'Shift' || (platform === 'darwin' && part === 'Command')) &&
    new Set(parts).size === parts.length
}

export function desktopPreferences (input: unknown, priorNotifications: boolean, platform: string): DesktopPreferences {
  const value = (input && typeof input === 'object' ? input : {}) as Record<string, unknown>
  const bool = (key: string, fallback: boolean) => typeof value[key] === 'boolean' ? value[key] : fallback
  return {
    badge: bool('badge', true), tray: bool('tray', true), background: bool('background', false),
    showTitles: bool('showTitles', false), notifyWaiting: bool('notifyWaiting', priorNotifications),
    notifyFailure: bool('notifyFailure', priorNotifications),
    quietUntil: typeof value.quietUntil === 'number' && Number.isSafeInteger(value.quietUntil)
      ? Math.max(0, value.quietUntil) : 0,
    shortcut: typeof value.shortcut === 'string' && validDesktopShortcut(value.shortcut, platform) ? value.shortcut : ''
  }
}

export function validTarget (target: unknown): target is DesktopTarget {
  const obj = target as DesktopTarget | undefined
  return Boolean(obj && ['conversation', 'group', 'bot', 'report', 'settings', 'studio'].includes(obj.kind) &&
    typeof obj.id === 'string' && obj.id.length <= 512 &&
    (obj.receiptId === undefined || (typeof obj.receiptId === 'string' && obj.receiptId.length <= 512)) &&
    (obj.reportId === undefined || (typeof obj.reportId === 'string' && obj.reportId.length <= 512)))
}

/** The main window publishes activity metadata only, never raw tool or message objects. */
export function chatActivities (input: unknown): DesktopActivity[] {
  if (!Array.isArray(input)) return []
  const output: DesktopActivity[] = []
  for (const row of input) {
    if (!validTarget(row?.target) || !row.target.id ||
      !['conversation', 'group', 'bot'].includes(row.target.kind) || typeof row.title !== 'string') continue
    output.push({
      target: { kind: row.target.kind, id: row.target.id },
      title: row.title.slice(0, 160),
      attention: ['auth', 'password', 'ask', 'intervention'].includes(row.attention) ? row.attention : undefined,
      unread: row.unread === true, running: row.running === true, mentioned: row.mentioned === true,
      failed: row.failed === true,
      detail: typeof row.detail === 'string' ? row.detail.slice(0, 80) : undefined,
      startedAt: Number.isFinite(row.startedAt) ? row.startedAt : undefined,
      updatedAt: Number.isFinite(row.updatedAt) ? row.updatedAt : undefined
    })
  }
  return output
}

export type DesktopAlert = 'waiting' | 'mention' | 'completed' | 'failed' | 'digest' | 'test'
const alertMessages = {
  waiting: ['有一项操作在等你处理', 'Your input is needed'],
  mention: ['有人在群里提到了你', 'You were mentioned in a group'],
  completed: ['任务已完成，点击查看结果', 'Task completed. Open the result.'],
  failed: ['任务未完成，点击查看详情', 'Task did not finish. Open details.'],
  digest: ['多项任务已结束，点击查看动态', 'Several tasks have finished. View activity.'],
  test: ['桌面通知已开启', 'Desktop notifications are working']
}

export function notificationCopy (kind: DesktopAlert, chinese: boolean, optionalTitle?: string) {
  // Do not treat a user prompt, URL, filesystem path, command or credential as a preview.
  const safe = optionalTitle?.trim()
  const title = safe && safe.length <= 50 && /^[\p{L}\p{N}，。？！、 ·（）()_-]+$/u.test(safe) &&
    !/(?:password|token|secret|api.?key|密钥|密码|口令|^sk-|^sudo |[a-z0-9]{20})/i.test(safe)
    ? safe : 'WorldBase'
  return { title, body: alertMessages[kind][chinese ? 0 : 1] }
}
