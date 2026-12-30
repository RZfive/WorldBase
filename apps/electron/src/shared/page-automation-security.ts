import type { BrowserAutomationAction, BrowserAutomationTarget } from './page-automation-types.js'
import { validateAiBrowserTarget } from './web-target-validation.js'

const PAGE_READS = new Set([
  'document.title', 'location.origin', 'location.pathname', 'document.body.innerText',
  'document.readyState', 'window.scrollY', 'window.scrollX', 'document.links.length', 'document.forms.length'
])

export function pageReadExpression (script: unknown): string {
  const expression = typeof script === 'string' ? script.trim().replace(/;$/, '').trim() : ''
  if (!PAGE_READS.has(expression)) throw new Error('Only read-only page properties are available. Use find, extract or structured page actions.')
  return expression
}

export function automationOrigin (raw?: string | null, shellOrigin?: string): string {
  let url: URL
  try { url = new URL(raw || '') } catch { throw new Error('Page URL unavailable.') }
  if (!['https:', 'http:'].includes(url.protocol) || url.username || url.password || url.origin === shellOrigin) {
    throw new Error('Page automation is limited to HTTP(S) guest pages.')
  }
  return url.origin
}

export function requirePageTarget (id: unknown, url?: string | null, shellOrigin?: string): { webContentsId: number; origin: string } {
  if (typeof id !== 'number' || !Number.isSafeInteger(id) || id < 1) throw new Error('Guest page is unavailable.')
  return { webContentsId: id, origin: automationOrigin(url, shellOrigin) }
}

export function assertPageTarget (expected: { webContentsId: number; origin: string }, current: { webContentsId: number; origin: string }): void {
  if (current.webContentsId !== expected.webContentsId || current.origin !== expected.origin) {
    throw new Error('The guest page changed. Read and authorize the intended page again.')
  }
}

const ACTIONS = new Set(['click', 'drag', 'upload', 'input', 'select', 'batch_input', 'extract', 'evaluate', 'hover', 'focus', 'press_key',
  'scroll', 'wait', 'wait_for', 'find', 'navigate', 'reload', 'back', 'forward', 'resize', 'emulate', 'batch'])

