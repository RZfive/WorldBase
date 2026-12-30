import { assertPageAction, pageReadExpression } from '../../../../shared/page-automation-security.js'
import type { ToolDefinition } from '../../../ai-harness/contracts.js'
import type { ProgressCallback } from '../agent-core.js'
import type {
  BrowserAutomationAction,
  BrowserAutomationActionResult,
  BrowserAutomationArticle,
  BrowserAutomationDiagnostics,
  BrowserAutomationInputField,
  BrowserAutomationScreenshot,
  BrowserAutomationSearchResults,
  BrowserAutomationSnapshot,
  BrowserAutomationTarget,
  PageAutomationActionReply,
  PageAutomationTarget,
  PageAutomationRendererRequest,
  PageAutomationRendererResult
} from '../../../../shared/page-automation-types.js'
import type { DocumentArtifact } from '../../../document-workbench/document-types.js'
import type { ToolServices } from './index.js'

type ReadPageMode = 'interactive' | 'article' | 'search_results' | 'screenshot' | 'diagnostics' | 'downloads'
type SnapshotMode = 'interactive' | 'article' | 'search_results'
type WaitForActionWithTextList = Omit<Extract<BrowserAutomationAction, { type: 'wait_for' }>, 'text'> & { text?: string | string[] }
type ScreenshotRequestWithTimeout = Extract<PageAutomationRendererRequest, { type: 'screenshot' }> & { timeoutMs?: number }

interface ReadCurrentPageArgs {
  mode?: ReadPageMode
  max_chars?: number
  tab_id?: string
  full_page?: boolean
  max_width?: number
  format?: 'png' | 'jpeg'
  quality?: number
  clear_diagnostics?: boolean
  timeout_ms?: number
}

interface Tool {
  definition: ToolDefinition
  handler: (args: Record<string, unknown>, onProgress?: ProgressCallback) => Promise<unknown>
}

const DEFAULT_MAX_CHARS = 8000
const MAX_TEXT_CHARS = 60000
const EXTRACT_MAX_CHARS = 60000

function truncateText (value: string, maxChars: number): string {
  if (value.length <= maxChars) return value
  return `${value.slice(0, maxChars)}\n\n[truncated ${value.length - maxChars} chars]`
}

/** Accept numeric strings too: model output occasionally quotes numbers. */
function finiteNumber (value: unknown): number | undefined {
  if (typeof value === 'number') return Number.isFinite(value) ? value : undefined
  if (typeof value !== 'string' || !value.trim()) return undefined
  const parsed = Number(value)
  return Number.isFinite(parsed) ? parsed : undefined
}

function nonNegativeNumber (value: unknown): number | undefined {
  const number = finiteNumber(value)
  return number == null ? undefined : Math.max(0, number)
}

/** `timeout` is the documented alias for `timeout_ms`. */
function actionTimeoutMs (args: Record<string, unknown>): number | undefined {
  return nonNegativeNumber(args.timeout_ms) ?? nonNegativeNumber(args.timeout)
}

function normalizedTextList (value: unknown): string[] {
  if (!Array.isArray(value)) return []
  return value.filter((item): item is string => typeof item === 'string' && item.trim().length > 0)
}

function normalizeWaitForText (value: unknown): string | string[] | undefined {
  if (typeof value === 'string') {
    const trimmed = value.trim()
    if (trimmed.startsWith('[') && trimmed.endsWith(']')) {
      try {
        const texts = normalizedTextList(JSON.parse(trimmed) as unknown)
        if (texts.length > 0) return texts
      } catch {
        // Not a JSON array: treat the value as literal text below.
      }
    }
    return value ? value : undefined
  }
  const texts = normalizedTextList(value)
  return texts.length > 0 ? texts : undefined
}

function normalizeTabId (args: Record<string, unknown>): string | undefined {
  if (args.tab_id === undefined) return undefined
  if (typeof args.tab_id !== 'string' || !args.tab_id.trim()) throw new Error('Invalid tab_id.')
  return args.tab_id.trim()
}

function normalizeReadArgs (args: Record<string, unknown>): ReadCurrentPageArgs {
  const mode = args.mode === 'article' || args.mode === 'interactive' || args.mode === 'search_results' || args.mode === 'screenshot' || args.mode === 'diagnostics' || args.mode === 'downloads'
    ? args.mode
    : undefined
  return {
    mode,
    max_chars: finiteNumber(args.max_chars),
    tab_id: normalizeTabId(args),
    full_page: args.full_page === true,
    max_width: finiteNumber(args.max_width),
    format: args.format === 'jpeg' ? 'jpeg' : args.format === 'png' ? 'png' : undefined,
    quality: finiteNumber(args.quality),
    clear_diagnostics: args.clear_diagnostics === true,
    timeout_ms: actionTimeoutMs(args)
  }
}

function frameFromArgs (args: Record<string, unknown>): { frame?: string } {
  if (args.frame === undefined) return {}
  if (typeof args.frame !== 'string' || !args.frame.trim()) throw new Error('Invalid iframe selector.')
  return { frame: args.frame.trim() }
}

function targetFromArgs (args: Record<string, unknown>): BrowserAutomationTarget {
  const selector = typeof args.selector === 'string' ? args.selector.trim() : ''
  const ref = typeof args.ref === 'string' ? args.ref.trim() : ''
  return {
    ...frameFromArgs(args),
    ...(selector ? { selector } : {}),
    ...(ref ? { ref } : {})
  }
}

function controlTarget (args: Record<string, unknown>): BrowserAutomationTarget {
  // Never silently drop a malformed locator, particularly on press_key where
  // no target means "send to the focused element".
  for (const key of ['selector', 'ref', 'name', 'role']) {
    const value = args[key]
    if (value !== undefined && (typeof value !== 'string' || !value.trim())) throw new Error('Invalid page target ' + key)
  }
  return {
    ...targetFromArgs(args),
    ...(typeof args.name === 'string' ? { name: args.name.trim() } : {}),
    ...(typeof args.role === 'string' ? { role: args.role.trim() } : {})
  }
}

function inputField (field: unknown): BrowserAutomationInputField {
  if (!field || typeof field !== 'object' || !('text' in field) || typeof field.text !== 'string') {
    throw new Error('Input requires text. Supply an empty string to clear a field.')
  }
  const args = field as Record<string, unknown>
  return { ...controlTarget(args), text: field.text, append: args.append === true }
}

