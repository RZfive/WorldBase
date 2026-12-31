<script setup lang="ts">
import { assertPageAction, requirePageTarget } from './shared/page-automation-security'
import UiIcon from './renderer/components/ui/icon/UiIcon.vue'
import UiIconText from './renderer/components/ui/icon/UiIconText.vue'
import UiFloatingSurface from './renderer/components/ui/popover/FloatingSurface.vue'
import UiDialogFrame from './renderer/components/ui/dialog/DialogFrame.vue'
import UiDialogSurface from './renderer/components/ui/dialog/DialogSurface.vue'
import UiButton from './renderer/components/ui/button/Button.vue'
import { computed, nextTick, provide, ref, shallowRef, watch, onMounted, onUnmounted } from 'vue'
import { useI18n } from 'vue-i18n'
import QRCode from 'qrcode'
import { computerUsePermissions } from './renderer/utils/computer-use-permissions'
import ChatPanel from './renderer/components/chat/ChatPanel.vue'
import { openChatLinkKey } from './renderer/components/chat/message-links'
import type { OpenSettingsOptions, PluginAuthoringRequest } from './renderer/components/chat/panel/types'
import Launchpad from './renderer/components/launchpad/Launchpad.vue'
import LightAppPicker from './renderer/components/lightapps/LightAppPicker.vue'
import LightAppWorkspace from './renderer/components/lightapps/LightAppWorkspace.vue'
import AISettings from './renderer/components/settings/AISettings.vue'
import PluginWorkbench from './renderer/plugins/PluginWorkbench.vue'
import { chatMediaKey, createChatMedia } from './renderer/plugins/chat-media'
import { installCanvasBridge } from './renderer/plugins/canvas-bridge'
import { creativeCanvasManifest } from '@worldbase/creative-canvas/manifest'
import { canvasWorkspaceId, isCanvasWorkspaceId } from '@worldbase/creative-canvas/contracts/creative-canvas-agent'
import { createScopedWorkspaces } from './renderer/components/workspace/scoped-workspaces'
import BrowserPrompt from './renderer/components/workspace/BrowserPrompt.vue'
import BotAskUserDialog from './renderer/components/chat/layout/BotAskUserDialog.vue'
import ScheduledTaskPermissionCard from './renderer/components/app/ScheduledTaskPermissionCard.vue'
import { provideBotPages } from './renderer/components/workspace/bot-pages'
import { botWorkspaceId, isBotWorkspaceId } from './shared/bot-workspace'
import AutomationTasks from './renderer/components/settings/ScheduledTasksPanel.vue'
import SourceViewer from './renderer/components/viewer/SourceViewer.vue'
import TitleBar from './renderer/components/app/TitleBar.vue'
import DockBar from './renderer/components/app/DockBar.vue'
import { companionActivities } from './renderer/components/companion/companion-state'
import { collectWork, companionState } from './renderer/components/companion/activity'
import { isCompanionThread } from './shared/companion'
import BrowserWebView, { type BrowserContextAddPayload } from './renderer/components/app/BrowserWebView.vue'
import { createBackgroundPageCache } from './renderer/components/app/background-page-cache'
import FloatingTaskBubble from './renderer/components/app/FloatingTaskBubble.vue'
import ProjectWindowShell from './renderer/components/app/ProjectWindowShell.vue'
import type { BackgroundWorkspaceTabClosedPayload, BackgroundWorkspaceTabOpenedPayload, ChatSurfaceStatusSummary, WorkspacePageSurfaceSummary, WorkspaceTerminalSurfaceSummary } from './renderer/components/chat/panel/types'
import { sharedChatPanelState } from './renderer/components/chat/panel/shared-state'
import { desktopChatOpenRequest, syncDesktopResults } from './renderer/components/chat/panel/desktop-activity'
import type { DesktopActivity, DesktopOpenRequest, DesktopSnapshot } from './shared/desktop-notifications'
import { addWebQuote } from './renderer/components/chat/panel/web-quote-state'
import WorkspacePanel from './renderer/components/workspace/WorkspacePanel.vue'
import { stageWorkspaceDocumentDraft, workspaceBrowserSurfaces, type WorkspaceBrowserHandle } from './renderer/components/workspace/workspace-store'
import type { WorkspaceTabInstance } from './renderer/components/workspace/tab-registry'
import type { ActiveTerminalContext } from './shared/terminal-types'
import type { WorkspaceTabControlRequest, WorkspaceTabControlRequestEnvelope, WorkspaceTabControlResponseEnvelope, WorkspaceTabSummary } from './shared/workspace-control-types'
import type {
  ActivePageAutomationContext,
  PageAutomationRendererRequest,
  PageAutomationRendererResult,
  PageAutomationRequestEnvelope,
  PageAutomationResponseEnvelope
} from './shared/page-automation-types'
import { validateAiBrowserTarget } from './shared/web-target-validation'
import { applyThemePreference, getAppliedThemePreference, watchSystemThemeChange, watchThemePalette } from './renderer/utils/theme'
import { applyChatFontPreferences, loadChatFontPreferences } from './renderer/utils/chat-font-preferences'
import { loadAIExecutionPreferences } from './renderer/utils/ai-execution-preferences'
import { loadLocalePreference } from './renderer/utils/locale'
import { setLocale } from './renderer/i18n'
import { browserTabUrlKey, createWebAppId, getWebAppNameFromUrl, normalizeWebUrlInput, type SavedWebApp } from './renderer/utils/web-app'

interface RunningApp {
  id: string
  name: string
  kind: 'project' | 'browser'
  type: string
  icon?: string
  url?: string
  port?: number
  isWindow: boolean
  closable?: boolean
  savedToLaunchpad?: boolean
  /** Present on dock items the user pinned to the dock. */
  pinned?: boolean
  /** Whether a pinned dock item is currently open/running. */
  isRunning?: boolean
}

interface ProjectStatus {
  status: string
  port?: number
}

interface ProjectLanUrlInfo {
  projectPort: number | null
  lanUrl: string | null
  proxyUrl: string
  localProxyUrl: string
  lanIp: string
}

interface ProjectListItem {
  id: string
  name?: string
  type?: string
  icon?: string
  runtime?: ProjectStatus
}

const standaloneProjectId = new URLSearchParams(window.location.search).get('projectWindow')
const isStandaloneProjectWindow = Boolean(standaloneProjectId)
const { t, locale: uiLocale } = useI18n()

// The main window owns a single scheduler. Chat can generate images before
// the workbench is first opened, and project windows never replay its queue.
const studioQueueRequest = ref(0)
if (!isStandaloneProjectWindow) {
  const media = createChatMedia(window.electronAPI ?? {}, () => {
    studioQueueRequest.value++
    openStudio()
  }, () => t('studioUi.imageGenerationFailed'))
  provide(chatMediaKey, media)
  onMounted(() => { void media.imageQueue.start() })
  onUnmounted(() => media.imageQueue.stop())
  onUnmounted(installCanvasBridge(window.electronAPI, openStudio, media.imageQueue))
}

type MainView = 'chat' | 'app' | 'source' | 'settings' | 'studio' | 'automation' | 'lightapp' | 'companion'
type AppChatPresentation = 'full' | 'bubble' | 'overlay'
type ChatShellMode = 'full' | 'overlay' | 'hidden'

interface EmbeddedAppState {
  url: string
  loading: boolean
  kind: 'project' | 'browser'
  projectPort?: number
}

interface ActivePageSurfaceSummary {
  appId: string
  kind: 'project' | 'browser'
  title: string
  icon?: string
  url: string | null
  origin: string | null
  loading: boolean
}

/** Maximum seconds to wait for a project's port to become available after starting. */
const START_TIMEOUT_SECONDS = 15
const RUNNING_APPS_REFRESH_INTERVAL_MS = 5000
/** QR code image dimensions. */
const QR_CODE_WIDTH = 220
const QR_CODE_MARGIN = 2
/** Duration in ms for the "copied" feedback after copying a LAN URL. */
const COPY_FEEDBACK_MS = 2000
/** Maximum time to wait for an embedded page surface to mount before giving up. */
const PAGE_AUTOMATION_HANDLE_WAIT_MS = 20000
/** Maximum time to wait for the mounted page to finish loading. */
const PAGE_AUTOMATION_READY_WAIT_MS = 10000
/** Whole-request budget: queue wait + handle resolution + readiness + action. */
const PAGE_AUTOMATION_QUEUE_TIMEOUT_MS = 50000
const PROJECT_SURFACE_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]', '::1'])

function logWebAppsSnapshot (label: string, webApps: SavedWebApp[]) {
  console.info(`[web-apps] ${label}`, webApps.map(app => ({
    id: app.id,
    name: app.name,
    url: app.url
  })))
}

function toPlainSavedWebApps (webApps: SavedWebApp[]): SavedWebApp[] {
  return webApps.map(app => ({
    id: app.id,
    kind: 'web',
    type: 'browser',
    name: app.name,
    url: app.url,
    icon: app.icon,
    createdAt: app.createdAt,
    updatedAt: app.updatedAt
  }))
}

function cleanOptionalString (value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() ? value.trim() : undefined
}

const currentView = ref<MainView>('chat')
const scopedWorkspaces = createScopedWorkspaces()
const activeCanvasWorkspaceId = ref<string | null>(null)
const activeCanvasWorkspace = computed(() => activeCanvasWorkspaceId.value ? scopedWorkspaces.get(activeCanvasWorkspaceId.value) : undefined)
const activeCanvasTabs = computed(() => activeCanvasWorkspaceId.value ? scopedWorkspaces.tabs(activeCanvasWorkspaceId.value) : [])
const canvasWorkspaceRoot = computed(() => cleanOptionalString(activeCanvasTabs.value.find(tab => tab.kind === 'folder')?.state?.rootPath))
const canvasAddableKinds = ['browser', 'folder', 'document', 'terminal']
const appChatPresentation = ref<AppChatPresentation>('full')
const chatProjectContext = ref<Record<string, unknown> | null>(null)
const embeddedApps = ref(new Map<string, EmbeddedAppState>())
const activeEmbeddedProjectId = ref<string | null>(null)
const sourceProject = ref<Record<string, unknown> | null>(null)
const showLaunchpad = ref(false)
const startCreatingApp = ref(false)
watch(showLaunchpad, open => { if (!open) startCreatingApp.value = false })
const lightApp = shallowRef<{ id: string; context?: unknown; returnTo: MainView; fromLaunchpad: boolean } | null>(null)
const lightAppAuthoringRequest = shallowRef<{ prompt: string } | null>(null)
const chatSurfaceStatus = ref<ChatSurfaceStatusSummary>({
  contextLabel: t('appShell.newChatContext'),
  contextDetail: 'WorldBase AI',
  isLoading: false,
  pendingAuthCount: 0,
  activeTodoCount: 0,
  primaryTaskTitle: null
})
const browserAutomationHandles = new Map<string, WorkspaceBrowserHandle>()
/** Bumped when embedded handles mount/unmount or report a navigation. */
const embeddedAutomationRevision = ref(0)

type BackgroundHostKind = 'browser' | 'project'

interface BackgroundHostSpec {
  key: string
  id: string
  conversationId: string
  kind: BackgroundHostKind
  title: string
  url: string
  projectId?: string
  tabId?: string
  createdAt: number
}

interface BackgroundHost extends BackgroundHostSpec {
  lastUsed: number
  handle: WorkspaceBrowserHandle | null
  error: string | null
}

interface BackgroundAutomationTarget {
  spec: BackgroundHostSpec
  host: BackgroundHost
}

interface LastPageSurface {
  kind: BackgroundHostKind
  url: string
  title: string
  projectId?: string
  tabId?: string
}

const BACKGROUND_HOST_LIMIT = 4
// Ordinary chats have a separate, non-visual strip of agent browser tabs.
// An explicit selection always wins over the age of a mounted WebView.
const automationTabByOwner = ref(new Map<string, string>())
const legacyActivePage = new Map<string, string>()
const needsFreshRead = new Set<string>()
const tabControlOwners = new Map<string, string>()
const backgroundHosts = ref(new Map<string, BackgroundHost>())
const backgroundHostSpecs = ref(new Map<string, BackgroundHostSpec>())
const lastPageSurfaceByConversation = ref(new Map<string, LastPageSurface>())
const backgroundProjectStartups = new Map<string, Promise<void>>()
let embeddedPageSurfaceConversationId: string | null = null
let backgroundHostSeq = 0
const backgroundHostRenderList = computed(() => [...backgroundHosts.value.values()].filter(host => Boolean(host.url)))
const botPageViewer = provideBotPages(scopedWorkspaces, id => {
  if (!isScopedWorkspaceId(id) && scopedWorkspaces.get(id)) removeScopedWorkspace(id)
}, {
  toggleControl: toggleBrowserControl,
  closeTab: closeViewedTab,
  status: () => !botPageHost.value || botPageHost.value.error ? 'failed' : botPageHost.value.handle ? 'ready' : 'loading'
})
const botPageHostId = ref('')
const botPageHost = computed(() => backgroundHosts.value.get(botPageHostId.value))

watch([botPageViewer.workspaceId, () => botPageViewer.activePage.value?.id], ([workspaceId, tabId]) => {
  const tab = tabId && scopedWorkspaces.pageTab(workspaceId, tabId)
  const spec = tab && getScopedPageSpec(workspaceId, tab)
  botPageHostId.value = spec ? spec.id : ''
  if (spec) materializeBackgroundHost(spec)
  backgroundPageCache.schedule()
})

watch([
  currentView, showLaunchpad, sharedChatPanelState.currentConversationId, sharedChatPanelState.selectedLongTermGoalId
], botPageViewer.close)

const runningApps = ref(new Map<string, RunningApp>())
const browserApps = ref(new Map<string, RunningApp>())
const savedWebApps = ref<SavedWebApp[]>([])
const pinnedDockApps = ref<PinnedDockApp[]>([])
const projectCatalog = ref(new Map<string, ProjectListItem>())

/** Running apps minus any that are pinned (pinned ones render in their own section). */
const dockApps = computed(() => {
  const apps = new Map(runningApps.value)
  for (const [appId, app] of browserApps.value) {
    apps.set(appId, app)
  }
  for (const pinned of pinnedDockApps.value) {
    apps.delete(pinned.id)
  }
  return apps
})

/** Pinned dock items resolved to renderable RunningApp shapes, with live run state. */
const pinnedDockItems = computed<RunningApp[]>(() => {
  return pinnedDockApps.value.map(pinned => {
    const running = runningApps.value.get(pinned.id) || browserApps.value.get(pinned.id)
    const embedded = embeddedApps.value.get(pinned.id)
    const projectMeta = pinned.kind === 'project'
      ? projectCatalog.value.get(pinned.id)
      : null
    const savedWebApp = pinned.kind === 'browser'
      ? savedWebApps.value.find(app => (
          app.id === pinned.id ||
          (pinned.url && normalizeWebUrlInput(app.url) === normalizeWebUrlInput(pinned.url))
        )) || null
      : null

    return {
      id: pinned.id,
      name: running?.name || projectMeta?.name || savedWebApp?.name || pinned.name,
      kind: pinned.kind,
      type: running?.type || projectMeta?.type || savedWebApp?.type || pinned.type || (pinned.kind === 'browser' ? 'browser' : 'unknown'),
      icon: running?.icon || projectMeta?.icon || savedWebApp?.icon || pinned.icon,
      url: running?.url || savedWebApp?.url || pinned.url,
      port: running?.port,
      isWindow: running?.isWindow ?? false,
      closable: running?.closable ?? (embedded?.kind === 'project' ? true : undefined),
      savedToLaunchpad: running?.savedToLaunchpad,
      pinned: true,
      isRunning: Boolean(running || embedded)
    }
  })
})

function resolveUrlOrigin (value: string | null | undefined): string | null {
  if (!value) return null

  try {
    return new URL(value).origin
  } catch {
    return null
  }
}

/** Project pages may only be automated while they stay on a loopback app URL. */
function isLoopbackProjectUrl (value: string | null | undefined): boolean {
  if (!value) return false
  try {
    const parsed = new URL(value)
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return false
    return PROJECT_SURFACE_HOSTS.has(parsed.hostname)
  } catch {
    return false
  }
}

/** Live URL of an embedded page handle, or null before it attaches. */
function readEmbeddedHandleUrl (appId: string): string | null {
  // Track the revision so computed callers refresh after mount/navigation.
  void embeddedAutomationRevision.value
  const url = browserAutomationHandles.get(appId)?.getURL?.()
  return url && url !== 'about:blank' ? url : null
}

const activePageSurface = computed<ActivePageSurfaceSummary | null>(() => {
  const appId = activeEmbeddedProjectId.value
  if (!appId) return null

  const appState = embeddedApps.value.get(appId)
  if (!appState) return null

  if (appState.kind === 'browser') {
    const browserApp = browserApps.value.get(appId)
    const url = appState.url || browserApp?.url || null
    return {
      appId,
      kind: 'browser',
      title: browserApp?.name || appState.url || appId,
      icon: browserApp?.icon || '🌐',
      url,
      origin: resolveUrlOrigin(url),
      loading: appState.loading
    }
  }

  const runningApp = runningApps.value.get(appId)
  const url = readEmbeddedHandleUrl(appId) || appState.url || null
  return {
    appId,
    kind: 'project',
    title: runningApp?.name || appId,
    icon: runningApp?.icon || '🧩',
    url,
    origin: resolveUrlOrigin(url),
    loading: appState.loading
  }
})

const companionThreadActive = computed(() => isCompanionThread(sharedChatPanelState.currentConversationId.value))
const dockView = computed(() => {
  if (currentView.value === 'chat' && companionThreadActive.value) return 'companion'
  return currentView.value === 'lightapp' ? 'app' : currentView.value
})
const chatShellMode = computed<ChatShellMode>(() => {
  if (showLaunchpad.value) return 'hidden'
  if (currentView.value === 'chat') return 'full'
  if (currentView.value === 'app' && !companionThreadActive.value && appChatPresentation.value === 'overlay') return 'overlay'
  return 'hidden'
})

const showAppChatBubble = computed(() => (
  currentView.value === 'app'
  && !showLaunchpad.value
  && appChatPresentation.value === 'bubble'
  && Boolean(activeEmbeddedPageSurface.value)
))
const pageChatBubbleRef = ref<InstanceType<typeof FloatingTaskBubble> | null>(null)
const pageChatCollapseRef = ref<InstanceType<typeof UiButton> | null>(null)

/** The visible app-view page (project or browser), which both own page tools. */
const activeEmbeddedPageSurface = computed(() => {
  return activePageSurface.value
})

const shouldMountChatShell = computed(() => {
  return currentView.value !== 'app' || Boolean(activeEmbeddedProjectId.value)
})

const activePageAutomationContext = computed<ActivePageAutomationContext | null>(() => {
  // Mirrors getActiveBrowserAutomationHandle: while the app view shows an
  // embedded project or browser page, that page wins over any workspace tab.
  if (currentView.value === 'app') {
    const embeddedSurface = activeEmbeddedPageSurface.value
    if (embeddedSurface) {
      return {
        appId: embeddedSurface.appId,
        kind: embeddedSurface.kind,
        title: embeddedSurface.title,
        url: embeddedSurface.url,
        origin: embeddedSurface.origin || embeddedSurface.url || null
      }
    }
    // The AI just opened an app but its surface is still mounting; do not
    // report a background workspace tab as the active page meanwhile.
    if (launchpadPageChatActive.value) return null
  }
  const owner = chatCurrentConversationId.value
  const selected = owner && automationTabByOwner.value.get(owner)
  const tab = owner && selected ? scopedWorkspaces.pageTab(owner, selected) : undefined
  if (tab?.kind === 'browser' && typeof tab.state?.url === 'string') {
    return { appId: 'wsb-' + tab.id, kind: 'browser', title: tab.title || tab.state.url,
      url: tab.state.url, origin: resolveUrlOrigin(tab.state.url) }
  }
  // No embedded app page: the active workspace browser tab becomes the page
  // the AI can read and operate, regardless of the current view.
  const workspaceSurface = workspacePageSurface.value
  if (workspaceSurface) {
    return {
      appId: workspaceSurface.appId,
      kind: workspaceSurface.kind,
      title: workspaceSurface.title,
      url: workspaceSurface.url,
      origin: resolveUrlOrigin(workspaceSurface.url)
    }
  }
  return null
})

/** Live surface of the active workspace browser tab, forwarded by the chat panel. */
const workspacePageSurface = ref<WorkspacePageSurfaceSummary | null>(null)

/** Live surface of the active workspace terminal tab, forwarded by the chat panel. */
const workspaceTerminalSurface = ref<WorkspaceTerminalSurfaceSummary | null>(null)

const activeTerminalContext = computed<ActiveTerminalContext | null>(() => {
  const surface = workspaceTerminalSurface.value
  if (!surface) return null
  return {
    sessionId: surface.sessionId,
    cwd: surface.cwd
  }
})

const dockCtx = ref<{ visible: boolean; x: number; y: number; app: RunningApp | null }>({
  visible: false,
  x: 0,
  y: 0,
  app: null
})

