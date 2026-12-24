import { isToolPreviewId, TOOL_PREVIEW_PREFIX } from '../../../../shared/tool-run-details.js'
import type { ChatContentPart, ChatImage, ToolRun } from '../types'

export type ImageSelection = { images: ChatImage[]; index: number }
export type MarkdownImageGroup = { target: HTMLElement; images: ChatImage[] }

/** Use only sanitized, standalone images. Preserve links, captions, code and
 * the existing explicit click-to-open policy for local filesystem paths. */
export function extractMarkdownImageGroups (root: HTMLElement): MarkdownImageGroup[] {
  const groups: MarkdownImageGroup[] = []
  for (const paragraph of root.querySelectorAll('p:has(> img[src])')) {
    if (paragraph.textContent?.trim() || paragraph.querySelector(':scope > :not(img[src], br)')) continue
    const images = Array.from(paragraph.querySelectorAll('img'), img => ({
      url: img.getAttribute('src') || '', title: img.alt || img.title
    }))
    if (!images.every(image => /^(?:https?:\/\/|data:image\/)/i.test(image.url))) continue
    const previous = groups.at(-1)
    if (previous && paragraph.previousElementSibling === previous.target) {
      previous.images.push(...images)
      paragraph.remove()
    } else {
      const target = root.ownerDocument.createElement('div')
      target.className = 'markdown-image-group'
      paragraph.replaceWith(target)
      groups.push({ target, images })
    }
  }
  return groups
}

/** Keep part positions for the conversation-wide lightbox. Whitespace between
 * images is formatting, but text, quotes and other parts stay in place. */
export function groupImageParts<T extends ChatContentPart & { quotes?: unknown[] }> (parts: T[]) {
  type Item = { part: T; partIndex: number; images?: Array<ChatImage & { partIndex: number }> }
  const items: Item[] = []
  let group: Item['images']
  parts.forEach((part, partIndex) => {
    if (part.type === 'image_url' && part.image_url?.url) {
      if (!group) {
        group = []
        items.push({ part, partIndex, images: group })
      }
      group.push({ url: part.image_url.url, partIndex })
    } else if (part.type !== 'text' || part.text?.trim() || part.quotes?.length) {
      group = undefined
      items.push({ part, partIndex })
    }
  })
  return items
}

export function toolPreviewImage (run: ToolRun, screenshotTitle: string): ChatImage | undefined {
  if (run.status !== 'completed' || !isToolPreviewId(run.previewId)) return
  if (run.name !== 'view_image' && run.name !== 'read_current_page') return
  const base = TOOL_PREVIEW_PREFIX + run.previewId
  return {
    url: base + '/full',
    thumbnail: base + '/thumb',
    title: run.name === 'read_current_page' ? screenshotTitle : run.summary
  }
}