function formFields (fields: unknown): BrowserAutomationInputField[] {
  if (!Array.isArray(fields) || !fields.length) throw new Error('Provide a non-empty fields array.')
  return fields.map(inputField)
}

function pointerNumber (value: unknown): number {
  const number = finiteNumber(value)
  if (number === undefined || number < 0) throw new Error('Expected a non-negative pointer coordinate or duration.')
  return number
}

function normalizeInteractArgs (args: Record<string, unknown>): BrowserAutomationAction {
  if (typeof args.action !== 'string') throw new Error('Invalid page action.')
  const action = args.action.trim() as BrowserAutomationAction['type']

  if (action === 'click' || action === 'drag') {
    const source = {
      ...controlTarget(args),
      ...(args.x !== undefined || args.y !== undefined ? { x: pointerNumber(args.x), y: pointerNumber(args.y) } : {})
    }
    if (action === 'click') return { type: 'click', ...source }
    const dest = controlTarget({ selector: args.to_selector, ref: args.to_ref, role: args.to_role, name: args.to_name })
    return {
      type: 'drag', ...source,
      ...(dest.selector ? { toSelector: dest.selector } : {}),
      ...(dest.ref ? { toRef: dest.ref } : {}),
      ...(dest.role ? { toRole: dest.role } : {}),
      ...(dest.name ? { toName: dest.name } : {}),
      ...(args.to_x !== undefined || args.to_y !== undefined ? { toX: pointerNumber(args.to_x), toY: pointerNumber(args.to_y) } : {}),
      ...(args.duration_ms !== undefined ? { durationMs: pointerNumber(args.duration_ms) } : {})
    }
  }

  if (action === 'upload') {
    if (typeof args.selector !== 'string' || !args.selector.trim() || args.frame !== undefined) {
      throw new Error('Upload requires a unique CSS selector for a top-level file input.')
    }
    if (args.files !== undefined && (!Array.isArray(args.files) || !args.files.length)) {
      throw new Error('Provide local file paths or omit files to let the user choose.')
    }
    return { type: 'upload', selector: args.selector.trim(), files: args.files ?? [] }
  }

  if (action === 'input') {
    return { type: 'input', ...inputField(args) }
  }

  if (action === 'select') {
    const value = typeof args.value === 'string' ? args.value : undefined
    const label = typeof args.label === 'string' ? args.label : undefined
    const index = finiteNumber(args.index)
    if (value === undefined && label === undefined && index === undefined) {
      throw new Error('select requires one of value, label, or index.')
    }
    return {
      type: 'select',
      ...controlTarget(args),
      value,
      label,
      index
    }
  }

  if (action === 'batch_input') {
    return { type: 'batch_input', fields: formFields(args.fields) }
  }

  if (action === 'extract') {
    return {
      type: 'extract',
      ...targetFromArgs(args),
      offset: nonNegativeNumber(args.offset),
      maxChars: nonNegativeNumber(args.max_chars)
    }
  }

  if (action === 'evaluate') {
    const script = pageReadExpression(args.script)
    return {
      type: 'evaluate',
      script,
      timeoutMs: actionTimeoutMs(args)
    }
  }

  if (action === 'hover') {
    return { type: 'hover', ...controlTarget(args) }
  }

  if (action === 'focus') {
    return { type: 'focus', ...controlTarget(args) }
  }

  if (action === 'press_key') {
    const key = String(args.key || '')
    if (!key) throw new Error('press_key requires a non-empty key.')
    return {
      type: 'press_key',
      ...controlTarget(args),
      key,
      modifiers: Array.isArray(args.modifiers)
        ? args.modifiers.map(modifier => String(modifier)).filter(Boolean)
        : undefined
    }
  }

  if (action === 'scroll') {
    const top = finiteNumber(args.top)
    const left = finiteNumber(args.left)
    if (top === undefined || (args.left !== undefined && left === undefined)) {
      throw new Error('Scroll requires a numeric top and an optional numeric left.')
    }
    return { type: 'scroll', ...controlTarget(args), top, ...(left !== undefined ? { left } : {}) }
  }

  if (action === 'wait') {
    return {
      type: 'wait',
      timeoutMs: actionTimeoutMs(args) ?? 0
    }
  }

  if (action === 'wait_for') {
    const waitForText = normalizeWaitForText(args.text)
    const waitForAction: WaitForActionWithTextList = {
      type: 'wait_for',
      ...frameFromArgs(args),
      selector: typeof args.selector === 'string' && args.selector.trim() ? args.selector.trim() : undefined,
      ref: typeof args.ref === 'string' && args.ref.trim() ? args.ref.trim() : undefined,
      ...(waitForText !== undefined ? { text: waitForText } : {}),
      url: typeof args.url === 'string' && args.url ? args.url : undefined,
      state: args.state === 'load' || args.state === 'domcontentloaded' ? args.state : undefined,
      timeoutMs: actionTimeoutMs(args)
    }
    return waitForAction as unknown as BrowserAutomationAction
  }

  if (action === 'find') {
    return {
      type: 'find',
      ...frameFromArgs(args),
      selector: typeof args.selector === 'string' && args.selector.trim() ? args.selector.trim() : undefined,
      role: typeof args.role === 'string' && args.role.trim() ? args.role.trim() : undefined,
      name: typeof args.name === 'string' && args.name ? args.name : undefined,
      text: typeof args.text === 'string' && args.text ? args.text : undefined,
      limit: finiteNumber(args.limit)
    }
  }

  if (action === 'navigate') {
    const url = String(args.url || '').trim()
    if (!url) throw new Error('navigate requires a non-empty url.')
    return {
      type: 'navigate',
      url,
      timeoutMs: actionTimeoutMs(args)
    }
  }

  if (action === 'reload') {
    return {
      type: 'reload',
      ignoreCache: args.ignore_cache === true,
      timeoutMs: actionTimeoutMs(args)
    }
  }

  if (action === 'back' || action === 'forward') {
    return {
      type: action,
      timeoutMs: actionTimeoutMs(args)
    }
  }

  if (action === 'resize') {
    return {
      type: 'resize',
      width: finiteNumber(args.width),
      height: finiteNumber(args.height),
      reset: args.reset === true
    }
  }

  if (action === 'emulate') {
    if (args.media !== undefined && args.media !== 'screen' && args.media !== 'print') {
      throw new Error('emulate media must be "screen" or "print".')
    }
    if (
      args.color_scheme !== undefined &&
      args.color_scheme !== 'light' &&
      args.color_scheme !== 'dark' &&
      args.color_scheme !== 'no-preference'
    ) {
      throw new Error('emulate color_scheme must be "light", "dark", or "no-preference".')
    }
    if (
      args.reduced_motion !== undefined &&
      args.reduced_motion !== 'reduce' &&
      args.reduced_motion !== 'no-preference'
    ) {
      throw new Error('emulate reduced_motion must be "reduce" or "no-preference".')
    }
    if (args.user_agent !== undefined && (typeof args.user_agent !== 'string' || !args.user_agent.trim())) {
      throw new Error('emulate user_agent must be a non-empty string.')
    }
    const width = finiteNumber(args.width)
    const height = finiteNumber(args.height)
    const deviceScaleFactor = finiteNumber(args.device_scale_factor)
    if (width !== undefined && (width < 320 || width > 4096)) {
      throw new Error('emulate width must be between 320 and 4096 CSS pixels.')
    }
    if (height !== undefined && (height < 320 || height > 4096)) {
      throw new Error('emulate height must be between 320 and 4096 CSS pixels.')
    }
    if (deviceScaleFactor !== undefined && (deviceScaleFactor < 0.5 || deviceScaleFactor > 4)) {
      throw new Error('emulate device_scale_factor must be between 0.5 and 4.')
    }
    if (args.mobile !== undefined && typeof args.mobile !== 'boolean') {
      throw new Error('emulate mobile must be a boolean.')
    }
    const reset = args.reset === true
    const hasOverrides = args.media !== undefined ||
      args.color_scheme !== undefined ||
      args.reduced_motion !== undefined ||
      args.user_agent !== undefined ||
      width !== undefined ||
      height !== undefined ||
      deviceScaleFactor !== undefined ||
      args.mobile !== undefined
    if (!reset && !hasOverrides) {
      throw new Error('emulate requires at least one emulation option or reset=true.')
    }
    const timeoutMs = actionTimeoutMs(args)
    return {
      type: 'emulate',
      ...(reset ? { reset: true } : {}),
      ...(args.media !== undefined ? { media: args.media as 'screen' | 'print' } : {}),
      ...(args.color_scheme !== undefined ? { colorScheme: args.color_scheme as 'light' | 'dark' | 'no-preference' } : {}),
      ...(args.reduced_motion !== undefined ? { reducedMotion: args.reduced_motion as 'reduce' | 'no-preference' } : {}),
      ...(args.user_agent !== undefined ? { userAgent: String(args.user_agent) } : {}),
      ...(width !== undefined ? { width } : {}),
      ...(height !== undefined ? { height } : {}),
      ...(deviceScaleFactor !== undefined ? { deviceScaleFactor } : {}),
      ...(args.mobile !== undefined ? { mobile: args.mobile as boolean } : {}),
      ...(timeoutMs !== undefined ? { timeoutMs } : {})
    }
  }

  if (action === 'batch') {
    const rawActions = Array.isArray(args.actions) ? args.actions : []
    if (rawActions.length === 0) throw new Error('batch requires a non-empty actions array.')
    const actions = rawActions.map((step, index) => {
      if (!step || typeof step !== 'object' || Array.isArray(step)) throw new Error('Invalid batch step ' + (index + 1))
      // Some models use the renderer spelling for a step, e.g. {type:"click"}.
      const name = step.action ?? step.type
      if (typeof name !== 'string') throw new Error('Invalid batch action.')
      const action = name.trim()
      if (action === 'batch') throw new Error('Nested batch actions are not supported.')
      if (step.tab_id !== undefined) throw new Error('Set tab_id once on the batch, not on individual steps.')
      return normalizeInteractArgs({ ...step, action })
    })
    return { type: 'batch', actions }
  }

  throw new Error('Unsupported page action.')
}

