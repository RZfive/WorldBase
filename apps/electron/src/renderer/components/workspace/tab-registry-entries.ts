import { registerWorkspaceTab } from './tab-registry'
import { canOpenLocally, isWorkbenchFile } from '../../../shared/local-file-link.js'
import { DEFAULT_WORKSPACE_WIDTH, MAX_WORKSPACE_WIDTH, MIN_WORKSPACE_WIDTH } from './workspace-width'
import { normalizeDocumentFileKey, workspaceStore } from './workspace-store'
import { sharedChatPanelState } from '../chat/panel/shared-state'
import { requiresAuthDecision } from '../chat/panel/authorization-state'
import { disposeSideChat } from '../chat/panel/side-chat-sessions'
import SideChatTab from './tabs/SideChatTab.vue'
import SubagentsTab from './tabs/SubagentsTab.vue'
import FolderWorkspaceTab from './tabs/FolderWorkspaceTab.vue'
import DocumentFileTab from './tabs/DocumentFileTab.vue'
import BrowserWorkspaceTab from './tabs/BrowserWorkspaceTab.vue'
import TerminalWorkspaceTab from './tabs/TerminalWorkspaceTab.vue'
import ProjectAppWorkspaceTab from './tabs/ProjectAppWorkspaceTab.vue'
import CodingDiffTab from './tabs/CodingDiffTab.vue'
import LightAppTab from './tabs/LightAppTab.vue'

/**
 * Built-in workspace tab kinds. Folder keeps its conversation binding in the
 * workspace store (singleton by design); documents are one tab per file;
 * browser tabs embed the shared webview and are one tab per URL. New
 * capabilities register the same way — nothing in the panel is hardcoded.
 */

const FOLDER_ICON = `
  <path d="M3.5 6.5A2.5 2.5 0 0 1 6 4h4l2 2h6A2.5 2.5 0 0 1 20.5 8.5v8A2.5 2.5 0 0 1 18 19H6a2.5 2.5 0 0 1-2.5-2.5v-10Z" fill="none" stroke="currentColor" stroke-width="2" stroke-linejoin="round"/>
  <path d="m10 12-2 2 2 2" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"/>
  <path d="m14 12 2 2-2 2" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"/>
`

const SUBAGENTS_ICON = `
  <g stroke="currentColor" stroke-width="1.8" fill="none" stroke-linecap="round" stroke-linejoin="round">
    <rect x="9" y="2" width="6" height="6" rx="2"/>
    <path d="M12 8v4m-7 4v-2a2 2 0 0 1 2-2h10a2 2 0 0 1 2 2v2"/>
    <rect x="2" y="16" width="6" height="6" rx="2"/><rect x="16" y="16" width="6" height="6" rx="2"/>
  </g>
`

const SIDE_CHAT_ICON = `
  <path d="M5 4h14a2 2 0 0 1 2 2v10a2 2 0 0 1-2 2H9l-6 3V6a2 2 0 0 1 2-2Z" fill="none" stroke="currentColor" stroke-width="2" stroke-linejoin="round"/>
  <path d="M7 9h10M7 13h6" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"/>
`

const DOCUMENT_ICON = `
  <path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"/>
  <polyline points="14 2 14 8 20 8" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"/>
  <line x1="16" y1="13" x2="8" y2="13" stroke="currentColor" stroke-width="2" stroke-linecap="round"/>
  <line x1="16" y1="17" x2="8" y2="17" stroke="currentColor" stroke-width="2" stroke-linecap="round"/>
`

const BROWSER_ICON = `
  <circle cx="12" cy="12" r="9.5" fill="none" stroke="currentColor" stroke-width="2"/>
  <path d="M2.5 12h19" fill="none" stroke="currentColor" stroke-width="2"/>
  <path d="M12 2.5c-2.7 2.6-4.2 6-4.2 9.5s1.5 6.9 4.2 9.5c2.7-2.6 4.2-6 4.2-9.5s-1.5-6.9-4.2-9.5Z" fill="none" stroke="currentColor" stroke-width="2"/>
`

const TERMINAL_ICON = `
  <path d="M4 5.5h16a1 1 0 0 1 1 1v11a1 1 0 0 1-1 1H4a1 1 0 0 1-1-1v-11a1 1 0 0 1 1-1Z" fill="none" stroke="currentColor" stroke-width="2" stroke-linejoin="round"/>
  <path d="m7 10 2.2 2L7 14" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"/>
  <path d="M11.5 14.5h5" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"/>
`

