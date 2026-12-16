import { t } from '../i18n/main-i18n.js'

const KEYS = new Set(['Enter', 'Tab', 'Escape', 'Backspace', 'Delete', 'Left', 'Right', 'Up', 'Down', 'Space', 'Home', 'End', 'PageUp', 'PageDown'])

export function isComputerTool (name: unknown): name is 'computer_observe' | 'computer_action' {
  return name === 'computer_observe' || name === 'computer_action'
}

function displayScope (desktop: boolean): string {
  return t(desktop ? 'chatUi.computerTools.desktop' : 'chatUi.computerTools.primary')
}

/** Both raw tool calls and Rust's redacted approval payloads use this allowlist. */
export function computerActionSummary (args: Record<string, unknown>): string {
  const { action, key, x, y, delta_y: delta } = args
  if (action === 'type') {
    const count = typeof args.text === 'string' ? Array.from(args.text).length : args.character_count
    return typeof count === 'number' && Number.isSafeInteger(count) && count > 0
      ? t(count === 1 ? 'chatUi.computerTools.typeOne' : 'chatUi.computerTools.type', { count }) : ''
  }
  if (action === 'key') {
    return typeof key === 'string' && KEYS.has(key) ? t('chatUi.computerTools.key', { key }) : ''
  }
  if (typeof x !== 'number' || typeof y !== 'number' || !Number.isSafeInteger(x) || !Number.isSafeInteger(y) || x < 0 || y < 0) return ''
  if (action === 'click' || action === 'double_click') {
    return t(action === 'click' ? 'chatUi.computerTools.click' : 'chatUi.computerTools.doubleClick', { x, y })
  }
  if (action === 'scroll' && typeof delta === 'number' && Number.isInteger(delta) && delta !== 0 && Math.abs(delta) <= 20) {
    return t(delta > 0 ? 'chatUi.computerTools.scrollUp' : 'chatUi.computerTools.scrollDown', { x, y, count: Math.abs(delta) })
  }
  return ''
}

function parseRecord (value: unknown): Record<string, unknown> {
  if (typeof value !== 'string') return {}
  try {
    const parsed = JSON.parse(value)
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) return parsed
  } catch { /* Never echo malformed payloads, which can include typed text. */ }
  return {}
}

export function computerToolApproval (name: string, argsSummary: string) {
  if (!isComputerTool(name)) return null
  const scope = displayScope(process.platform === 'linux')
  if (name === 'computer_observe') {
    return { title: t('chatUi.computerTools.askObserve', { scope }), detail: t('chatUi.computerTools.observeHint') }
  }
  const action = computerActionSummary(parseRecord(argsSummary))
  return action
    ? { title: t('chatUi.computerTools.askAction', { action }), detail: t('chatUi.computerTools.actionHint', { scope }) }
    : { title: t('chatUi.botActions.computer_action'), detail: t('chatUi.computerTools.unknownAction') }
}

function failureMessage (error: string): string {
  if (/Screen Recording permission/i.test(error)) return t('chatUi.computerTools.screenRequired')
  if (/Accessibility permission/i.test(error)) return t('chatUi.computerTools.accessibilityRequired')
  if (/foreground (app|window) changed/i.test(error)) return t('chatUi.computerTools.focusChanged')
  if (/desktop is owned by another chat/.test(error)) return t('chatUi.computerTools.otherChat')
  if (/stale observation|observe before acting|primary display changed|display geometry changed|desktop changed during capture|observation revoked/.test(error)) return t('chatUi.computerTools.stale')
  if (/权限被拒绝|permission denied/i.test(error)) return t('chatUi.computerTools.denied')
  if (/input outcome may be partial|outcome may be unknown/.test(error)) return t('chatUi.computerTools.uncertain')
  if (/Wayland|no X11 desktop/.test(error)) return t('chatUi.computerTools.x11Required')
  if (/规划模式|plan mode/.test(error)) return t('chatUi.computerTools.planMode')
  if (/cancelled|aborted|user updated the request|run is stopped/.test(error)) return t('chatUi.toolStageStopped')
  return t('chatUi.computerTools.failed')
}

/** The native result is JSON followed by a screenshot marker. Forward only
 * dimensions or a recovery hint, never the observation token or screenshot. */
export function computerToolOutcome (content: unknown, isError: boolean): { error?: string; detail?: string } {
  if (isError) return { error: failureMessage(typeof content === 'string' ? content : '') }
  const result = parseRecord(typeof content === 'string' ? content.split('\n', 1)[0] : '')
  if (result.action_completed === true && result.observation_error) {
    return { detail: t('chatUi.computerTools.actionDispatched') }
  }
  const { width, height } = result
  if (result.ok !== true || typeof width !== 'number' || typeof height !== 'number' ||
      !Number.isSafeInteger(width) || !Number.isSafeInteger(height) || width <= 0 || height <= 0) return {}
  return { detail: t('chatUi.computerTools.captured', { scope: displayScope(result.scope === 'x11_root'), width, height }) }
}
