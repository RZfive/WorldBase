import { assertPageAction, pageResultForModel, pageTextForModel } from '../../src/shared/page-automation-security.js'
import { app, BrowserWindow, nativeTheme, screen, session, type DownloadItem, type IpcMainInvokeEvent, type Session } from 'electron'
import { randomUUID } from 'node:crypto'
import { browserDownloadPath, cancelBrowserUpload, registerBrowserUpload, trackBrowserDownload } from './browser-transfers.js'
import { onRendererGone } from '../../src/main/renderer-lifetime.js'
import { networkInterfaces } from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { PROJECT_PACKAGE_EXTENSION } from '../../src/main/project-fs/project-package-service.js'
import { LAN_SERVER_PORT } from '../../src/main/constants.js'
import { t } from '../../src/main/i18n/main-i18n.js'
import { readToolImagePreview } from '../../src/main/settings/tool-image-preview.js'
import { TOOL_PREVIEW_PREFIX } from '../../src/shared/tool-run-details.js'
import { installMainWindowCloseHandler } from './desktop-native.js'
import type { PageAutomationRendererRequest, PageAutomationRendererResult } from '../../src/shared/page-automation-types.js'
import type { WorkspaceTabControlRequest, WorkspaceTabControlResult } from '../../src/shared/workspace-control-types.js'
import { forwardProjectRuntimeLog } from './project-runtime-log-routing.js'
import {
  ALLOWED_WEBVIEW_POPUP_PROTOCOLS,
  DEFAULT_MAIN_WINDOW_MIN_HEIGHT,
  DEFAULT_MAIN_WINDOW_MIN_WIDTH,
  DEFAULT_WINDOW_EXPAND_ANIMATION_DURATION_MS,
  LOCAL_APP_HOSTS,
  PAGE_AUTOMATION_REQUEST_TIMEOUT_MS,
  VIRTUAL_INTERFACE_NAME_PATTERN,
  WORKSPACE_TAB_CONTROL_TIMEOUT_MS
} from './constants.js'
import { aiRequestWindowStorage, activeWindowWidthAnimations, mainState, pendingPageAutomationRequests, pendingWorkspaceTabControlRequests, projectWindows, type EnsureWindowWidthOptions, type WindowBounds } from './state.js'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const downloadHandlerSessions = new WeakSet<Session>()
const WINDOWS_ACRYLIC_MIN_BUILD = 22621

export function installWebviewDownloadHandler (targetSession: Session): void {
  if (downloadHandlerSessions.has(targetSession)) return
  downloadHandlerSessions.add(targetSession)

  targetSession.on('will-download', (event, item: DownloadItem, source) => {
    try {
      const targetPath = browserDownloadPath(app.getPath('downloads'), item.getFilename())
      item.setSavePath(targetPath)
      trackBrowserDownload(source, item, targetPath)

      item.once('done', (_doneEvent, state) => {
        if (state !== 'completed' && state !== 'cancelled') {
          console.warn('[main] Webview download failed:', state, targetPath)
        }
      })
    } catch (error) {
      // A failed automatic destination must not fall through to a native
      // Save As dialog from a hidden guest.
      event.preventDefault()
      console.warn('[main] Failed to prepare webview download path:', error)
    }
  })
}

export function openWebviewPopupInDock (url: string, sourceWebContentsId?: number, owner = mainState.mainWindow): void {
  let parsedUrl: URL

  try {
    parsedUrl = new URL(url)
  } catch {
    return
  }

  if (!ALLOWED_WEBVIEW_POPUP_PROTOCOLS.has(parsedUrl.protocol) || parsedUrl.username || parsedUrl.password) return

  if (owner && !owner.isDestroyed() && !owner.webContents.isDestroyed()) {
    // The source id lets the renderer keep workspace-tab popups inside the
    // workspace panel instead of bouncing the whole UI to the docked app view.
    try {
      owner.webContents.send('browser:openUrlInDock', {
        url: parsedUrl.toString(),
        ...(typeof sourceWebContentsId === 'number' ? { webContentsId: sourceWebContentsId } : {})
      })
    } catch { /* The host can close between a popup request and its delivery. */ }
  }
}

