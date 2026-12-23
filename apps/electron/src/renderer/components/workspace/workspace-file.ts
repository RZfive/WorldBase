import type { InjectionKey } from 'vue'
import { localFileHref } from '../../../shared/local-file-link.js'

export interface FileLinkOptions {
  menu?: boolean
  messageId?: string
  exact?: boolean
  relativeTo?: string
  writtenPaths?: string[]
  fromDiff?: boolean
}

/** Delegate to the owning panel so opening a file also saves the conversation's preview. */
export const openWorkspaceFileKey: InjectionKey<{
  hasProject: () => boolean
  open: (path: string) => Promise<void>
  follow: (path: string, options?: FileLinkOptions) => Promise<void>
}> = Symbol('openWorkspaceFile')

export function messageFilePath (target: Element): string | null {
  const trigger = target.closest('[data-file-path], .markdown-body a[href]')
  if (!trigger) return null
  return trigger.getAttribute('data-file-path')?.trim() || localFileHref(trigger.getAttribute('href') || '')
}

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