const PROJECT_APP_ICON = `
  <path fill="none" stroke="currentColor" stroke-width="2" d="M6.0000 4.0000L18.0000 4.0000L18.0000 4.0000L18.5924 4.0151L18.9613 4.0605L19.2675 4.1361L19.5314 4.2418L19.7600 4.3775L19.9566 4.5434L20.1225 4.7400L20.2582 4.9686L20.3639 5.2325L20.4395 5.5387L20.4849 5.9076L20.5000 6.5000L20.5000 17.5000L20.4849 18.0924L20.4395 18.4613L20.3639 18.7675L20.2582 19.0314L20.1225 19.2600L19.9566 19.4566L19.7600 19.6225L19.5314 19.7582L19.2675 19.8639L18.9613 19.9395L18.5924 19.9849L18.0000 20.0000L6.0000 20.0000L5.4076 19.9849L5.0387 19.9395L4.7325 19.8639L4.4686 19.7582L4.2400 19.6225L4.0434 19.4566L3.8775 19.2600L3.7418 19.0314L3.6361 18.7675L3.5605 18.4613L3.5151 18.0924L3.5000 17.5000L3.5000 6.5000L3.5151 5.9076L3.5605 5.5387L3.6361 5.2325L3.7418 4.9686L3.8775 4.7400L4.0434 4.5434L4.2400 4.3775L4.4686 4.2418L4.7325 4.1361L5.0387 4.0605L5.4076 4.0151L6.0000 4.0000Z" />
  <path d="M3.5 9h17" fill="none" stroke="currentColor" stroke-width="2"/>
  <circle cx="7" cy="6.5" r="0.9" fill="currentColor"/>
  <circle cx="10" cy="6.5" r="0.9" fill="currentColor"/>
  <path d="m10.5 13-1.8 1.8 1.8 1.8M14 16.5h1.5" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"/>
`

const CODING_DIFF_ICON = `
  <path fill="none" stroke="currentColor" stroke-width="2" d="M6.0000 4.0000L18.0000 4.0000L18.0000 4.0000L18.5924 4.0151L18.9613 4.0605L19.2675 4.1361L19.5314 4.2418L19.7600 4.3775L19.9566 4.5434L20.1225 4.7400L20.2582 4.9686L20.3639 5.2325L20.4395 5.5387L20.4849 5.9076L20.5000 6.5000L20.5000 17.5000L20.4849 18.0924L20.4395 18.4613L20.3639 18.7675L20.2582 19.0314L20.1225 19.2600L19.9566 19.4566L19.7600 19.6225L19.5314 19.7582L19.2675 19.8639L18.9613 19.9395L18.5924 19.9849L18.0000 20.0000L6.0000 20.0000L5.4076 19.9849L5.0387 19.9395L4.7325 19.8639L4.4686 19.7582L4.2400 19.6225L4.0434 19.4566L3.8775 19.2600L3.7418 19.0314L3.6361 18.7675L3.5605 18.4613L3.5151 18.0924L3.5000 17.5000L3.5000 6.5000L3.5151 5.9076L3.5605 5.5387L3.6361 5.2325L3.7418 4.9686L3.8775 4.7400L4.0434 4.5434L4.2400 4.3775L4.4686 4.2418L4.7325 4.1361L5.0387 4.0605L5.4076 4.0151L6.0000 4.0000Z" />
  <path d="M12 4v16" fill="none" stroke="currentColor" stroke-width="2"/>
  <path d="M6.5 9h3M6.5 13h3M6.5 17h2" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"/>
  <path d="M15 9h3M15 13h3M15 17h2" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"/>
`

function normalizeUrlKey (value: unknown): string {
  if (typeof value !== 'string') return ''
  try {
    const url = new URL(value)
    // Strip trailing slash so `a.com/` and `a.com` land on the same tab.
    return `${url.origin}${url.pathname.replace(/\/+$/, '')}${url.search}`
  } catch {
    return value.trim().replace(/\/+$/, '')
  }
}

function normalizeCwdKey (value: unknown): string {
  if (typeof value !== 'string') return ''
  return value.trim().replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase()
}

let registered = false

