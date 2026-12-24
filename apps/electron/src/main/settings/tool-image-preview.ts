import { constants } from 'node:fs'
import { lstat, open } from 'node:fs/promises'
import path from 'node:path'
import { isToolPreviewId, TOOL_PREVIEW_PREFIX } from '../../shared/tool-run-details.js'
import { generateThumbnail } from './image-thumbnailer.js'

const mimeTypes: Record<string, string> = { png: 'image/png', jpg: 'image/jpeg', webp: 'image/webp', gif: 'image/gif' }

/** Read only the bounded snapshots written by the harness. Never resolve a
 * renderer-supplied path, or re-read a workspace file that may have changed. */
export async function readToolImagePreview (userData: string, url: string) {
  if (!url.startsWith(TOOL_PREVIEW_PREFIX)) return null
  const [id, variant, extra] = url.slice(TOOL_PREVIEW_PREFIX.length).split('/')
  if (!isToolPreviewId(id) || (variant !== 'thumb' && variant !== 'full') || extra !== undefined) return null
  const root = path.join(userData, 'tool-results')
  try {
    if (!(await lstat(root)).isDirectory()) return null
    const file = path.join(root, 'preview_' + id)
    if (!(await lstat(file)).isFile()) return null
    const handle = await open(file, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0))
    try {
      const stat = await handle.stat()
      if (!stat.isFile() || !stat.size || stat.size > 10 * 1024 * 1024) return null
      const buffer = await handle.readFile()
      if (variant === 'thumb') {
        const thumb = await generateThumbnail(buffer)
        if (thumb) return { buffer: thumb.buffer, mimeType: 'image/webp' }
      }
      return { buffer, mimeType: mimeTypes[path.extname(id).slice(1)] }
    } finally {
      await handle.close()
    }
  } catch {
    // The harness expires tool results independently of the conversation.
    return null
  }
}