function sanitizeSnapshot (snapshot: BrowserAutomationSnapshot, maxChars: number): BrowserAutomationSnapshot {
  const limit = Math.min(Math.max(400, maxChars), MAX_TEXT_CHARS)
  return {
    ...snapshot,
    textPreview: truncateText(snapshot.textPreview, limit),
    fullTextAvailable: snapshot.fullTextAvailable && snapshot.textPreview.length <= limit
  }
}

function isArticle (value: unknown): value is BrowserAutomationArticle {
  return typeof value === 'object' && value !== null && 'text' in value && 'wordCount' in value
}

function isSearchResults (value: unknown): value is BrowserAutomationSearchResults {
  return typeof value === 'object' && value !== null && 'results' in value && Array.isArray((value as BrowserAutomationSearchResults).results)
}

function isScreenshot (value: unknown): value is BrowserAutomationScreenshot {
  return typeof value === 'object' && value !== null && 'dataUrl' in value && typeof (value as BrowserAutomationScreenshot).dataUrl === 'string'
}

function isDiagnostics (value: unknown): value is BrowserAutomationDiagnostics {
  return typeof value === 'object' && value !== null && 'console' in value && 'network' in value
}

// ToolServices is created once per agent run. Never accept binding information
// from tool arguments, or reuse a separate run's observation of the same tab.
const observedPages = new WeakMap<object, Map<string | undefined, PageAutomationTarget>>()

/** An explicit open/activate changes the implicit target for this run. */
export function resetImplicitPageTarget (services: object, selectedTabId?: string, closedTabId?: string): void {
  const observed = observedPages.get(services) ?? new Map<string | undefined, PageAutomationTarget>()
  if (closedTabId) {
    observed.delete(closedTabId)
    if (observed.get(undefined)?.tabId !== closedTabId) return
  }
  if (selectedTabId) {
    // An open receipt identifies the tab before its first DOM observation.
    observed.set(undefined, observed.get(selectedTabId) ?? { tabId: selectedTabId, webContentsId: null })
  } else {
    observed.delete(undefined)
  }
  observedPages.set(services, observed)
}

function rememberPageTarget (services: ToolServices, target?: PageAutomationTarget, tabId?: string): void {
  if (!target?.webContentsId || !target.origin) return
  const observed = observedPages.get(services) ?? new Map<string | undefined, PageAutomationTarget>()
  const receipt = { ...target, tabId: target.tabId || tabId }
  if (receipt.tabId) observed.set(receipt.tabId, receipt)
  observed.set(undefined, receipt)
  observedPages.set(services, observed)
}