let projectChangedCleanup: (() => void) | null = null
let windowClosedCleanup: (() => void) | null = null
let projectOpenInShellCleanup: (() => void) | null = null
let browserOpenInDockCleanup: (() => void) | null = null
let workspaceOpenTabCleanup: (() => void) | null = null
let workspaceTabControlCleanup: (() => void) | null = null
let workspaceDocumentDraftCleanup: (() => void) | null = null
let schedulerReportRequestedCleanup: (() => void) | null = null
let onlineGroupOpenRequestedCleanup: (() => void) | null = null
let desktopOpenCleanup: (() => void) | undefined
let desktopChangeCleanup: (() => void) | undefined
const dockActivity = shallowRef<DesktopActivity[]>([])
const chatPanel = ref<InstanceType<typeof ChatPanel>>()
const companionBadges = ref(true)
const companionSignal = computed(() => !companionBadges.value ? 'idle'
  : companionThreadActive.value && chatPanel.value ? chatPanel.value.companionState
    : companionState(collectWork(dockActivity.value, [], [])))
const openingThread = ref(false)
const threadError = ref('')

function openCompanion () {
  if (currentView.value === 'chat' && companionThreadActive.value) {
    openChat()
    void nextTick(() => chatPanel.value?.focusComposer())
    return
  }
  threadError.value = ''
  currentView.value = 'companion'
  showLaunchpad.value = false
  hideDockCtx()
}

// The shell is shared, but the chat icon and embedded page composer always
// belong to the ordinary workspace. Park the companion through normal navigation.
function openOrdinaryChat () {
  if (!companionThreadActive.value) return openChat()
  const navigation = companionNavigation
  void chatPanel.value?.restoreOrdinaryChat()?.then(restored => {
    if (restored && navigation === companionNavigation) openChat()
  })
}

watch(currentView, (view, previous) => {
  if (previous === 'chat' && view !== 'chat' && companionThreadActive.value) {
    void chatPanel.value?.restoreOrdinaryChat()
  }
}, { flush: 'sync' })

let companionNavigation = 0
watch([currentView, showLaunchpad], () => {
  companionNavigation++
  threadError.value = ''
}, { flush: 'sync' })

// An early Dock click must wait for the private thread to appear in the
// catalog. Only one open may create a conversation at a time.
const companionRequested = computed(() => currentView.value === 'companion' && !showLaunchpad.value)
watch([companionRequested, chatPanel, sharedChatPanelState.conversationsLoaded, openingThread, threadError], async () => {
  const panel = chatPanel.value
  if (!companionRequested.value || !panel ||
      !sharedChatPanelState.conversationsLoaded.value || openingThread.value || threadError.value) return
  openingThread.value = true
  const navigation = companionNavigation
  const stillOpen = () => navigation === companionNavigation && companionRequested.value
  try {
    const ready = await panel.openCompanionThread({ text: '', stillOpen })
    if (!stillOpen()) {
      if (currentView.value !== 'chat' && companionThreadActive.value && !desktopChatOpenRequest.value) await panel.restoreOrdinaryChat()
      return
    }
    if (!ready) {
      threadError.value = sharedChatPanelState.isUploadingFiles.value ? t('chatUi.sidebar.uploading') : t('chatUi.conversationLoadFailed')
      return
    }
    openChat()
    await nextTick()
    if (currentView.value === 'chat' && companionThreadActive.value && !showLaunchpad.value) panel.focusComposer()
  } finally {
    openingThread.value = false
  }
}, { flush: 'post' })

const onlineGroupOpenRequest = ref<{ groupId: string } | null>(null)
const agentOpenRequest = ref<string | null>(null)
const pluginAuthoringRequest = ref<PluginAuthoringRequest | null>(null)
let pageAutomationRequestCleanup: (() => void) | null = null
let pageAutomationCancelCleanup: (() => void) | null = null
let browserDialogCleanup: (() => void) | null = null
/** Bumped on every AI-originated workspace tab request; consumed by the chat shell once. */
let workspaceTabRequestSeq = 0
/** Timestamp of the latest AI tab open/activate, used to wait for its page surface. */
let lastWorkspaceTabRequestAt = 0
const workspaceTabRequest = ref<{ kind: string; payload?: Record<string, unknown>; conversationId?: string; seq: number } | null>(null)
/** Bumped on every AI workspace tab list/activate/close request; resolved through the chat shell. */
let workspaceTabControlSeq = 0
const workspaceTabControlRequest = ref<{ seq: number; envelope: WorkspaceTabControlRequestEnvelope } | null>(null)
/** Conversation the chat shell currently displays; scopes AI workspace requests. */
const chatCurrentConversationId = ref<string | null>(null)
/** Bumped on every AI-staged document draft; consumed by the chat shell once. */
let workspaceDraftRequestSeq = 0
const workspaceDraftRequest = ref<{ payload: DocumentDraftPayloadDTO & { conversationId?: string }; seq: number } | null>(null)
let runningAppsRefreshToken = 0
let stopThemeWatcher: (() => void) | null = null
let stopPaletteWatcher: (() => void) | undefined
let stopAppPreferencesWatcher: (() => void) | undefined
let runningAppsInterval: ReturnType<typeof setInterval> | null = null

const automationReportRequest = ref<{
  report: ScheduledTaskRunReport
  seq: number
} | null>(null)
let automationReportRequestSeq = 0

function clearEmbeddedApp (appId?: string) {
  if (appId) {
    const embeddedApp = embeddedApps.value.get(appId)
    embeddedApps.value.delete(appId)
    browserAutomationHandles.delete(appId)
    if (embeddedApp?.kind === 'browser') {
      const nextBrowserApps = new Map(browserApps.value)
      nextBrowserApps.delete(appId)
      browserApps.value = nextBrowserApps
    }
    if (activeEmbeddedProjectId.value === appId) {
      // Switch to another open app, or clear
      const remaining = [...embeddedApps.value.keys()]
      activeEmbeddedProjectId.value = remaining.length > 0 ? remaining[remaining.length - 1] : null
    }
    if (embeddedApps.value.size === 0) {
      appChatPresentation.value = 'full'
      if (currentView.value === 'app') currentView.value = 'chat'
    }
  } else {
    embeddedApps.value.clear()
    activeEmbeddedProjectId.value = null
    browserApps.value.clear()
    browserAutomationHandles.clear()
    appChatPresentation.value = 'full'
  }
}

function setBrowserAutomationHandle (appId: string, instance: unknown) {
  const handle = instance as WorkspaceBrowserHandle | null
  if (handle) {
    // Inline template refs re-fire on every parent patch; only bump the
    // revision when the mount actually changes.
    if (browserAutomationHandles.get(appId) === handle) return
    browserAutomationHandles.set(appId, handle)
  } else {
    if (!browserAutomationHandles.has(appId)) return
    browserAutomationHandles.delete(appId)
  }
  embeddedAutomationRevision.value += 1
}

/**
 * Whether the AI should target the visible app page. Set by the explicit
 * "AI operate" action and when a project is opened in the shell; the app view
 * itself also owns automation whenever an embedded page is active.
 */
const launchpadPageChatActive = ref(false)

// Leaving the app view ends any launchpad-page automation intent; the pinned
// workspace tab (if any) becomes the AI's page again.
watch(currentView, (view) => {
  if (view !== 'app') launchpadPageChatActive.value = false
})

function resolveEmbeddedBrowserHandle (): WorkspaceBrowserHandle | null {
  if (currentView.value !== 'app' || !activeEmbeddedProjectId.value) return null
  const appState = embeddedApps.value.get(activeEmbeddedProjectId.value)
  if (!appState) return null
  return browserAutomationHandles.get(activeEmbeddedProjectId.value) || null
}

function getActiveBrowserAutomationHandle (): WorkspaceBrowserHandle | null {
  // The app view is a first-class automation surface: while an embedded
  // project or browser page is active it owns the page tools, even if a
  // workspace tab still reports itself as active in the background. Returning
  // null while the embedded view mounts lets the caller wait for its handle
  // instead of silently operating the workspace tab.
  if (currentView.value === 'app' && (activePageSurface.value || launchpadPageChatActive.value)) {
    return resolveEmbeddedBrowserHandle()
  }

  const workspaceHandle = workspacePageSurface.value?.handle
  if (workspaceHandle) return workspaceHandle
  return null
}

/** Finds the workspace browser tab whose embedded page owns the given guest webContents. */
function findWorkspaceTabIdByWebContentsId (webContentsId: number): string | null {
  for (const [tabId, surface] of workspaceBrowserSurfaces) {
    if (surface.handle?.getWebContentsId?.() === webContentsId) return tabId
  }
  return null
}

function selectCanvasProject (projectId: string | null) {
  const workspaceId = projectId ? canvasWorkspaceId(projectId) : null
  if (workspaceId) scopedWorkspaces.register(workspaceId)
  activeCanvasWorkspaceId.value = workspaceId
}

provide(openChatLinkKey, url => {
  if (currentView.value === 'studio' && activeCanvasWorkspaceId.value) {
    openScopedWorkspaceTab(activeCanvasWorkspaceId.value, 'browser', { url })
  }
})

function releaseScopedWorkspaceTab (workspaceId: string, tab: WorkspaceTabInstance) {
  cancelPageOperations(workspaceId, tab.id)
  botPageViewer.blockedDialogs.value.delete(tab.id)
  needsFreshRead.delete(tab.id)
  scopedWorkspaces.browserSurfaces.delete(tab.id)
  pruneBackgroundPageTargets(workspaceId, { action: 'close', tabId: tab.id })
  const sessionId = cleanOptionalString(tab.state?.sessionId)
  if (tab.kind === 'terminal' && sessionId) void window.electronAPI?.killTerminalSession(sessionId)
}

function removeCanvasProject (projectId: string) {
  removeScopedWorkspace(canvasWorkspaceId(projectId))
}

function removeScopedWorkspace (workspaceId: string) {
  for (const tab of scopedWorkspaces.tabs(workspaceId)) releaseScopedWorkspaceTab(workspaceId, tab)
  scopedWorkspaces.remove(workspaceId)
  automationTabByOwner.value.delete(workspaceId)
  botPageViewer.setManual(workspaceId, false)
  removeBackgroundHostsForConversation(workspaceId)
  sharedChatPanelState.pendingAuthRequestsByConversation.delete(workspaceId)
  sharedChatPanelState.pendingAskUserRequestsByConversation.delete(workspaceId)
}

// A Bot has no chat stream to hold its tabs. Use the same isolated
// workspace as canvas projects, rendered exclusively by background hosts.
function isScopedWorkspaceId (id?: string | null) {
  return isCanvasWorkspaceId(id) || isBotWorkspaceId(id)
}

watch(sharedChatPanelState.longTermGoals, (goals, previous) => {
  const current = new Map(goals.map(goal => [goal.id, goal]))
  for (const goal of previous) {
    const next = current.get(goal.id)
    if (!next || (goal.status === 'active' && next.status !== 'active') ||
      (goal.browserUseEnabled !== false && next.browserUseEnabled === false)) {
      removeScopedWorkspace(botWorkspaceId(goal.id))
    }
  }
})

function openScopedWorkspaceTab (workspaceId: string, kind: string, payload?: Record<string, unknown>) {
  if (isBotWorkspaceId(workspaceId) || (kind === 'browser' && !isCanvasWorkspaceId(workspaceId))) scopedWorkspaces.register(workspaceId)
  if (!scopedWorkspaces.get(workspaceId)) {
    const sessionId = cleanOptionalString(payload?.sessionId)
    if (kind === 'terminal' && sessionId && payload?.conversationId === workspaceId) {
      void window.electronAPI?.killTerminalSession(sessionId)
    }
    return
  }
  if (kind === 'browser') payload = { ...payload, url: cleanOptionalString(payload?.url) ?? 'about:blank' }
  if (kind === 'terminal') payload = { ...payload, conversationId: workspaceId }
  const tab = scopedWorkspaces.open(workspaceId, kind, payload)
  if (tab && kind === 'browser' && !payload?.openerTabId && !isScopedWorkspaceId(workspaceId)) automationTabByOwner.value.set(workspaceId, tab.id)
  return tab
}

function managedPage (owner: string, tabId?: string) {
  const target = tabId || automationTabByOwner.value.get(owner)
  return isScopedWorkspaceId(owner) || target ? scopedWorkspaces.pageTab(owner, target || undefined) : undefined
}

function openAgentBrowser (owner: string, url: string, openerTabId?: string) {
  const target = validateAiBrowserTarget(url)
  if (!owner || !target.ok) throw new Error('A valid conversation and public browser URL are required.')
  if (!openerTabId && botPageViewer.isManual(owner)) throw new Error('page_under_user_control: Wait for the user to return control.')
  const tab = openScopedWorkspaceTab(owner, 'browser', {
    url: target.url, ...(openerTabId ? { openerTabId } : {})
  })
  const page = tab && scopedWorkspaces.pageTab(owner, tab.id)
  if (!page) throw new Error('This conversation no longer has a browser.')
  if (!isCanvasPageVisible(owner, page.id)) {
    const spec = getScopedPageSpec(owner, page)
    if (!spec) throw new Error('Invalid browser target.')
    materializeBackgroundHost(spec)
  }
  lastWorkspaceTabRequestAt = Date.now()
  return page
}

async function acknowledgeBrowserOpen (owner: string, url: string) {
  const page = openAgentBrowser(owner, url)
  const spec = getScopedPageSpec(owner, page)
  const visible = isCanvasPageVisible(owner, page.id)
  let ready = false
  // A slow navigation is still a successful tab creation. Never duplicate it.
  if (spec && !visible) {
    const deadline = Date.now() + 2500
    openingPages.add(spec.id)
    try {
      const handle = await waitForBackgroundHostHandle(spec.id, 2500)
      try {
        await waitForPageReady(handle, () => backgroundHosts.value.get(spec.id)?.url || null, deadline - Date.now())
        ready = !handle.getLoadFailure?.() && Boolean(normalizeBackgroundBrowserUrl(handle.getURL?.()))
      } catch { /* the page tools will wait for loading or report the navigation error */ }
    } finally {
      openingPages.delete(spec.id)
      backgroundPageCache.schedule()
    }
  }
  if (!scopedWorkspaces.pageTab(owner, page.id)) throw new Error('The new browser tab was closed.')
  const summary = describeHostedPage(owner, {
    id: page.id, kind: page.kind, title: page.title || url,
    active: scopedWorkspaces.pageTab(owner)?.id === page.id,
    url: cleanOptionalString(page.state?.url) || url
  })
  return {
    ok: true, action: 'activate' as const, ready,
    visible: visible || Boolean(summary.visible),
    tab: summary
  }
}

async function addCanvasWorkspaceTab (workspaceId: string, kind: string) {
  if (kind === 'document') {
    const selected = await window.electronAPI?.pickDocumentFiles()
    if (!selected?.canceled) {
      for (const filePath of selected?.filePaths ?? []) openScopedWorkspaceTab(workspaceId, kind, { filePath })
    }
    return
  }
  openScopedWorkspaceTab(workspaceId, kind, kind === 'terminal' ? { cwd: canvasWorkspaceRoot.value } : undefined)
}

function toggleCanvasWorkspace () {
  const workspace = activeCanvasWorkspace.value
  if (workspace) workspace.visible = !workspace.visible
}

function resizeCanvasWorkspace (width: number) {
  const workspace = activeCanvasWorkspace.value
  if (workspace) workspace.snapshot.width = width
}

function updateCanvasWorkspaceTab (workspaceId: string, tab: WorkspaceTabInstance, state: unknown) {
  if (!scopedWorkspaces.tabs(workspaceId).includes(tab)) return
  tab.state = state && typeof state === 'object' ? { ...state } : undefined
  if (tab.kind === 'folder') {
    tab.title = cleanOptionalString(tab.state?.activeFilePath)?.split(/[\\/]/).pop() || cleanOptionalString(tab.state?.rootName)
  }
}

function describeHostedPage (owner: string, tab: WorkspaceTabSummary): WorkspaceTabSummary {
  if (isCanvasWorkspaceId(owner) || (tab.kind !== 'browser' && tab.kind !== 'project')) return tab
  const host = [...backgroundHosts.value.values()].find(item => item.conversationId === owner && item.tabId === tab.id)
  const handle = host?.handle
  const url = handle?.getURL?.()
  const blockedDialog = botPageViewer.blockedDialogs.value.get(tab.id)
  return {
    ...tab,
    background: true,
    visible: botPageViewer.workspaceId.value === owner && botPageViewer.activePage.value?.id === tab.id,
    userControl: botPageViewer.isManual(owner),
    ...(blockedDialog ? { blockedDialog } : {}),
    pageState: !host ? 'suspended' : host.error || handle?.getLoadFailure?.() ? 'failed'
      : !url || handle?.isLoading?.() || url === 'about:blank' ? 'loading' : 'ready'
  }
}

function controlScopedWorkspaceTabs (workspaceId: string, request: WorkspaceTabControlRequest) {
  if (isBotWorkspaceId(workspaceId)) scopedWorkspaces.register(workspaceId)
  if (!scopedWorkspaces.get(workspaceId)) throw new Error('This canvas project no longer has an open workspace.')
  const { result, closed } = scopedWorkspaces.control(workspaceId, request)
  if (closed) releaseScopedWorkspaceTab(workspaceId, closed)
  if (!isScopedWorkspaceId(workspaceId) && (request.action === 'activate' ||
      (closed && automationTabByOwner.value.get(workspaceId) === closed.id))) {
    const active = scopedWorkspaces.pageTab(workspaceId)
    if (active) automationTabByOwner.value.set(workspaceId, active.id)
    else automationTabByOwner.value.delete(workspaceId)
  }
  if (request.action === 'activate' && request.reveal && result.tab && !isCanvasWorkspaceId(workspaceId)) {
    const ownerHere = isBotWorkspaceId(workspaceId)
      ? workspaceId === botWorkspaceId(sharedChatPanelState.selectedLongTermGoalId.value || '')
      : workspaceId === chatCurrentConversationId.value && !sharedChatPanelState.selectedLongTermGoalId.value
    if (ownerHere && currentView.value === 'chat') botPageViewer.openWorkspace(workspaceId, result.tab.id)
  }
  result.tabs = result.tabs?.map(tab => describeHostedPage(workspaceId, tab))
  if (result.tab && request.action === 'activate') {
    result.tab = result.tabs?.find(tab => tab.id === result.tab?.id) || result.tab
    if (result.tab.pageState) {
      result.visible = result.tab.visible
      result.ready = result.tab.pageState === 'ready'
    }
  }
  if (request.action !== 'list') {
    const active = scopedWorkspaces.tabs(workspaceId).find(tab => tab.id === scopedWorkspaces.get(workspaceId)?.snapshot.activeTabId)
    const sessionId = active?.kind === 'terminal' ? cleanOptionalString(active.state?.sessionId) : undefined
    if (sessionId) void window.electronAPI?.setActiveTerminalSession(sessionId, workspaceId)
  }
  return result
}

function isCanvasPageVisible (workspaceId: string, tabId: string): boolean {
  const workspace = scopedWorkspaces.get(workspaceId)
  return currentView.value === 'studio' && workspaceId === activeCanvasWorkspaceId.value &&
    Boolean(workspace?.visible && workspace.snapshot.activeTabId === tabId)
}

function resolveWorkspaceAutomationHandle (tabId: string, surfaces = workspaceBrowserSurfaces): WorkspaceBrowserHandle | null {
  const surface = surfaces.get(tabId)
  return surface?.handle || null
}

/** Per-tab promise chains keep two AI runs from interleaving page actions. */
const pageAutomationQueues = new Map<string, Promise<unknown>>()

const pageOperations = new Map<string, { owner: string; key: string; controller: AbortController; action: boolean }>()
const blockedDialogError = 'page_dialog_blocked: The site confirmation or prompt was dismissed. Stop and ask the user to take control of this tab. Check the result after they return control. Do not resubmit.'

function cancelPageOperations (owner?: string, key?: string) {
  for (const op of pageOperations.values()) {
    if (owner && op.owner !== owner) continue
    if (key && op.key !== key) continue
    op.controller.abort(new Error('Page control changed. Do not replay actions. Read the page again after control is returned.'))
  }
}

function withTimeout<T> (promise: Promise<T>, timeoutMs: number, message: string, controller: AbortController): Promise<T> {
  const { signal } = controller
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => controller.abort(new Error(message)), timeoutMs)
    const abort = () => reject(signal.reason)
    signal.addEventListener('abort', abort, { once: true })
    promise.then(resolve, reject).finally(() => {
      clearTimeout(timer)
      signal.removeEventListener('abort', abort)
    })
  })
}

interface PageAutomationQueueBudget {
  signal: AbortSignal
  deadline: number
  remainingMs: () => number
  onBatchStep: (completed: number) => void
}