export function attachMainWindowWebviewHandlers (win: BrowserWindow): void {
  win.webContents.on('will-attach-webview', (_event, preferences) => {
    if (!preferences.disableDialogs) return
    // Background guests have a dedicated sandboxed preload with no app APIs.
    preferences.preload = path.join(__dirname, 'browser-dialog-preload.js')
    preferences.contextIsolation = true
    preferences.nodeIntegration = false
    preferences.sandbox = true
  })
  win.webContents.on('did-attach-webview', (_event, guestContents) => {
    installWebviewDownloadHandler(guestContents.session)

    guestContents.setWindowOpenHandler(({ url, postBody }) => {
      // Do not replay form POSTs as GETs or create a native child window.
      if (!postBody && !win.isDestroyed() && !guestContents.isDestroyed() && guestContents.hostWebContents === win.webContents) {
        openWebviewPopupInDock(url, guestContents.id, win)
      }
      return { action: 'deny' }
    })

    // Webview guests swallow the DOM contextmenu; forward the guest-side
    // params to the host window so BrowserWebView can show its own menu.
    guestContents.on('context-menu', (_menuEvent, params) => {
      if (win.isDestroyed() || win.webContents.isDestroyed()) return
      win.webContents.send('browserPage:contextMenu', {
        webContentsId: guestContents.id,
        params: {
          x: params.x,
          y: params.y,
          selectionText: params.selectionText ?? '',
          linkURL: params.linkURL ?? '',
          mediaType: params.mediaType ?? 'none',
          srcURL: params.srcURL ?? '',
          isEditable: params.isEditable ?? false
        }
      })
    })
  })
}

function resolveRuntimePortFromUrl (value: string): number | null {
  if (!value) return null

  try {
    const parsedUrl = new URL(value)
    if (!LOCAL_APP_HOSTS.has(parsedUrl.hostname)) return null

    const port = Number(parsedUrl.port)
    if (!Number.isInteger(port) || port <= 0) return null

    return port
  } catch {
    return null
  }
}

function forwardRuntimeLog (port: number, type: 'stdout' | 'stderr', text: string): void {
  const rustClient = mainState.rustHarness
  forwardProjectRuntimeLog({
    port,
    type,
    text,
    rustSelected: true,
    rust: rustClient
      ? {
          isRunning: () => rustClient.isRunning(),
          append: async (nativePort, nativeType, nativeText) => {
            return await rustClient.callRunning('project.logs.append', {
              port: nativePort,
              type: nativeType,
              text: nativeText
            })
          }
        }
      : null,
    typeScript: null,
    onRustAppendError: error => {
      // A handoff or app-server shutdown can race with Chromium console events.
      console.warn('[rust-harness] Failed to append project renderer log:', error)
    }
  })
}

export function forwardProjectRendererConsoleMessage (level: number, message: string, line: number, sourceId: string): void {
  const levelLabel = ['debug', 'info', 'warn', 'error'][level] || String(level)
  const type: 'stdout' | 'stderr' = level >= 3 ? 'stderr' : 'stdout'
  const location = sourceId ? ` (${sourceId}:${line})` : ''
  const text = `[app:${levelLabel}] ${message}${location}`
  const port = resolveRuntimePortFromUrl(sourceId)
  if (!port) return
  forwardRuntimeLog(port, type, text)
}

export function forwardProjectLoadFailure (errorCode: number, errorDescription: string, validatedURL: string): void {
  const port = resolveRuntimePortFromUrl(validatedURL)
  if (!port) return
  const text = `[app:load-failed] ${errorDescription} (${errorCode}) (${validatedURL})`
  forwardRuntimeLog(port, 'stderr', text)
}

export function attachProjectRuntimeLogForwarding (win: BrowserWindow): void {
  win.webContents.on('console-message', (_event, level, message, line, sourceId) => {
    forwardProjectRendererConsoleMessage(level, message, line, sourceId)
  })

  win.webContents.on('did-fail-load', (_event, errorCode, errorDescription, validatedURL) => {
    forwardProjectLoadFailure(errorCode, errorDescription, validatedURL)
  })
}

export function getUrlHostname (value?: string): string | null {
  if (!value || value === 'null') return null
  try {
    return new URL(value).hostname
  } catch {
    return null
  }
}

export function isLocalAppOrigin (value?: string): boolean {
  // file:// renderers report an opaque "null" origin, so guard both the literal
  // string and actual file URLs when deciding whether to relax iframe/CORS rules.
  if (!value || value === 'null') return false
  try {
    const parsed = new URL(value)
    return parsed.protocol === 'file:' || LOCAL_APP_HOSTS.has(parsed.hostname)
  } catch {
    return false
  }
}

export function getOriginFromUrl (value?: string): string | null {
  if (!value || value === 'null') return null
  try {
    return new URL(value).origin
  } catch {
    return null
  }
}

