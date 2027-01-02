const ELECTRON_STUB_URL = 'data:text/javascript,' + encodeURIComponent([
  'export const app = { getLocale: () => "en-US", getPath: () => "/tmp", getAppPath: () => process.cwd(), getVersion: () => "1.0.0" }',
  'export const shell = {}',
  'export const dialog = {}',
  'export const BrowserWindow = class {}',
  'export const screen = {}',
  'export const ipcMain = { handle: () => {} }',
  'export default null'
].join('\n'))

export async function resolve (specifier, context, nextResolve) {
  // Mirror Vite's dedupe so package composables and the host renderer share reactivity.
  if (specifier === 'vue' && context.parentURL?.includes('/packages/creative-canvas/')) {
    return nextResolve(specifier, { ...context, parentURL: import.meta.url })
  }
  if (specifier === 'electron') {
    return { url: ELECTRON_STUB_URL, shortCircuit: true }
  }

  if (specifier.startsWith('.')) {
    try {
      const resolved = await nextResolve(specifier, context)
      // Vite accepts plain JSON imports, but Node's ESM loader needs a type.
      if (resolved.format === 'json' && !context.importAttributes?.type) {
        return { ...resolved, importAttributes: { ...context.importAttributes, type: 'json' } }
      }
      return resolved
    } catch (error) {
      const candidates = specifier.endsWith('.js')
        ? [specifier.slice(0, -'.js'.length) + '.ts']
        : [`${specifier}.ts`, `${specifier}.js`]
      for (const candidate of candidates) {
        try {
          return await nextResolve(candidate, context)
        } catch {
          // try the next candidate
        }
      }
      throw error
    }
  }

  return nextResolve(specifier, context)
}