function enqueuePageAutomation<T> (
  key: string,
  enqueuedAt: number,
  userTimeoutMs: number | undefined,
  task: (budget: PageAutomationQueueBudget) => Promise<T>,
  payload: PageAutomationRequestEnvelope
): Promise<T> {
  // Use user-provided timeout or default to PAGE_AUTOMATION_QUEUE_TIMEOUT_MS
  const effectiveTimeoutMs = userTimeoutMs ?? PAGE_AUTOMATION_QUEUE_TIMEOUT_MS
  const deadline = enqueuedAt + effectiveTimeoutMs
  const owner = payload.conversationId?.trim() || ''
  if (botPageViewer.isManual(owner)) {
    return Promise.reject(new Error('page_under_user_control: Wait for the user to return control, then read the page. Do not retry or switch browsers.'))
  }
  const controller = new AbortController()
  const { signal } = controller
  const action = payload.request.type === 'action' ? payload.request.action : undefined
  const requiresControl = Boolean(action && !['find', 'extract', 'evaluate', 'wait', 'wait_for'].includes(action.type))
  pageOperations.set(payload.requestId, { owner, key, controller, action: requiresControl })
  let completed = 0
  const budget: PageAutomationQueueBudget = {
    signal, deadline,
    onBatchStep: count => { completed = count },
    remainingMs: () => Math.max(0, deadline - Date.now())
  }
  const previous = pageAutomationQueues.get(key) ?? Promise.resolve()
  const run = previous.catch(() => undefined).then(() => {
    signal.throwIfAborted()
    if (requiresControl && botPageViewer.blockedDialogs.value.has(key)) throw new Error(blockedDialogError)
    if (budget.remainingMs() <= 0) {
      throw new Error(`Page automation request spent its ${effectiveTimeoutMs}ms budget waiting in the queue.`)
    }
    return task(budget)
  })
  // The timer starts at enqueue time, so queue wait, handle resolution,
  // readiness and the action share a deadline. Report timeout immediately,
  // but keep the per-tab fence until the cancelled task stops executing.
  const next = withTimeout(
    run,
    budget.remainingMs(),
    `Page automation request timed out after ${effectiveTimeoutMs}ms. Check the page before continuing. Never repeat a submission.`, controller
  )
  pageAutomationQueues.set(key, run)
  const cleanup = () => {
    pageOperations.delete(payload.requestId)
    if (pageAutomationQueues.get(key) === run) {
      pageAutomationQueues.delete(key)
      backgroundPageCache.schedule()
    }
  }
  void run.then(cleanup, cleanup)
  if (action?.type !== 'batch') return next
  return next.catch(error => {
    if (!signal.aborted) throw error
    const reason = error instanceof Error ? error.message : String(error)
    throw new Error(`${reason} Confirmed ${completed}/${action.actions.length} steps. Check for effects of the interrupted step before continuing. Do not replay the batch.`)
  })
}

// The capture has an internal fallback but must never rebuild/reload the page.
// A fallback timeout is terminal for this request; the live page stays usable
// for the next screenshot instead of being replaced after a stalled capture.
const PAGE_SCREENSHOT_FALLBACK_BUDGET_MS = 1000

function extractUserTimeoutMs (request: PageAutomationRendererRequest): number | undefined {
  if (request.type === 'screenshot') {
    if (typeof request.timeoutMs !== 'number' || !Number.isFinite(request.timeoutMs) || request.timeoutMs <= 0) {
      return PAGE_AUTOMATION_QUEUE_TIMEOUT_MS
    }
    return Math.min(PAGE_AUTOMATION_QUEUE_TIMEOUT_MS, request.timeoutMs + PAGE_SCREENSHOT_FALLBACK_BUDGET_MS)
  }
  if (request.type === 'action') {
    const action = request.action
    // A wait is a duration, not a deadline. Let the guest enforce action
    // timeouts after the tab is ready, with time to send back its result.
    if (action.type === 'wait' || action.type === 'wait_for') return undefined
    if ('timeoutMs' in action && typeof action.timeoutMs === 'number' && action.timeoutMs > 0) {
      return Math.min(PAGE_AUTOMATION_QUEUE_TIMEOUT_MS, action.timeoutMs + 1000)
    }
  }
  return undefined
}


function comparablePageUrl (value: string | null | undefined): string | null {
  if (!value) return null
  try {
    const parsed = new URL(value)
    return `${parsed.origin}${parsed.pathname}${parsed.search}`
  } catch {
    return value
  }
}

function pageUrlsMatch (current: string | null, expected: string | null): boolean {
  if (!current) return false
  if (!expected) return true
  return comparablePageUrl(current) === comparablePageUrl(expected)
}

async function waitForPageReady (
  handle: WorkspaceBrowserHandle,
  readExpectedUrl: () => string | null,
  timeoutMs: number
): Promise<void> {
  // One shared deadline bounds both the load wait and the URL-match wait.
  const deadline = Date.now() + timeoutMs
  if (handle.waitForReady) {
    await handle.waitForReady(Math.max(100, deadline - Date.now()))
  }
  if (!handle.getURL) return

  while (true) {
    if (handle.getLoadFailure?.()) return
    const current = handle.getURL()
    const expected = readExpectedUrl()
    if (pageUrlsMatch(current, expected)) return
    if (Date.now() >= deadline) {
      throw new Error(`Timed out after ${timeoutMs}ms waiting for the page to load${expected ? ` (expected ${expected}, current ${current || 'unknown'})` : ''}.`)
    }
    await new Promise((resolve) => setTimeout(resolve, 100))
  }
}

async function resolvePageAutomationHandle (
  tabId?: string,
  maxWaitMs = PAGE_AUTOMATION_HANDLE_WAIT_MS,
  surfaces = workspaceBrowserSurfaces
): Promise<WorkspaceBrowserHandle | null> {
  // A tab open/activate request is asynchronous: the webview mounts after the
  // panel animation and state restoration. Wait instead of failing the first
  // page tool call and letting the model fall back to an external MCP.
  // Explicit tab targets, recent open/activate requests, and a visible app view
  // all cover project startup (up to ~20s), so use the longer bound there.
  const recentlyRequested = Date.now() - lastWorkspaceTabRequestAt < 10000
  const waitingForEmbeddedApp = currentView.value === 'app'
    && (Boolean(activePageSurface.value) || launchpadPageChatActive.value)
  const preferredWaitMs = tabId || recentlyRequested || waitingForEmbeddedApp
    ? PAGE_AUTOMATION_HANDLE_WAIT_MS
    : 1500
  const waitMs = Math.max(0, Math.min(preferredWaitMs, maxWaitMs))
  const deadline = Date.now() + waitMs
  while (true) {
    const handle = tabId ? resolveWorkspaceAutomationHandle(tabId, surfaces) : getActiveBrowserAutomationHandle()
    if (handle) return handle
    if (Date.now() >= deadline) return null
    await new Promise((resolve) => setTimeout(resolve, 100))
  }
}

function describeAutomationTargets (): string {
  const entries = [...workspaceBrowserSurfaces]
    .map(([tabId, surface]) => `${surface.kind} tab_id=${tabId} "${surface.title || surface.url}"`)
  const embeddedSurface = currentView.value === 'app' ? activePageSurface.value : null
  if (embeddedSurface) {
    entries.unshift(`${embeddedSurface.kind} app "${embeddedSurface.title || embeddedSurface.url || embeddedSurface.appId}"`)
  }
  return entries.length > 0 ? entries.join('; ') : 'none'
}

function latestBackgroundHost (hosts: BackgroundHost[]): BackgroundHost | null {
  let latest: BackgroundHost | null = null
  for (const host of hosts) {
    if (!latest || host.createdAt > latest.createdAt) latest = host
  }
  return latest
}

function latestBackgroundSpec (specs: BackgroundHostSpec[]): BackgroundHostSpec | null {
  let latest: BackgroundHostSpec | null = null
  for (const spec of specs) {
    if (!latest || spec.createdAt > latest.createdAt) latest = spec
  }
  return latest
}

function removeBackgroundHostsForConversation (conversationId: string) {
  // Visible workspace previews are remounted on return. The AI browser
  // retains its original guest, including user drafts and login challenges.
  legacyActivePage.delete(conversationId)
  for (const [hostId, host] of backgroundHosts.value) {
    if (host.conversationId === conversationId && !(host.tabId && managedPage(conversationId, host.tabId))) backgroundHosts.value.delete(hostId)
  }
  for (const [key, spec] of backgroundHostSpecs.value) {
    if (spec.conversationId === conversationId && !(spec.tabId && managedPage(conversationId, spec.tabId))) backgroundHostSpecs.value.delete(key)
  }
}

const openingPages = new Set<string>()
const backgroundPageCache = createBackgroundPageCache(backgroundHosts.value, BACKGROUND_HOST_LIMIT, host => {
  if (host.id === botPageHostId.value || openingPages.has(host.id) || backgroundProjectStartups.has(host.id) ||
      botPageViewer.isManual(host.conversationId) || (host.tabId && botPageViewer.blockedDialogs.value.has(host.tabId)) ||
      pageAutomationQueues.has(host.tabId || '') || pageAutomationQueues.has(`bg:${host.conversationId}:${host.id}`)) return true
  const url = host.handle?.getURL?.()
  return host.kind === 'project' ? !isLoopbackProjectUrl(url) : !normalizeBackgroundBrowserUrl(url)
}, (host, url) => {
  // Preserve the last real route (including a SPA's fragment), not just the
  // initial URL. Every remounted tab needs a fresh read before another action.
  const spec = findBackgroundHostSpecFor(host)
  if (spec) {
    spec.url = url
    if (host.tabId) needsFreshRead.add(host.tabId)
    backgroundHosts.value.delete(host.id)
  }
})

function normalizeBackgroundBrowserUrl (rawUrl: unknown): string | null {
  if (typeof rawUrl !== 'string' || !rawUrl.trim()) return null
  const validation = validateAiBrowserTarget(rawUrl)
  return validation.ok ? validation.url : null
}

function normalizeBackgroundProjectUrl (rawUrl: unknown): string {
  if (typeof rawUrl !== 'string' || !rawUrl.trim()) return ''
  const trimmed = rawUrl.trim()
  if (!isLoopbackProjectUrl(trimmed)) return ''
  try {
    return new URL(trimmed).toString()
  } catch {
    return ''
  }
}

function normalizeComparablePageUrl (rawUrl: unknown): string | null {
  if (typeof rawUrl !== 'string' || !rawUrl.trim()) return null
  try {
    return new URL(rawUrl.trim()).toString()
  } catch {
    return null
  }
}

function backgroundPageTargetMatchesControl (
  entry: Pick<BackgroundHostSpec, 'kind' | 'url' | 'projectId' | 'tabId'>,
  request: WorkspaceTabControlRequest
): boolean {
  const tabId = typeof request.tabId === 'string' ? request.tabId.trim() : ''
  if (tabId) return entry.tabId === tabId

  const kind = request.kind === 'browser' || request.kind === 'project' ? request.kind : null
  if (!kind || entry.kind !== kind) return false

  const requestWithProject = request as unknown as { projectId?: unknown }
  const projectId = typeof requestWithProject.projectId === 'string'
    ? requestWithProject.projectId.trim()
    : ''
  if (projectId) return entry.projectId === projectId

  const url = normalizeComparablePageUrl(request.url)
  if (url) return normalizeComparablePageUrl(entry.url) === url
  return false
}

function pruneBackgroundPageTargets (conversationId: string, request: WorkspaceTabControlRequest) {
  if (request.tabId && legacyActivePage.get(conversationId) === request.tabId) legacyActivePage.delete(conversationId)
  const removedSpecKeys = new Set<string>()
  const removeSpec = (spec: BackgroundHostSpec) => {
    backgroundHostSpecs.value.delete(spec.key)
    removedSpecKeys.add(spec.key)
  }
  const removeHost = (host: BackgroundHost) => {
    backgroundHosts.value.delete(host.id)
    const spec = findBackgroundHostSpecFor(host)
    if (spec) removeSpec(spec)
  }

  for (const [, spec] of [...backgroundHostSpecs.value]) {
    if (spec.conversationId === conversationId && backgroundPageTargetMatchesControl(spec, request)) {
      removeSpec(spec)
    }
  }
  for (const [, host] of [...backgroundHosts.value]) {
    if (host.conversationId !== conversationId) continue
    if (removedSpecKeys.has(host.key) || backgroundPageTargetMatchesControl(host, request)) {
      removeHost(host)
    }
  }

  const last = lastPageSurfaceByConversation.value.get(conversationId)
  if (last && backgroundPageTargetMatchesControl(last, request)) {
    lastPageSurfaceByConversation.value.delete(conversationId)
  }
}

function findBackgroundHostSpecFor (host: BackgroundHost): BackgroundHostSpec | null {
  const direct = backgroundHostSpecs.value.get(host.key)
  if (direct) return direct
  for (const spec of backgroundHostSpecs.value.values()) {
    if (spec.id === host.id) return spec
  }
  return null
}

function getScopedPageSpec (conversationId: string, tab: WorkspaceTabInstance & { kind: BackgroundHostKind }) {
  return getOrCreateBackgroundHostSpec({
    conversationId,
    kind: tab.kind,
    tabId: tab.id,
    title: tab.title,
    url: tab.kind === 'browser' ? tab.state?.url : undefined,
    projectId: tab.state?.projectId
  })
}

function getOrCreateBackgroundHostSpec (input: {
  conversationId: string
  kind: BackgroundHostKind
  title?: unknown
  url?: unknown
  projectId?: unknown
  tabId?: string
}): BackgroundHostSpec | null {
  const title = cleanOptionalString(input.title)
  const scopedTab = input.tabId && managedPage(input.conversationId, input.tabId) ? input.tabId : undefined
  let identity = ''
  let normalizedUrl = ''
  let projectId: string | undefined
  if (input.kind === 'browser') {
    const url = scopedTab && input.url === 'about:blank' ? input.url : normalizeBackgroundBrowserUrl(input.url)
    if (!url) return null
    normalizedUrl = url
    identity = url
  } else {
    projectId = cleanOptionalString(input.projectId)
    normalizedUrl = normalizeBackgroundProjectUrl(input.url)
    if (!projectId && !normalizedUrl) return null
    identity = projectId || normalizedUrl
  }

  const key = `${input.conversationId}\u0000${input.kind}\u0000${scopedTab || identity}`
  const existing = backgroundHostSpecs.value.get(key)
  if (existing) {
    if (title) existing.title = title
    if (input.tabId) existing.tabId = input.tabId
    if (normalizedUrl && (scopedTab || !existing.url)) existing.url = normalizedUrl
    return existing
  }

  backgroundHostSeq += 1
  const spec: BackgroundHostSpec = {
    key,
    id: `bg-host-${backgroundHostSeq}`,
    conversationId: input.conversationId,
    kind: input.kind,
    title: title || (input.kind === 'browser' ? getWebAppNameFromUrl(normalizedUrl) : identity),
    url: normalizedUrl,
    projectId,
    tabId: input.tabId,
    createdAt: Date.now()
  }
  backgroundHostSpecs.value.set(key, spec)
  return spec
}

function startBackgroundProjectHost (hostId: string): Promise<void> {
  const pending = backgroundProjectStartups.get(hostId)
  if (pending) return pending

  const task = (async () => {
    const initialHost = backgroundHosts.value.get(hostId)
    if (!initialHost || initialHost.kind !== 'project') return
    const projectId = initialHost.projectId
    if (!projectId) return
    initialHost.error = null

    try {
      let status = await getRuntimeStatus(projectId)
      if (status.status !== 'running' || !status.port) {
        const result = await window.electronAPI?.startProject(projectId)
        const runtime = result as { status?: string; port?: number } | undefined
        if (runtime?.port && (runtime.status === 'running' || runtime.status === 'already_running')) {
          status = { status: 'running', port: runtime.port }
        }
      }

      const deadline = Date.now() + START_TIMEOUT_SECONDS * 1000
      while ((status.status !== 'running' || !status.port) && Date.now() < deadline) {
        await new Promise(resolve => setTimeout(resolve, 1000))
        if (!backgroundHosts.value.has(hostId)) return
        status = await getRuntimeStatus(projectId)
      }

      const host = backgroundHosts.value.get(hostId)
      if (!host) return
      if (status.status === 'running' && status.port) {
        host.url = buildProjectFrameUrl(status.port)
        host.error = null
        const spec = backgroundHostSpecs.value.get(host.key)
        if (spec) spec.url = host.url
        const projectName = runningApps.value.get(projectId)?.name || projectCatalog.value.get(projectId)?.name
        if (projectName) {
          host.title = projectName
          if (spec) spec.title = projectName
        }
      } else {
        host.error = `page_tools_background_project_unavailable: Project "${projectId}" did not start. Call open_workspace_tab(kind="project") or open_project_app in this conversation again. Do not use chrome/playwright MCP as a workaround.`
      }
    } catch (error) {
      const host = backgroundHosts.value.get(hostId)
      if (host && !host.url) {
        const detail = error instanceof Error ? error.message : String(error)
        host.error = `page_tools_background_project_unavailable: Project "${projectId}" could not be started (${detail}). Call open_workspace_tab(kind="project") or open_project_app in this conversation again. Do not use chrome/playwright MCP as a workaround.`
      }
    } finally {
      backgroundProjectStartups.delete(hostId)
    }
  })()

  backgroundProjectStartups.set(hostId, task)
  return task
}

function materializeBackgroundHost (spec: BackgroundHostSpec): BackgroundHost {
  const existing = backgroundHosts.value.get(spec.id)
  if (existing) {
    existing.lastUsed = performance.now()
    if (!existing.tabId && spec.tabId) existing.tabId = spec.tabId
    return existing
  }

  const host: BackgroundHost = {
    ...spec,
    handle: null,
    error: null,
    createdAt: Date.now(),
    lastUsed: performance.now()
  }
  backgroundHosts.value.set(host.id, host)
  backgroundPageCache.schedule()
  // A project spec hydrated from a tab list may already carry its live URL;
  // use it directly instead of starting the project again.
  if (host.kind === 'project' && host.projectId && !host.url) void startBackgroundProjectHost(host.id)
  return host
}

function handleBackgroundWorkspaceOpenRequest (
  conversationId: string,
  kind: string,
  payload?: Record<string, unknown>
) {
  if (kind !== 'browser' && kind !== 'project') return
  const spec = getOrCreateBackgroundHostSpec({
    conversationId,
    kind,
    title: payload?.title,
    url: payload?.url,
    projectId: payload?.projectId
  })
  if (!spec) return
  const host = materializeBackgroundHost(spec)
  if (host.kind === 'project' && !host.url && host.error) {
    host.error = null
    void startBackgroundProjectHost(host.id)
  }
}

function setBackgroundHostHandle (hostId: string, instance: unknown) {
  const host = backgroundHosts.value.get(hostId)
  if (!host) return
  const handle = (instance as WorkspaceBrowserHandle | null) || null
  if (host.handle === handle) return
  host.handle = handle
}

function handleBackgroundHostStateChange (hostId: string, payload: { url: string; title: string }) {
  const host = backgroundHosts.value.get(hostId)
  if (!host) return
  if (payload.url && payload.url !== 'about:blank' && payload.url !== host.url) {
    host.url = payload.url
  }
  const title = typeof payload.title === 'string' ? payload.title.trim() : ''
  if (title && title !== host.title) {
    host.title = title
    const spec = backgroundHostSpecs.value.get(host.key)
    if (spec) spec.title = title
  }
  if (host.tabId && !isCanvasPageVisible(host.conversationId, host.tabId)) {
    const tab = scopedWorkspaces.pageTab(host.conversationId, host.tabId)
    if (tab) {
      tab.title = host.title
      tab.state = { ...tab.state, url: host.url }
    }
  }
}

function recordLastPageSurface () {
  const conversationId = chatCurrentConversationId.value
  if (!conversationId) return

  const workspaceSurface = workspacePageSurface.value
  let surface: ActivePageSurfaceSummary | WorkspacePageSurfaceSummary | null = null
  let fromEmbedded = false
  if (
    currentView.value === 'app'
    && activePageSurface.value
    && embeddedPageSurfaceConversationId === conversationId
  ) {
    surface = activePageSurface.value
    fromEmbedded = true
  } else if (workspaceSurface?.conversationId === chatCurrentConversationId.value) {
    surface = workspaceSurface
  }
  if (!surface?.url) {
    lastPageSurfaceByConversation.value.delete(conversationId)
    return
  }

  const entry: LastPageSurface = {
    kind: surface.kind,
    url: surface.url,
    title: cleanOptionalString(surface.title) || surface.url
  }
  if (fromEmbedded) {
    if (surface.kind === 'project' && activeEmbeddedProjectId.value) {
      entry.projectId = activeEmbeddedProjectId.value
    }
  } else if (surface.appId?.startsWith('wsb-')) {
    entry.tabId = surface.appId.slice(4)
  }
  lastPageSurfaceByConversation.value.set(conversationId, entry)
}

function getOrCreateBackgroundHostSpecFromLastSurface (
  conversationId: string,
  tabId: string
): BackgroundHostSpec | null {
  const last = lastPageSurfaceByConversation.value.get(conversationId)
  if (!last) return null
  if (tabId && last.tabId !== tabId) return null
  return getOrCreateBackgroundHostSpec({
    conversationId,
    kind: last.kind,
    title: last.title,
    url: last.url,
    projectId: last.projectId,
    tabId: last.tabId
  })
}

function resolveBackgroundAutomationTarget (
  conversationId: string,
  tabId: string
): BackgroundAutomationTarget | null {
  const hosts = [...backgroundHosts.value.values()].filter(host => host.conversationId === conversationId)
  const specs = [...backgroundHostSpecs.value.values()].filter(spec => spec.conversationId === conversationId)

  if (!tabId) tabId = legacyActivePage.get(conversationId) || ''
  if (tabId) {
    const host = latestBackgroundHost(hosts.filter(entry => entry.tabId === tabId))
    if (host) {
      const spec = findBackgroundHostSpecFor(host)
      return spec ? { spec, host } : null
    }
    const spec = latestBackgroundSpec(specs.filter(entry => entry.tabId === tabId))
    if (spec) return { spec, host: materializeBackgroundHost(spec) }
    return null
  }

  const host = latestBackgroundHost(hosts)
  if (host) {
    const spec = findBackgroundHostSpecFor(host)
    return spec ? { spec, host } : null
  }

  const spec = latestBackgroundSpec(specs)
  return spec ? { spec, host: materializeBackgroundHost(spec) } : null
}