async function runRawPageRequest (
  services: ToolServices,
  request: PageAutomationRendererRequest,
  tabId?: string
): Promise<{ result: PageAutomationRendererResult; tabId?: string }> {
  if (!services.runPageAutomation) {
    throw new Error('Page automation is unavailable in this session.')
  }
  const { pageTarget, ...result } = await services.runPageAutomation(request, tabId, services.conversationId)
  if (tabId && pageTarget?.tabId && tabId !== pageTarget.tabId) throw new Error('The requested page changed. Read the intended tab again.')
  rememberPageTarget(services, pageTarget, tabId)
  return { result, tabId: pageTarget?.tabId || tabId }
}

async function ensurePageSnapshot (
  services: ToolServices,
  mode: SnapshotMode = 'interactive',
  tabId?: string,
  expectedWebContentsId?: number,
  expectedOrigin?: string
): Promise<{ result: BrowserAutomationSnapshot | BrowserAutomationArticle | BrowserAutomationSearchResults; tabId?: string }> {
  if (services.runPageAutomation) {
    const { result, tabId: observedTabId } = await runRawPageRequest(services, {
      type: 'snapshot', mode, ...(expectedWebContentsId !== undefined ? { expectedWebContentsId } : {}), ...(expectedOrigin ? { expectedOrigin } : {})
    }, tabId)
    if (!isArticle(result) && !isSearchResults(result) && !('textPreview' in result)) throw new Error('Unexpected page snapshot.')
    return { result, tabId: observedTabId }
  }
  if (!services.readActivePage) {
    throw new Error('Current page automation is unavailable in this session.')
  }
  const result = await services.readActivePage(mode, tabId, services.conversationId) as BrowserAutomationSnapshot | BrowserAutomationArticle | BrowserAutomationSearchResults
  return { result, tabId }
}

async function ensureInteractiveSnapshot (services: ToolServices, tabId?: string, expectedWebContentsId?: number, expectedOrigin?: string): Promise<{ result: BrowserAutomationSnapshot; tabId?: string }> {
  const { result, tabId: observedTabId } = await ensurePageSnapshot(services, 'interactive', tabId, expectedWebContentsId, expectedOrigin)
  if (isArticle(result) || isSearchResults(result)) {
    throw new Error('Interactive page snapshot is unavailable for this page surface.')
  }
  return { result, tabId: observedTabId }
}

async function ensurePageActionResult (
  services: ToolServices,
  action: BrowserAutomationAction,
  tabId?: string,
  expectedWebContentsId?: number,
  expectedOrigin?: string,
  expectedDocumentVersion?: number
): Promise<PageAutomationActionReply> {
  assertPageAction(action)
  if (services.runPageAutomation) {
    // A fresh explicit tab_id can target a different page. Otherwise insist
    // on the guest and origin that supplied the model's last observation.
    const target = observedPages.get(services)?.get(tabId)
    if (expectedWebContentsId === undefined && target) {
      expectedWebContentsId = target.webContentsId ?? undefined
      expectedOrigin = target.origin
      expectedDocumentVersion = target.documentVersion
      tabId ??= target.tabId
    }
    const result = await services.runPageAutomation({
      type: 'action', action, ...(expectedDocumentVersion !== undefined ? { expectedDocumentVersion } : {}),
      ...(expectedWebContentsId !== undefined ? { expectedWebContentsId } : {}), ...(expectedOrigin ? { expectedOrigin } : {})
    }, tabId, services.conversationId) as PageAutomationActionReply
    // find, navigation and include_snapshot=false can return without another read.
    if (result.ok) rememberPageTarget(services, result.pageTarget, tabId)
    return result
  }
  if (!services.interactWithActivePage) {
    throw new Error('Current page interaction is unavailable in this session.')
  }
  return await services.interactWithActivePage(action, tabId, services.conversationId)
}

function describeActionResultFailure (result: BrowserAutomationActionResult): { error?: string; warning?: string } {
  if (result.ok === false) {
    return { error: result.error || 'Page action failed.' }
  }
  if (result.type === 'batch_input') {
    const filled = typeof result.filled === 'number' ? result.filled : 0
    const skipped = typeof result.skipped === 'number' ? result.skipped : 0
    if (skipped > 0) {
      const detail = `Filled ${filled} field(s), skipped ${skipped} field(s).`
      return filled === 0 ? { error: detail } : { warning: detail }
    }
  }
  if (result.type === 'batch' && Array.isArray(result.results)) {
    const warnings: string[] = []
    for (const step of result.results) {
      const stepFailure = describeActionResultFailure(step)
      if (stepFailure.error) return stepFailure
      if (stepFailure.warning) warnings.push(stepFailure.warning)
    }
    if (warnings.length > 0) return { warning: warnings.join(' ') }
  }
  return {}
}

async function performPageAction (
  services: ToolServices,
  action: BrowserAutomationAction,
  requestedTabId?: string,
  includeSnapshot = true
) {
  const { pageTarget, ...actionResult } = await ensurePageActionResult(services, action, requestedTabId)
  const tabId = requestedTabId || pageTarget?.tabId
  const outcome = { action_result: actionResult, ...(tabId ? { tab_id: tabId } : {}) }
  const { error, warning } = describeActionResultFailure(actionResult)
  if (error) {
    const guidance = action.type === 'batch' || action.type === 'batch_input'
      ? 'Do not replay the batch. Inspect the original tab, verify the last step and continue only with unfinished actions.'
      : 'Check the current tab and target before changing the action.'
    return { ...outcome, ok: false as const, error, guidance }
  }

  const success = { ...outcome, ok: true as const, ...(warning ? { warning } : {}) }
  const verify = 'Call read_current_page on the original page' + (tabId ? ' using the returned tab_id' : '') + ' before retrying the action.'
  const unverified = (reason: string) => ({
    ...success,
    warning: [warning, reason].filter(Boolean).join(' '),
    guidance: verify
  })
  if (actionResult.navigationTimedOut) return unverified('Navigation did not finish within the timeout.')
  if (actionResult.navigated) return { ...success, guidance: 'The action triggered a navigation. ' + verify }
  if (!includeSnapshot || ['evaluate', 'find', 'resize'].includes(action.type)) return success

  // Only the observation is best effort. Repeating a completed click or form
  // submission because the page closed or changed could duplicate its effects.
  if (pageTarget?.webContentsId === null) return unverified('The original page could not be identified for a snapshot.')
  try {
    const { result: page } = await ensureInteractiveSnapshot(services, tabId, pageTarget?.webContentsId, pageTarget?.origin)
    return {
      ...success, page: sanitizeSnapshot(page, DEFAULT_MAX_CHARS),
      guidance: 'page.textPreview is the live state after this action. If it contains the requested result, use it as evidence now. Do not reread, screenshot or resubmit to confirm the same observation.'
    }
  } catch {
    return unverified('The action ran, but the follow-up snapshot was unavailable.')
  }
}

