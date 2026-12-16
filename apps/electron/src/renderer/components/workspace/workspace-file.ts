import type { InjectionKey } from 'vue'

/** Delegate to the owning panel so opening a file also saves the conversation's preview. */
export const openWorkspaceFileKey: InjectionKey<{
  hasProject: () => boolean
  open: (path: string) => Promise<void>
}> = Symbol('openWorkspaceFile')

/** Relative message and harness paths refer to the primary root, even while previewing a sibling. */
export function workspaceFilePath (rawPath: string, rootPath?: string | null): string {
  const path = rawPath.trim().replace(/\\/g, '/')
  if (!path) return ''
  if (/^(?:[a-z]:\/|\/)/i.test(path)) return path
  if (!rootPath?.trim()) return ''
  const relative = path.replace(/^\.\//, '')
  if (!relative || relative === '.') return ''
  return rootPath.trim().replace(/[\\/]+$/, '') + '/' + relative
}