async function waitForBackgroundHostHandle (
  hostId: string,
  timeoutMs: number
): Promise<WorkspaceBrowserHandle> {
  const deadline = Date.now() + Math.max(0, Math.min(PAGE_AUTOMATION_HANDLE_WAIT_MS, timeoutMs))
  while (true) {
    const host = backgroundHosts.value.get(hostId)
    if (!host) {
      throw new Error('page_tools_background_host_missing: The background page host was removed before the page action could run. Call open_workspace_tab or open_project_app in this conversation first.')
    }
    if (host.error) throw new Error(host.error)
    if (host.url && host.handle) return host.handle
    if (Date.now() >= deadline) {
      throw new Error('page_tools_background_host_unavailable: The background page host did not become ready in time. Call open_workspace_tab or open_project_app in this conversation again. Do not use chrome/playwright MCP as a workaround.')
    }
    await new Promise(resolve => setTimeout(resolve, 100))
  }
}

function handleBackgroundWorkspaceTabOpened (payload: BackgroundWorkspaceTabOpenedPayload) {
  const conversationId = typeof payload.conversationId === 'string' ? payload.conversationId.trim() : ''
  const tabId = typeof payload.tabId === 'string' ? payload.tabId.trim() : ''
  const kind: BackgroundHostKind | null = payload.kind === 'browser' || payload.kind === 'project'
    ? payload.kind
    : null
  if (!conversationId || !tabId || !kind) return

  const specs = [...backgroundHostSpecs.value.values()]
    .filter(spec => spec.conversationId === conversationId && spec.kind === kind)
  const hosts = [...backgroundHosts.value.values()]
    .filter(host => host.conversationId === conversationId && host.kind === kind)
  const title = cleanOptionalString(payload.title)
  const projectId = cleanOptionalString(payload.projectId)
  const comparableUrl = normalizeComparablePageUrl(payload.url)

  let spec: BackgroundHostSpec | null = null
  const hostByTab = hosts.find(entry => entry.tabId === tabId)
  if (hostByTab) spec = findBackgroundHostSpecFor(hostByTab)
  if (!spec) spec = specs.find(entry => entry.tabId === tabId) || null

  if (!spec && projectId) {
    const host = hosts.find(entry => entry.projectId === projectId)
    spec = host ? findBackgroundHostSpecFor(host) : null
    if (!spec) spec = specs.find(entry => entry.projectId === projectId) || null
  }

  if (!spec && comparableUrl) {
    const host = hosts.find(entry => normalizeComparablePageUrl(entry.url) === comparableUrl)
    spec = host ? findBackgroundHostSpecFor(host) : null
    if (!spec) {
      spec = specs.find(entry => normalizeComparablePageUrl(entry.url) === comparableUrl) || null
    }
  }

  if (!spec) {
    spec = getOrCreateBackgroundHostSpec({
      conversationId,
      kind,
      title: payload.title,
      url: payload.url,
      projectId: payload.projectId,
      tabId
    })
  }
  if (!spec) return

  legacyActivePage.set(conversationId, tabId)
  spec.tabId = tabId
  if (title) spec.title = title

  if (conversationId === chatCurrentConversationId.value) {
    removeBackgroundHostsForConversation(conversationId)
    return
  }

  const host = materializeBackgroundHost(spec)
  host.tabId = tabId
  if (title) host.title = title
  if (host.kind === 'project' && !host.url && host.error) {
    host.error = null
    void startBackgroundProjectHost(host.id)
  }
}

function handleBackgroundWorkspaceTabClosed (payload: BackgroundWorkspaceTabClosedPayload) {
  const conversationId = cleanOptionalString(payload.conversationId)
  const tabId = cleanOptionalString(payload.tabId)
  if (!conversationId || !tabId) return
  const kind = payload.kind === 'browser' || payload.kind === 'project' ? payload.kind : undefined
  pruneBackgroundPageTargets(conversationId, { action: 'close', tabId, ...(kind ? { kind } : {}) })
}

function toggleBrowserControl () {
  const owner = botPageViewer.workspaceId.value
  if (!owner) return
  const take = !botPageViewer.isManual(owner)
  botPageViewer.setManual(owner, take)
  if (!take) backgroundPageCache.schedule()
  if (take) {
    // Stop queued and in-flight operations synchronously, before the next render
    // enables user input. A manual session also covers newly opened popups.
    cancelPageOperations(owner)
  }
  for (const page of botPageViewer.pages.value) {
    needsFreshRead.add(page.id)
  }
}

function closeViewedTab (owner: string, tabId: string) {
  if (!scopedWorkspaces.pageTab(owner, tabId)) return
  controlScopedWorkspaceTabs(owner, { action: 'close', tabId })
  if (!botPageViewer.pagesFor(owner).length) botPageViewer.setManual(owner, false)
}

const viewingManually = computed(() => botPageViewer.isManual(botPageViewer.workspaceId.value))
watch([botPageHost, viewingManually, () => botPageHost.value?.handle], ([host, manual], _, onCleanup) => {
  if (!manual || !host?.handle) return
  host.lastUsed = performance.now()
  if (host.tabId) {
    needsFreshRead.add(host.tabId)
    // Only the page actually taken over can be released. A second tab may
    // still be waiting for its own confirmation.
    botPageViewer.blockedDialogs.value.delete(host.tabId)
  }
  let currentId: number | undefined
  let timer: ReturnType<typeof setTimeout> | undefined
  const update = (id: number, value: boolean) => window.electronAPI?.setBrowserManualControl?.(id, value).catch(() => {})
  const attach = () => {
    const id = host.handle?.getWebContentsId?.()
    if (!id) {
      timer = setTimeout(attach, 100)
      return
    }
    currentId = id
    void update(id, true)
  }
  attach()
  onCleanup(() => {
    clearTimeout(timer)
    if (currentId) void update(currentId, false)
  })
})

watch(chatCurrentConversationId, (conversationId) => {
  if (conversationId) removeBackgroundHostsForConversation(conversationId)
})

watch(() => {
  const workspaceId = activeCanvasWorkspaceId.value
  const tabId = activeCanvasWorkspace.value?.snapshot.activeTabId
  return workspaceId && tabId && isCanvasPageVisible(workspaceId, tabId) ? [workspaceId, tabId] as const : null
}, (target) => {
  if (target) pruneBackgroundPageTargets(target[0], { action: 'close', tabId: target[1] })
})

watch(
  [chatCurrentConversationId, workspacePageSurface, activePageSurface, currentView],
  recordLastPageSurface,
  { immediate: true }
)

async function executePageAutomationOnHandle (
  handle: WorkspaceBrowserHandle,
  request: PageAutomationRequestEnvelope['request'],
  tabId: string | undefined,
  signal: AbortSignal,
  requestId: string,
  onBatchStep: (completed: number) => void
): Promise<PageAutomationRendererResult> {
  signal.throwIfAborted()
  const failure = handle.getLoadFailure?.()
  const recovery = request.type === 'action' && ['reload', 'navigate', 'back', 'forward'].includes(request.action.type)
  if (failure && !recovery && request.type !== 'diagnostics' && request.type !== 'downloads') {
    throw new Error(`page_load_failed: ${failure}. The requested page is unavailable. Check the address or ask the user to retry in the same tab. Do not repeat a submission.`)
  }
  // A tab can be remounted between an action and its follow-up read.
  const { webContentsId, origin } = requirePageTarget(handle.getWebContentsId?.(), handle.getURL?.(), window.location?.origin)
  if ('expectedOrigin' in request && request.expectedOrigin !== origin) {
    throw new Error('The guest origin changed. Read the intended page again.')
  }
  if ('expectedWebContentsId' in request && request.expectedWebContentsId !== webContentsId) {
    throw new Error('The original page is no longer mounted. Read the intended page again.')
  }
  const documentVersion = handle.getDocumentVersion?.()
  if (request.type === 'action' && request.expectedDocumentVersion !== undefined &&
      request.expectedDocumentVersion !== documentVersion) {
    throw new Error('The document changed. Read the intended page again before acting.')
  }
  const pageTarget = { tabId, webContentsId, origin, ...(documentVersion !== undefined ? { documentVersion } : {}) }
  if (request.type === 'snapshot') {
    if (request.mode === 'article') {
      if (!handle.captureArticleSnapshot) throw new Error('Article extraction is unavailable for this page surface.')
      return { ...await handle.captureArticleSnapshot(), pageTarget }
    }
    if (request.mode === 'search_results') {
      if (!handle.captureSearchResults) throw new Error('Search-result extraction is unavailable for this page surface.')
      return { ...await handle.captureSearchResults(), pageTarget }
    }
    return { ...await handle.captureAutomationSnapshot(), pageTarget }
  }

  if (request.type === 'downloads') {
    if (!window.electronAPI?.getBrowserDownloads) throw new Error('Download tracking unavailable.')
    return { ...await window.electronAPI.getBrowserDownloads(webContentsId), pageTarget }
  }

  if (request.type === 'screenshot') {
    if (!handle.captureScreenshot) throw new Error('Page screenshots are unavailable for this page surface.')
    return { ...await handle.captureScreenshot({
      fullPage: request.fullPage,
      maxWidth: request.maxWidth,
      format: request.format,
      quality: request.quality,
      timeoutMs: request.timeoutMs
    }), pageTarget }
  }

  if (request.type === 'diagnostics') {
    if (!handle.captureDiagnostics) throw new Error('Page diagnostics are unavailable for this page surface.')
    return { ...await handle.captureDiagnostics({ clear: request.clear }), pageTarget }
  }

  assertPageAction(request.action)
  if (request.action.type === 'upload') {
    const api = window.electronAPI
    if (!api?.uploadBrowserFiles) throw new Error('File upload unavailable.')
    const { selector, files } = request.action
    const cancel = () => api.cancelBrowserUpload(requestId)
    signal.addEventListener('abort', cancel, { once: true })
    try {
      const result = await api.uploadBrowserFiles({ webContentsId, origin, selector, files, requestId })
      signal.throwIfAborted()
      return { type: 'upload', ok: result.ok, result: result.files, error: result.error, pageTarget }
    } finally {
      signal.removeEventListener('abort', cancel)
    }
  }
  const result = await handle.runAutomationAction(request.action, signal, onBatchStep)
  return { ...result, pageTarget }
}

async function handleBackgroundPageAutomationRequest (
  payload: PageAutomationRequestEnvelope,
  conversationId: string,
  respond: (response: PageAutomationResponseEnvelope) => void
) {
  let response: PageAutomationResponseEnvelope
  try {
    const enqueuedAt = Date.now()
    const requestedTabId = typeof payload.tabId === 'string' ? payload.tabId.trim() : ''
    let target = resolveBackgroundAutomationTarget(conversationId, requestedTabId)
    if (!target) {
      const lastSurfaceSpec = getOrCreateBackgroundHostSpecFromLastSurface(conversationId, requestedTabId)
      if (lastSurfaceSpec) {
        target = { spec: lastSurfaceSpec, host: materializeBackgroundHost(lastSurfaceSpec) }
      }
    }
    if (!target) {
      if (requestedTabId) {
        throw new Error(`page_tools_background_tab_missing: No background page host matches tab_id "${requestedTabId}" in this conversation. Call manage_workspace_tabs(action="list") for current tab ids, or reopen the page with open_workspace_tab / open_project_app in this conversation. Do not use chrome/playwright MCP as a workaround.`)
      }
      throw new Error('page_tools_background_host_missing: No background page host is open for this conversation. Call open_workspace_tab(kind="browser") or open_workspace_tab(kind="project") / open_project_app in this conversation first. Do not use chrome/playwright MCP as a workaround.')
    }

    const backgroundTarget = target
    const managed = Boolean(requestedTabId && managedPage(conversationId, requestedTabId))
    const queueKey = managed ? requestedTabId : `bg:${conversationId}:${backgroundTarget.host.id}`
    const userTimeoutMs = extractUserTimeoutMs(payload.request)
    const result = await enqueuePageAutomation(
      queueKey,
      enqueuedAt,
      userTimeoutMs,
      async (budget) => {
      if (backgroundHostSpecs.value.get(backgroundTarget.spec.key)?.id !== backgroundTarget.spec.id) {
        throw new Error('The background page was closed or moved to the foreground. List the current workspace tabs and retry.')
      }
      let host = backgroundHosts.value.get(backgroundTarget.host.id)
      if (!host) host = materializeBackgroundHost(backgroundTarget.spec)
      if (host.error) throw new Error(host.error)

      const handle = await waitForBackgroundHostHandle(host.id, budget.remainingMs())
      const currentHost = backgroundHosts.value.get(host.id)
      if (!currentHost) {
        throw new Error('page_tools_background_host_missing: The background page host was removed before the page action could run. Call open_workspace_tab or open_project_app in this conversation first.')
      }
      if (currentHost.error) throw new Error(currentHost.error)

      const recentlyRequested = Date.now() - lastWorkspaceTabRequestAt < 10000
      const readyTimeoutMs = Math.min(
        currentHost.kind === 'project' || recentlyRequested ? PAGE_AUTOMATION_READY_WAIT_MS : 6000,
        budget.remainingMs()
      )
      const readSurfaceUrl = () => backgroundHosts.value.get(currentHost.id)?.url || null
      const readExpectedUrl = () => {
        if (currentHost.kind !== 'project') return readSurfaceUrl()
        const liveUrl = handle.getURL?.()
        return liveUrl && liveUrl !== 'about:blank' ? liveUrl : readSurfaceUrl()
      }

      await waitForPageReady(handle, readExpectedUrl, readyTimeoutMs)

      if (managed && (!scopedWorkspaces.pageTab(conversationId, requestedTabId) ||
        isCanvasPageVisible(conversationId, requestedTabId) || backgroundHosts.value.get(currentHost.id)?.handle !== handle)) {
        throw new Error('The page is no longer the current automation surface. List the current workspace tabs and retry.')
      }

      const finalUrl = handle.getURL?.() || readExpectedUrl() || null
      if (currentHost.kind === 'project') {
        if (!isLoopbackProjectUrl(finalUrl)) {
          throw new Error(`AI page tools can only operate a project page while it stays on the project's loopback URL (http(s)://localhost, 127.0.0.1, or [::1]). The project page navigated to ${finalUrl || 'an unknown URL'}. Use a project surface for local apps and do not operate a project tab after it navigated elsewhere.`)
        }
      } else if (finalUrl && finalUrl !== 'about:blank') {
        const validation = validateAiBrowserTarget(finalUrl)
        if (!validation.ok) {
          throw new Error(`AI page tools cannot read or operate local/private or unsupported pages in a general browser tab (${validation.reason}) Use open_workspace_tab(kind="project") for local app pages.`)
        }
      }

      const id = requestedTabId || currentHost.tabId
      currentHost.lastUsed = performance.now()
      if (id && needsFreshRead.has(id) && payload.request.type === 'action') {
        throw new Error('Page state may have changed. Read this page again before acting. Do not replay the previous action.')
      }
      const result = await executePageAutomationOnHandle(handle, payload.request, id, budget.signal, payload.requestId, budget.onBatchStep)
      budget.signal.throwIfAborted()
      if (id && (payload.request.type === 'snapshot' || payload.request.type === 'screenshot')) needsFreshRead.delete(id)
      return result
    }, payload)

    response = {
      requestId: payload.requestId,
      ok: true,
      result
    }
  } catch (error) {
    response = {
      requestId: payload.requestId,
      ok: false,
      error: error instanceof Error ? error.message : t('appShell.pageAutomationFailed')
    }
  }

  respond(response)
}

async function handlePageAutomationRequest (payload: PageAutomationRequestEnvelope) {
  const respond = window.electronAPI?.respondPageAutomationRequest
  if (!respond) return

  const requestedConversationId = typeof payload.conversationId === 'string'
    ? payload.conversationId.trim()
    : ''
  const requestedPage = managedPage(requestedConversationId, payload.tabId?.trim())
  const scopedRequest = isScopedWorkspaceId(requestedConversationId) || Boolean(requestedPage)
  if (!scopedRequest && requestedConversationId && requestedConversationId !== chatCurrentConversationId.value) {
    await handleBackgroundPageAutomationRequest(payload, requestedConversationId, respond)
    return
  }
  if (!scopedRequest && (!requestedConversationId || requestedConversationId !== chatCurrentConversationId.value)) {
    respond({
      requestId: payload.requestId,
      ok: false,
      error: 'page_tools_foreground_required: Page tools are unavailable for background or unknown-conversation runs. This is a foreground/focus restriction, not a missing browser capability. Do not use chrome/playwright MCP as a workaround. Bring this conversation to the foreground (or open a page in the current foreground conversation) and retry.'
    })
    return
  }

  let response: PageAutomationResponseEnvelope
  try {
    const requestedTabId = typeof payload.tabId === 'string' ? payload.tabId.trim() : ''
    const surfaces = scopedRequest ? scopedWorkspaces.browserSurfaces : workspaceBrowserSurfaces
    const scopedTab = requestedPage
    if (scopedRequest && !scopedTab) {
      throw new Error('No matching browser or app tab in this workspace. Use manage_workspace_tabs(action="list") or open_workspace_tab to open a page here.')
    }
    if (scopedTab && !isCanvasPageVisible(requestedConversationId, scopedTab.id)) {
      const spec = getScopedPageSpec(requestedConversationId, scopedTab)
      if (!spec) throw new Error('No permitted page is open in this tab.')
      await handleBackgroundPageAutomationRequest({ ...payload, tabId: scopedTab.id }, requestedConversationId, respond)
      return
    }
    // Capture the active workspace tab id at request time so an implicit
    // request and an explicit request for the same tab share one queue. While
    // the app view shows an embedded page, that page wins over any workspace
    // tab that still reports itself as active behind it.
    const embeddedPageActive = !scopedRequest && currentView.value === 'app'
      && (Boolean(activePageSurface.value) || launchpadPageChatActive.value)
    const activeWorkspaceTabId = !embeddedPageActive && workspacePageSurface.value?.appId?.startsWith('wsb-')
      ? workspacePageSurface.value.appId.slice(4)
      : ''
    const targetTabId = scopedTab?.id || requestedTabId || activeWorkspaceTabId
    const foregroundHandle = targetTabId
      ? resolveWorkspaceAutomationHandle(targetTabId, surfaces)
      : getActiveBrowserAutomationHandle()
    if (!scopedRequest && !foregroundHandle && (Boolean(targetTabId) || !embeddedPageActive)) {
      const backgroundTarget = resolveBackgroundAutomationTarget(requestedConversationId, targetTabId)
      const lastSurfaceSpec = backgroundTarget
        ? null
        : getOrCreateBackgroundHostSpecFromLastSurface(requestedConversationId, targetTabId)
      if (backgroundTarget || lastSurfaceSpec) {
        await handleBackgroundPageAutomationRequest(payload, requestedConversationId, respond)
        return
      }
    }
    const queueKey = targetTabId || 'active'
    const enqueuedAt = Date.now()
    const userTimeoutMs = extractUserTimeoutMs(payload.request)
    const result = await enqueuePageAutomation(
      queueKey,
      enqueuedAt,
      userTimeoutMs,
      async (budget) => {
      const handle = await resolvePageAutomationHandle(targetTabId || undefined, budget.remainingMs(), surfaces)
      if (!handle) {
        const targets = scopedRequest ? (scopedTab?.title || targetTabId) : describeAutomationTargets()
        throw new Error(`${t('appShell.pageAutomationNoActivePage')} Requested page surfaces: ${targets}. Use open_workspace_tab or manage_workspace_tabs to activate one first.`)
      }

      if (targetTabId) {
        const surface = surfaces.get(targetTabId)
        if (!surface?.handle || surface.handle !== handle) {
          throw new Error(`The requested tab_id "${targetTabId}" is no longer the mounted automation surface. Call manage_workspace_tabs(action="list") and retry with a current tab_id.`)
        }
      }

      const embeddedSurface = targetTabId || currentView.value !== 'app'
        ? null
        : activeEmbeddedPageSurface.value
      const targetSurface = targetTabId
        ? surfaces.get(targetTabId)
        : embeddedSurface || workspacePageSurface.value
      const isProject = targetSurface?.kind === 'project'
      const recentlyRequested = Date.now() - lastWorkspaceTabRequestAt < 10000
      const preferredReadyTimeoutMs = isProject || recentlyRequested ? PAGE_AUTOMATION_READY_WAIT_MS : 6000
      const readyTimeoutMs = Math.min(preferredReadyTimeoutMs, budget.remainingMs())
      const readSurfaceUrl = () => {
        if (targetTabId) return surfaces.get(targetTabId)?.url || null
        const embeddedTarget = currentView.value === 'app' ? activeEmbeddedPageSurface.value : null
        if (embeddedTarget) return embeddedTarget.url || null
        return workspacePageSurface.value?.url || activePageAutomationContext.value?.url || null
      }
      const readExpectedUrl = () => {
        // Project tabs may redirect to /login or an in-app route. Matching the
        // pinned root URL would wait out the readiness budget even though the
        // page is healthy; treat the live URL as ready and let the loopback
        // guard below decide whether the final page is still safe.
        if (!isProject) return readSurfaceUrl()
        const liveUrl = handle.getURL?.()
        return liveUrl && liveUrl !== 'about:blank' ? liveUrl : readSurfaceUrl()
      }

      await waitForPageReady(handle, readExpectedUrl, readyTimeoutMs)

      if (scopedRequest && (!isCanvasPageVisible(requestedConversationId, targetTabId) || resolveWorkspaceAutomationHandle(targetTabId, surfaces) !== handle)) {
        throw new Error('The page is no longer the current automation surface. List the current workspace tabs and retry.')
      }

      // Re-check the final URL after readiness. General browser tabs must stay
      // on public targets; project tabs may use loopback, but only while they
      // still point at the project's local app.
      const targetKind = targetSurface?.kind || activePageAutomationContext.value?.kind
      const finalUrl = handle.getURL?.() || readExpectedUrl() || null
      if (targetKind === 'project') {
        if (!isLoopbackProjectUrl(finalUrl)) {
          throw new Error(`AI page tools can only operate a project page while it stays on the project's loopback URL (http(s)://localhost, 127.0.0.1, or [::1]). The project page navigated to ${finalUrl || 'an unknown URL'}. Use a project surface for local apps and do not operate a project tab after it navigated elsewhere.`)
        }
      } else if (finalUrl && finalUrl !== 'about:blank') {
        const validation = validateAiBrowserTarget(finalUrl)
        if (!validation.ok) {
          throw new Error(`AI page tools cannot read or operate local/private or unsupported pages in a general browser tab (${validation.reason}) Use open_workspace_tab(kind="project") for local app pages.`)
        }
      }

      return await executePageAutomationOnHandle(handle, payload.request, targetTabId, budget.signal, payload.requestId, budget.onBatchStep)
    }, payload)

    response = {
      requestId: payload.requestId,
      ok: true,
      result
    }
  } catch (error) {
    response = {
      requestId: payload.requestId,
      ok: false,
      error: error instanceof Error ? error.message : t('appShell.pageAutomationFailed')
    }
  }

  respond(response)
}

