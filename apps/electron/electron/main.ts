import { app, BrowserWindow, dialog, ipcMain, net, protocol } from 'electron'
import { readdir } from 'node:fs/promises'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { STUDIO_IMAGE_SCHEME } from '../src/main/settings/image-library-store.js'
import { readToolImagePreview } from '../src/main/settings/tool-image-preview.js'
import { TOOL_PREVIEW_PREFIX } from '../src/shared/tool-run-details.js'
import { APP_DISPLAY_NAME } from './main-process/constants.js'
import { mainState } from './main-process/state.js'
import { DesktopService } from './main-process/desktop-service.js'
import { minimizeOnClose } from './main-process/desktop-native.js'
import { handleRustHostRequest, initializeServices, warmDesktopServices, scheduleConversationCatalogSave } from './main-process/services.js'
import { startCliHost } from './main-process/cli-host.js'
import { setupIPC } from './main-process/ipc.js'
import { startSelectedRustHarness } from './main-process/ai/selected-execution-engine.js'
import { botAskUserBroker } from '../src/main/long-term-goals/bot-ask-user-broker.js'
import { focusMainWindow } from '../src/main/notifications.js'
import { setMainLocale } from '../src/main/i18n/main-i18n.js'
import { createWindow, getProjectsDir, setupEmbeddedAppCorsWorkaround } from './main-process/windows.js'
import { reportStartup } from '../src/main/app-start-report/startup-report-service.js'
import { ensureLoginShellPath } from '../src/main/system-capabilities/shell-path.js'
import { isHotPayloadActive } from '../src/main/app-update/hot-payload-store.js'
import { CREATIVE_CANVAS_VIDEO_SCHEME } from '../src/shared/creative-canvas-video.js'
import { CREATIVE_CANVAS_AUDIO_SCHEME } from '../src/shared/creative-canvas-audio.js'
import { registerCreativeCanvasAudio } from './main-process/creative-canvas-audio.js'
import { registerCreativeCanvasVideoIpc, registerCreativeCanvasVideoProtocol } from './main-process/creative-canvas-video.js'
import { findLegacyUserDataPaths, migrateUserDataForRename } from './main-process/user-data-migration.js'
import { withStartupDeadline } from './main-process/startup.js'

app.setName(APP_DISPLAY_NAME)
app.setAppUserModelId('com.theworld.app')
app.setPath('userData', path.join(app.getPath('appData'), APP_DISPLAY_NAME))

// Electron 40 / Chromium 144 gates elastic scrolling of overflow containers
// separately from webPreferences.scrollBounce. Chromium 145 enables it by default.
if (process.platform === 'darwin' && Number(process.versions.chrome.split('.')[0]) < 145) {
  const features = new Set(app.commandLine.getSwitchValue('enable-features').split(',').filter(Boolean))
  features.add('OverscrollEffectOnNonRootScrollers')
  app.commandLine.appendSwitch('enable-features', [...features].join(','))
}

// The image-library studio serves thumbnails/originals over a privileged custom
// protocol so the renderer references images by URL (browser-managed decode/cache)
// instead of holding multi-MB base64 in memory. Must be registered before ready.
protocol.registerSchemesAsPrivileged([
  {
    scheme: STUDIO_IMAGE_SCHEME,
    privileges: { standard: true, secure: true, supportFetchAPI: true, stream: true, bypassCSP: true }
  },
  {
    scheme: CREATIVE_CANVAS_VIDEO_SCHEME,
    privileges: { standard: true, secure: true, supportFetchAPI: true, stream: true, corsEnabled: true }
  },
  {
    scheme: CREATIVE_CANVAS_AUDIO_SCHEME,
    privileges: { standard: true, secure: true, supportFetchAPI: true, stream: true, corsEnabled: true }
  }
])

let startupWindow: BrowserWindow | undefined
let desktopReady = false
let closeCliHost: (() => void) | undefined

