import { isImageFilePath } from './image-file-types.js'
import { textDocumentType } from './text-document.js'
import { classifyWorkFile } from './work-file-kind.js'

export interface LocalFileRequest {
  path: string
  rootPath?: string
  rootName?: string
  additionalRoots?: string[]
  writtenPaths?: string[]
  /** Recorded outputs have an exact location. Never substitute another file. */
  exact?: boolean
  /** Local links inside a Markdown document start in its own directory. */
  relativeTo?: string
  includeArchive?: boolean
}

export interface LocalFileResult {
  filePath: string
  kind: 'file' | 'directory' | 'missing'
  size?: number
  mtimeMs?: number
  archive?: { count: number; entries: Array<{ name: string; size: number }> } | null
}

export type LocalFileAction = 'open' | 'reveal' | 'preview' | 'copy' | 'lightapp'

export function isWorkbenchFile (path: string): boolean {
  return !!textDocumentType(path) || isImageFilePath(path) || /\.(?:pdf|docx?|xlsx?|pptx?)$/i.test(path)
}

export function isBinaryOutput (path: string): boolean {
  return (classifyWorkFile(path) === 'asset' && !/\.lock$/i.test(path)) ||
    /\.(?:xz|m4v|opus|heic|tif|psd|epub|pages|numbers|key|bin|exe|dmg|pkg|msi|apk|odt|ods|odp)$/i.test(path)
}

// Allow common output formats, never applications, shortcuts or scripts.
// The main process also checks the actual target of symbolic links.
export function canOpenLocally (filePath: string): boolean {
  return isWorkbenchFile(filePath) ||
    /\.(?:zip|rar|7z|tar|gz|tgz|bz2|xz|mp[34]|m4[av]|mov|avi|mkv|webm|wav|aac|flac|ogg|opus|heic|tiff?|psd|epub|pages|numbers|key|rtf|odt|ods|odp|json|xml|html?|log|ya?ml)$/i.test(filePath)
}

// Markdown destinations are URL-encoded by Marked. Split off URL syntax
// before decoding once, so %23, %3F and literal %25xx survive as file names.
// Never apply URL decoding to actual filesystem paths from tool results.
export function localFileHref (href: string): string | null {
  if (/^\s*(?:https?|data|blob|mailto|javascript|vbscript):/i.test(href)) return null
  let value = href.trim().split(/[?#]/, 1)[0]
  if (!value || /[\0\r\n]/.test(value)) return null
  const file = /^file:/i.test(value)
  const sandbox = /^sandbox:\//i.test(value)
  if (file) {
    try {
      const url = new URL(value)
      if (url.host && url.host !== 'localhost') return null
      value = url.pathname
    } catch { return null }
  } else if (sandbox) {
    value = value.slice('sandbox:'.length)
  }
  try { value = decodeURIComponent(value) } catch { /* Unescaped percent in a filename. */ }
  value = value.replace(/\\/g, '/').replace(/^\/([a-z]:\/)/i, '$1')
  if (!value || /[\0\r\n]/.test(value) || value.startsWith('//')) return null
  if (/^[a-z][a-z0-9+.-]*:/i.test(value) && !/^[a-z]:\//i.test(value)) return null
  value = value.replace(/:\d+(?::\d+)?$/, '')
  if (!file && !sandbox && !/^(?:\/|~\/|[a-z]:\/)/i.test(value) &&
      !/\.[a-z0-9]{1,12}$/i.test(value) && !/(?:^|\/)(?:Makefile|Dockerfile|LICENSE|README)$/i.test(value)) return null
  return sandbox ? 'sandbox:' + value : value
}