/**
 * Hydrates page host specs from a conversation's tab list. Tabs created before
 * the background host feature (or before this window started tracking them)
 * still appear in `manage_workspace_tabs`; listing them must create the specs
 * the page tools resolve against. The active page tab is materialized eagerly
 * unless the current conversation already has a mounted workspace surface.
 */
function hydrateBackgroundHostsFromTabList (
  conversationId: string,
  tabs: WorkspaceTabSummary[]
): void {
  const isCurrentConversation = conversationId === chatCurrentConversationId.value
  const visibleWorkspaceSurface = workspacePageSurface.value
  const hasVisibleWorkspaceSurface = Boolean(
    visibleWorkspaceSurface
    && visibleWorkspaceSurface.conversationId === conversationId
    && visibleWorkspaceSurface.handle
  )
  for (const tab of tabs) {
    if (tab.kind !== 'browser' && tab.kind !== 'project') continue
    const spec = getOrCreateBackgroundHostSpec({
      conversationId,
      kind: tab.kind,
      title: tab.title,
      url: tab.url,
      projectId: tab.projectId,
      tabId: tab.id
    })
    if (!spec) continue
    if (tab.active && (!isCurrentConversation || !hasVisibleWorkspaceSurface)) {
      materializeBackgroundHost(spec)
    }
  }
}

/** Chat shell answered an AI tab control request; ship it back to the main process. */
function handleWorkspaceTabControlResult (response: WorkspaceTabControlResponseEnvelope) {
  // Capture the request context before clearing the seq-bumped request.
  const requestedConversationId = cleanOptionalString(
    workspaceTabControlRequest.value?.envelope.request.conversationId
  )
  const owner = tabControlOwners.get(response.requestId)
  const conversationId = owner || requestedConversationId || chatCurrentConversationId.value
  if (owner && response.result?.action === 'activate' && response.result.tab &&
      ['browser', 'project'].includes(response.result.tab.kind)) automationTabByOwner.value.delete(owner)
  const tabs = response.result?.tabs
  tabControlOwners.delete(response.requestId)
  if (owner && !isScopedWorkspaceId(owner) && scopedWorkspaces.get(owner)) {
    const hidden = controlScopedWorkspaceTabs(owner, { action: 'list' })
    const selected = automationTabByOwner.value.get(owner)
    const combined = [...(tabs || []), ...(hidden.tabs || [])].map(tab => ({
      ...tab, active: selected ? tab.id === selected : tab.background ? false : tab.active
    }))
    if (response.result) response.result.tabs = combined
  }
  window.electronAPI?.resolveWorkspaceTabControl(response)
  // The result doubles as the consumed signal for the seq-bumped request.
  if (workspaceTabControlRequest.value?.envelope.requestId === response.requestId) {
    workspaceTabControlRequest.value = null
  }
  if (conversationId && Array.isArray(tabs)) {
    hydrateBackgroundHostsFromTabList(conversationId, tabs)
  }
}

async function fetchProjectMeta (projectId: string) {
  if (!window.electronAPI) return { id: projectId }
  return await window.electronAPI.getProject(projectId)
}

async function getRuntimeStatus (projectId: string) {
  if (!window.electronAPI) return { status: 'unknown' } as ProjectStatus
  return await window.electronAPI.getProjectStatus(projectId) as unknown as ProjectStatus
}

function buildProjectFrameUrl (port: number): string {
  return `http://127.0.0.1:${port}`
}

function resolveSavedWebAppId (
  app: Pick<RunningApp, 'id' | 'kind' | 'url'>,
  savedApps = savedWebApps.value
): string | null {
  if (app.kind !== 'browser') return null

  const savedById = savedApps.find(entry => entry.id === app.id)
  if (savedById) return savedById.id

  const normalizedUrl = normalizeWebUrlInput(app.url || '')
  if (!normalizedUrl) return null

  const savedByUrl = savedApps.find(entry => normalizeWebUrlInput(entry.url) === normalizedUrl)
  return savedByUrl?.id || null
}

function syncBrowserAppSavedFlags (nextSavedWebApps: SavedWebApp[]) {
  const nextBrowserApps = new Map(browserApps.value)
  let hasChanges = false

  for (const [appId, app] of browserApps.value) {
    const nextSavedState = resolveSavedWebAppId(app, nextSavedWebApps) !== null
    if (app.savedToLaunchpad !== nextSavedState) {
      nextBrowserApps.set(appId, {
        ...app,
        savedToLaunchpad: nextSavedState
      })
      hasChanges = true
    }
  }

  if (hasChanges) {
    browserApps.value = nextBrowserApps
  }
}

async function loadSavedWebApps () {
  if (!window.electronAPI?.getWebApps) return

  const nextSavedWebApps = toPlainSavedWebApps(await window.electronAPI.getWebApps() as SavedWebApp[])
  logWebAppsSnapshot('loadSavedWebApps <- main', nextSavedWebApps)
  savedWebApps.value = nextSavedWebApps
  syncBrowserAppSavedFlags(nextSavedWebApps)
}

async function persistSavedWebApps (nextSavedWebApps: SavedWebApp[]) {
  if (!window.electronAPI?.saveWebApps) return

  const serializableWebApps = toPlainSavedWebApps(nextSavedWebApps)

  logWebAppsSnapshot('persistSavedWebApps -> main', serializableWebApps)

  try {
    await window.electronAPI.saveWebApps(serializableWebApps)
  } catch (err) {
    console.error('[web-apps] persistSavedWebApps failed', err)
    throw err
  }

  savedWebApps.value = serializableWebApps
  syncBrowserAppSavedFlags(serializableWebApps)
}

function upsertBrowserApp (app: RunningApp) {
  const nextBrowserApps = new Map(browserApps.value)
  nextBrowserApps.set(app.id, app)
  browserApps.value = nextBrowserApps
}

async function loadPinnedDockApps () {
  if (!window.electronAPI?.getPinnedDockApps) return
  pinnedDockApps.value = await window.electronAPI.getPinnedDockApps()
}

async function persistPinnedDockApps (next: PinnedDockApp[]) {
  pinnedDockApps.value = next
  if (!window.electronAPI?.savePinnedDockApps) return
  try {
    await window.electronAPI.savePinnedDockApps(next)
  } catch (err) {
    console.error('[dock] persistPinnedDockApps failed', err)
  }
}

function isDockAppPinned (app: RunningApp): boolean {
  return pinnedDockApps.value.some(pinned => pinned.id === app.id)
}

function isDockAppRunning (app: RunningApp): boolean {
  return Boolean(
    runningApps.value.get(app.id) ||
    browserApps.value.get(app.id) ||
    embeddedApps.value.has(app.id)
  )
}

async function pinAppToDock (app: RunningApp) {
  hideDockCtx()
  if (isDockAppPinned(app)) return

  const projectMeta = app.kind === 'project'
    ? (await fetchProjectMeta(app.id).catch(() => null)) as Record<string, unknown> | null
    : null
  const nextIcon = cleanOptionalString(projectMeta?.icon) || app.icon
  const next: PinnedDockApp = {
    id: app.id,
    kind: app.kind,
    name: cleanOptionalString(projectMeta?.name) || app.name,
    type: app.kind === 'project'
      ? (cleanOptionalString(projectMeta?.type) || app.type)
      : undefined,
    icon: nextIcon && nextIcon !== '🌐' ? nextIcon : undefined,
    url: app.kind === 'browser' ? app.url : undefined,
    addedAt: new Date().toISOString()
  }
  await persistPinnedDockApps([...pinnedDockApps.value, next])
}

async function unpinAppFromDock (app: RunningApp) {
  hideDockCtx()
  if (!isDockAppPinned(app)) return
  await persistPinnedDockApps(pinnedDockApps.value.filter(pinned => pinned.id !== app.id))
}

async function toggleDockPin (app: RunningApp) {
  if (isDockAppPinned(app)) {
    await unpinAppFromDock(app)
  } else {
    await pinAppToDock(app)
  }
}

interface BrowserAppOpenOptions {
  appId?: string
  name?: string
  icon?: string
  savedToLaunchpad?: boolean
}

function openChat () {
  appChatPresentation.value = 'full'
  currentView.value = 'chat'
  showLaunchpad.value = false
  hideDockCtx()
}

// A light app has no project server or Dock entry. Dispose its view and the
// selection passed by the caller as soon as the user leaves this workspace.
watch(currentView, view => {
  if (view !== 'lightapp') lightApp.value = null
})

function openLightApp (event: Event) {
  const detail = (event as CustomEvent).detail
  const id = cleanOptionalString(detail?.id)
  if (!id) return
  lightApp.value = {
    id, context: detail.context,
    returnTo: lightApp.value?.returnTo ?? currentView.value,
    fromLaunchpad: showLaunchpad.value || Boolean(lightApp.value?.fromLaunchpad)
  }
  currentView.value = 'lightapp'
  showLaunchpad.value = false
  hideDockCtx()
}

function returnFromLightApp () {
  const previous = lightApp.value
  const view = previous?.returnTo ?? 'chat'
  currentView.value = view === 'app' && !activeEmbeddedProjectId.value ? 'chat' : view
  showLaunchpad.value = Boolean(previous?.fromLaunchpad)
}

function createLightApp (event: Event) {
  const prompt = cleanOptionalString((event as CustomEvent).detail?.prompt)
  if (!prompt) return
  openChat()
  lightAppAuthoringRequest.value = { prompt }
}

function openSettings () {
  appChatPresentation.value = 'full'
  currentView.value = 'settings'
  showLaunchpad.value = false
  hideDockCtx()
}

/** Settings category to land on when opened from a deep link (e.g. the chat empty state). */
const settingsInitialCategory = ref<string | null>(null)
// A second dock request must refocus its page even after internal navigation.
const settingsVisit = ref(0)
/** Provider template to open straight into "use this template"; consumed once by the provider panel. */
const settingsProviderTemplate = ref<string | null>(null)
const reviewProviderId = ref<string>()
const settingsCreateAgent = ref(false)
const settingsCreateGroup = ref(false)

function openSettingsCategory (category?: string, options?: OpenSettingsOptions) {
  settingsVisit.value++
  settingsInitialCategory.value = category || null
  settingsProviderTemplate.value = options?.useProviderTemplate || null
  reviewProviderId.value = options?.reviewProviderId
  settingsCreateAgent.value = options?.createAgent === true
  settingsCreateGroup.value = options?.createGroup === true
  openSettings()
}

function startAgentChat (agentId: string) {
  openChat()
  agentOpenRequest.value = agentId
}

/** Settings → Plugins "author with AI": jump back to chat with a fresh request object. */
function handleAuthorPlugin (request: PluginAuthoringRequest) {
  openChat()
  pluginAuthoringRequest.value = { id: request.id ?? null, name: request.name ?? null }
}

function handlePluginAuthoringRequestConsumed () {
  pluginAuthoringRequest.value = null
}

function openStudio () {
  appChatPresentation.value = 'full'
  currentView.value = 'studio'
  showLaunchpad.value = false
  hideDockCtx()
}

function openAutomation () {
  appChatPresentation.value = 'full'
  currentView.value = 'automation'
  showLaunchpad.value = false
  hideDockCtx()
}

function openScheduledReport (report: ScheduledTaskRunReport) {
  if (report.taskId.startsWith('task_goal_') || sharedChatPanelState.longTermGoals.value.some(
    goal => goal.scheduleTaskId === report.taskId || goal.reviewScheduleTaskId === report.taskId
  )) {
    openChat()
    sharedChatPanelState.botReportRequest.value = { taskId: report.taskId, reportId: report.id }
    return
  }
  automationReportRequest.value = { report, seq: ++automationReportRequestSeq }
  openAutomation()
}

async function openDesktopTarget (target: DesktopOpenRequest) {
  desktopChatOpenRequest.value = null
  if (target.kind === 'settings') {
    // A repeated click should return to Notifications even after the user has
    // switched sections inside the still-mounted Settings view.
    settingsInitialCategory.value = null
    await nextTick()
    openSettingsCategory('general-execution')
    await nextTick()
    document.getElementById('desktop-notifications')?.scrollIntoView({ block: 'nearest' })
  } else if (target.kind === 'studio') {
    openStudio()
    studioQueueRequest.value++
  } else if (target.kind === 'report') {
    openAutomation()
    const report = await window.electronAPI?.getScheduledTaskReport(target.reportId || target.id).catch(() => null)
    if (report && currentView.value === 'automation') openScheduledReport(report)
  } else if (target.kind === 'bot-create' || target.id) {
    desktopChatOpenRequest.value = target
    botPageViewer.close()
    openChat()
  }
}

function optimizeProjectInChat (project: Record<string, unknown>) {
  chatProjectContext.value = project
  appChatPresentation.value = 'full'
  currentView.value = 'chat'
  showLaunchpad.value = false
}

function openPageChatOverlay () {
  if (currentView.value !== 'app' || !activeEmbeddedProjectId.value || !activeEmbeddedPageSurface.value) return
  if (companionThreadActive.value) {
    void chatPanel.value?.restoreOrdinaryChat()?.then(restored => { if (restored) openPageChatOverlay() })
    return
  }
  // Explicit user intent: AI requests should target this launchpad page.
  if (chatCurrentConversationId.value) automationTabByOwner.value.delete(chatCurrentConversationId.value)
  launchpadPageChatActive.value = true
  appChatPresentation.value = 'overlay'
  hideDockCtx()
  void nextTick(() => pageChatCollapseRef.value?.$el?.focus())
}

function collapsePageChatToBubble () {
  if (currentView.value !== 'app' || !activeEmbeddedProjectId.value || !activeEmbeddedPageSurface.value) return
  appChatPresentation.value = 'bubble'
  void nextTick(() => pageChatBubbleRef.value?.focus())
}

function handleChatSurfaceStatusChange (status: ChatSurfaceStatusSummary) {
  chatSurfaceStatus.value = status
}

// design v1.7 titlebar: `WorldBase · {视图} · {会话标题}`. The context title
// only applies to the chat surface; strip any leading emoji from the label
// ('💬 新对话' → '新对话') so the line stays plain text.
function stripLeadingSymbols (value: string): string {
  return value.replace(/^[^\p{L}\p{N}]+/u, '').trim()
}

const titleViewLabel = computed(() => {
  switch (currentView.value) {
    case 'companion': return uiLocale.value === 'zh-CN' ? '我的管家' : 'My companion'
    case 'chat': return companionThreadActive.value ? (uiLocale.value === 'zh-CN' ? '我的管家' : 'My companion') : t('appShell.chat')
    case 'studio': return t('appShell.studio')
    case 'automation': return t('appShell.automationTitle')
    case 'settings': return t('appShell.settings')
    case 'app': return t('appShell.titleViewApp')
    case 'lightapp': return t('lightAppUi.title')
    case 'source': return t('appShell.titleViewSource')
    default: return ''
  }
})

const titleContextTitle = computed(() => {
  if (currentView.value !== 'chat') return ''
  return stripLeadingSymbols(chatSurfaceStatus.value.contextLabel || '')
})

function openLaunchpad (event: Event) {
  startCreatingApp.value = (event as CustomEvent).detail?.create === true
  showLaunchpad.value = true
  hideDockCtx()
}

function toggleLaunchpad () {
  showLaunchpad.value = !showLaunchpad.value
  hideDockCtx()
}

/**
 * Open a project embedded in the main area.
 * Starts the project if not running, then shows its iframe directly.
 * Keeps other already-open embedded apps alive for instant switching.
 */
async function openEmbeddedProject (projectId: string) {
  if (!window.electronAPI) return

  embeddedPageSurfaceConversationId = chatCurrentConversationId.value
  showLaunchpad.value = false
  appChatPresentation.value = 'bubble'
  currentView.value = 'app'
  activeEmbeddedProjectId.value = projectId

  const existingApp = embeddedApps.value.get(projectId)
  if (existingApp?.url && !existingApp.loading) {
    const status = await getRuntimeStatus(projectId)
    if (status.status === 'running' && status.port && existingApp.projectPort === status.port) {
      return
    }
  }

  if (existingApp) {
    embeddedApps.value = new Map(embeddedApps.value).set(projectId, {
      ...existingApp,
      url: '',
      loading: true,
      projectPort: undefined
    })
  } else {
    embeddedApps.value.set(projectId, {
      url: '',
      loading: true,
      kind: 'project',
      projectPort: undefined
    })
  }

  try {
    let status = await getRuntimeStatus(projectId)

    if (status.status !== 'running') {
      const result = await window.electronAPI.startProject(projectId)
      const runtimeResult = result as { status?: string; port?: number }
      if (runtimeResult.status === 'running' || runtimeResult.status === 'already_running') {
        status = { status: 'running', port: runtimeResult.port }
      }
    }

    // If still not ready, poll for up to START_TIMEOUT_SECONDS
    if (!status.port) {
      for (let i = 0; i < START_TIMEOUT_SECONDS; i++) {
        await new Promise(r => setTimeout(r, 1000))
        status = await getRuntimeStatus(projectId)
        if (status.status === 'running' && status.port) break
      }
    }

    const appState = embeddedApps.value.get(projectId)
    if (appState && status.status === 'running' && status.port) {
      appState.url = buildProjectFrameUrl(status.port)
      appState.projectPort = status.port
    }

    await refreshRunningApps()
  } catch {
    // Start failed — remove the broken entry so we don't fall back to a
    // stale app.  Return to chat instead of leaving a dead placeholder.
    embeddedApps.value.delete(projectId)
    if (activeEmbeddedProjectId.value === projectId) {
      const remaining = [...embeddedApps.value.keys()]
      if (remaining.length > 0) {
        activeEmbeddedProjectId.value = remaining[remaining.length - 1]
      } else {
        activeEmbeddedProjectId.value = null
        appChatPresentation.value = 'full'
        if (currentView.value === 'app') currentView.value = 'chat'
      }
    }
  } finally {
    const appState = embeddedApps.value.get(projectId)
    if (appState) appState.loading = false
  }
}

function openWebLinkInApp (rawUrl: string, options: BrowserAppOpenOptions = {}) {
  const normalizedUrl = normalizeWebUrlInput(rawUrl)
  if (!normalizedUrl) return

  embeddedPageSurfaceConversationId = chatCurrentConversationId.value
  const appId = options.appId || createWebAppId(normalizedUrl)
  const existingBrowserApp = browserApps.value.get(appId)
  const reuseExistingMetadata = normalizeWebUrlInput(existingBrowserApp?.url || '') === normalizedUrl
  const appName = options.name || (reuseExistingMetadata ? existingBrowserApp?.name : undefined) || getWebAppNameFromUrl(normalizedUrl)
  const appIcon = options.icon || (reuseExistingMetadata ? existingBrowserApp?.icon : undefined) || '🌐'
  const savedToLaunchpad = options.savedToLaunchpad
    ?? (resolveSavedWebAppId({ id: appId, kind: 'browser', url: normalizedUrl }) !== null)

  upsertBrowserApp({
    id: appId,
    name: appName,
    kind: 'browser',
    type: 'browser',
    icon: appIcon,
    url: normalizedUrl,
    isWindow: false,
    closable: true,
    savedToLaunchpad
  })

  embeddedApps.value.set(appId, {
    url: normalizedUrl,
    loading: false,
    kind: 'browser'
  })
  activeEmbeddedProjectId.value = appId
  appChatPresentation.value = 'bubble'
  currentView.value = 'app'
  showLaunchpad.value = false
  hideDockCtx()
}

function handleBrowserAppStateChange (payload: { appId: string; url: string; title: string; icon?: string }) {
  // Also fires for embedded project pages; refresh their live surface URL.
  embeddedAutomationRevision.value += 1
  const existingApp = browserApps.value.get(payload.appId)
  if (!existingApp) return

  const normalizedUrl = normalizeWebUrlInput(payload.url) || existingApp.url || payload.url
  const nextName = payload.title?.trim() || existingApp.name || (normalizedUrl ? getWebAppNameFromUrl(normalizedUrl) : existingApp.id)
  const nextIcon = payload.icon || existingApp.icon || '🌐'
  const savedToLaunchpad = resolveSavedWebAppId({
    ...existingApp,
    url: normalizedUrl
  }) !== null

  upsertBrowserApp({
    ...existingApp,
    name: nextName,
    url: normalizedUrl,
    icon: nextIcon,
    savedToLaunchpad
  })

  const embeddedApp = embeddedApps.value.get(payload.appId)
  if (embeddedApp && embeddedApp.url !== normalizedUrl) {
    embeddedApps.value = new Map(embeddedApps.value).set(payload.appId, {
      ...embeddedApp,
      url: normalizedUrl
    })
  }
}