function buildReadPageGuidance (fullTextAvailable: boolean): string {
  const lines = [
    'Use page.textPreview as live evidence. If it answers the request, report it without another read.',
    'For a known sequence, use one interact_current_page batch with refs or exact names. Include input, click and wait_for the expected result in the same batch. Controls wait for readiness before dispatch. Use the returned page for verification.'
  ]
  if (!fullTextAvailable) {
    lines.push('The snapshot preview was truncated; use extract or save_current_page_as_document to read the full page.')
  }
  return lines.join(' ')
}

const TAB_ID_PROPERTY = {
  type: 'string',
  description: 'Use the tab_id returned by open_workspace_tab or manage_workspace_tabs. Omit to use the current page target.'
} as const

const FRAME_PROPERTY = {
  type: 'string',
  description: 'CSS selector of one same-origin iframe in the top document. Use the frame returned with an element ref. For batch_input specify frame on each field.'
} as const

const TARGET_PROPERTIES = {
  frame: FRAME_PROPERTY,
  selector: {
    type: 'string',
    description: 'CSS selector of the target element. Selectors come from read_current_page or action "find".'
  },
  ref: {
    type: 'string',
    description: 'Stable element ref from read_current_page/find (e1, e2, ...). Prefer it over fragile CSS selectors.'
  },
  role: {
    type: 'string',
    description: 'Optional accessible role to narrow a name (button, link, textbox, checkbox, ...). Also a filter for find.'
  },
  name: {
    type: 'string',
    description: 'Exact accessible name of one visible control for click/input/select/hover/focus/press_key or a form field. For find only, a substring filter.'
  }
} as const

function actionSchema (): Record<string, unknown> {
  return {
    type: 'string',
    enum: [
      'click', 'drag', 'upload', 'input', 'select', 'batch_input', 'extract', 'evaluate', 'hover', 'focus',
      'press_key', 'scroll', 'wait', 'wait_for', 'find', 'navigate', 'reload', 'back',
      'forward', 'resize', 'emulate', 'batch'
    ],
    description: 'Action to perform on the active page. "emulate" is the built-in replacement for chrome-devtools-mcp "emulate" (media, color scheme, reduced motion, user agent, mobile viewport).'
  }
}

export function toolReadCurrentPage (services: ToolServices): Tool {
  return {
    definition: {
      name: 'read_current_page',
      description: 'Inspect an in-app browser or project tab by tab_id without activating it. Modes: "interactive" (default) returns title, URL, readable text, interactive elements with stable refs/selectors, and form fields; "article" returns readability-style primary content as markdown; "search_results" extracts result titles/URLs/snippets from a search engine page; "screenshot" returns a current viewport (or full-page) image for visual verification and accepts timeout/timeout_ms for long captures; "downloads" returns download states, filenames, byte counts and available paths for this page. "diagnostics" returns console output, uncaught errors, recent fetch/XHR/resource activity, viewport and history state. These built-in page tools replace chrome/playwright browser MCP for navigation, screenshots, console/network reads, viewport changes, DOM inspection, and read-only page properties; use external browser MCP only for capabilities the built-in surface lacks (CDP-level network interception, performance tracing, or CI browser matrices). When web_search/web_fetch reports access "blocked"/"degraded", open the page with open_workspace_tab(kind="browser") and read it here with mode "article".',
      parameters: {
        type: 'object',
        properties: {
          mode: {
            type: 'string',
            enum: ['interactive', 'article', 'search_results', 'screenshot', 'diagnostics', 'downloads'],
            description: 'interactive (default): DOM snapshot with refs and form selectors. article: readable primary-content text. search_results: title/URL/snippet list from the current search page. screenshot: image of the page for visual design verification. diagnostics: console/errors/network/viewport state. downloads: download results and progress for this tab.'
          },
          max_chars: {
            type: 'integer',
            description: `Maximum characters from the live page text preview to return (interactive mode). Default ${DEFAULT_MAX_CHARS}, maximum ${MAX_TEXT_CHARS}.`
          },
          tab_id: TAB_ID_PROPERTY,
          full_page: {
            type: 'boolean',
            description: 'screenshot only: capture the full scrollable page instead of the visible viewport.'
          },
          max_width: {
            type: 'integer',
            description: 'screenshot only: maximum image width in pixels (default 1280, max 4096).'
          },
          format: {
            type: 'string',
            enum: ['png', 'jpeg'],
            description: 'screenshot only: image format. Default png.'
          },
          quality: {
            type: 'integer',
            description: 'screenshot only: JPEG quality 10-100 (default 80).'
          },
          timeout_ms: {
            type: 'integer',
            description: 'screenshot only: capture timeout in milliseconds. The page surface clamps it to its supported screenshot budget.'
          },
          timeout: {
            type: 'integer',
            description: 'screenshot only: alias for timeout_ms.'
          },
          clear_diagnostics: {
            type: 'boolean',
            description: 'diagnostics only: clear the buffered console/error/network entries after returning the current snapshot.'
          }
        }
      }
    },
    handler: async (args, onProgress) => {
      const normalized = normalizeReadArgs(args)
      if (normalized.mode === 'downloads') {
        const { result, tabId } = await runRawPageRequest(services, { type: 'downloads' }, normalized.tab_id)
        if (!('downloads' in result) || !Array.isArray(result.downloads)) {
          throw new Error('Download information is unavailable for this tab.')
        }
        return { ok: true, ...(tabId ? { tab_id: tabId } : {}), mode: 'downloads', downloads: result.downloads }
      }
      if (normalized.mode === 'screenshot') {
        onProgress?.('📸 Capturing current page', normalized.full_page ? 'full page' : 'visible viewport')
        const screenshotRequest: ScreenshotRequestWithTimeout = {
          type: 'screenshot',
          fullPage: normalized.full_page,
          maxWidth: normalized.max_width,
          format: normalized.format,
          quality: normalized.quality,
          ...(normalized.timeout_ms !== undefined ? { timeoutMs: normalized.timeout_ms } : {})
        }
        const { result, tabId } = await runRawPageRequest(services, screenshotRequest, normalized.tab_id)
        if (!isScreenshot(result)) throw new Error('The page surface did not return a screenshot.')
        onProgress?.('✅ Screenshot captured', `${result.width}x${result.height}`)
        return {
          ok: true,
          ...(tabId ? { tab_id: tabId } : {}),
          mode: 'screenshot',
          image_url: result.dataUrl,
          width: result.width,
          height: result.height,
          full_page: result.fullPage,
          page: { url: result.url, title: result.title },
          ...(result.note ? { note: result.note } : {}),
          guidance: 'The screenshot is attached as a multimodal observation. Use interact_current_page with action "resize", "navigate", or "click" to change the page, then capture again to compare.'
        }
      }

      if (normalized.mode === 'diagnostics') {
        onProgress?.('🩺 Inspecting current page', 'console, errors, network and viewport')
        const { result, tabId } = await runRawPageRequest(services, {
          type: 'diagnostics',
          clear: normalized.clear_diagnostics
        }, normalized.tab_id)
        if (!isDiagnostics(result)) throw new Error('The page surface did not return diagnostics.')
        onProgress?.('✅ Diagnostics captured', `${result.console.length} console, ${result.errors.length} error(s)`)
        return {
          ok: true,
          ...(tabId ? { tab_id: tabId } : {}),
          mode: 'diagnostics',
          page: result,
          guidance: 'Use action "wait_for" or "reload" after fixing a runtime issue, then read diagnostics again. Use interact_current_page action "batch" to reproduce a user path and collect further console/network output.'
        }
      }

      if (normalized.mode === 'article') {
        onProgress?.('🌐 Reading current page', 'Extracting readable article content from the active embedded browser page')
        const { result, tabId } = await ensurePageSnapshot(services, 'article', normalized.tab_id)
        if (!isArticle(result)) throw new Error('Article extraction is unavailable for this page surface.')
        onProgress?.('✅ Current page captured', result.title || result.url)
        return {
          ok: true,
          ...(tabId ? { tab_id: tabId } : {}),
          mode: 'article',
          page: result,
          guidance: [
            'The page content above is the primary article text (headings, paragraphs, lists) as markdown.',
            result.truncated
              ? `Text was truncated around ${result.text.length} characters; use interact_current_page with action "extract" plus offset/max_chars, or save_current_page_as_document, to read the remainder.`
              : '',
            'Call this tool with mode "interactive" when you need clickable elements and form selectors instead of article text.'
          ].filter(Boolean).join(' ')
        }
      }

      if (normalized.mode === 'search_results') {
        onProgress?.('🔎 Reading search results', 'Extracting result titles, URLs and snippets')
        const { result, tabId } = await ensurePageSnapshot(services, 'search_results', normalized.tab_id)
        if (!isSearchResults(result)) throw new Error('Search-result extraction is unavailable for this page surface.')
        onProgress?.('✅ Search results captured', `${result.results.length} result(s)`)
        return {
          ok: true,
          ...(tabId ? { tab_id: tabId } : {}),
          mode: 'search_results',
          page: result,
          guidance: 'Use open_workspace_tab(kind="browser", url=...) or interact_current_page(action="navigate") to open a result, then read it with mode "article".'
        }
      }

      onProgress?.('🌐 Reading current page', 'Collecting a live snapshot from the active embedded browser page')
      const { result: snapshot, tabId } = await ensureInteractiveSnapshot(services, normalized.tab_id)
      const sanitized = sanitizeSnapshot(snapshot, normalized.max_chars || DEFAULT_MAX_CHARS)
      onProgress?.('✅ Current page captured', sanitized.title || sanitized.url)
      return {
        ok: true,
        ...(tabId ? { tab_id: tabId } : {}),
        page: sanitized,
        guidance: buildReadPageGuidance(sanitized.fullTextAvailable)
      }
    }
  }
}