async function enableCliHost (): Promise<void> {
  const chinese = app.getLocale().toLowerCase().startsWith('zh')
  const stop = await startCliHost({
    userData: app.getPath('userData'),
    dispatch: handleRustHostRequest,
    async confirm (request, detail) {
      const win = mainState.mainWindow
      if (!win || win.isDestroyed() || mainState.isQuitCleanupRunning || request.signal?.aborted) return false
      if (win.isMinimized()) win.restore()
      win.show()
      win.focus()
      const { response } = await dialog.showMessageBox(win, {
        type: 'warning',
        title: 'WorldBase CLI',
        message: chinese ? '允许终端助手执行这一次桌面操作？' : 'Allow this desktop operation from WorldBase CLI?',
        detail: (chinese
          ? '请核对下方操作。它可能读取敏感内容、提交网页表单、执行命令或调用付费服务。结果会返回终端助手。'
          : 'Check the action below. It may read private data, submit a form, execute a command or use a paid service. Results go to the CLI agent.') + '\n\n' + detail,
        buttons: chinese ? ['拒绝', '允许本次'] : ['Deny', 'Allow once'],
        defaultId: 0, cancelId: 0, noLink: true, signal: request.signal
      })
      return response === 1 && !win.isDestroyed() && win === mainState.mainWindow && !mainState.isQuitCleanupRunning
    }
  })
  if (mainState.isQuitCleanupRunning || mainState.hasFinishedQuitCleanup) stop()
  else closeCliHost = stop
}

function showStartupWindow (): BrowserWindow {
  const chinese = app.getLocale().toLowerCase().startsWith('zh')
  const title = chinese ? '正在启动 WorldBase' : 'Starting WorldBase'
  const detail = chinese ? '正在准备本地环境…' : 'Preparing the local environment…'
  const window = new BrowserWindow({
    width: 380,
    height: 175,
    resizable: false,
    title: APP_DISPLAY_NAME,
    backgroundColor: '#181b24',
    webPreferences: { partition: 'startup', sandbox: true }
  })
  window.webContents.setWindowOpenHandler(() => ({ action: 'deny' }))
  const html = `<!doctype html><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'"><title>WorldBase</title><style>body{background:#181b24;color:#f1f3f8;font:15px system-ui;display:grid;place-content:center;height:100vh;margin:0;text-align:center}h1{font-size:20px;margin:0 0 10px}p{margin:0;color:#b3bdcf}</style><main role="status"><h1>${title}</h1><p>${detail}</p></main>`
  void window.loadURL(`data:text/html;charset=utf-8,${encodeURIComponent(html)}`).catch(error => {
    if (!window.isDestroyed()) console.warn('[main] Startup window could not load:', error)
  })
  return window
}

function focusDesktopWindow (): void {
  mainState.desktop?.hidePanel()
  if (!desktopReady) {
    focusMainWindow(startupWindow)
  } else if (mainState.mainWindow && !mainState.mainWindow.isDestroyed()) {
    focusMainWindow(mainState.mainWindow)
  } else {
    void createWindow().loaded.catch(error => console.error('[main] Could not reopen main window:', error))
  }
}

function startDesktop (): void {
  app.on('activate', focusDesktopWindow)
  app.on('second-instance', focusDesktopWindow)
  void app.whenReady().then(bootDesktop).catch(showStartupFailure)
}

async function bootDesktop (): Promise<void> {
  const splash = startupWindow = showStartupWindow()
  let startMinimized = false
  splash.on('close', event => {
    if (mainState.hasFinishedQuitCleanup) return
    event.preventDefault()
    startMinimized = true
    minimizeOnClose(splash)
  })
  splash.on('restore', () => { startMinimized = false })
  splash.once('closed', () => {
    startupWindow = undefined
    if (!desktopReady && !mainState.hasFinishedQuitCleanup) app.quit()
  })

  // Probe only the known legacy locations. Empty or cache-only profiles are
  // left untouched, and normal stores always open after a required migration.
  const shellPathReady = withStartupDeadline('Login shell PATH', 6000, ensureLoginShellPath)
    .catch(error => console.warn('[main] Continuing with the existing PATH:', error.message))
  const legacyPaths = await withStartupDeadline('Legacy user data check', 8000, () =>
    findLegacyUserDataPaths(app.getPath('appData'), app.getPath('userData')))
  if (legacyPaths.length > 0) {
    const migration = new AbortController()
    try {
      await withStartupDeadline('Legacy user data migration', 90_000, () => migrateUserDataForRename(legacyPaths, migration.signal))
    } finally {
      migration.abort()
    }
  }

  let markRendererReady!: () => void
  const rendererReady = new Promise<void>(resolve => { markRendererReady = resolve })
  await shellPathReady
  await withStartupDeadline('Local services', 20_000, () => initializeServices(rendererReady))
  await withStartupDeadline('Desktop IPC', 10_000, registerDesktopIpc)

  // Preserve project recovery before exposing project launch actions, but
  // never run a process scan for a profile that has no projects to recover.
  const hasProjects = await withStartupDeadline('Local projects check', 5000, async () => {
    const entries = await readdir(getProjectsDir(), { withFileTypes: true })
    return entries.some(entry => !entry.name.startsWith('.') && (entry.isDirectory() || entry.isSymbolicLink()))
  })
  let backendHealthy: boolean | undefined
  if (hasProjects) backendHealthy = await checkStartupHarness(true)

  const { window, loaded } = createWindow(false)
  mainState.desktop?.start()
  await withStartupDeadline('Main window', 20_000, () => loaded)
  desktopReady = true
  if (startMinimized || splash.isMinimized()) {
    if (process.platform !== 'darwin') window.showInactive()
    window.minimize()
  } else {
    window.show()
  }
  markRendererReady()
  splash.destroy()
  if (process.argv.includes('--cli-host')) {
    void enableCliHost().catch(() => console.warn('[main] Unable to start the local CLI host'))
  }

  // Fresh profiles can open Settings and the desktop even if Rust is still
  // initializing. Never confirm a hot boot from the startup window alone.
  const backend = backendHealthy === undefined ? checkStartupHarness(false) : Promise.resolve(backendHealthy)
  void backend.then(healthy => {
    if (mainState.isQuitCleanupRunning || mainState.hasFinishedQuitCleanup) return
    void warmDesktopServices().catch(error => console.warn('[main] Background startup failed:', error))
    if (healthy && isHotPayloadActive()) {
      void mainState.updateService?.confirmHotBoot().catch(error => console.warn('[main] Hot boot confirm failed:', error))
    }
  })

  void reportStartup({
    settingsStore: mainState.settingsStore!,
    systemService: mainState.systemService!
  }).catch(error => console.warn('[main] Startup report failed:', error))
  void mainState.updateService!.checkForUpdates().catch(error => console.warn('[main] Startup update check failed:', error))
}