function showBrowserAppCtx (payload: { appId: string; x: number; y: number }) {
  const browserApp = browserApps.value.get(payload.appId)
  console.info('[web-apps] showBrowserAppCtx', {
    appId: payload.appId,
    x: payload.x,
    y: payload.y,
    found: Boolean(browserApp),
    knownAppIds: [...browserApps.value.keys()]
  })
  if (!browserApp) return

  dockCtx.value = {
    visible: true,
    x: payload.x,
    y: payload.y,
    app: browserApp
  }
}

/** Parks page content captured from an embedded browser app and tags it into the composer. */
function handleBrowserAppContextAdd (payload: BrowserContextAddPayload) {
  const tag = addWebQuote({
    url: payload.url,
    title: payload.title,
    kind: payload.kind,
    text: payload.text,
    selector: payload.selector,
    tag: payload.tag
  })
  const inputText = sharedChatPanelState.inputText
  const spacer = inputText.value.length > 0 && !/\s$/.test(inputText.value) ? ' ' : ''
  inputText.value = `${inputText.value}${spacer}${tag} `
}

/** Reveals the page-operation chat and focuses the composer for AI page requests. */
function handleBrowserAppAiOperate () {
  openPageChatOverlay()
  requestAnimationFrame(() => {
    window.dispatchEvent(new CustomEvent('world:focus-composer'))
  })
}

async function openProjectSource (project: Record<string, unknown>) {
  if (project.kind === 'web') return
  const projectId = project.id as string | undefined
  if (!projectId) return
  showLaunchpad.value = false
  appChatPresentation.value = 'full'
  sourceProject.value = project
  currentView.value = 'source'
}

async function openProjectFromLaunchpad (project: Record<string, unknown>) {
  if (project.kind === 'web' && typeof project.url === 'string') {
    openWebLinkInApp(project.url, {
      appId: typeof project.id === 'string' ? project.id : undefined,
      name: typeof project.name === 'string' ? project.name : undefined,
      icon: typeof project.icon === 'string' ? project.icon : undefined,
      savedToLaunchpad: true
    })
    return
  }

  const projectId = project.id as string | undefined
  if (!projectId || !window.electronAPI) return

  const openWindows = await window.electronAPI.getOpenWindows()
  if (openWindows.includes(projectId)) {
    showLaunchpad.value = false
    await window.electronAPI.focusProjectWindow(projectId)
    return
  }

  await openProjectWithPreference(projectId)
}

async function openProjectWithPreference (projectId: string) {
  if (!embeddedApps.value.has(projectId) && await window.electronAPI?.getLaunchMode?.(projectId).catch(() => 'embed') === 'window') {
    return openProjectInShell(projectId, 'window')
  }
  return openEmbeddedProject(projectId)
}

async function openProjectInShell (projectId: string, mode: 'embed' | 'window' = 'embed') {
  if (!window.electronAPI) return

  showLaunchpad.value = false
  hideDockCtx()

  if (mode === 'window') {
    const openWindows = await window.electronAPI.getOpenWindows()
    if (openWindows.includes(projectId)) {
      await window.electronAPI.focusProjectWindow(projectId)
      return
    }

    const status = await getRuntimeStatus(projectId)
    if (status.status !== 'running') {
      await window.electronAPI.startProject(projectId)
    }

    await window.electronAPI.openProjectWindow(projectId)
    clearEmbeddedApp(projectId)
    await refreshRunningApps()
    return
  }

  // This app page is now the AI's target: make an immediate read_current_page
  // wait for the embedded surface to mount instead of hitting a workspace tab.
  lastWorkspaceTabRequestAt = Date.now()
  launchpadPageChatActive.value = true
  await openEmbeddedProject(projectId)
}

async function switchToApp (app: RunningApp) {
  if (app.kind === 'browser') {
    // Already open — just focus it. Otherwise launch the pinned shortcut.
    if (embeddedApps.value.has(app.id)) {
      embeddedPageSurfaceConversationId = chatCurrentConversationId.value
      showLaunchpad.value = false
      appChatPresentation.value = 'bubble'
      currentView.value = 'app'
      activeEmbeddedProjectId.value = app.id
      return
    }

    if (app.url) {
      openWebLinkInApp(app.url, {
        appId: app.id,
        name: app.name,
        icon: app.icon,
        savedToLaunchpad: resolveSavedWebAppId({ id: app.id, kind: 'browser', url: app.url }) !== null
      })
    }
    return
  }

  if (app.isWindow) {
    showLaunchpad.value = false
    await window.electronAPI?.focusProjectWindow(app.id)
    return
  }

  await openProjectWithPreference(app.id)
}

function showDockCtx (e: MouseEvent, app: RunningApp) {
  e.preventDefault()
  e.stopPropagation()
  dockCtx.value = { visible: true, x: e.clientX, y: e.clientY, app }
}

function hideDockCtx () {
  dockCtx.value.visible = false
}

async function dockOpenWindow (app: RunningApp) {
  hideDockCtx()
  if (!window.electronAPI || app.kind !== 'project') return

  const status = await getRuntimeStatus(app.id)
  if (status.status !== 'running') {
    await window.electronAPI.startProject(app.id)
  }
  await window.electronAPI.openProjectWindow(app.id)

  // Remove from embedded panel; if no apps remain, switch to chat
  clearEmbeddedApp(app.id)

  await refreshRunningApps()
}

async function dockOpenSource (app: RunningApp) {
  hideDockCtx()
  if (app.kind !== 'project') return
  const project = await fetchProjectMeta(app.id)
  await openProjectSource(project)
}

async function dockOptimizeInChat (app: RunningApp) {
  hideDockCtx()
  if (app.kind !== 'project') return
  const project = await fetchProjectMeta(app.id)
  optimizeProjectInChat(project)
}

async function dockStopApp (app: RunningApp) {
  hideDockCtx()
  if (app.kind !== 'project') return
  await window.electronAPI?.stopProject(app.id)

  clearEmbeddedApp(app.id)

  await refreshRunningApps()
}

async function closeDockApp (appId: string) {
  // Project apps back a dev server (a detached child process). Just clearing
  // the UI here would leave that server running forever — it accumulates as an
  // orphan across restarts and eventually starves new 3D apps of resources.
  // Stop the backing process first; browser (webview) apps have no server.
  const app = runningApps.value.get(appId) ?? embeddedApps.value.get(appId)
  if (app?.kind === 'project') {
    await window.electronAPI?.stopProject(appId)
  }
  clearEmbeddedApp(appId)
  await refreshRunningApps()
}

async function saveBrowserAppToLaunchpad (app: RunningApp) {
  if (app.kind !== 'browser' || !app.url) return

  const normalizedUrl = normalizeWebUrlInput(app.url)
  if (!normalizedUrl) return

  const now = new Date().toISOString()
  const existingShortcut = savedWebApps.value.find(entry => (
    entry.id === app.id || normalizeWebUrlInput(entry.url) === normalizedUrl
  ))

  const nextShortcut: SavedWebApp = {
    id: existingShortcut?.id || createWebAppId(normalizedUrl),
    kind: 'web',
    type: 'browser',
    name: app.name || getWebAppNameFromUrl(normalizedUrl),
    url: normalizedUrl,
    icon: app.icon && app.icon !== '🌐' ? app.icon : undefined,
    createdAt: existingShortcut?.createdAt || now,
    updatedAt: now
  }

  const nextSavedWebApps = toPlainSavedWebApps([
    ...savedWebApps.value.filter(entry => {
      const entryUrl = normalizeWebUrlInput(entry.url)
      return entry.id !== nextShortcut.id && entryUrl !== normalizedUrl
    }),
    nextShortcut
  ])

  console.info('[web-apps] saveBrowserAppToLaunchpad', {
    runningAppId: app.id,
    runningAppName: app.name,
    normalizedUrl,
    nextShortcut,
    previousCount: savedWebApps.value.length,
    nextCount: nextSavedWebApps.length
  })

  await persistSavedWebApps(nextSavedWebApps)
  upsertBrowserApp({
    ...app,
    savedToLaunchpad: resolveSavedWebAppId(app, nextSavedWebApps) !== null,
    icon: nextShortcut.icon || app.icon
  })
}

async function removeBrowserAppFromLaunchpad (app: RunningApp) {
  if (app.kind !== 'browser') return

  const shortcutId = resolveSavedWebAppId(app)
  if (!shortcutId) return

  const nextSavedWebApps = toPlainSavedWebApps(savedWebApps.value.filter(entry => entry.id !== shortcutId))
  await persistSavedWebApps(nextSavedWebApps)

  upsertBrowserApp({
    ...app,
    savedToLaunchpad: resolveSavedWebAppId(app, nextSavedWebApps) !== null
  })
}

async function dockSaveBrowserApp (app: RunningApp) {
  hideDockCtx()
  console.info('[web-apps] dockSaveBrowserApp click', {
    appId: app.id,
    name: app.name,
    url: app.url,
    savedToLaunchpad: app.savedToLaunchpad
  })
  try {
    await saveBrowserAppToLaunchpad(app)
  } catch (err) {
    console.error('[web-apps] dockSaveBrowserApp failed', err)
  }
}

async function dockRemoveBrowserApp (app: RunningApp) {
  hideDockCtx()
  await removeBrowserAppFromLaunchpad(app)
}

/* ---- LAN Access modal ---- */
const lanModal = ref<{
  visible: boolean
  appName: string
  lanUrl: string | null
  proxyUrl: string
  qrDataUrl: string
  copied: boolean
}>({ visible: false, appName: '', lanUrl: null, proxyUrl: '', qrDataUrl: '', copied: false })

async function dockShowLanAccess (app: RunningApp) {
  hideDockCtx()
  if (!window.electronAPI || app.kind !== 'project') return

  const info = await window.electronAPI.getProjectLanUrl(app.id)
  const url = info.lanUrl || info.proxyUrl

  let qrDataUrl = ''
  try {
    qrDataUrl = await QRCode.toDataURL(url, { width: QR_CODE_WIDTH, margin: QR_CODE_MARGIN })
  } catch {
    // QR generation failed; modal will still show the link
  }

  lanModal.value = {
    visible: true,
    appName: app.name,
    lanUrl: info.lanUrl,
    proxyUrl: info.proxyUrl,
    qrDataUrl,
    copied: false
  }
}

async function copyLanUrl () {
  const url = lanModal.value.lanUrl || lanModal.value.proxyUrl
  if (!url) return
  try {
    await navigator.clipboard.writeText(url)
    lanModal.value.copied = true
    setTimeout(() => { lanModal.value.copied = false }, COPY_FEEDBACK_MS)
  } catch {
    // Clipboard write may fail without user gesture; ignore
  }
}

function closeLanModal () {
  lanModal.value.visible = false
}

function syncEmbeddedProjectStates (projects: ProjectListItem[]) {
  const projectStatusMap = new Map(projects.map(project => [project.id, project.runtime ?? { status: 'unknown' }]))
  const nextEmbeddedApps = new Map(embeddedApps.value)
  let hasChanges = false

  for (const [appId, appState] of embeddedApps.value) {
    if (appState.kind !== 'project') continue

    const runtime = projectStatusMap.get(appId)
    if (runtime?.status === 'starting' && appState.loading) {
      continue
    }

    if (!runtime || runtime.status !== 'running' || !runtime.port) {
      // Project is no longer running — remove the embedded entry so the dock
      // doesn't silently fall back to a stale app after a startup failure.
      nextEmbeddedApps.delete(appId)
      hasChanges = true

      if (activeEmbeddedProjectId.value === appId) {
        const remaining = [...nextEmbeddedApps.keys()]
        if (remaining.length > 0) {
          activeEmbeddedProjectId.value = remaining[remaining.length - 1]
        } else {
          activeEmbeddedProjectId.value = null
          if (currentView.value === 'app') currentView.value = 'chat'
        }
      }
      continue
    }

    const nextUrl = buildProjectFrameUrl(runtime.port)
    if (appState.url !== nextUrl || appState.projectPort !== runtime.port) {
      nextEmbeddedApps.set(appId, {
        ...appState,
        url: nextUrl,
        loading: false,
        projectPort: runtime.port
      })
      hasChanges = true
    }
  }

  if (hasChanges) {
    embeddedApps.value = nextEmbeddedApps
  }
}

async function refreshRunningApps () {
  if (!window.electronAPI) return

  const refreshToken = ++runningAppsRefreshToken

  try {
    const [projects, openWindows] = await Promise.all([
      window.electronAPI.listProjects() as unknown as Promise<ProjectListItem[]>,
      window.electronAPI.getOpenWindows()
    ])

    if (refreshToken !== runningAppsRefreshToken) return

    projectCatalog.value = new Map(projects.map(project => [project.id, project]))

    const openSet = new Set(openWindows)
    const oldRunningApps = runningApps.value
    const nextRunningApps = new Map<string, RunningApp>()

    for (const proj of projects) {
      const id = proj.id as string
      const status = proj.runtime ?? { status: 'unknown' }
      if (status.status === 'running') {
        const existing = oldRunningApps.get(id)
        nextRunningApps.set(id, {
          id,
          name: (proj.name as string) || id,
          kind: 'project',
          type: (proj.type as string) || 'unknown',
          icon: proj.icon as string | undefined,
          port: status.port,
          isWindow: openSet.has(id) || (existing?.isWindow ?? false),
          closable: true
        })
      }
    }

    // Only replace the Map when something actually changed. Every poll used to
    // assign a fresh Map, which re-rendered the dock every 5s even when idle.
    if (!runningAppsEqual(oldRunningApps, nextRunningApps)) {
      runningApps.value = nextRunningApps
    }
    syncEmbeddedProjectStates(projects)
  } catch {
    // ignore transient runtime errors
  }
}

function runningAppsEqual (a: Map<string, RunningApp>, b: Map<string, RunningApp>): boolean {
  if (a.size !== b.size) return false
  for (const [id, next] of b) {
    const prev = a.get(id)
    if (!prev) return false
    if (
      prev.name !== next.name ||
      prev.type !== next.type ||
      prev.icon !== next.icon ||
      prev.port !== next.port ||
      prev.isWindow !== next.isWindow ||
      prev.closable !== next.closable
    ) {
      return false
    }
  }
  return true
}

const isWindowMaximized = ref(false)

async function refreshWindowMaximized () {
  isWindowMaximized.value = await window.electronAPI?.isMaximized?.().catch(() => false) ?? false
}

function minimizeWindow () { window.electronAPI?.minimizeWindow() }
async function maximizeWindow () {
  await window.electronAPI?.maximizeWindow()
  await refreshWindowMaximized()
}
function closeWindow () { window.electronAPI?.closeWindow() }
function onDocClickGlobal () { hideDockCtx() }
function onVisibilityChangeGlobal () {
  if (!document.hidden) void refreshRunningApps()
}

onMounted(async () => {
  if (!isStandaloneProjectWindow) {
    window.addEventListener('worldbase:open-launchpad', openLaunchpad)
    window.addEventListener('worldbase:open-lightapp', openLightApp)
    window.addEventListener('worldbase:create-lightapp', createLightApp)
    window.addEventListener('resize', refreshWindowMaximized)
    void refreshWindowMaximized()
    onlineGroupOpenRequestedCleanup = window.electronAPI?.onOnlineGroupOpenRequested?.((groupId) => {
      openChat()
      onlineGroupOpenRequest.value = { groupId }
    }) ?? null
    schedulerReportRequestedCleanup = window.electronAPI?.onScheduledTaskReportRequested?.(openScheduledReport) ?? null
    const desktop = window.electronAPI?.desktopNotifications
    if (desktop) {
      let receivedSnapshot = false
      const syncDock = (snapshot: DesktopSnapshot) => {
        receivedSnapshot = true
        syncDesktopResults(snapshot.rows)
        companionActivities.value = snapshot.rows
        companionBadges.value = snapshot.preferences.badge
        dockActivity.value = snapshot.preferences.badge ? snapshot.rows : []
      }
      desktopOpenCleanup = desktop.onOpen(target => void openDesktopTarget(target))
      desktopChangeCleanup = desktop.onChange(syncDock)
      void desktop.getState().then(snapshot => {
        if (!receivedSnapshot) syncDock(snapshot)
      }).catch(() => { /* The next desktop activity event will retry. */ })
    }
  }
  void computerUsePermissions.initialize()

  stopAppPreferencesWatcher = window.electronAPI?.onAppPreferencesChanged?.(section => {
    if (section === 'launcher') {
      if (isStandaloneProjectWindow) return
      void Promise.all([loadSavedWebApps(), loadPinnedDockApps()]).catch(err => console.warn('Unable to refresh Dock', err))
      // Mirror an intentionally empty layout too, so reopening Launchpad
      // cannot restore a folder the user just dissolved.
      void window.electronAPI?.getLaunchpadLayout?.().then(layout => {
        localStorage.setItem('launchpad-layout', JSON.stringify(layout))
        localStorage.setItem('launchpad-folders', JSON.stringify(layout.folders))
      }).catch(() => { /* Local storage is optional. */ })
      return
    }
    void window.electronAPI?.getThemePreference?.().then(applyThemePreference).catch(() => {})
    void loadLocalePreference().then(setLocale)
    void loadChatFontPreferences().then(applyChatFontPreferences)
    void loadAIExecutionPreferences()
  })
  stopPaletteWatcher = watchThemePalette()
  const savedThemePreference = await window.electronAPI?.getThemePreference?.().catch(() => 'system' as const)
  applyThemePreference(savedThemePreference || 'system')
  stopThemeWatcher = watchSystemThemeChange(() => {
    if (getAppliedThemePreference() === 'system') {
      applyThemePreference('system')
    }
  })

  try {
    const chatFontPreferences = await loadChatFontPreferences()
    applyChatFontPreferences(chatFontPreferences)
  } catch {
    // Keep the CSS defaults on failure.
  }

  if (isStandaloneProjectWindow) return

  await loadSavedWebApps()
  await loadPinnedDockApps()
  await refreshRunningApps()
  runningAppsInterval = setInterval(() => {
    // Skip disk + IPC work while the window is hidden; catch up on return.
    if (document.hidden) return
    void refreshRunningApps()
  }, RUNNING_APPS_REFRESH_INTERVAL_MS)
  document.addEventListener('visibilitychange', onVisibilityChangeGlobal)
  document.addEventListener('click', onDocClickGlobal)

  if (window.electronAPI?.onProjectChanged) {
    projectChangedCleanup = window.electronAPI.onProjectChanged((event) => {
      if (event.action === 'deleted') {
        if (embeddedApps.value.get(event.projectId)?.kind === 'project') clearEmbeddedApp(event.projectId)
        const pins = pinnedDockApps.value.filter(pin => pin.kind !== 'project' || pin.id !== event.projectId)
        if (pins.length !== pinnedDockApps.value.length) void persistPinnedDockApps(pins)
      }
      void refreshRunningApps()
    })
  }

  if (window.electronAPI?.onProjectWindowClosed) {
    windowClosedCleanup = window.electronAPI.onProjectWindowClosed((event) => {
      const app = runningApps.value.get(event.projectId)
      if (app) {
        // Create a new Map to trigger reliable reactive update
        const next = new Map(runningApps.value)
        const entry = next.get(event.projectId)
        if (entry) entry.isWindow = false
        runningApps.value = next
      }
    })
  }

  if (window.electronAPI?.onProjectOpenInShell) {
    projectOpenInShellCleanup = window.electronAPI.onProjectOpenInShell((event) => {
      const openEvent = event as { projectId: string; mode?: 'embed' | 'window'; conversationId?: string }
      const conversationId = typeof openEvent.conversationId === 'string' ? openEvent.conversationId.trim() : ''
      if (conversationId) automationTabByOwner.value.delete(conversationId)
      if (isScopedWorkspaceId(conversationId)) {
        openScopedWorkspaceTab(conversationId, 'project', { projectId: openEvent.projectId })
        return
      }
      if (conversationId && conversationId !== chatCurrentConversationId.value) {
        lastWorkspaceTabRequestAt = Date.now()
        handleBackgroundWorkspaceOpenRequest(conversationId, 'project', { projectId: openEvent.projectId })
        return
      }
      void openProjectInShell(openEvent.projectId, openEvent.mode === 'window' ? 'window' : 'embed')
    })
  }

  browserDialogCleanup = window.electronAPI?.onBrowserDialogBlocked?.(({ webContentsId, type, origin }) => {
    // Informational alerts have no decision to make. Confirm and prompt
    // were declined by the guest. Never proceed as if the user accepted.
    if (type === 'alert') return
    const host = [...backgroundHosts.value.values()].find(entry => entry.handle?.getWebContentsId?.() === webContentsId)
    if (!host?.tabId || resolveUrlOrigin(host.handle?.getURL?.()) !== origin ||
        !managedPage(host.conversationId, host.tabId)) return
    botPageViewer.blockedDialogs.value.set(host.tabId, type)
    for (const op of pageOperations.values()) {
      if (op.action && op.owner === host.conversationId && op.key === host.tabId) {
        op.controller.abort(new Error(blockedDialogError))
      }
    }
  }) ?? null
  if (window.electronAPI?.onBrowserOpenUrlInDock) {
    browserOpenInDockCleanup = window.electronAPI.onBrowserOpenUrlInDock(({ url, webContentsId }) => {
      const source = webContentsId && [...backgroundHosts.value.values()].find(host => host.handle?.getWebContentsId?.() === webContentsId)
      const owner = source ? source.conversationId : webContentsId && scopedWorkspaces.popupOwner(webContentsId)
      if (owner) {
        if (!normalizeBackgroundBrowserUrl(url)) return
        const page = openAgentBrowser(owner, url, source ? source.tabId : undefined)
        if (botPageViewer.workspaceId.value === owner && botPageViewer.isManual(owner)) botPageViewer.select(page.id)
        return
      }
      // Popups from a workspace browser tab stay in the workspace panel as a
      // new browser tab; only docked launchpad apps bounce to the app view.
      if (webContentsId && findWorkspaceTabIdByWebContentsId(webContentsId)) {
        launchpadPageChatActive.value = false
        if (currentView.value !== 'chat') openChat()
        workspaceTabRequestSeq += 1
        workspaceTabRequest.value = { kind: 'browser', payload: { url }, seq: workspaceTabRequestSeq }
        return
      }
      // A popup may arrive after its originating tab was closed. Never
      // promote an orphaned background popup to a foreground dock page.
      if (webContentsId && ![...browserAutomationHandles.values()].some(handle =>
        handle.getWebContentsId?.() === webContentsId)) return
      openWebLinkInApp(url)
    })
  }

  if (window.electronAPI?.onWorkspaceOpenTab) {
    workspaceOpenTabCleanup = window.electronAPI.onWorkspaceOpenTab(({ kind, payload, conversationId }) => {
      // Older hosts use the one-way event. Keep those opens hidden too.
      if (kind === 'browser' && conversationId && typeof payload?.url === 'string') {
        if (normalizeBackgroundBrowserUrl(payload.url) && !botPageViewer.isManual(conversationId)) {
          openAgentBrowser(conversationId, payload.url)
        }
        return
      }
      if (conversationId && kind === 'project') automationTabByOwner.value.delete(conversationId)
      if (isScopedWorkspaceId(conversationId)) {
        openScopedWorkspaceTab(conversationId, kind, payload)
        return
      }
      if (conversationId && conversationId !== chatCurrentConversationId.value) {
        handleBackgroundWorkspaceOpenRequest(conversationId, kind, payload)
      }
      // Only a request for the displayed conversation may yank the user into
      // the chat view; background conversations get their tab stashed into
      // their own workspace instead (handled by the chat shell).
      if (!conversationId || conversationId === chatCurrentConversationId.value) {
        if (currentView.value !== 'chat') openChat()
        // A workspace tab request is an explicit new automation target; the
        // launchpad page loses the "AI operate" pin.
        launchpadPageChatActive.value = false
      }
      workspaceTabRequestSeq += 1
      lastWorkspaceTabRequestAt = Date.now()
      workspaceTabRequest.value = { kind, payload, conversationId, seq: workspaceTabRequestSeq }
    })
  }

  if (window.electronAPI?.onWorkspaceTabControl) {
    workspaceTabControlCleanup = window.electronAPI.onWorkspaceTabControl(async (envelope) => {
      const { requestId, request } = envelope
      const conversationId = request.conversationId || ''
      const background = conversationId && scopedWorkspaces.get(conversationId)
      const hiddenTarget = background && request.action !== 'list' && (request.tabId
        ? scopedWorkspaces.pageTab(conversationId, request.tabId)
        : request.kind === 'browser' && scopedWorkspaces.tabs(conversationId).some(tab => tab.kind === 'browser' &&
            (!request.url || browserTabUrlKey(tab.state?.url) === browserTabUrlKey(request.url))))
      if (isScopedWorkspaceId(conversationId) || request.openBrowserUrl || hiddenTarget ||
          (background && request.action === 'list' && (!shouldMountChatShell.value ||
            (conversationId !== chatCurrentConversationId.value && !sharedChatPanelState.backgroundStreamMessages.has(conversationId))))) {
        try {
          if (request.action !== 'list' && botPageViewer.isManual(conversationId)) {
            throw new Error('page_under_user_control: The user has control of the browser. Wait for them to return it.')
          }
          const result = request.openBrowserUrl
            ? await acknowledgeBrowserOpen(conversationId, request.openBrowserUrl)
            : controlScopedWorkspaceTabs(conversationId, request)
          window.electronAPI?.resolveWorkspaceTabControl({ requestId, ok: true, result })
        } catch (error) {
          window.electronAPI?.resolveWorkspaceTabControl({ requestId, ok: false, error: error instanceof Error ? error.message : String(error) })
        }
        return
      }
      if (conversationId) tabControlOwners.set(requestId, conversationId)
      // Switching/closing is user-visible like opening; a plain list must not
      // yank the user out of the current view. Background-conversation
      // requests neither switch views nor steal focus.
      if (envelope.request.action !== 'list') lastWorkspaceTabRequestAt = Date.now()
      if (envelope.request.action !== 'list' && (!conversationId || conversationId === chatCurrentConversationId.value)) {
        if (currentView.value !== 'chat') openChat()
        launchpadPageChatActive.value = false
      }
      workspaceTabControlSeq += 1
      workspaceTabControlRequest.value = { envelope, seq: workspaceTabControlSeq }
    })
  }

  if (window.electronAPI?.onWorkspaceDocumentDraft) {
    workspaceDocumentDraftCleanup = window.electronAPI.onWorkspaceDocumentDraft((payload) => {
      if (isScopedWorkspaceId(payload.conversationId)) {
        if ((isBotWorkspaceId(payload.conversationId) || scopedWorkspaces.get(payload.conversationId)) && stageWorkspaceDocumentDraft(payload)) {
          openScopedWorkspaceTab(payload.conversationId, 'document', { filePath: payload.filePath })
        }
        return
      }
      if ((!payload.conversationId || payload.conversationId === chatCurrentConversationId.value) && currentView.value !== 'chat') openChat()
      workspaceDraftRequestSeq += 1
      workspaceDraftRequest.value = { payload, seq: workspaceDraftRequestSeq }
    })
  }

  pageAutomationCancelCleanup = window.electronAPI?.onPageAutomationCancel?.(({ requestId }) => {
    pageOperations.get(requestId)?.controller.abort(new Error('Page automation cancelled. Check the page before continuing.'))
  }) ?? null
  if (window.electronAPI?.onPageAutomationRequest) {
    pageAutomationRequestCleanup = window.electronAPI.onPageAutomationRequest((payload) => {
      void handlePageAutomationRequest(payload)
    })
  }
})

