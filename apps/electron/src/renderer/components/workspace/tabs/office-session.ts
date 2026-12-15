import type { OfficeChange } from '../../../../shared/office-edits.js'

export type OfficeChanges = Map<string, OfficeChange>

interface TabEdits {
  revision: string
  draftPath?: string
  changes?: OfficeChanges
}

// Only a successfully staged copy is shared across tabs. Unsubmitted edits
// belong to one workspace tab and the exact revision that was open in it.
const staged = new Map<string, { changes: OfficeChanges; draftPath: string }>()
const tabs = new Map<string, TabEdits>()

export function openOfficeSession (tabId: string, revision: string, draftPath?: string) {
  const previous = tabs.get(tabId)
  const local = previous?.revision === revision && previous.draftPath === draftPath ? previous.changes : undefined
  const saved = staged.get(revision)
  const reviewed = draftPath && saved?.draftPath === draftPath ? saved.changes : undefined
  const current: TabEdits = { revision, draftPath }
  tabs.set(tabId, current)

  return {
    initial: new Map(local ?? reviewed),
    // A closed KeepAlive component can unmount after its tab has been
    // discarded or reopened. Its old instance must never repopulate the tab.
    suspend (changes: OfficeChanges) {
      if (tabs.get(tabId) !== current) return
      if (changes.size) current.changes = new Map(changes)
      else tabs.delete(tabId)
    },
    stage (changes: OfficeChanges, path: string) {
      staged.set(revision, { changes: new Map(changes), draftPath: path })
      if (tabs.get(tabId) === current) tabs.delete(tabId)
    }
  }
}

export function forgetOfficeTab (tabId: string): void {
  tabs.delete(tabId)
}

export function hasDraftEdits (key: string, draftPath: string): boolean {
  return staged.get(key)?.draftPath === draftPath
}

export function clearOfficeChanges (key: string): void {
  staged.delete(key)
  for (const [tabId, tab] of tabs) {
    if (tab.revision === key && tab.draftPath) tabs.delete(tabId)
  }
}

export function sheetTable (surface: HTMLElement, sheet: string): HTMLElement | undefined {
  return Array.from(surface.querySelectorAll<HTMLElement>('[data-office-sheet]')).find(el => el.dataset.officeSheet === sheet)
}

export function revealOfficeItem (surface: HTMLElement, element: HTMLElement): void {
  const pane = element.closest('.wb-xlsx-pane')
  if (pane) {
    const index = Array.from(surface.querySelectorAll('.wb-xlsx-pane')).indexOf(pane)
    const radio = surface.querySelectorAll<HTMLInputElement>('.wb-xlsx-radio')[index]
    if (radio) {
      radio.checked = true
      surface.querySelectorAll('.wb-xlsx-tab')[index]?.scrollIntoView({ block: 'nearest', inline: 'nearest' })
    }
  }
  element.scrollIntoView({ block: 'center', inline: 'nearest' })
}