export function isPrivateIpv4 (address: string): boolean {
  const octets = address.split('.').map(part => Number.parseInt(part, 10))
  if (octets.length !== 4 || octets.some(octet => Number.isNaN(octet) || octet < 0 || octet > 255)) {
    return false
  }

  if (octets[0] === 10) return true
  if (octets[0] === 192 && octets[1] === 168) return true
  if (octets[0] === 172 && octets[1] >= 16 && octets[1] <= 31) return true
  return false
}

export function isLinkLocalIpv4 (address: string): boolean {
  return address.startsWith('169.254.')
}

export function getPreferredLanIpv4Addresses (): string[] {
  const nets = networkInterfaces()
  const candidates: Array<{ address: string; score: number }> = []

  for (const [name, entries] of Object.entries(nets)) {
    const normalizedName = name || ''
    const isVirtualInterface = VIRTUAL_INTERFACE_NAME_PATTERN.test(normalizedName)

    for (const net of entries || []) {
      if (net.family !== 'IPv4' || net.internal || !net.address || isLinkLocalIpv4(net.address)) {
        continue
      }

      let score = 0
      if (isPrivateIpv4(net.address)) score += 100
      if (!isVirtualInterface) score += 30
      if (normalizedName.toLowerCase().includes('wi-fi') || normalizedName.toLowerCase().includes('wlan')) score += 10
      if (normalizedName.toLowerCase().includes('ethernet')) score += 10
      if (isVirtualInterface) score -= 50

      candidates.push({ address: net.address, score })
    }
  }

  const seen = new Set<string>()
  return candidates
    .sort((left, right) => right.score - left.score || left.address.localeCompare(right.address))
    .map(candidate => candidate.address)
    .filter(address => {
      if (seen.has(address)) return false
      seen.add(address)
      return true
    })
}

export function isRemoteSubresourceRequest (value: string): boolean {
  try {
    const parsed = new URL(value)
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return false
    return !LOCAL_APP_HOSTS.has(parsed.hostname)
  } catch {
    return false
  }
}

export function isLanResourceProxyRequest (value: string): boolean {
  try {
    const parsed = new URL(value)
    return LOCAL_APP_HOSTS.has(parsed.hostname) && parsed.port === String(LAN_SERVER_PORT) && parsed.pathname.startsWith('/api/resource-proxy')
  } catch {
    return false
  }
}

export function getResourceProxyUrl (resourceUrl: string): string {
  const parsed = new URL(resourceUrl)
  const protocol = parsed.protocol.replace(':', '')
  const host = encodeURIComponent(parsed.host)
  const pathname = parsed.pathname || '/'
  return `http://127.0.0.1:${LAN_SERVER_PORT}/api/resource-proxy/${protocol}/${host}${pathname}${parsed.search}`
}

export function upsertHeader (headers: Record<string, string[]>, name: string, value: string): void {
  for (const key of Object.keys(headers)) {
    if (key.toLowerCase() === name.toLowerCase()) {
      headers[key] = [value]
      return
    }
  }
  headers[name] = [value]
}

export function removeHeader (headers: Record<string, string[]>, name: string): void {
  for (const key of Object.keys(headers)) {
    if (key.toLowerCase() === name.toLowerCase()) {
      delete headers[key]
    }
  }
}

export function setupEmbeddedAppCorsWorkaround (): void {
  session.defaultSession.webRequest.onBeforeRequest((details, callback) => {
    const referrer = typeof details.referrer === 'string' ? details.referrer : undefined
    const isFromLocalApp = isLocalAppOrigin(referrer)
    const isFrameRequest = details.resourceType === 'mainFrame' || details.resourceType === 'subFrame'
    const method = (details.method || 'GET').toUpperCase()

    if (
      !isFromLocalApp ||
      isFrameRequest ||
      !isRemoteSubresourceRequest(details.url) ||
      isLanResourceProxyRequest(details.url) ||
      (method !== 'GET' && method !== 'HEAD')
    ) {
      callback({})
      return
    }

    callback({ redirectURL: getResourceProxyUrl(details.url) })
  })

  session.defaultSession.webRequest.onHeadersReceived((details, callback) => {
    const referrer = typeof details.referrer === 'string' ? details.referrer : undefined
    const isFromLocalApp = isLocalAppOrigin(referrer)
    const isFrameRequest = details.resourceType === 'mainFrame' || details.resourceType === 'subFrame'

    if (!isFromLocalApp || !isRemoteSubresourceRequest(details.url)) {
      callback({ responseHeaders: details.responseHeaders })
      return
    }

    const headers = { ...(details.responseHeaders || {}) }

    if (isFrameRequest) {
      removeHeader(headers, 'X-Frame-Options')
      removeHeader(headers, 'Content-Security-Policy')
      removeHeader(headers, 'Content-Security-Policy-Report-Only')
      callback({ responseHeaders: headers })
      return
    }

    const allowOrigin = getOriginFromUrl(referrer) || '*'
    upsertHeader(headers, 'Access-Control-Allow-Origin', allowOrigin)
    upsertHeader(headers, 'Access-Control-Allow-Methods', 'GET, HEAD, OPTIONS')
    upsertHeader(headers, 'Cross-Origin-Resource-Policy', 'cross-origin')
    upsertHeader(headers, 'Vary', 'Origin')

    callback({ responseHeaders: headers })
  })
}