function assertPageSelector (selector: unknown): void {
  if (typeof selector !== 'string' || !selector.trim() || selector.length > 2048 ||
      /\[\s*(?:value|nonce|srcdoc|content|data-token|href)\s*[*^$|~]?=/i.test(selector)) {
    throw new Error('Use a stable element ref or a selector without private attributes.')
  }
}

function assertControlTarget (target: BrowserAutomationTarget, allowFocused = false): void {
  const parts = [target.ref, target.selector, target.name].filter(value => value !== undefined)
  if ((!parts.length && !allowFocused) ||
      parts.some(value => typeof value !== 'string' || !value.trim() || value.length > 2048) ||
      (target.role !== undefined && (!parts.length || typeof target.role !== 'string' || !target.role.trim() || target.role.length > 128))) {
    throw new Error('Specify a ref, selector or exact accessible name. A role alone cannot identify a control.')
  }
}

function assertPointerTarget (target: BrowserAutomationTarget, x?: number, y?: number): void {
  if (x === undefined && y === undefined) return assertControlTarget(target)
  if (typeof x !== 'number' || !Number.isFinite(x) || x < 0 ||
      typeof y !== 'number' || !Number.isFinite(y) || y < 0 ||
      [target.selector, target.name, target.role, target.ref].some(value => value !== undefined)) {
    throw new Error('Specify both non-negative viewport coordinates or an element target for each endpoint.')
  }
}

export function assertPageKey (key: unknown, modifiers?: unknown): void {
  if (typeof key !== 'string' || !key || key.length > 32 ||
      (Array.from(key).length !== 1 && !/^(?:enter|return|escape|esc|backspace|space|tab|delete|home|end|pageup|pagedown|(?:arrow)?(?:up|down|left|right))$/i.test(key)) ||
      (Array.isArray(modifiers) && modifiers.length > 0 && /^delete$/i.test(key)) ||
      (modifiers !== undefined && (!Array.isArray(modifiers) ||
        modifiers.some(m => typeof m !== 'string' || !/^shift$/i.test(m))))) {
    throw new Error('Keyboard shortcuts and clipboard access are unavailable to page automation.')
  }
}

/** Validate every step before sending the first action. A nested batch must
 * not smuggle a script, shortcut or privileged destination into the guest. */
export function assertPageAction (action: BrowserAutomationAction): void {
  let steps = 0
  function check (item: BrowserAutomationAction, depth: number) {
    if (!item || !ACTIONS.has(item.type) || depth > 4 || ++steps > 64) throw new Error('Invalid or excessive page actions.')
    if (item.type === 'batch') {
      if (!Array.isArray(item.actions) || !item.actions.length) throw new Error('Missing page actions.')
      for (const step of item.actions) check(step, depth + 1)
    } else if (item.type === 'click' || item.type === 'drag') {
      assertPointerTarget(item, item.x, item.y)
      if (item.type === 'drag') {
        const dest = { selector: item.toSelector, ref: item.toRef, name: item.toName, role: item.toRole }
        assertPointerTarget(dest, item.toX, item.toY)
        if (item.toSelector !== undefined) assertPageSelector(item.toSelector)
        if (item.durationMs !== undefined && (!Number.isInteger(item.durationMs) || item.durationMs < 0 || item.durationMs > 5000)) {
          throw new Error('Drag duration must be an integer from 0 to 5000 ms.')
        }
      }
      if (item.frame !== undefined && item.x !== undefined && (item.type === 'click' || item.toX !== undefined)) {
        throw new Error('Frame requires an element target. Coordinates use the top viewport.')
      }
    } else if (item.type === 'scroll') {
      assertControlTarget(item, true)
      if (!Number.isFinite(item.top) || (item.left !== undefined && !Number.isFinite(item.left))) {
        throw new Error('Scroll requires a numeric top and an optional numeric left.')
      }
    } else if (item.type === 'upload') {
      if (depth !== 0) throw new Error('Upload must be a standalone action.')
      assertPageSelector(item.selector)
      if ('frame' in item || !Array.isArray(item.files) || item.files.length > 10 ||
          item.files.some(file => typeof file !== 'string' || file.length > 4096 ||
            !/^(?:\/(?!\/)|[a-z]:[\\/])/i.test(file) || /[\0\r\n]/.test(file) || /(?:^|[\\/])\.\.(?:[\\/]|$)/.test(file))) {
        throw new Error('Upload requires a top-level file input and up to 10 absolute local file paths.')
      }
    } else if (item.type === 'evaluate') pageReadExpression(item.script)
    else if (item.type === 'press_key') assertPageKey(item.key, item.modifiers)
    else if (item.type === 'navigate' && !validateAiBrowserTarget(item.url).ok) throw new Error('Unsafe browser destination.')
    else if (item.type === 'batch_input' && (!Array.isArray(item.fields) || !item.fields.length || item.fields.length > 64)) throw new Error('Invalid form fields.')
    const fields = item.type === 'batch_input' ? item.fields : [item]
    for (const field of fields) {
      if (!field || typeof field !== 'object') throw new Error('Invalid form field.')
      if (['input', 'batch_input', 'select', 'focus', 'hover', 'press_key'].includes(item.type)) {
        assertControlTarget(field as BrowserAutomationTarget, item.type === 'press_key')
        if ((item.type === 'input' || item.type === 'batch_input') && (!('text' in field) || typeof field.text !== 'string')) {
          throw new Error('Input requires text. Supply an empty string to clear a field.')
        }
      }
      if ('selector' in field && field.selector != null) assertPageSelector(field.selector)
      if ('frame' in field && field.frame !== undefined) assertPageSelector(field.frame)
    }
  }
  check(action, 0)
}

/** Drop query strings, fragments and credentials from links, diagnostics,
 * redirects and errors before returning them to an agent. */
export function pageTextForModel (text: string): string {
  return text.replace(/https?:\/\/[^\s"'<>]+/gi, raw => {
    try {
      const url = new URL(raw)
      return url.origin + url.pathname
    } catch { return '[redacted URL]' }
  }).replace(/\b(?:authorization|cookie|set-cookie|password|access_token|refresh_token|api[_-]?key)\s*[:=]\s*[^\n]+/gi, '[redacted]')
}

export function pageResultForModel<T> (result: T): T {
  const redact = (value: unknown, key = ''): unknown => {
    if (typeof value === 'string') {
      if (key === 'dataUrl' && /^data:image\/(?:png|jpeg);base64,/.test(value)) return value
      if (/^(?:url|href|src|sourceUrl|finalUrl|redirectUrl)$/i.test(key) && !/^https?:\/\//i.test(value)) {
        return /^(?:javascript|data|file|blob):/i.test(value) ? '[redacted URL]' : value.split(/[?#]/, 1)[0]
      }
      return pageTextForModel(value)
    }
    if (Array.isArray(value)) return value.map(item => redact(item))
    if (value && typeof value === 'object') {
      return Object.fromEntries(Object.entries(value).map(([name, item]) => [name, name === 'origin' && typeof item === 'string'
        ? automationOrigin(item) : redact(item, name)]))
    }
    return value
  }
  return redact(result) as T
}
