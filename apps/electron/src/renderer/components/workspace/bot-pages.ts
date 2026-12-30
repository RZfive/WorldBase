import { computed, inject, provide, ref, watch, type InjectionKey } from 'vue'
import { botWorkspaceId } from '../../../shared/bot-workspace'
import type { BrowserDialogBlocked } from '../../../shared/browser-control'
import type { createScopedWorkspaces } from './scoped-workspaces'

export interface BotPage {
  id: string
  kind: 'browser' | 'project'
  title: string
  url: string
  active: boolean
  blocked: boolean
}

type Workspaces = ReturnType<typeof createScopedWorkspaces>

export function createBotPageViewer (workspaces: Workspaces) {
  const workspaceId = ref('')
  const selected = ref('')
  // Closing the viewer must never implicitly grant control back to the agent.
  // Remember the page the user took over independently of the AI target.
  const manual = ref(new Map<string, string>())
  const blockedDialogs = ref(new Map<string, BrowserDialogBlocked['type']>())
  const isManual = (id: string) => manual.value.has(id)
  function setManual (id: string, value: boolean) {
    if (!id) return
    if (value) manual.value.set(id, workspaceId.value === id ? activePage.value?.id || '' : '')
    else manual.value.delete(id)
  }

  function pagesFor (id: string): BotPage[] {
    const active = workspaces.get(id)?.snapshot.activeTabId
    return workspaces.tabs(id).flatMap(tab => {
      if (tab.kind !== 'browser' && tab.kind !== 'project') return []
      const url = typeof tab.state?.url === 'string' ? tab.state.url : ''
      const title = tab.title || (tab.kind === 'project' ? String(tab.state?.projectId || '') : url)
      return [{ id: tab.id, kind: tab.kind, title, url, active: tab.id === active, blocked: blockedDialogs.value.has(tab.id) }]
    })
  }

  const pages = computed(() => pagesFor(workspaceId.value))
  // Viewing a different tab does not retarget the Bot's next click.
  const activePage = computed(() => pages.value.find(page => page.id === selected.value) ||
    pages.value.find(page => page.active) || pages.value.at(-1))

  function open (goalId: string) {
    if (goalId) openWorkspace(botWorkspaceId(goalId))
  }

  function openWorkspace (id: string, tabId?: string) {
    const available = pagesFor(id)
    if (!id || !available.length) return
    // “Needs attention” should reveal the affected page, even when the
    // agent has since selected another one. An explicit choice always wins.
    const held = available.find(page => page.id === manual.value.get(id))
    selected.value = tabId || held?.id || available.find(page => page.blocked)?.id || ''
    workspaceId.value = id
  }

  function select (id: string) {
    if (pages.value.some(page => page.id === id)) selected.value = id
  }

  function close () {
    workspaceId.value = ''
    selected.value = ''
  }

  watch([workspaceId, activePage], ([id, page]) => {
    if (id && !page) close()
    if (page && isManual(id)) manual.value.set(id, page.id)
  })
  return { workspaceId, pagesFor, pages, activePage, open, openWorkspace, select, close, setManual, isManual, blockedDialogs }
}

interface BrowserControls {
  toggleControl: () => void
  closeTab: (owner: string, tabId: string) => void
  status: () => 'failed' | 'loading' | 'ready'
}

const botPagesKey: InjectionKey<ReturnType<typeof createBotPageViewer> & BrowserControls> = Symbol('bot-pages')

const cleanupKey: InjectionKey<(id: string) => void> = Symbol('cleanup-browser-pages')

export function useBrowserPageCleanup () {
  return inject(cleanupKey, null)
}

export function provideBotPages (workspaces: Workspaces, cleanup: (id: string) => void, controls: BrowserControls) {
  provide(cleanupKey, cleanup)
  const viewer = createBotPageViewer(workspaces)
  provide(botPagesKey, Object.assign(viewer, controls))
  return viewer
}

export function useBrowserPages (conversationId: () => string) {
  const viewer = inject(botPagesKey, null)
  const viewedPage = computed(() => viewer?.workspaceId.value === conversationId() ? viewer?.activePage.value : undefined)
  const pages = computed(() => viewer?.pagesFor(conversationId()) ?? [])
  const blockedPage = computed(() => pages.value.find(page => page.blocked))
  const manual = computed(() => viewer?.isManual(conversationId()) ?? false)
  return {
    viewedPage,
    status: computed(() => viewedPage.value ? viewer?.status() : undefined),
    dialogBlocked: computed(() => viewedPage.value?.blocked ?? false),
    toggleControl: () => viewer?.toggleControl(),
    hidePages: () => { if (viewedPage.value) viewer?.close() },
    selectPage: (tabId: string) => viewer?.openWorkspace(conversationId(), tabId),
    closePage: (tabId: string) => viewer?.closeTab(conversationId(), tabId),
    pages, manual,
    blocked: computed(() => Boolean(blockedPage.value)),
    openPages: () => {
      if (!manual.value && blockedPage.value && !viewedPage.value?.blocked) {
        viewer?.openWorkspace(conversationId(), blockedPage.value.id)
      } else if (viewedPage.value) viewer?.close()
      else viewer?.openWorkspace(conversationId())
    }
  }
}

export function useBotPages (goalId: () => string) {
  return useBrowserPages(() => botWorkspaceId(goalId()))
}