export function broadcastToAppWindows (channel: string, payload: unknown): void {
  const windows = new Set<BrowserWindow>()
  if (mainState.mainWindow && !mainState.mainWindow.isDestroyed()) {
    windows.add(mainState.mainWindow)
  }
  for (const win of projectWindows.values()) {
    if (!win.isDestroyed()) {
      windows.add(win)
    }
  }
  for (const win of windows) {
    win.webContents.send(channel, payload)
  }
}

export function getSenderWindow (event: IpcMainInvokeEvent): BrowserWindow | null {
  return BrowserWindow.fromWebContents(event.sender)
}

export function getActiveAiRequestWindow (): BrowserWindow | null {
  return aiRequestWindowStorage.getStore() ?? mainState.mainWindow
}

export function runWithAiRequestWindow<T> (win: BrowserWindow | null, task: () => Promise<T>): Promise<T> {
  return aiRequestWindowStorage.run(win, task)
}

export async function requestPageAutomationFromRenderer<T extends PageAutomationRendererResult> (request: PageAutomationRendererRequest, tabId?: string, conversationId?: string, signal?: AbortSignal): Promise<T> {
  signal?.throwIfAborted()
  const targetWindow = getActiveAiRequestWindow()
  if (!targetWindow || targetWindow.isDestroyed() || targetWindow.webContents.isDestroyed()) {
    throw new Error(t('mainDialog.pageAutomationNoWindow'))
  }

  if (request.type === 'action') assertPageAction(request.action)
  return await new Promise<T>((resolve, reject) => {
    const requestId = randomUUID()
    const sender = targetWindow.webContents
    const senderId = sender.id
    const cleanup = () => {
      clearTimeout(timeout)
      pendingPageAutomationRequests.delete(requestId)
      signal?.removeEventListener('abort', abort)
      stopWatching()
      cancelBrowserUpload(requestId, senderId)
    }
    const cancel = (error: Error) => {
      cleanup()
      try {
        if (!sender.isDestroyed()) sender.send('pageAutomation:cancel', { requestId })
      } catch { /* The host can disappear while a request is in flight. */ }
      reject(error)
    }
    const abort = () => cancel(new Error(t('mainDialog.userAbortedTask')))
    const timeout = setTimeout(() => cancel(new Error(t('mainDialog.pageAutomationTimeout'))), PAGE_AUTOMATION_REQUEST_TIMEOUT_MS)

    let stopWatching = () => {}
    registerBrowserUpload(requestId, senderId, request)
    pendingPageAutomationRequests.set(requestId, {
      senderId,
      resolve: (result) => {
        cleanup()
        try { resolve(pageResultForModel(result) as T) } catch (error) { reject(error) }
      },
      reject: error => {
        cleanup()
        reject(new Error(pageTextForModel(error.message)))
      },
      timeout
    })
    signal?.addEventListener('abort', abort, { once: true })
    stopWatching = onRendererGone(sender, () => {
      cleanup()
      reject(new Error(t('mainDialog.pageAutomationNoWindow')))
    })
    if (!pendingPageAutomationRequests.has(requestId)) return
    try {
      sender.send('pageAutomation:request', {
        requestId,
        ...(tabId ? { tabId } : {}),
        ...(conversationId ? { conversationId } : {}),
        request
      })
    } catch {
      cancel(new Error(t('mainDialog.pageAutomationNoWindow')))
    }
  })
}

