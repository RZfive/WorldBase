import type { InjectionKey } from 'vue'
import type { LightAppSummary } from '../../../shared/lightapps'

export interface LightAppFileContext {
  surface: 'files'
  fileName: string
  type: string
  text?: string
  truncated?: boolean
}

export const lightAppPickerKey: InjectionKey<(context: LightAppFileContext) => void> = Symbol('pick light app')

export function supportsLightAppSurface (app: LightAppSummary, surface: 'workspace' | 'files') {
  return app.enabled !== false && app.surfaces?.includes(surface) === true
}

// Only names and explicitly selected text may leave the file view. Count
// bytes after JSON escaping so control characters cannot exceed the limit.
export function lightAppFileContext (path: string, text?: string): LightAppFileContext {
  const fileName = (path.split(/[\\/]/).pop() || '').slice(0, 255)
  const type = fileName.match(/\.([a-z0-9]{1,20})$/i)?.[1].toLowerCase() ?? ''
  const context: LightAppFileContext = { surface: 'files', fileName, type }
  if (!text) return context

  const encoder = new TextEncoder()
  const limit = 50000
  const fits = (value: LightAppFileContext) => encoder.encode(JSON.stringify(value)).length <= limit
  if (text.length <= limit && fits({ ...context, text })) return { ...context, text }

  const characters = Array.from(text.slice(0, limit))
  let low = 0
  let high = characters.length
  while (low < high) {
    const end = Math.ceil((low + high) / 2)
    if (fits({ ...context, text: characters.slice(0, end).join(''), truncated: true })) low = end
    else high = end - 1
  }
  return { ...context, text: characters.slice(0, low).join(''), truncated: true }
}