export function toolInteractCurrentPage (services: ToolServices): Tool {
  return {
    definition: {
      name: 'interact_current_page',
      description: 'Operate a browser/project tab by tab_id in the background. Actions: click, drag, upload, input, select, batch_input, extract, evaluate, hover, focus, press_key (real keyboard), scroll, wait, wait_for, find (semantic element lookup), navigate, reload, back, forward, resize (viewport), emulate (print/screen media, prefers-color-scheme, prefers-reduced-motion, user agent, mobile viewport/device scale), batch (multiple actions in one round trip). For wait_for, selector/ref/text are evaluated in the current document, while state/url wait across navigations; text accepts a string or an array of strings and matches when ANY value is present. Set include_snapshot=false to skip the post-action interactive page snapshot and save tokens. Use timeout or timeout_ms to bound wait/wait_for/navigate/reload/back/forward/evaluate. Action "emulate" is the built-in replacement for chrome-devtools-mcp "emulate". These built-in page tools replace chrome/playwright browser MCP for navigation, screenshots, console/network reads, viewport resizing/emulation, DOM inspection, and read-only page properties; use external browser MCP only for capabilities the built-in surface lacks (CDP-level network interception, performance tracing, or CI browser matrices). Use a stable ref, a unique CSS selector or an exact accessible name with optional role. Use frame for controls in a same-origin iframe. For click or either drag endpoint use an element or top viewport CSS coordinates. Drag destinations use to_ref, to_selector, to_name or to_x with to_y. Upload is standalone and requires a file input selector. Omit files for user selection. List tabs after popups. Check downloads with read_current_page mode "downloads". Group dependent steps in a single batch and end with wait_for to verify the result. Never replay completed steps.',
      parameters: {
        type: 'object',
        properties: {
          action: actionSchema(),
          tab_id: TAB_ID_PROPERTY,
          include_snapshot: {
            type: 'boolean',
            description: 'Default true. Set false to skip the post-action interactive page snapshot and save tokens; action_result is still returned.'
          },
          ...TARGET_PROPERTIES,
          x: { type: 'number', minimum: 0, description: 'Click or drag start X in top viewport CSS pixels. Use with y, without an element locator.' },
          y: { type: 'number', minimum: 0, description: 'Click or drag start Y in top viewport CSS pixels.' },
          to_x: { type: 'number', minimum: 0, description: 'Drag destination X in top viewport CSS pixels. Pair with to_y.' },
          to_y: { type: 'number', minimum: 0, description: 'Drag destination Y in top viewport CSS pixels.' },
          to_selector: { type: 'string', description: 'Drag destination CSS selector.' },
          to_ref: { type: 'string', description: 'Drag destination element ref.' },
          to_name: { type: 'string', description: 'Drag destination exact accessible name.' },
          to_role: { type: 'string', description: 'Optional role for to_name.' },
          duration_ms: { type: 'integer', minimum: 0, maximum: 5000, description: 'Drag duration in milliseconds.' },
          files: {
            type: 'array', minItems: 1, maxItems: 10, items: { type: 'string' },
            description: 'Upload only. Explicitly authorized absolute file paths (100 MiB total) for a top-level file input. Omit for the user to pick files.'
          },
          text: {
            oneOf: [
              { type: 'string' },
              { type: 'array', items: { type: 'string' } }
            ],
            description: 'For input: text to type into the target field (required, string). For wait_for: a string or an array of strings; the wait succeeds when ANY value is present.'
          },
          append: {
            type: 'boolean',
            description: 'For input/batch_input: append text instead of replacing the current value.'
          },
          top: {
            type: 'number',
            description: 'Required for scroll. Absolute vertical offset in CSS pixels. Specify a target for a scrollable element, frame alone for its window, or omit both for the top window.'
          },
          left: {
            type: 'number',
            description: 'Optional horizontal scroll offset in pixels for scroll.'
          },
          timeout_ms: {
            type: 'integer',
            description: 'For wait/wait_for/navigate/reload/back/forward/evaluate: timeout in milliseconds. Alias: timeout.'
          },
          timeout: {
            type: 'integer',
            description: 'Alias for timeout_ms on wait/wait_for/navigate/reload/back/forward/evaluate.'
          },
          value: {
            type: 'string',
            description: 'For select: the option value to select.'
          },
          label: {
            type: 'string',
            description: 'For select: the visible text label of the option to select.'
          },
          index: {
            type: 'integer',
            description: 'For select: the zero-based index of the option to select.'
          },
          fields: {
            type: 'array',
            description: 'Required for batch_input. Array of {selector|ref|name, role?, text, append?} objects.',
            items: {
              type: 'object',
              properties: {
                ...TARGET_PROPERTIES,
                text: { type: 'string' },
                append: { type: 'boolean' }
              },
              required: ['text']
            }
          },
          offset: {
            type: 'integer',
            description: 'For extract: zero-based character offset to start reading from.'
          },
          max_chars: {
            type: 'integer',
            description: 'For extract: maximum characters to return per page. Default 60000.'
          },
          script: {
            type: 'string',
            description: 'For evaluate, choose one read-only property from document.title, document.readyState, document.body.innerText, document.links.length, document.forms.length, location.origin, location.pathname, window.scrollX or window.scrollY.'
          },
          key: {
            type: 'string',
            description: 'Required for press_key. Key name (e.g. "Enter", "Tab", "ArrowLeft", "a").'
          },
          modifiers: {
            type: 'array',
            items: { type: 'string', enum: ['Shift'] },
            description: 'Only Shift is allowed. No keyboard shortcuts.'
          },
          url: {
            type: 'string',
            description: 'For navigate: target URL. For wait_for: URL substring to wait for.'
          },
          state: {
            type: 'string',
            enum: ['load', 'domcontentloaded'],
            description: 'For wait_for: document load state to wait for.'
          },
          limit: {
            type: 'integer',
            description: 'For find: maximum matches to return (default 20, max 50).'
          },
          ignore_cache: {
            type: 'boolean',
            description: 'For reload: bypass the HTTP cache.'
          },
          width: {
            type: 'integer',
            description: 'For resize/emulate: viewport width in CSS pixels. emulate accepts 320-4096; a missing dimension keeps the current viewport size.'
          },
          height: {
            type: 'integer',
            description: 'For resize/emulate: viewport height in CSS pixels. emulate accepts 320-4096; a missing dimension keeps the current viewport size.'
          },
          reset: {
            type: 'boolean',
            description: 'For resize/emulate: reset the agent viewport and page emulation back to the panel defaults.'
          },
          media: {
            type: 'string',
            enum: ['screen', 'print'],
            description: 'For emulate: emulated CSS media type. Use "print" to verify print styles.'
          },
          color_scheme: {
            type: 'string',
            enum: ['light', 'dark', 'no-preference'],
            description: 'For emulate: emulate prefers-color-scheme.'
          },
          reduced_motion: {
            type: 'string',
            enum: ['reduce', 'no-preference'],
            description: 'For emulate: emulate prefers-reduced-motion.'
          },
          user_agent: {
            type: 'string',
            description: 'For emulate: override the page user agent. Must be non-empty.'
          },
          device_scale_factor: {
            type: 'number',
            description: 'For emulate: device pixel ratio from 0.5 to 4 (default 1 when a viewport is supplied).'
          },
          mobile: {
            type: 'boolean',
            description: 'For emulate: mobile viewport flag.'
          },
          actions: {
            type: 'array',
            description: 'Ordered steps on one tab. Complete call example: {"action":"batch","actions":[{"action":"input","name":"Search","text":"item"},{"action":"click","role":"button","name":"Go"},{"action":"wait_for","text":"Results"}]}. Stops on failure.',
            items: { type: 'object' }
          }
        },
        required: ['action']
      }
    },
    handler: async (args, onProgress) => {
      const tabId = normalizeTabId(args)
      const includeSnapshot = args.include_snapshot !== false
      const action = normalizeInteractArgs(args)
      onProgress?.('🖱️ Interacting with current page', `${action.type}${'selector' in action && action.selector ? `: ${action.selector}` : ''}`)
      const result = await performPageAction(services, action, tabId, includeSnapshot)
      if (!result.ok) onProgress?.('❌ Page interaction failed', result.error)
      else if (result.warning) onProgress?.('⚠️ Page interaction', result.warning)
      else onProgress?.('✅ Page interaction complete', action.type)
      return result
    }
  }
}