onUnmounted(() => {
  backgroundPageCache.dispose()
  window.removeEventListener('worldbase:open-launchpad', openLaunchpad)
  window.removeEventListener('worldbase:open-lightapp', openLightApp)
  window.removeEventListener('worldbase:create-lightapp', createLightApp)
  window.removeEventListener('resize', refreshWindowMaximized)
  stopThemeWatcher?.()
  stopPaletteWatcher?.()
  stopAppPreferencesWatcher?.()
  if (runningAppsInterval) {
    clearInterval(runningAppsInterval)
    runningAppsInterval = null
  }

  if (isStandaloneProjectWindow) return

  document.removeEventListener('click', onDocClickGlobal)
  document.removeEventListener('visibilitychange', onVisibilityChangeGlobal)
  projectChangedCleanup?.()
  windowClosedCleanup?.()
  projectOpenInShellCleanup?.()
  browserOpenInDockCleanup?.()
    workspaceOpenTabCleanup?.()
    workspaceTabControlCleanup?.()
    workspaceDocumentDraftCleanup?.()
  schedulerReportRequestedCleanup?.()
  onlineGroupOpenRequestedCleanup?.()
  desktopOpenCleanup?.()
  desktopChangeCleanup?.()
  pageAutomationRequestCleanup?.()
  pageAutomationCancelCleanup?.()
  browserDialogCleanup?.()
  cancelPageOperations()
})
</script>

<template>
  <div :class="['app-root', { 'app-root-standalone': isStandaloneProjectWindow }]">
    <ProjectWindowShell v-if="standaloneProjectId" :project-id="standaloneProjectId" />

    <template v-else>
      <div class="app-layout">
        <DockBar
          :current-view="dockView"
          :companion-state="companionSignal"
          @open-companion="openCompanion"
          :activity="dockActivity"
          :show-launchpad="showLaunchpad"
          :running-apps="dockApps"
          :pinned-apps="pinnedDockItems"
          :embedded-project-id="currentView === 'lightapp' ? null : activeEmbeddedProjectId"
          @open-chat="openOrdinaryChat"
          @open-studio="openStudio"
          @open-automation="openAutomation"
          @toggle-launchpad="toggleLaunchpad"
          @open-settings="openSettingsCategory($event)"
          @switch-to-app="switchToApp"
          @close-app="closeDockApp"
          @context-menu="showDockCtx"
        />

        <main class="main-content">
          <div v-if="currentView === 'companion' && !showLaunchpad"
            class="flex h-full items-center justify-center gap-3 text-ui-muted" role="status">
            {{ threadError || t('chatUi.loadingConversation') }}
            <UiButton v-if="threadError" variant="secondary" size="sm" @click="openCompanion">{{ t('common.retry') }}</UiButton>
          </div>
          <LightAppWorkspace
            v-if="currentView === 'lightapp' && lightApp && !showLaunchpad"
            :key="lightApp.id" :app-id="lightApp.id" :context="lightApp.context"
            :from-launchpad="lightApp.fromLaunchpad" @back="returnFromLightApp"
          />
          <!-- Embedded apps: each app keeps its iframe alive, only the active one is visible -->
          <div v-show="currentView === 'app' && !showLaunchpad" :inert="currentView !== 'app' || showLaunchpad || chatShellMode === 'overlay'" class="embedded-app">
            <template v-for="[appId, appState] in embeddedApps" :key="appId">
              <div v-show="activeEmbeddedProjectId === appId" :inert="activeEmbeddedProjectId !== appId" class="embedded-slot">
                <div v-if="appState.loading" class="embedded-loading">
                  <span class="embedded-spinner"><UiIcon name="hourglass" /></span>
                  <p>{{ $t('appShell.embeddedAppStarting') }}</p>
                </div>
                <BrowserWebView
                  :ref="(instance) => setBrowserAutomationHandle(appId, instance)"
                  v-else-if="appState.url"
                  :interactive="currentView === 'app' && !showLaunchpad && activeEmbeddedProjectId === appId && chatShellMode !== 'overlay'"
                  :app-id="appId"
                  :url="appState.url"
                  :title="appState.kind === 'project' ? (runningApps.get(appId)?.name || appId) : (browserApps.get(appId)?.name || appId)"
                  :icon="appState.kind === 'project' ? runningApps.get(appId)?.icon : browserApps.get(appId)?.icon"
                  :hide-bar="appState.kind === 'project'"
                  :closable="appState.kind === 'browser'"
                  @close="closeDockApp(appId)"
                  class="embedded-browser-view"
                  @state-change="handleBrowserAppStateChange"
                  @context-menu="showBrowserAppCtx"
                  @context-add="handleBrowserAppContextAdd"
                  @ai-operate-request="handleBrowserAppAiOperate"
                />
                <div v-else class="embedded-unavailable">
                  <p>{{ $t('appShell.embeddedAppStartFailed') }}</p>
                  <UiButton variant="secondary" size="sm" v-if="appState.kind === 'project'" class="embedded-retry-btn" @click="openEmbeddedProject(appId)"><UiIcon name="refresh" /> {{ $t('common.retry') }}</UiButton>
                  <UiButton variant="secondary" size="sm" v-else class="embedded-retry-btn" @click="openChat"><UiIconText :text="$t('appShell.returnToChat')" /></UiButton>
                </div>
              </div>
            </template>
          </div>

          <div id="page-operation-chat" v-show="shouldMountChatShell" :class="['chat-shell', `chat-shell-${chatShellMode}`]">
            <div class="chat-shell-body">
              <div v-if="chatShellMode === 'overlay' && activeEmbeddedPageSurface" class="chat-overlay-banner">
                <UiIcon name="globe" class="chat-overlay-icon" />
                <span class="chat-overlay-label">{{ $t('appShell.pageOperationChat') }}</span>
                <span class="chat-overlay-title" :title="activeEmbeddedPageSurface.url || activeEmbeddedPageSurface.title">{{ activeEmbeddedPageSurface.title }}</span>
                <UiButton ref="pageChatCollapseRef" variant="ghost" size="icon-xs" class="chat-overlay-collapse-btn" type="button" :aria-label="$t('appShell.collapseToBubble')" :title="$t('appShell.collapseToBubble')" @click="collapsePageChatToBubble">
                  <UiIcon name="chevron-right" />
                </UiButton>
              </div>

              <div class="chat-shell-panel">
                <ChatPanel
                  ref="chatPanel"
                  @open-desktop-target="openDesktopTarget"
                  :projectContext="chatProjectContext"
                  :active-page-context="activePageAutomationContext"
                  :active-terminal-context="activeTerminalContext"
                  :workspace-tab-request="workspaceTabRequest"
                  :workspace-tab-control-request="workspaceTabControlRequest"
                  :workspace-draft-request="workspaceDraftRequest"
                  :online-group-open-request="onlineGroupOpenRequest"
                  :agent-open-request="agentOpenRequest"
                  :plugin-authoring-request="pluginAuthoringRequest"
                  :light-app-authoring-request="lightAppAuthoringRequest"
                  :visible="chatShellMode !== 'hidden'"
                  @contextConsumed="chatProjectContext = null"
                  @current-conversation-change="chatCurrentConversationId = $event"
                  @background-workspace-tab-opened="handleBackgroundWorkspaceTabOpened"
                  @background-workspace-tab-closed="handleBackgroundWorkspaceTabClosed"
                  @workspace-tab-request-consumed="workspaceTabRequest = null"
                  @workspace-tab-control-result="handleWorkspaceTabControlResult"
                  @workspace-draft-request-consumed="workspaceDraftRequest = null"
                  @online-group-open-request-consumed="onlineGroupOpenRequest = null"
                  @agent-open-request-consumed="agentOpenRequest = null"
                  @plugin-authoring-request-consumed="handlePluginAuthoringRequestConsumed"
                  @light-app-authoring-request-consumed="lightAppAuthoringRequest = null"
                  @page-surface-change="workspacePageSurface = $event"
                  @terminal-surface-change="workspaceTerminalSurface = $event"
                  @open-web-link="openWebLinkInApp"
                  @status-change="handleChatSurfaceStatusChange"
                  @open-settings="(category, options) => openSettingsCategory(category, options)"
                />
              </div>
            </div>
          </div>

          <FloatingTaskBubble
            v-if="activeEmbeddedPageSurface"
            v-show="showAppChatBubble"
            ref="pageChatBubbleRef"
            aria-controls="page-operation-chat"
            :is-loading="chatSurfaceStatus.isLoading || activeEmbeddedPageSurface.loading"
            :pending-auth-count="chatSurfaceStatus.pendingAuthCount"
            :active-todo-count="chatSurfaceStatus.activeTodoCount"
            @open="openPageChatOverlay"
          />

          <!-- Source code viewer -->
          <SourceViewer
            v-if="currentView === 'source' && sourceProject"
            v-show="!showLaunchpad"
            :inert="showLaunchpad"
            :project="sourceProject"
            @back="sourceProject = null; openChat()"
          />

          <AISettings
            v-if="currentView === 'settings'"
            v-show="!showLaunchpad"
            :interactive="!showLaunchpad"
            :initial-category="settingsInitialCategory"
            :visit="settingsVisit"
            :provider-template="settingsProviderTemplate"
            :review-provider-id="reviewProviderId"
            :create-agent="settingsCreateAgent"
            :create-group="settingsCreateGroup"
            @provider-template-consumed="settingsProviderTemplate = null"
            @create-agent-consumed="settingsCreateAgent = false"
            @create-group-consumed="settingsCreateGroup = false"
            @start-chat="startAgentChat"
            @author-plugin="handleAuthorPlugin"
            @open-web-link="openWebLinkInApp"
          />

          <!-- Keep the studio form and canvas selection when returning from chat. -->
          <KeepAlive>
            <PluginWorkbench v-if="currentView === 'studio' && !showLaunchpad" :key="creativeCanvasManifest.id" :plugin-id="creativeCanvasManifest.id"
              :queue-request="studioQueueRequest"
              @model-settings="openSettingsCategory('providers', { reviewProviderId: $event })" :workspace-root="canvasWorkspaceRoot" @active-project="selectCanvasProject" @remove-project="removeCanvasProject">
              <template #workspace-tools="{ selection }">
                <LightAppPicker v-if="activeCanvasWorkspace" surface="canvas" :context="selection" />
                <UiButton v-if="activeCanvasWorkspace" variant="secondary" size="sm" type="button"
                  :aria-expanded="activeCanvasWorkspace.visible" @click="toggleCanvasWorkspace">
                  <UiIcon name="globe" /> {{ t('chatUi.workspace') }}
                </UiButton>
              </template>
              <template #workspace>
                <WorkspacePanel v-if="currentView === 'studio' && activeCanvasWorkspaceId && activeCanvasWorkspace"
                  :key="activeCanvasWorkspaceId" :conversation-id="activeCanvasWorkspaceId" isolated compact
                  :browser-surfaces="scopedWorkspaces.browserSurfaces" :addable-kinds="canvasAddableKinds"
                  :tabs="activeCanvasTabs" :active-tab-id="activeCanvasWorkspace.snapshot.activeTabId"
                  :workspace-width="activeCanvasWorkspace.snapshot.width" :visible="activeCanvasWorkspace.visible"
                  @close="activeCanvasWorkspace.visible = false" @update-width="resizeCanvasWorkspace"
                  @activate-tab="tabId => controlScopedWorkspaceTabs(activeCanvasWorkspaceId!, { action: 'activate', tabId })"
                  @close-tab="tabId => controlScopedWorkspaceTabs(activeCanvasWorkspaceId!, { action: 'close', tabId })"
                  @add-tab="kind => addCanvasWorkspaceTab(activeCanvasWorkspaceId!, kind)"
                  @update-tab-state="(tab, state) => updateCanvasWorkspaceTab(activeCanvasWorkspaceId!, tab, state)" />
              </template>
            </PluginWorkbench>
          </KeepAlive>

          <KeepAlive>
            <AutomationTasks
              v-if="currentView === 'automation' && !showLaunchpad"
              :report-request="automationReportRequest"
              @report-request-consumed="automationReportRequest = null"
            />
          </KeepAlive>

          <Launchpad
            v-if="showLaunchpad"
            :start-creating="startCreatingApp"
            @select="openProjectFromLaunchpad"
            @viewSource="openProjectSource"
            @optimizeInChat="optimizeProjectInChat"
            @appStarted="refreshRunningApps()"
            @close="showLaunchpad = false"
          />
        </main>
      </div>

      <!-- Keep the guests mounted here across chat, workspace and Bot switches.
           Moving a webview node would disconnect the guest and discard its state. -->
      <div class="background-page-hosts">
        <div v-for="host in backgroundHostRenderList" :key="host.id" class="background-page-host"
          :class="{ 'bot-page-visible': host.id === botPageHostId }"
          :inert="host.id !== botPageHostId"
          :aria-hidden="host.id !== botPageHostId">
          <BrowserWebView
            :ref="(instance) => setBackgroundHostHandle(host.id, instance)"
            :app-id="host.id"
            :url="host.url"
            :title="host.title"
            :hide-bar="host.id !== botPageHostId || host.kind === 'project'"
            :chat-context-actions="false"
            :allow-popups="true"
            :manual-control="host.id === botPageHostId && viewingManually"
            :background-host="true"
            :interactive="host.id === botPageHostId"
            @state-change="handleBackgroundHostStateChange(host.id, $event)"
            @load-settled="backgroundPageCache.schedule()"
          />
        </div>
        <BrowserPrompt :manual="viewingManually && !!botPageHost?.handle" />
      </div>

      <Teleport to="body">
        <UiFloatingSurface v-if="dockCtx.visible && dockCtx.app"><div

          class="dock-ctx-menu"
          :style="{ left: dockCtx.x + 'px', top: dockCtx.y + 'px' }"
          @click.stop
        >
          <template v-if="dockCtx.app?.kind === 'project'">
            <div class="dock-ctx-item" @click="dockOpenWindow(dockCtx.app!)"><UiIconText :text="$t('appShell.dockOpenIndependentWindow')" /></div>
            <div class="dock-ctx-item" @click="dockOpenSource(dockCtx.app!)"><UiIconText :text="$t('appShell.dockOpenSource')" /></div>
            <div class="dock-ctx-item" @click="dockOptimizeInChat(dockCtx.app!)"><UiIconText :text="$t('appShell.dockContinueOptimize')" /></div>
            <div class="dock-ctx-item" @click="dockShowLanAccess(dockCtx.app!)"><UiIconText :text="$t('appShell.dockLanAccess')" /></div>
            <div v-if="isDockAppRunning(dockCtx.app!)" class="dock-ctx-divider"></div>
            <div v-if="isDockAppRunning(dockCtx.app!)" class="dock-ctx-item dock-ctx-danger" @click="dockStopApp(dockCtx.app!)"><UiIconText :text="$t('appShell.dockStop')" /></div>
            <div class="dock-ctx-divider"></div>
            <div class="dock-ctx-item" @click="toggleDockPin(dockCtx.app!)"><UiIconText :text="isDockAppPinned(dockCtx.app!) ? $t('appShell.dockUnpin') : $t('appShell.dockPin')" /></div>
          </template>
          <template v-else>
            <div class="dock-ctx-item" @click="dockSaveBrowserApp(dockCtx.app!)"><UiIconText :text="dockCtx.app?.savedToLaunchpad ? $t('appShell.dockUpdateLaunchpadItem') : $t('appShell.dockAddToLaunchpad')" /></div>
            <div v-if="dockCtx.app?.savedToLaunchpad" class="dock-ctx-item" @click="dockRemoveBrowserApp(dockCtx.app!)"><UiIconText :text="$t('appShell.dockRemoveFromLaunchpad')" /></div>
            <div v-if="isDockAppRunning(dockCtx.app!)" class="dock-ctx-divider"></div>
            <div v-if="isDockAppRunning(dockCtx.app!)" class="dock-ctx-item dock-ctx-danger" @click="closeDockApp(dockCtx.app!.id)"><UiIconText :text="$t('appShell.dockCloseWebPage')" /></div>
            <div class="dock-ctx-divider"></div>
            <div class="dock-ctx-item" @click="toggleDockPin(dockCtx.app!)"><UiIconText :text="isDockAppPinned(dockCtx.app!) ? $t('appShell.dockUnpin') : $t('appShell.dockPin')" /></div>
          </template>
        </div></UiFloatingSurface>
      </Teleport>
      <Teleport to="body">
        <UiDialogFrame :escape-dismiss="false" :open="Boolean(lanModal.visible)" @close="closeLanModal"><template #title v-if="lanModal.visible">WorldBase</template><div
          v-if="lanModal.visible"
          class="lan-modal-overlay"
          @click.self="closeLanModal"
        >
          <UiDialogSurface><div class="lan-modal">
            <div class="lan-modal-header">
              <span><UiIconText :text="$t('appShell.lanAccessTitle', { name: lanModal.appName })" /></span>
              <UiButton variant="ghost" size="icon-sm" class="lan-modal-close" @click="closeLanModal">✕</UiButton>
            </div>
            <div class="lan-modal-body">
              <img v-if="lanModal.qrDataUrl" :src="lanModal.qrDataUrl" class="lan-qr-img" alt="QR Code" />
              <p class="lan-modal-hint">{{ $t('appShell.lanAccessHint') }}</p>
              <div class="lan-url-row">
                <code class="lan-url-text" @click="copyLanUrl">{{ lanModal.lanUrl || lanModal.proxyUrl }}</code>
                <UiButton variant="secondary" size="sm" class="lan-copy-btn" @click="copyLanUrl"><UiIconText :text="lanModal.copied ? $t('appShell.copied') : $t('appShell.copy')" /></UiButton>
              </div>
            </div>
          </div></UiDialogSurface>
        </div></UiDialogFrame>
      </Teleport>

      <BotAskUserDialog />
      <ScheduledTaskPermissionCard />

      <TitleBar
        floating
        :view-label="titleViewLabel"
        :context-title="titleContextTitle"
        :is-maximized="isWindowMaximized"
        @minimize="minimizeWindow"
        @maximize="maximizeWindow"
        @close="closeWindow"
      />
    </template>
  </div>