async function registerDesktopIpc (): Promise<void> {
  setupEmbeddedAppCorsWorkaround()
  setMainLocale(mainState.settingsStore!.getLanguagePreference())
  mainState.desktop = new DesktopService(scheduleConversationCatalogSave)
  setupIPC()
  await registerCreativeCanvasAudio()
  await registerCreativeCanvasVideoProtocol()
  // Supplying the dependencies registers handlers synchronously. Only old
  // video-job recovery stays in the background.
  void registerCreativeCanvasVideoIpc({ ipcMain, userDataPath: app.getPath('userData') }).catch(error => {
    console.warn('[creative-canvas] Unable to resume video jobs:', error)
  })

  // Image URLs are content-addressed; edits change the URL rather than mutating
  // the cached response.
  protocol.handle(STUDIO_IMAGE_SCHEME, async (request) => {
    try {
      if (request.url.startsWith(TOOL_PREVIEW_PREFIX)) {
        const preview = await readToolImagePreview(app.getPath('userData'), request.url)
        if (!preview) return new Response(null, { status: 404 })
        return new Response(new Uint8Array(preview.buffer), { headers: {
          'Content-Type': preview.mimeType,
          'Cache-Control': 'private, no-store',
          'X-Content-Type-Options': 'nosniff'
        } })
      }
      const nativeImage = await readRustStudioImage(request.url)
      if (nativeImage) return nativeImage
      const filePath = await mainState.imageLibraryStore?.resolveImageRequest(request.url)
      if (!filePath) return new Response(null, { status: 404 })
      const res = await net.fetch(pathToFileURL(filePath).toString())
      const headers = new Headers(res.headers)
      headers.set('Cache-Control', 'public, max-age=31536000, immutable')
      return new Response(res.body, { status: res.status, statusText: res.statusText, headers })
    } catch {
      return new Response(null, { status: 500 })
    }
  })
}

async function checkStartupHarness (recoverProjects: boolean): Promise<boolean> {
  try {
    await withStartupDeadline('Rust backend handshake', 30_000, startSelectedRustHarness)
    if (recoverProjects) {
      await withStartupDeadline('Project recovery', 16_000, () => mainState.rustHarness?.callRunning('project.process.cleanupOrphans', {}))
    }
    return true
  } catch (error) {
    console.warn('[main] Backend startup did not complete:', error)
    return false
  }
}

async function showStartupFailure (error: unknown): Promise<void> {
  console.error('[main] Startup failed:', error)
  try {
    if (app.isPackaged) {
      const chinese = app.getLocale().toLowerCase().startsWith('zh')
      const window = startupWindow
      const options = {
        type: 'error' as const,
        title: APP_DISPLAY_NAME,
        message: chinese ? 'WorldBase 启动失败' : 'WorldBase could not start',
        detail: error instanceof Error ? error.message : String(error),
        buttons: [chinese ? '退出' : 'Quit']
      }
      if (window && !window.isDestroyed()) await dialog.showMessageBox(window, options)
      else await dialog.showMessageBox(options)
    }
  } finally {
    mainState.rustHarness?.dispose()
    app.exit(1)
  }
}

