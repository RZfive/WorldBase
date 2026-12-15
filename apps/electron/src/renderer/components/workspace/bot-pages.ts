import { computed, inject, provide, ref, watch, type InjectionKey } from 'vue'
import { botWorkspaceId } from '../../../shared/bot-workspace'
import type { createScopedWorkspaces } from './scoped-workspaces'

export interface BotPage {
  id: string
  kind: 'browser' | 'project'
  title: string
  url: string
  active: boolean
}

type Workspaces = ReturnType<typeof createScopedWorkspaces>

export function createBotPageViewer (workspaces: Workspaces) {
  const workspaceId = ref('')
  const selected = ref('')

  function pagesFor (id: string): BotPage[] {
    const active = workspaces.get(id)?.snapshot.activeTabId
    return workspaces.tabs(id).flatMap(tab => {
      if (tab.kind !== 'browser' && tab.kind !== 'project') return []
      const url = typeof tab.state?.url === 'string' ? tab.state.url : ''
      const title = tab.title || (tab.kind === 'project' ? String(tab.state?.projectId || '') : url)
      return [{ id: tab.id, kind: tab.kind, title, url, active: tab.id === active }]
    })
  }

  const pages = computed(() => pagesFor(workspaceId.value))
  // Viewing a different tab does not retarget the Bot's next click.
  const activePage = computed(() => pages.value.find(page => page.id === selected.value) ||
    pages.value.find(page => page.active) || pages.value.at(-1))

  function open (goalId: string) {
    const id = botWorkspaceId(goalId)
    if (!goalId || !pagesFor(id).length) return
    selected.value = ''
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
  })
  return { workspaceId, pagesFor, pages, activePage, open, select, close }
}

const botPagesKey: InjectionKey<ReturnType<typeof createBotPageViewer>> = Symbol('bot-pages')

export function provideBotPages (workspaces: Workspaces) {
  const viewer = createBotPageViewer(workspaces)
  provide(botPagesKey, viewer)
  return viewer
}

export function useBotPages (goalId: () => string) {
  const viewer = inject(botPagesKey, null)
  return {
    pages: computed(() => viewer?.pagesFor(botWorkspaceId(goalId())) ?? []),
    openPages: () => viewer?.open(goalId())
  }
}