export function toolFillCurrentPageForm (services: ToolServices): Tool {
  return {
    definition: {
      name: 'fill_current_page_form',
      description: 'Batch-fill form fields on the active in-app browser/project page. Provide an array of field entries with one exact accessible name (optional role), selector or ref per field and the text to enter. This is the built-in replacement for chrome/playwright browser MCP form helpers and a convenience wrapper around interact_current_page action=batch_input.',
      parameters: {
        type: 'object',
        properties: {
          tab_id: TAB_ID_PROPERTY,
          fields: {
            type: 'array',
            description: 'Array of {selector|ref|name, role?, text, append?} objects.',
            items: {
              type: 'object',
              properties: {
                ...TARGET_PROPERTIES,
                text: { type: 'string', description: 'Text or option value to set.' },
                append: { type: 'boolean', description: 'If true, append instead of replacing.' }
              },
              required: ['text']
            }
          }
        },
        required: ['fields']
      }
    },
    handler: async (args, onProgress) => {
      const tabId = normalizeTabId(args)
      const fields = formFields(args.fields)
      onProgress?.('📝 Filling current page form', `${fields.length} field(s)`)
      const result = await performPageAction(services, { type: 'batch_input', fields }, tabId)
      if (!result.ok) onProgress?.('❌ Form fill failed', result.error)
      else if (result.warning) onProgress?.('⚠️ Form fill', result.warning)
      else onProgress?.('✅ Form fill complete', `filled ${result.action_result.filled ?? '?'} field(s)`)
      return result
    }
  }
}