/**
 * Round-trip for the AI `manage_workspace_tabs` tool: the tab state lives in
 * the renderer's workspace store, so list/activate/close must be answered
 * there (activate/close go through the chat shell to reuse the panel's
 * window-width animation). Mirrors `requestPageAutomationFromRenderer`.
 */
export async function requestWorkspaceTabControlFromRenderer (request: WorkspaceTabControlRequest): Promise<WorkspaceTabControlResult> {
  const targetWindow = getActiveAiRequestWindow()
  if (!targetWindow || targetWindow.isDestroyed() || targetWindow.webContents.isDestroyed()) {
    throw new Error('No active Electron window for workspace tab control')
  }

  return await new Promise<WorkspaceTabControlResult>((resolve, reject) => {
    const requestId = randomUUID()
    const sender = targetWindow.webContents
    let stopWatching = () => {}
    const cleanup = () => {
      clearTimeout(timeout)
      pendingWorkspaceTabControlRequests.delete(requestId)
      stopWatching()
    }
    const fail = (error: Error) => {
      cleanup()
      reject(error)
    }
    const timeout = setTimeout(() => fail(new Error('Workspace tab control timed out in the renderer')), WORKSPACE_TAB_CONTROL_TIMEOUT_MS)

    pendingWorkspaceTabControlRequests.set(requestId, {
      senderId: sender.id,
      resolve: (result) => {
        cleanup()
        try { resolve(pageResultForModel(result)) } catch (error) { reject(error) }
      },
      reject: fail,
      timeout
    })

    const unavailable = () => fail(new Error('The workspace window was closed or reloaded.'))
    stopWatching = onRendererGone(sender, unavailable)
    if (!pendingWorkspaceTabControlRequests.has(requestId)) return
    try {
      sender.send('workspace:tabControl', { requestId, request })
    } catch { unavailable() }
  })
}

/**
 * Routing policy for web retrieval: static fetches first, the built-in
 * workspace browser when they are blocked, external browser MCP only as a
 * last resort. Used by background bots. Interactive chat uses the active
 * tool catalog in Rust to select its web instructions.
 */
export function buildWebCapabilityPolicySection (): string {
  return [
    '## Web access policy (built-in first)',
    '- Follow this capability ladder: L0 static web_search / web_fetch -> L1 built-in workspace browser -> L2 external browser MCP (chrome/playwright). Always use the lowest level that can complete the job.',
    '- For public web content, start with L0 web_search / web_fetch. They are fast and silent, but they do not run JavaScript and have no login session.',
    '- When a web_search / web_fetch result reports `access: "blocked"` or `"degraded"` (HTTP 401/403/429/503, an anti-bot challenge, a thin JS-only shell page, or all search sources failed), do NOT retry the same static request. Switch to L1, the built-in workspace browser:',
    '  1. Reuse a relevant tab or call open_workspace_tab with kind "browser" and the target URL. Browser tabs open in the background.',
    '  2. Pass the returned tab_id to read_current_page with mode "article" for readable page content.',
    '  3. interact_current_page only when the information requires an action (site search box, pagination, cookie banner).',
    '- For known interactive or JS-rendered pages, use the built-in browser directly. Use one interact_current_page batch with exact visible control names (optional roles) or stable refs. End with wait_for on a specific result. Check completed steps and the returned snapshot before doing anything else. Never replay a submission.',
    '- The built-in browser reuses the app\'s persistent session. If login, verification or user confirmation is required, pause interaction on that tab. Leave it open. Ask the user to open View pages in this conversation or Bot, take control, complete the step and return control to AI. Read the same tab_id again before continuing. Never request credentials.',
    '- Use the built-in page tools for navigation, history, keyboard, clicks and drags by element or viewport CSS coordinates, same-origin iframe controls, forms, stable refs, batch/wait/find, allowlisted read-only properties, viewport emulation, screenshots and diagnostics. Upload authorized files only with a standalone upload action. Use read_current_page mode "downloads" to verify downloads.',
    '- Use interact_current_page action="emulate" to verify prefers-color-scheme (light/dark), prefers-reduced-motion, print media, mobile viewport/device scale, or a custom user agent; combine it with read_current_page screenshot/diagnostics and reset with reset=true. Screenshots and emulation are built in and are not reasons to use external browser MCP.',
    '- Only use L2 browser-class mcp__ tools (chrome/playwright MCP) for capabilities the built-in surface genuinely lacks: CDP network interception, performance tracing, CI browser matrices, and similar CDP-level work. Require a configured browser MCP server; those calls need user approval.',
    '- Each conversation can use its own hidden background host after open_workspace_tab (kind "browser" or "project") or open_project_app. For `page_tools_background_host_missing`, open the tab in that workspace first. For `page_tools_foreground_required`, report the unavailable workspace and pause that step. Never use chrome/playwright MCP as a workaround.',
    '- A loopback project preview must use open_workspace_tab(kind="project") with project_id or open_project_app. A localhost rejection from open_workspace_tab(kind="browser") is not a capability gap and is not a reason to use external browser MCP.',
    '- Use manage_workspace_tabs(action="list") after a popup to identify its tab_id. Pass tab_id to read_current_page and interact_current_page without revealing the page. Keep Bot tabs in the background.',
    '- Never call web_search/web_fetch for a page that is already open in the embedded browser; read_current_page is the source of truth for it.'
  ].join('\n')
}