/** Idempotent so any entry point (panel mount, store access) can ensure built-ins. */
export function ensureBuiltinWorkspaceTabsRegistered (): void {
  if (registered) return
  registered = true

  registerWorkspaceTab({
    kind: 'folder',
    titleKey: 'chatUi.workspaceTabFolder',
    descriptionKey: 'chatUi.workspaceBrowseFolder',
    icon: FOLDER_ICON,
    singleton: true,
    minWidth: MIN_WORKSPACE_WIDTH,
    maxWidth: MAX_WORKSPACE_WIDTH,
    defaultWidth: DEFAULT_WORKSPACE_WIDTH,
    component: FolderWorkspaceTab,
    resolveProps: () => ({
      rootPath: workspaceStore.folderRootPath.value,
      rootName: workspaceStore.folderRootName.value,
      activeRootPath: workspaceStore.folderActiveRootPath.value,
      additionalRoots: workspaceStore.folderAdditionalRoots.value,
      activeFilePath: workspaceStore.folderActiveFilePath.value
    }),
    getActions: () => [
      { id: 'chooseFolder', labelKey: 'chatUi.chooseFolder' },
      { id: 'refreshWorkspace', labelKey: 'chatUi.refresh' },
      { id: 'copyRootPath', labelKey: 'chatUi.workspaceActionCopyPath' }
    ]
  })

  registerWorkspaceTab({
    kind: 'lightapp',
    // The single app picker resolves the tab kind after selection.
    userAddable: false,
    titleKey: 'lightAppUi.title',
    descriptionKey: 'lightAppUi.workspaceHint',
    icon: PROJECT_APP_ICON,
    singleton: false,
    minWidth: MIN_WORKSPACE_WIDTH,
    maxWidth: MAX_WORKSPACE_WIDTH,
    defaultWidth: DEFAULT_WORKSPACE_WIDTH,
    component: LightAppTab,
    // Each explicit selection stays with its own tab and authorization.
    matches: (tab, payload) => !payload?.context && !tab.state?.context && tab.state?.appId === payload?.appId,
    getActions: () => [
      { id: 'expandApp', labelKey: 'lightAppUi.expand' },
      { id: 'editApp', labelKey: 'lightAppUi.optimize' }
    ]
  })

  registerWorkspaceTab({
    kind: 'subagents',
    titleKey: 'chatUi.subagents.title',
    icon: SUBAGENTS_ICON,
    singleton: true,
    userAddable: false,
    minWidth: MIN_WORKSPACE_WIDTH,
    maxWidth: MAX_WORKSPACE_WIDTH,
    defaultWidth: DEFAULT_WORKSPACE_WIDTH,
    component: SubagentsTab
  })

  registerWorkspaceTab({
    kind: 'side-chat',
    titleKey: 'chatUi.workspaceTabSideChat',
    descriptionKey: 'chatUi.workspaceStartSideChat',
    icon: SIDE_CHAT_ICON,
    singleton: false,
    minWidth: MIN_WORKSPACE_WIDTH,
    maxWidth: MAX_WORKSPACE_WIDTH,
    defaultWidth: DEFAULT_WORKSPACE_WIDTH,
    component: SideChatTab,
    onClose: disposeSideChat,
    getStatus: id => {
      const chat = sharedChatPanelState
      if (chat.pendingAuthRequestsByConversation.get(id)?.some(requiresAuthDecision) ||
          chat.pendingAskUserRequestsByConversation.get(id)?.length ||
          chat.pendingSudoPasswordRequestsByConversation.get(id)?.length) return 'waiting'
      if (chat.streamingConversationIds.has(id)) return 'running'
    }
  })

  registerWorkspaceTab({
    kind: 'document',
    titleKey: 'chatUi.workspaceTabDocument',
    descriptionKey: 'chatUi.workspaceOpenDocument',
    icon: DOCUMENT_ICON,
    singleton: false,
    minWidth: MIN_WORKSPACE_WIDTH,
    maxWidth: MAX_WORKSPACE_WIDTH,
    defaultWidth: DEFAULT_WORKSPACE_WIDTH,
    component: DocumentFileTab,
    matches: (tab, payload) => {
      const payloadDocumentId = typeof payload?.documentId === 'string' ? payload.documentId.trim() : ''
      if (payloadDocumentId) {
        return typeof tab.state?.documentId === 'string' && tab.state.documentId === payloadDocumentId
      }
      return normalizeDocumentFileKey(tab.state?.filePath as string | undefined)
        === normalizeDocumentFileKey(payload?.filePath as string | undefined)
    },
    getActions: (tab) => {
      const file = tab.state?.filePath
      const actions = typeof file === 'string' && !isWorkbenchFile(file) ? [] : [
        { id: 'insertDocumentContextTag', labelKey: 'chatUi.workspaceActionQuoteToChat' }
      ]
      if (tab.state?.ephemeral !== true) {
        if (typeof file === 'string' && canOpenLocally(file)) {
          actions.push({ id: 'openOriginalFile', labelKey: 'chatUi.fileOpenLocal' })
        }
        actions.push(
          { id: 'revealFile', labelKey: 'chatUi.fileReveal' },
          { id: 'copyFilePath', labelKey: 'chatUi.workspaceActionCopyPath' }
        )
      }
      return actions
    }
  })

  registerWorkspaceTab({
    kind: 'browser',
    titleKey: 'chatUi.workspaceTabBrowser',
    descriptionKey: 'chatUi.workspaceOpenBrowser',
    icon: BROWSER_ICON,
    singleton: false,
    minWidth: MIN_WORKSPACE_WIDTH,
    maxWidth: MAX_WORKSPACE_WIDTH,
    defaultWidth: DEFAULT_WORKSPACE_WIDTH,
    component: BrowserWorkspaceTab,
    matches: (tab, payload) => normalizeUrlKey(tab.state?.url) === normalizeUrlKey(payload?.url),
    getActions: () => [
      { id: 'reload', labelKey: 'chatUi.workspaceActionReload' },
      { id: 'copyUrl', labelKey: 'chatUi.workspaceActionCopyUrl' },
      { id: 'aiOperate', labelKey: 'chatUi.workspaceActionAiOperate' }
    ]
  })

  registerWorkspaceTab({
    kind: 'terminal',
    titleKey: 'chatUi.workspaceTabTerminal',
    descriptionKey: 'chatUi.workspaceOpenTerminal',
    icon: TERMINAL_ICON,
    singleton: false,
    minWidth: MIN_WORKSPACE_WIDTH,
    maxWidth: MAX_WORKSPACE_WIDTH,
    defaultWidth: DEFAULT_WORKSPACE_WIDTH,
    component: TerminalWorkspaceTab,
    matches: (tab, payload) => {
      const tabSession = typeof tab.state?.sessionId === 'string' ? tab.state.sessionId.trim() : ''
      const payloadSession = typeof payload?.sessionId === 'string' ? payload.sessionId.trim() : ''
      if (tab.state?.automated === true || payload?.automated === true) {
        return Boolean(tabSession && payloadSession && tabSession === payloadSession)
      }
      if (tabSession && payloadSession && tabSession === payloadSession) return true
      const tabCwd = normalizeCwdKey(tab.state?.cwd)
      const payloadCwd = normalizeCwdKey(payload?.cwd)
      // Two payload-less terminals are the "default" terminal - dedupe them.
      if (!tabCwd && !payloadCwd) return true
      return Boolean(tabCwd) && tabCwd === payloadCwd
    },
    getActions: () => [
      { id: 'clear', labelKey: 'chatUi.terminalActionClear' },
      { id: 'copyOutput', labelKey: 'chatUi.terminalActionCopyOutput' },
      { id: 'aiOperate', labelKey: 'chatUi.workspaceActionAiOperate' }
    ]
  })

  registerWorkspaceTab({
    kind: 'project',
    titleKey: 'chatUi.workspaceTabProject',
    descriptionKey: 'chatUi.workspaceOpenApp',
    icon: PROJECT_APP_ICON,
    singleton: false,
    minWidth: MIN_WORKSPACE_WIDTH,
    maxWidth: MAX_WORKSPACE_WIDTH,
    defaultWidth: DEFAULT_WORKSPACE_WIDTH,
    component: ProjectAppWorkspaceTab,
    matches: (tab, payload) => {
      const tabProject = typeof tab.state?.projectId === 'string' ? tab.state.projectId : ''
      const payloadProject = typeof payload?.projectId === 'string' ? payload.projectId : ''
      return Boolean(tabProject) && tabProject === payloadProject
    },
    getActions: tab => [
      { id: 'reload', labelKey: 'chatUi.workspaceActionReload' },
      { id: 'toggleAppBar', labelKey: tab.showAppBar ? 'appLibrary.hideToolbar' : 'appLibrary.showToolbar' },
      { id: 'copyUrl', labelKey: 'chatUi.workspaceActionCopyUrl' },
      { id: 'aiOperate', labelKey: 'chatUi.workspaceActionAiOperate' }
    ]
  })

  registerWorkspaceTab({
    kind: 'coding-diff',
    titleKey: 'chatUi.codingDiffTab',
    icon: CODING_DIFF_ICON,
    singleton: false,
    userAddable: false,
    minWidth: MIN_WORKSPACE_WIDTH,
    maxWidth: MAX_WORKSPACE_WIDTH,
    defaultWidth: DEFAULT_WORKSPACE_WIDTH,
    component: CodingDiffTab,
    matches: (tab, payload) => tab.state?.conversationId === payload?.conversationId,
    resolveProps: (tab) => ({ conversationId: String(tab.state?.conversationId || '') })
  })
}

ensureBuiltinWorkspaceTabsRegistered()