interface SaveCurrentPageAsDocumentArgs {
  file_name?: string
}

function splitTextIntoNodes (text: string): Array<{ id: string; text: string }> {
  const blocks = text.split(/\n\s*\n+/).map((block) => block.replace(/\s+/g, ' ').trim()).filter(Boolean)
  return blocks.map((block) => ({
    id: crypto.randomUUID(),
    text: block
  }))
}

function buildPageDocumentArtifact (args: SaveCurrentPageAsDocumentArgs, fullText: string): DocumentArtifact {
  const now = new Date().toISOString()
  const fileName = (args.file_name || 'current-page').replace(/[\\/:*?"<>|]/g, '_')
  const nodes = splitTextIntoNodes(fullText)

  return {
    id: crypto.randomUUID(),
    filePath: `page://${fileName}`,
    fileName: `${fileName}.txt`,
    fileSize: fullText.length,
    fileType: 'unknown',
    plainText: fullText,
    nodes: nodes.map((node, index) => ({
      id: node.id,
      type: 'paragraph' as const,
      text: node.text,
      level: 1,
      pageIndex: index + 1
    })),
    importedAt: now,
    render: {
      kind: 'html' as const,
      source: 'fallback' as const,
      status: 'unavailable' as const,
      generatedAt: now
    }
  }
}

interface ExtractedPageText {
  text: string
  totalLength: number
  truncated: boolean
}

const MAX_EXTRACT_CHUNKS = 100

async function extractPageText (
  services: ToolServices,
  target: BrowserAutomationTarget,
  tabId?: string
): Promise<ExtractedPageText> {
  const first = await ensurePageActionResult(services, { type: 'extract', ...target, maxChars: 0 }, tabId)
  if (first.ok === false) {
    throw new Error(first.error || 'Page text extraction failed.')
  }
  let text = typeof first.text === 'string' ? first.text : ''
  if (!text) return { text, totalLength: 0, truncated: false }

  let totalLength = typeof first.totalLength === 'number' && first.totalLength >= text.length
    ? first.totalLength
    : text.length
  let offset = text.length
  let guard = 0
  while (offset < totalLength && guard < MAX_EXTRACT_CHUNKS) {
    if (first.pageTarget?.webContentsId === null) throw new Error('Cannot safely identify the original page for further extraction.')
    const next = await ensurePageActionResult(services, {
      type: 'extract',
      ...target,
      offset,
      maxChars: EXTRACT_MAX_CHARS
    }, tabId || first.pageTarget?.tabId, first.pageTarget?.webContentsId, first.pageTarget?.origin, first.pageTarget?.documentVersion)
    if (next.ok === false) {
      throw new Error(next.error || 'Page text extraction failed.')
    }
    const chunk = typeof next.text === 'string' ? next.text : ''
    if (!chunk) break
    text += chunk
    offset += chunk.length
    if (typeof next.totalLength === 'number') {
      totalLength = Math.max(totalLength, next.totalLength)
    }
    guard += 1
  }

  return {
    text,
    totalLength,
    truncated: offset < totalLength
  }
}

export function toolSaveCurrentPageAsDocument (services: ToolServices): Tool {
  return {
    definition: {
      name: 'save_current_page_as_document',
      description: 'Save the full text of the active in-app browser/project page as a document artifact. Long pages are extracted in chunks; if a safety cap is reached the result includes truncated/expected length metadata plus guidance for reading the remainder. Returns an artifact_id that can be read with read_document in chunks, searched, and revisited later. Useful for long pages or when the model needs to search or repeatedly reference the page content. Prefer this built-in tool over external browser MCP when you need a durable, searchable copy of page content.',
      parameters: {
        type: 'object',
        properties: {
          frame: FRAME_PROPERTY,
          selector: {
            type: 'string',
            description: 'Optional CSS selector to extract only a portion of the page. Defaults to the full page body.'
          },
          ref: {
            type: 'string',
            description: 'Optional stable ref from read_current_page to extract only that element.'
          },
          file_name: {
            type: 'string',
            description: 'Optional display name for the saved document. Defaults to "current-page".'
          },
          tab_id: TAB_ID_PROPERTY
        }
      }
    },
    handler: async (args, onProgress) => {
      if (!services.persistDocumentArtifact) {
        throw new Error('Document persistence is unavailable in this session.')
      }

      const tabId = normalizeTabId(args)
      const normalized: SaveCurrentPageAsDocumentArgs = {
        file_name: typeof args.file_name === 'string' ? args.file_name.trim() : undefined
      }

      onProgress?.('📄 Saving current page as document', normalized.file_name || 'current-page')
      const extraction = await extractPageText(
        services,
        targetFromArgs(args),
        tabId
      )
      if (extraction.text.length === 0) {
        throw new Error('No text could be extracted from the current page.')
      }

      const artifact = buildPageDocumentArtifact(normalized, extraction.text)
      services.persistDocumentArtifact(artifact as unknown as Record<string, unknown> & { id: string })
      onProgress?.('✅ Page saved as document', `${artifact.fileName} (${artifact.plainText.length} chars)`)
      return {
        ok: true,
        artifact_id: artifact.id,
        file_name: artifact.fileName,
        total_length: artifact.plainText.length,
        source_length: extraction.totalLength,
        node_count: artifact.nodes.length,
        ...(extraction.truncated
          ? {
              truncated: true,
              warning: `Saved ${artifact.plainText.length} of ${extraction.totalLength} characters before the extraction safety cap.`,
              guidance: `The saved document is partial. Use interact_current_page with action "extract", offset=${artifact.plainText.length}, and max_chars to continue, or save a narrower selector/ref. Use read_document with artifact_id="${artifact.id}" for the saved portion.`
            }
          : {
              guidance: `Use read_document with artifact_id="${artifact.id}" to read the page in chunks.`
            })
      }
    }
  }
}