// Only the primary process may read or migrate the user's profile.
if (app.requestSingleInstanceLock()) startDesktop()
else app.quit()

/**
 * Rust mode keeps the image-library index in the harness database. The custom
 * protocol remains an Electron UI transport, but it must not require the TS
 * gallery cache to have imported the image first.
 */
async function readRustStudioImage (rawUrl: string): Promise<Response | null> {
  const client = mainState.rustHarness
  if (!client?.isAvailable()) return new Response(null, { status: 503 })
  let id = ''
  let variant: 'thumb' | 'full' = 'full'
  try {
    const url = new URL(rawUrl)
    const parts = url.pathname.split('/').filter(Boolean)
    id = decodeURIComponent(parts[0] || '')
    variant = parts[1] === 'thumb' ? 'thumb' : 'full'
  } catch {
    return new Response(null, { status: 400 })
  }
  if (!/^[a-zA-Z0-9_-]{1,128}$/.test(id)) return new Response(null, { status: 400 })

  try {
    const result = await client.call<Record<string, unknown>>('studio.library.read', { id, variant })
    const dataUrl = typeof result.dataUrl === 'string' ? result.dataUrl : ''
    const match = /^data:([^;,]+);base64,([A-Za-z0-9+/=]+)$/.exec(dataUrl)
    if (!match) return new Response(null, { status: 404 })
    return new Response(Buffer.from(match[2], 'base64'), {
      headers: {
        'Content-Type': match[1],
        'Cache-Control': 'public, max-age=31536000, immutable'
      }
    })
  } catch {
    // Rust is selected, so this URL must not reveal stale Electron gallery
    // data when its native library cannot serve the item.
    return new Response(null, { status: 404 })
  }
}

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') {
    app.quit()
  }
})

app.on('before-quit', (event) => {
  closeCliHost?.()
  closeCliHost = undefined
  mainState.desktop?.dispose()
  mainState.desktop = null
  // Partial startup has no renderer writes to drain. Do not block quitting
  // behind RPCs or a stalled migration when quitting during startup.
  if (!desktopReady) {
    mainState.hasFinishedQuitCleanup = true
    mainState.rustHarness?.dispose()
    return
  }
  if (mainState.hasFinishedQuitCleanup) return

  event.preventDefault()

  if (mainState.isQuitCleanupRunning) return
  mainState.isQuitCleanupRunning = true

  void (async () => {
    try {
      // Abort browser and CLI work before disposing their backing services.
      mainState.botTriggerService?.dispose()
      mainState.botHandoffService?.dispose()
      botAskUserBroker.cancelAll()
      mainState.scheduledTaskService?.dispose()
      mainState.terminalManager?.disposeAll()
      await mainState.shutdownTeams?.().catch(error => console.warn('[main] Team shutdown failed:', error))
      if (mainState.mcpService) {
        await mainState.mcpService.dispose()
      }
      if (mainState.rustHarness) {
        // The online groups close their listeners and write their records out
        // first: they are the one thing here that talks to other machines.
        // `callRunning`, not `call`: a harness that is not running is not
        // brought back up only to be told to stop.
        if (mainState.rustHarness.isReady()) {
          await mainState.rustHarness.callRunning('onlineGroups.stop', {}).catch(error => console.warn('[main] Online groups stop failed:', error))
          // Rust owns project children and MCP transports entirely in the app-server.
          await mainState.rustHarness.stopAllProjects().catch(() => {})
        }
        mainState.rustHarness.dispose()
      }
      if (mainState.updateService) {
        mainState.updateService.dispose()
      }
      if (mainState.dailySuggestionService) {
        mainState.dailySuggestionService.dispose()
      }
    } finally {
      // Drain accepted history writes even if another service failed cleanup.
      await mainState.chatHistory?.dispose().catch(error => console.warn('[main] History shutdown failed:', error))
      // Now that every service is down, hand off to the update installer if
      // one was requested. It must run here, not earlier: the NSIS installer
      // kills WorldBase.exe on start, which would abort the cleanup above.
      await mainState.updateService?.launchPendingInstaller().catch(error => console.warn('[main] Installer launch failed:', error))
      mainState.hasFinishedQuitCleanup = true
      mainState.isQuitCleanupRunning = false
      app.quit()
    }
  })()
})