export function sanitizeProjectPackageBaseName (value: string): string {
  const normalized = value
    .normalize('NFKC')
    .replace(/[\\/:*?"<>|]+/g, '_')
    .replace(/\s+/g, ' ')
    .trim()

  return normalized || 'the-world-app'
}

export function createProjectPackageDefaultName (projectName: string, projectId: string): string {
  const now = new Date()
  const stamp = `${now.getFullYear()}${String(now.getMonth() + 1).padStart(2, '0')}${String(now.getDate()).padStart(2, '0')}-${String(now.getHours()).padStart(2, '0')}${String(now.getMinutes()).padStart(2, '0')}`
  return `${sanitizeProjectPackageBaseName(projectName || projectId)}-${stamp}.${PROJECT_PACKAGE_EXTENSION}`
}

export function guessImageExtension (mimeType: string): string {
  const normalized = mimeType.toLowerCase()
  if (normalized.includes('png')) return 'png'
  if (normalized.includes('jpeg') || normalized.includes('jpg')) return 'jpg'
  if (normalized.includes('webp')) return 'webp'
  if (normalized.includes('gif')) return 'gif'
  if (normalized.includes('svg')) return 'svg'
  return 'png'
}

export async function resolveImageBuffer (imageUrl: string): Promise<{ buffer: Buffer; mimeType: string }> {
  if (imageUrl.startsWith(TOOL_PREVIEW_PREFIX)) {
    const preview = await readToolImagePreview(app.getPath('userData'), imageUrl)
    if (!preview) throw new Error(t('chatUi.imagePreviewExpired'))
    return preview
  }
  if (imageUrl.startsWith('data:')) {
    const match = imageUrl.match(/^data:([^;]+);base64,(.+)$/)
    if (!match) {
      throw new Error(t('mainDialog.unsupportedImageData'))
    }

    return {
      mimeType: match[1],
      buffer: Buffer.from(match[2], 'base64')
    }
  }

  const response = await fetch(imageUrl)
  if (!response.ok) {
    throw new Error(t('mainDialog.imageDownloadFailed', { status: response.status }))
  }

  const mimeType = response.headers.get('content-type') || 'image/png'
  const arrayBuffer = await response.arrayBuffer()
  return {
    mimeType,
    buffer: Buffer.from(arrayBuffer)
  }
}

export function buildRendererWindowUrl (projectId?: string): { devUrl?: string; filePath?: string; query?: Record<string, string> } {
  if (process.env.VITE_DEV_SERVER_URL) {
    const url = new URL(process.env.VITE_DEV_SERVER_URL)
    if (projectId) {
      url.searchParams.set('projectWindow', projectId)
    }
    return { devUrl: url.toString() }
  }

  const query = projectId ? { projectWindow: projectId } : undefined
  return {
    filePath: path.join(__dirname, '../../dist/index.html'),
    query
  }
}

export function getProjectsDir (): string {
  const userDataPath = app.getPath('userData')
  return path.join(userDataPath, 'projects')
}

export function getSnapshotsDir (): string {
  const userDataPath = app.getPath('userData')
  return path.join(userDataPath, 'snapshots')
}

export function createWindow (show = true): { window: BrowserWindow; loaded: Promise<void> } {
  nativeTheme.themeSource = mainState.settingsStore?.getThemePreference() ?? 'system'
  const isMac = process.platform === 'darwin'
  const isWindows = process.platform === 'win32'
  const hasWindowsAcrylic = isWindows && Number(process.getSystemVersion().split('.')[2]) >= WINDOWS_ACRYLIC_MIN_BUILD
  const hasNativeWindowMaterial = isMac || hasWindowsAcrylic
  const useWindowsFallback = isWindows && !hasWindowsAcrylic
  const windowsFallbackColor = () => nativeTheme.shouldUseDarkColors ? '#252b35' : '#dce1e8'
  const mainWindow = new BrowserWindow({
    show,
    width: 1200,
    height: 800,
    frame: false,
    transparent: isMac,
    backgroundColor: hasNativeWindowMaterial ? '#00000000' : useWindowsFallback ? windowsFallbackColor() : '#0f0f10',
    ...(isMac ? { vibrancy: 'sidebar' as const, visualEffectState: 'active' as const } : {}),
    ...(hasWindowsAcrylic ? { backgroundMaterial: 'acrylic' as const } : {}),
    minWidth: DEFAULT_MAIN_WINDOW_MIN_WIDTH,
    minHeight: DEFAULT_MAIN_WINDOW_MIN_HEIGHT,
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      additionalArguments: hasNativeWindowMaterial ? ['--worldbase-native-window-material'] : [],
      contextIsolation: true,
      nodeIntegration: false,
      // Chromium/AppKit own trackpad phases, momentum and elastic scrolling.
      scrollBounce: process.platform === 'darwin',
      webviewTag: true
    }
  })
  mainState.mainWindow = mainWindow
  // An opaque srcdoc cannot leave its document, even via a script or meta refresh.
  mainWindow.webContents.on('will-frame-navigate', event => {
    if ([event.frame, event.initiator].some(frame => frame?.url.startsWith('about:srcdoc')) &&
        event.url !== 'about:srcdoc' && event.url !== 'about:blank') event.preventDefault()
  })

  if (useWindowsFallback) {
    const updateBackgroundColor = () => mainWindow.setBackgroundColor(windowsFallbackColor())
    nativeTheme.on('updated', updateBackgroundColor)
    mainWindow.once('closed', () => nativeTheme.removeListener('updated', updateBackgroundColor))
  }

  attachMainWindowWebviewHandlers(mainState.mainWindow)
  attachProjectRuntimeLogForwarding(mainState.mainWindow)

  mainState.mainWindow.webContents.on('console-message', (_event, level, message, line, sourceId) => {
    if (!/(\[web-apps\]|\[launchpad\]|\[browser-webview\])/.test(message)) return
    const levelLabel = ['debug', 'info', 'warn', 'error'][level] || String(level)
    console.log(`[renderer:${levelLabel}] ${message} (${sourceId}:${line})`)
  })

  const loaded = process.env.VITE_DEV_SERVER_URL
    ? mainWindow.loadURL(process.env.VITE_DEV_SERVER_URL)
    : mainWindow.loadFile(path.join(__dirname, '../../dist/index.html'))

  installMainWindowCloseHandler(mainWindow)

  mainState.mainWindow.on('closed', () => {
    stopWindowWidthAnimation(mainState.mainWindow)
    mainState.mainWindow = null
  })

  return { window: mainWindow, loaded }
}

export function stopWindowWidthAnimation (targetWindow: BrowserWindow | null, result?: { applied: boolean; width: number }): void {
  if (!targetWindow) return

  const animation = activeWindowWidthAnimations.get(targetWindow.id)
  if (!animation) return

  clearInterval(animation.timer)
  activeWindowWidthAnimations.delete(targetWindow.id)
  animation.resolve(result ?? {
    applied: false,
    width: targetWindow.isDestroyed() ? 0 : targetWindow.getBounds().width
  })
}

export function resolveWindowBoundsForMinimumWidth (
  targetWindow: BrowserWindow,
  requestedWidth: number,
  options?: EnsureWindowWidthOptions
): { currentBounds: WindowBounds; nextBounds: WindowBounds; canResize: boolean } {
  const currentBounds = targetWindow.getBounds()

  if (!Number.isFinite(requestedWidth) || requestedWidth <= 0 || targetWindow.isMaximized() || targetWindow.isFullScreen()) {
    return { currentBounds, nextBounds: currentBounds, canResize: false }
  }

  const [minimumWindowWidth] = targetWindow.getMinimumSize()
  const desiredWidth = Math.max(minimumWindowWidth || 0, Math.round(requestedWidth))
  const display = screen.getDisplayMatching(currentBounds)
  const maxDisplayWidth = display.workArea.width >= minimumWindowWidth
    ? display.workArea.width
    : minimumWindowWidth
  const nextWidth = Math.min(desiredWidth, maxDisplayWidth)
  const allowShrink = Boolean(options?.allowShrink)

  if (currentBounds.width === nextWidth || (!allowShrink && currentBounds.width >= nextWidth)) {
    return { currentBounds, nextBounds: currentBounds, canResize: false }
  }

  const maxX = display.workArea.x + display.workArea.width - nextWidth
  const nextX = maxX < display.workArea.x
    ? display.workArea.x
    : Math.min(
        Math.max(display.workArea.x, Math.round(currentBounds.x - (nextWidth - currentBounds.width) / 2)),
        maxX
      )
  const maxY = display.workArea.y + display.workArea.height - currentBounds.height
  const nextY = maxY < display.workArea.y
    ? display.workArea.y
    : Math.min(Math.max(display.workArea.y, currentBounds.y), maxY)

  return {
    currentBounds,
    nextBounds: {
      x: nextX,
      y: nextY,
      width: nextWidth,
      height: currentBounds.height
    },
    canResize: true
  }
}

export async function animateWindowBounds (targetWindow: BrowserWindow, currentBounds: WindowBounds, nextBounds: WindowBounds, durationMs?: number): Promise<{ applied: boolean; width: number }> {
  const duration = Number.isFinite(durationMs)
    ? Math.max(120, Math.round(durationMs || 0))
    : DEFAULT_WINDOW_EXPAND_ANIMATION_DURATION_MS

  if (
    duration <= 0
    || (currentBounds.width === nextBounds.width
      && currentBounds.x === nextBounds.x
      && currentBounds.y === nextBounds.y
      && currentBounds.height === nextBounds.height)
  ) {
    targetWindow.setBounds(nextBounds)
    return { applied: true, width: nextBounds.width }
  }

  stopWindowWidthAnimation(targetWindow)

  return await new Promise((resolve) => {
    const startTime = Date.now()
    const deltaX = nextBounds.x - currentBounds.x
    const deltaY = nextBounds.y - currentBounds.y
    const deltaWidth = nextBounds.width - currentBounds.width
    const deltaHeight = nextBounds.height - currentBounds.height
    const timer = setInterval(() => {
      if (targetWindow.isDestroyed()) {
        stopWindowWidthAnimation(targetWindow, { applied: false, width: 0 })
        return
      }

      const elapsed = Date.now() - startTime
      const progress = Math.min(1, elapsed / duration)
      const easedProgress = 1 - Math.pow(1 - progress, 3)

      targetWindow.setBounds({
        x: Math.round(currentBounds.x + deltaX * easedProgress),
        y: Math.round(currentBounds.y + deltaY * easedProgress),
        width: Math.round(currentBounds.width + deltaWidth * easedProgress),
        height: Math.round(currentBounds.height + deltaHeight * easedProgress)
      })

      if (progress >= 1) {
        targetWindow.setBounds(nextBounds)
        stopWindowWidthAnimation(targetWindow, { applied: true, width: nextBounds.width })
      }
    }, 16)

    activeWindowWidthAnimations.set(targetWindow.id, { timer, resolve })
  })
}

export function setWindowMinimumWidth (targetWindow: BrowserWindow, requestedWidth: number): { success: boolean; width: number } {
  if (!Number.isFinite(requestedWidth) || requestedWidth <= 0) {
    return {
      success: false,
      width: targetWindow.getMinimumSize()[0] || DEFAULT_MAIN_WINDOW_MIN_WIDTH
    }
  }

  const display = screen.getDisplayMatching(targetWindow.getBounds())
  const [, minimumHeight] = targetWindow.getMinimumSize()
  const nextMinimumWidth = Math.min(Math.round(requestedWidth), display.workArea.width)
  targetWindow.setMinimumSize(nextMinimumWidth, minimumHeight || DEFAULT_MAIN_WINDOW_MIN_HEIGHT)

  return {
    success: true,
    width: nextMinimumWidth
  }
}

export async function ensureWindowHasMinimumWidth (targetWindow: BrowserWindow, requestedWidth: number, options?: EnsureWindowWidthOptions): Promise<{ applied: boolean; width: number }> {
  const { currentBounds, nextBounds, canResize } = resolveWindowBoundsForMinimumWidth(targetWindow, requestedWidth, options)

  if (!canResize) {
    return { applied: false, width: currentBounds.width }
  }

  if (options?.animate) {
    return await animateWindowBounds(targetWindow, currentBounds, nextBounds, options.durationMs)
  }

  stopWindowWidthAnimation(targetWindow)
  targetWindow.setBounds(nextBounds)

  return { applied: true, width: nextBounds.width }
}