</template>

<style scoped>
@reference './tailwind.css';

.app-root {
  --dock-accent: var(--app-accent);
  --dock-accent-soft: var(--app-accent-soft);
  --dock-accent-glow: var(--app-accent-glow);
  --dock-width: 56px;
  --dock-top-inset: 32px;
  --app-frame-corner-radius: 16px;
  display: flex;
  position: relative;
  flex-direction: column;
  height: 100vh;
  /* One continuous tint over native vibrancy: rail and corner cutouts must
     share the same backdrop rather than overlapping translucent patches. */
  background: linear-gradient(180deg, var(--app-rail-glass-top), var(--app-rail-glass-bottom));
  @apply text-foreground;
  /* Native window corners own the outer silhouette. An ancestor rounded
     clip breaks Chromium masked backdrop compositing in the chat header. */
  border-radius: 0;
  overflow: hidden;
}

.app-root-standalone {
  border-radius: 0;
}

:root[data-material='solid'] .app-root {
  background: var(--app-chat-list-surface);
}

@media (prefers-reduced-transparency: reduce) {
  .app-root { background: var(--app-chat-list-surface); }
}

.background-page-hosts { display: contents; }
.background-page-host {
  position: fixed;
  inset: 0;
  z-index: -1;
  clip-path: inset(0 0 0 calc(var(--dock-width) + var(--app-frame-corner-radius)));
  pointer-events: none;
}

/* The real workspace owns layout and resizing. Chromium positions just the
   selected guest in its live panel, even during split and sidebar changes. */
.background-page-host.bot-page-visible {
  position-anchor: --workspace-browser-page;
  inset: anchor(top, 0px) auto auto anchor(left, 100%);
  width: anchor-size(width, 0px);
  height: anchor-size(height, 0px);
  clip-path: none;
  overflow: hidden;
  background: var(--app-main-surface);
  pointer-events: auto;
  z-index: 2;
}

.app-root:has(.workspace-panel-resizing) .bot-page-visible { pointer-events: none; }

.app-layout {
  position: relative;
  display: flex;
  flex: 1;
  min-height: 0;
}

.main-content {
  flex: 1;
  min-width: 0;
  overflow: hidden;
  position: relative;
  @apply [background:var(--app-main-surface)];
  border: 0;
  /* A polygon cuts real transparent corners without the rounded overflow
     mask that interferes with Chromium's progressive header backdrop. */
  clip-path: polygon(
    var(--app-frame-corner-radius) 0,
    100% 0,
    100% 100%,
    var(--app-frame-corner-radius) 100%,
    calc(var(--app-frame-corner-radius) * 0.950932) calc(100% - var(--app-frame-corner-radius) * 0.001205),
    calc(var(--app-frame-corner-radius) * 0.901983) calc(100% - var(--app-frame-corner-radius) * 0.004815),
    calc(var(--app-frame-corner-radius) * 0.853270) calc(100% - var(--app-frame-corner-radius) * 0.010824),
    calc(var(--app-frame-corner-radius) * 0.804910) calc(100% - var(--app-frame-corner-radius) * 0.019214),
    calc(var(--app-frame-corner-radius) * 0.757020) calc(100% - var(--app-frame-corner-radius) * 0.029968),
    calc(var(--app-frame-corner-radius) * 0.709716) calc(100% - var(--app-frame-corner-radius) * 0.043059),
    calc(var(--app-frame-corner-radius) * 0.663110) calc(100% - var(--app-frame-corner-radius) * 0.058456),
    calc(var(--app-frame-corner-radius) * 0.617316) calc(100% - var(--app-frame-corner-radius) * 0.076121),
    calc(var(--app-frame-corner-radius) * 0.572445) calc(100% - var(--app-frame-corner-radius) * 0.096010),
    calc(var(--app-frame-corner-radius) * 0.528604) calc(100% - var(--app-frame-corner-radius) * 0.118079),
    calc(var(--app-frame-corner-radius) * 0.485898) calc(100% - var(--app-frame-corner-radius) * 0.142271),
    calc(var(--app-frame-corner-radius) * 0.444430) calc(100% - var(--app-frame-corner-radius) * 0.168530),
    calc(var(--app-frame-corner-radius) * 0.404301) calc(100% - var(--app-frame-corner-radius) * 0.196793),
    calc(var(--app-frame-corner-radius) * 0.365607) calc(100% - var(--app-frame-corner-radius) * 0.226989),
    calc(var(--app-frame-corner-radius) * 0.328441) calc(100% - var(--app-frame-corner-radius) * 0.259050),
    calc(var(--app-frame-corner-radius) * 0.292893) calc(100% - var(--app-frame-corner-radius) * 0.292893),
    calc(var(--app-frame-corner-radius) * 0.259050) calc(100% - var(--app-frame-corner-radius) * 0.328441),
    calc(var(--app-frame-corner-radius) * 0.226989) calc(100% - var(--app-frame-corner-radius) * 0.365607),
    calc(var(--app-frame-corner-radius) * 0.196793) calc(100% - var(--app-frame-corner-radius) * 0.404301),
    calc(var(--app-frame-corner-radius) * 0.168530) calc(100% - var(--app-frame-corner-radius) * 0.444430),
    calc(var(--app-frame-corner-radius) * 0.142271) calc(100% - var(--app-frame-corner-radius) * 0.485898),
    calc(var(--app-frame-corner-radius) * 0.118079) calc(100% - var(--app-frame-corner-radius) * 0.528604),
    calc(var(--app-frame-corner-radius) * 0.096010) calc(100% - var(--app-frame-corner-radius) * 0.572445),
    calc(var(--app-frame-corner-radius) * 0.076121) calc(100% - var(--app-frame-corner-radius) * 0.617316),
    calc(var(--app-frame-corner-radius) * 0.058456) calc(100% - var(--app-frame-corner-radius) * 0.663110),
    calc(var(--app-frame-corner-radius) * 0.043059) calc(100% - var(--app-frame-corner-radius) * 0.709716),
    calc(var(--app-frame-corner-radius) * 0.029968) calc(100% - var(--app-frame-corner-radius) * 0.757020),
    calc(var(--app-frame-corner-radius) * 0.019214) calc(100% - var(--app-frame-corner-radius) * 0.804910),
    calc(var(--app-frame-corner-radius) * 0.010824) calc(100% - var(--app-frame-corner-radius) * 0.853270),
    calc(var(--app-frame-corner-radius) * 0.004815) calc(100% - var(--app-frame-corner-radius) * 0.901983),
    calc(var(--app-frame-corner-radius) * 0.001205) calc(100% - var(--app-frame-corner-radius) * 0.950932),
    calc(var(--app-frame-corner-radius) * 0.000000) calc(100% - var(--app-frame-corner-radius) * 1.000000),
    calc(var(--app-frame-corner-radius) * 0.000000) calc(var(--app-frame-corner-radius) * 1.000000),
    calc(var(--app-frame-corner-radius) * 0.001205) calc(var(--app-frame-corner-radius) * 0.950932),
    calc(var(--app-frame-corner-radius) * 0.004815) calc(var(--app-frame-corner-radius) * 0.901983),
    calc(var(--app-frame-corner-radius) * 0.010824) calc(var(--app-frame-corner-radius) * 0.853270),
    calc(var(--app-frame-corner-radius) * 0.019214) calc(var(--app-frame-corner-radius) * 0.804910),
    calc(var(--app-frame-corner-radius) * 0.029968) calc(var(--app-frame-corner-radius) * 0.757020),
    calc(var(--app-frame-corner-radius) * 0.043059) calc(var(--app-frame-corner-radius) * 0.709716),
    calc(var(--app-frame-corner-radius) * 0.058456) calc(var(--app-frame-corner-radius) * 0.663110),
    calc(var(--app-frame-corner-radius) * 0.076121) calc(var(--app-frame-corner-radius) * 0.617316),
    calc(var(--app-frame-corner-radius) * 0.096010) calc(var(--app-frame-corner-radius) * 0.572445),
    calc(var(--app-frame-corner-radius) * 0.118079) calc(var(--app-frame-corner-radius) * 0.528604),
    calc(var(--app-frame-corner-radius) * 0.142271) calc(var(--app-frame-corner-radius) * 0.485898),
    calc(var(--app-frame-corner-radius) * 0.168530) calc(var(--app-frame-corner-radius) * 0.444430),
    calc(var(--app-frame-corner-radius) * 0.196793) calc(var(--app-frame-corner-radius) * 0.404301),
    calc(var(--app-frame-corner-radius) * 0.226989) calc(var(--app-frame-corner-radius) * 0.365607),
    calc(var(--app-frame-corner-radius) * 0.259050) calc(var(--app-frame-corner-radius) * 0.328441),
    calc(var(--app-frame-corner-radius) * 0.292893) calc(var(--app-frame-corner-radius) * 0.292893),
    calc(var(--app-frame-corner-radius) * 0.328441) calc(var(--app-frame-corner-radius) * 0.259050),
    calc(var(--app-frame-corner-radius) * 0.365607) calc(var(--app-frame-corner-radius) * 0.226989),
    calc(var(--app-frame-corner-radius) * 0.404301) calc(var(--app-frame-corner-radius) * 0.196793),
    calc(var(--app-frame-corner-radius) * 0.444430) calc(var(--app-frame-corner-radius) * 0.168530),
    calc(var(--app-frame-corner-radius) * 0.485898) calc(var(--app-frame-corner-radius) * 0.142271),
    calc(var(--app-frame-corner-radius) * 0.528604) calc(var(--app-frame-corner-radius) * 0.118079),
    calc(var(--app-frame-corner-radius) * 0.572445) calc(var(--app-frame-corner-radius) * 0.096010),
    calc(var(--app-frame-corner-radius) * 0.617316) calc(var(--app-frame-corner-radius) * 0.076121),
    calc(var(--app-frame-corner-radius) * 0.663110) calc(var(--app-frame-corner-radius) * 0.058456),
    calc(var(--app-frame-corner-radius) * 0.709716) calc(var(--app-frame-corner-radius) * 0.043059),
    calc(var(--app-frame-corner-radius) * 0.757020) calc(var(--app-frame-corner-radius) * 0.029968),
    calc(var(--app-frame-corner-radius) * 0.804910) calc(var(--app-frame-corner-radius) * 0.019214),
    calc(var(--app-frame-corner-radius) * 0.853270) calc(var(--app-frame-corner-radius) * 0.010824),
    calc(var(--app-frame-corner-radius) * 0.901983) calc(var(--app-frame-corner-radius) * 0.004815),
    calc(var(--app-frame-corner-radius) * 0.950932) calc(var(--app-frame-corner-radius) * 0.001205),
    calc(var(--app-frame-corner-radius) * 1.000000) calc(var(--app-frame-corner-radius) * 0.000000));
  border-radius: 0;
}

/* The chat header must have no clipped ancestor: Chromium otherwise turns
   its masked backdrop fade into a hard horizontal edge. */
.main-content:has(> .chat-shell-full) {
  background: none;
  clip-path: none;
}

/* Round the message surface and each blur layer separately so the header's
   backdrop can still sample and taper without a clipped ancestor. */
.chat-shell-full :deep(.companion-layout > .chat-panel:first-child .chat-main),
.chat-shell-full :deep(.conversation-sidebar-shell:is(.collapsed, :has(> .conv-sidebar.conv-morph-enter-active)) + .chat-panel .chat-main) {
  border-radius: var(--app-frame-corner-radius) 0 0 var(--app-frame-corner-radius);
  corner-shape: round;
  overflow: hidden;
}

.chat-shell-full :deep(.companion-layout > .chat-panel:first-child .header-backdrop > span),
.chat-shell-full :deep(.conversation-sidebar-shell:is(.collapsed, :has(> .conv-sidebar.conv-morph-enter-active)) + .chat-panel .header-backdrop > span) {
  border-radius: var(--app-frame-corner-radius) 0 0 0;
  corner-shape: var(--ui-corner-shape);
}

.chat-shell-body,
.chat-shell-panel {
  min-height: 0;
}

.chat-shell-full {
  display: flex;
  height: 100%;
  width: 100%;
  background: var(--app-chat-canvas);
  border-radius: var(--app-frame-corner-radius) 0 0 var(--app-frame-corner-radius);
  corner-shape: round;
}

.chat-shell-full .chat-shell-body {
  display: flex;
  min-width: 0;
  width: 100%;
}

.chat-shell-full .chat-shell-body,
.chat-shell-full .chat-shell-panel {
  flex: 1;
}

.chat-shell-full .chat-shell-panel {
  min-width: 0;
}

.chat-shell-overlay {
  position: absolute;
  inset: 0;
  z-index: 34;
  display: flex;
  padding: 18px clamp(16px, 2.6vw, 28px) 22px;
  background: color-mix(in srgb, var(--app-shell-bg) 28%, transparent);
  backdrop-filter: none;
}

.chat-shell-overlay .chat-shell-body {
  width: min(1220px, 100%);
  margin: 0 auto;
  display: flex;
  flex-direction: column;
  flex: 1;
  border: 1px solid var(--app-border-strong);
  @apply rounded-[var(--ui-radius-large)];
  overflow: hidden;
  background:
    radial-gradient(circle at top left, var(--app-shell-tint-1), transparent 32%),
    var(--app-panel-strong);
  box-shadow: none;
  animation: page-chat-open 160ms ease-out;
}

.chat-shell-overlay .chat-shell-panel {
  flex: 1;
  background: transparent;
}

.chat-shell-hidden {
  position: absolute;
  inset: 0;
  z-index: 18;
  opacity: 0;
  visibility: hidden;
  pointer-events: none;
}

.chat-shell-hidden .chat-shell-body,
.chat-shell-hidden .chat-shell-panel {
  height: 100%;
}

.chat-overlay-banner {
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 3px 6px 3px 12px;
  border-bottom: 1px solid var(--app-border);
  background: var(--app-panel);
}

.chat-overlay-icon {
  width: 14px;
  height: 14px;
  flex-shrink: 0;
  color: var(--app-accent-strong);
}

.chat-overlay-label {
  @apply text-(--app-text-strong) text-ui-caption font-semibold whitespace-nowrap;
}

.chat-overlay-title {
  flex: 1;
  min-width: 0;
  overflow: hidden;
  @apply text-muted-foreground text-ui-caption text-ellipsis whitespace-nowrap;
}

.chat-overlay-collapse-btn :deep(svg) {
  rotate: 90deg;
}

@keyframes page-chat-open {
  from { opacity: 0; translate: 0 5px; }
}

@media (prefers-reduced-motion: reduce) {
  .chat-shell-overlay .chat-shell-body { animation: none; }
}

/* Embedded app view */
.embedded-app {
  width: 100%;
  height: 100%;
  display: flex;
  align-items: center;
  justify-content: center;
  @apply [background:var(--app-shell-bg)];
}

.embedded-slot {
  width: 100%;
  height: 100%;
  display: flex;
  align-items: center;
  justify-content: center;
}

.embedded-loading {
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: 12px;
  @apply text-muted-foreground;
}

.embedded-spinner {
  @apply text-ui-title;
  animation: spin 1.2s linear infinite;
}

@keyframes spin {
  from { transform: rotate(0deg); }
  to { transform: rotate(360deg); }
}

.embedded-loading p { margin: 0; @apply text-ui-caption; }

.embedded-unavailable {
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: 12px;
  @apply text-(--app-text-faint);
}

.embedded-unavailable p { margin: 0; @apply text-ui-body; }

.embedded-retry-btn {
  @apply cursor-pointer;
  transition: all 0.12s;
}

/* Dock context menu */
.dock-ctx-menu {
  position: fixed;
  z-index: 10000;
  @apply [background:var(--app-panel-strong)];
  backdrop-filter: none;
  border: 1px solid var(--app-border);
  @apply rounded-[var(--ui-radius-card)];
  padding: 4px 0;
  min-width: 180px;
}

.dock-ctx-item {
  padding: 9px 16px;
  @apply text-ui-caption text-(--app-text-soft) cursor-pointer whitespace-nowrap;
  transition: background 0.12s ease, color 0.12s ease;
}

.dock-ctx-item:hover {
  @apply [background:var(--dock-accent-soft)] text-(--app-text-strong);
}

.dock-ctx-item.dock-ctx-danger { @apply text-(--app-danger); }

.dock-ctx-item.dock-ctx-danger:hover {
  background: rgba(220, 38, 38, 0.92);
  @apply text-[#fff];
}

.dock-ctx-divider {
  height: 1px;
  @apply [background:var(--app-border)];
  margin: 4px 0;
}

/* LAN Access Modal */
.lan-modal-overlay {
  position: fixed;
  inset: 0;
  z-index: 10100;
  display: flex;
  align-items: center;
  justify-content: center;
  background: rgba(0, 0, 0, 0.55);
  backdrop-filter: none;
}

.lan-modal {
  @apply [background:var(--app-panel-strong)];
  border: 1px solid var(--app-border);
  @apply rounded-[var(--ui-radius-dialog)];
  width: 340px;
  overflow: hidden;
}

.lan-modal-header {
  display: flex;
  align-items: center;
  justify-content: space-between;
  padding: 14px 18px;
  @apply text-ui-caption font-semibold;
  border-bottom: 1px solid var(--app-border);
}

.lan-modal-close {
  @apply cursor-pointer;
  transition: background 0.12s;
}

.lan-modal-close:hover {
  @apply text-(--app-text-strong);
}

.lan-modal-body {
  display: flex;
  flex-direction: column;
  align-items: center;
  padding: 22px 18px 20px;
  gap: 14px;
}

.lan-qr-img {
  @apply rounded-md;
  background: #fff;
  padding: 6px;
}

.lan-modal-hint {
  margin: 0;
  @apply text-ui-caption text-muted-foreground;
}

.lan-url-row {
  display: flex;
  align-items: center;
  gap: 8px;
  width: 100%;
  min-width: 0;
}

.lan-url-text {
  flex: 1;
  min-width: 0;
  overflow: hidden;
  @apply text-ellipsis whitespace-nowrap text-ui-caption;
  padding: 8px 12px;
  @apply [background:var(--app-panel-muted)];
  border: 1px solid var(--app-border);
  @apply rounded-[var(--ui-radius-control)] text-ui-accent cursor-pointer;
  transition: background 0.12s;
}

.lan-url-text:hover {
  background: var(--app-accent-soft);
}

.lan-copy-btn {
  flex-shrink: 0;
  @apply cursor-pointer whitespace-nowrap;
  transition: all 0.12s;
}

@media (max-width: 720px) {
  .chat-shell-overlay {
    padding: 10px 10px 14px;
  }
}
</style>
