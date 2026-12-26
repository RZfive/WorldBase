import type { LightAppSummary } from '../../../shared/lightapps'
import type { PickerApp } from './action-ref'
import type { ToolRun } from '../chat/types'

export type LightAppLink = Pick<LightAppSummary, 'id' | 'name' | 'description' | 'format'>

// Keep chat history as a pointer to the installed app. Never execute source,
// open a URL or trust a capability description from an old message.
export function lightAppResult (run: ToolRun): LightAppLink | undefined {
  if (run.name !== 'create_lightweight_app' || run.status !== 'completed') return
  const detail = Array.isArray(run.progress) && run.progress.at(-1)?.detail
  if (!detail) return
  try {
    const app = JSON.parse(detail)?.app
    if (typeof app?.id !== 'string' || !/^[a-zA-Z0-9_-]{1,64}$/.test(app.id) ||
        typeof app.name !== 'string' || !app.name.trim()) return
    const link: LightAppLink = { id: app.id, name: app.name }
    if (typeof app.description === 'string') link.description = app.description
    if (app.format === 'html' || app.format === 'tsx' || app.format === 'headless') link.format = app.format
    return link
  } catch {
    // Historical runs may only have human-readable progress.
  }
}

export function openLightApp (id: string, context?: unknown) {
  window.dispatchEvent(new CustomEvent('worldbase:open-lightapp', { detail: { id, context } }))
}

export function authorLightApp (prompt: string) {
  window.dispatchEvent(new CustomEvent('worldbase:create-lightapp', { detail: { prompt } }))
}

export function matchesLightApp (app: LightAppSummary, query: string): boolean {
  const needle = query.trim().toLowerCase()
  return !needle || [app.name, app.description, ...(app.actions ?? []).flatMap(action => [action.name, action.description])]
    .some(text => text?.toLowerCase().includes(needle))
}

export function lightAppIcon (app: PickerApp) {
  const names = app.actions?.map(a => a.name) ?? []
  if (names.includes('balance')) return 'svg:table'
  if (names.includes('listPalettes')) return 'svg:palette'
  if (names.includes('checkDuration')) return 'svg:layers'
  if (names.includes('shootDays')) return 'svg:scissors'
  if (app.format === 'headless') return 'svg:zap'
  return app.permissions?.includes('agent.run') ? 'svg:wand' : 'svg:clipboard'
}
