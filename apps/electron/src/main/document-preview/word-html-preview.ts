/**
 * Build the page and the edit locations from the same WordprocessingML tree.
 * Number every w:p before filtering (including table cells and empty paragraphs).
 * Complex fields, drawings, tracked changes and content controls are read-only.
 */
import fs from 'node:fs/promises'
import path from 'node:path'
import { DOMParser, type Element } from '@xmldom/xmldom'
import JSZip from 'jszip'
import { t } from '../i18n/main-i18n.js'
import { normalizeHex } from './color-utils.js'
import { escapeHtml, fileExists, resolveHtmlPreviewCachePath, wrapHtmlPreviewDocument, writeHtmlPreviewCache } from './preview-cache.js'

type Part = Element | undefined
type Css = Record<string, string>
const children = (node: Part, tag?: string) => Array.from(node?.children ?? []).filter(el => !tag || el.tagName === tag)
const child = (node: Part, tag: string) => children(node, tag)[0] as Part
const attr = (node: Part, key = 'val') => node?.getAttribute(`w:${key}`) ?? ''
const value = (node: Part, tag: string) => attr(child(node, tag))
const enabled = (node: Part) => !!node && !/^(0|false|off|none)$/.test(attr(node))

function number (raw: string, fallback = 0, min = 0, max = 32000): number {
  const n = Number(raw)
  return raw && Number.isFinite(n) ? Math.max(min, Math.min(n, max)) : fallback
}

function style (css: Css): string {
  const content = Object.entries(css).map(([key, value]) => `${key}:${value}`).join(';')
  return content ? ` style="${escapeHtml(content)}"` : ''
}

function shading (css: Css, props: Part): void {
  const fill = normalizeHex(attr(child(props, 'w:shd'), 'fill'))
  if (fill) css.background = `#${fill}`
}

function applyFont (css: Css, props: Part): void {
  if (!props) return
  const fonts = child(props, 'w:rFonts')
  const families = [attr(fonts, 'ascii'), attr(fonts, 'eastAsia')]
    .filter(name => /^[\p{L}\p{N} ._-]{1,80}$/u.test(name))
  if (families.length) css['font-family'] = families.map(name => `'${name}'`).join(',') + ',sans-serif'
  const size = number(value(props, 'w:sz'), 0, 8, 512)
  if (size) css['font-size'] = `${size / 2}pt`
  const color = normalizeHex(value(props, 'w:color'))
  if (color) css.color = `#${color}`
  if (child(props, 'w:b')) css['font-weight'] = enabled(child(props, 'w:b')) ? '700' : '400'
  if (child(props, 'w:i')) css['font-style'] = enabled(child(props, 'w:i')) ? 'italic' : 'normal'
  if (child(props, 'w:u') || child(props, 'w:strike')) {
    const lines = [enabled(child(props, 'w:u')) && 'underline', enabled(child(props, 'w:strike')) && 'line-through']
    css['text-decoration'] = lines.filter(Boolean).join(' ') || 'none'
  }
  const script = value(props, 'w:vertAlign')
  if (script === 'superscript' || script === 'subscript') {
    css['vertical-align'] = script === 'superscript' ? 'super' : 'sub'
    css['font-size'] = '0.76em'
  }
  shading(css, props)
  const highlight = value(props, 'w:highlight')
  if (/^(?:yellow|green|cyan|magenta|blue|red|black|white|dark(?:Blue|Cyan|Green|Red|Gray)|lightGray)$/.test(highlight)) {
    css.background = highlight
  }
}

function applyParagraph (css: Css, props: Part): void {
  if (!props) return
  const align = value(props, 'w:jc')
  if (['left', 'center', 'right', 'start', 'end'].includes(align)) css['text-align'] = align
  if (align === 'both' || align === 'distribute') css['text-align'] = 'justify'
  const spacing = child(props, 'w:spacing')
  const line = number(attr(spacing, 'line'))
  if (line) {
    css['line-height'] = ['exact', 'atLeast'].includes(attr(spacing, 'lineRule'))
      ? `${line / 20}pt`
      : String(line / 240)
  }
  const indent = child(props, 'w:ind')
  if (attr(spacing, 'before')) css['margin-top'] = `${number(attr(spacing, 'before')) / 20}pt`
  if (attr(spacing, 'after')) css['margin-bottom'] = `${number(attr(spacing, 'after')) / 20}pt`
  if (attr(indent, 'left')) css['margin-left'] = `${number(attr(indent, 'left')) / 20}pt`
  if (attr(indent, 'right')) css['margin-right'] = `${number(attr(indent, 'right')) / 20}pt`
  if (attr(indent, 'firstLine')) css['text-indent'] = `${number(attr(indent, 'firstLine')) / 20}pt`
  if (attr(indent, 'hanging')) css['text-indent'] = `-${number(attr(indent, 'hanging')) / 20}pt`
  shading(css, props)
}

function styleResolver (styles: Part) {
  const byId = new Map(children(styles, 'w:style').map(el => [attr(el, 'styleId'), el]))
  const defaultId = attr(children(styles, 'w:style').find(el => attr(el, 'type') === 'paragraph' && attr(el, 'default') === '1'), 'styleId')
  return (id: string, paragraph = false) => {
    const chain: Element[] = []
    let current = byId.get(id || (paragraph ? defaultId : ''))
    while (current && chain.length < 32 && !chain.includes(current)) {
      chain.unshift(current)
      current = byId.get(value(current, 'w:basedOn'))
    }
    return chain
  }
}

/** Keep list labels outside textContent so they never become part of a text edit. */
function listMarkers (numbering: Part) {
  const definitions = new Map(children(numbering, 'w:abstractNum').map(el => [attr(el, 'abstractNumId'), el]))
  const lists = new Map(children(numbering, 'w:num').map(el => [attr(el, 'numId'), el]))
  const counters = new Map<string, number[]>()
  return (props: Element, css: Css) => {
    const id = value(props, 'w:numId')
    if (id === '0') return ''
    const depth = Math.floor(number(value(props, 'w:ilvl'), 0, 0, 8))
    const list = lists.get(id)
    const definition = definitions.get(value(list, 'w:abstractNumId'))
    const level = children(definition, 'w:lvl').find(el => number(attr(el, 'ilvl')) === depth)
    const override = children(list, 'w:lvlOverride').find(el => number(attr(el, 'ilvl')) === depth)
    const counts = counters.get(id) ?? []
    counts.length = depth + 1
    const start = value(override, 'w:startOverride') || value(level, 'w:start')
    counts[depth] = counts[depth] == null ? number(start, 1) : counts[depth] + 1
    counters.set(id, counts)
    css['margin-left'] ||= `${(depth + 1) * 1.75}em`
    css['text-indent'] = '0'
    const format = value(level, 'w:numFmt')
    if (!format || format === 'bullet') return '•'
    if (format === 'none') return ''
    const pattern = value(level, 'w:lvlText') || `%${depth + 1}.`
    return pattern.replace(/%([1-9])/g, (_, n) => String(counts[Number(n) - 1] ?? 1))
  }
}

async function imageRenderer (zip: JSZip, rels: Part) {
  const images = new Map<string, string>()
  let remaining = 48 * 1024 * 1024
  for (const rel of children(rels, 'Relationship')) {
    if (!rel.getAttribute('Type')?.endsWith('/image') || rel.getAttribute('TargetMode') === 'External') continue
    const target = rel.getAttribute('Target') ?? ''
    const entry = target.startsWith('/') ? target.slice(1) : path.posix.join('word', target)
    const match = /^word\/media\/[^/]+\.(png|jpe?g|gif|webp|bmp)$/i.exec(entry)
    if (!match || remaining <= 0) continue
    const bytes = await zip.file(entry)?.async('nodebuffer')
    if (!bytes || bytes.length > Math.min(6 * 1024 * 1024, remaining)) continue
    const format = match[1].toLowerCase().replace(/^jpg$/, 'jpeg')
    images.set(rel.getAttribute('Id') || '', `data:image/${format};base64,${bytes.toString('base64')}`)
    remaining -= bytes.length
  }
  let outputBudget = 64 * 1024 * 1024
  return (drawing: Element) => {
    const id = drawing.getElementsByTagName('a:blip')[0]?.getAttribute('r:embed')
      || drawing.getElementsByTagName('v:imagedata')[0]?.getAttribute('r:id')
    const src = id && images.get(id)
    const meta = drawing.getElementsByTagName('wp:docPr')[0]
    const alt = escapeHtml(meta?.getAttribute('descr') || meta?.getAttribute('name') || '')
    if (!src || src.length > outputBudget) {
      return `<span class="wb-docx-missing">[${alt || escapeHtml(t('mainDialog.unsupportedImageData'))}]</span>`
    }
    outputBudget -= src.length
    const width = number(drawing.getElementsByTagName('wp:extent')[0]?.getAttribute('cx') || '', 0, 0, 50000000)
    return `<img src="${src}" alt="${alt}"${width ? ` style="width:${width / 12700}pt"` : ''}>`
  }
}

function plainParagraph (paragraph: Element): boolean {
  return children(paragraph).every(node => {
    if (['w:pPr', 'w:proofErr', 'w:bookmarkStart', 'w:bookmarkEnd'].includes(node.tagName)) return true
    return node.tagName === 'w:r' && !enabled(child(child(node, 'w:rPr'), 'w:vanish')) &&
      children(node).every(part => ['w:rPr', 'w:t', 'w:lastRenderedPageBreak'].includes(part.tagName))
  })
}

function paragraphLocations (document: Element): Map<Element, number> {
  // Complex fields (notably a generated table of contents) can span multiple
  // paragraphs. Their cached output must not be edited as ordinary body text.
  const locations = new Map<Element, number>()
  let depth = 0
  let index = 0
  for (const node of Array.from(document.getElementsByTagName('*'))) {
    if (node.tagName === 'w:p') {
      if (depth === 0) locations.set(node, index)
      index++
    } else if (node.tagName === 'w:fldChar') {
      const type = attr(node, 'fldCharType')
      if (type === 'begin') depth++
      if (type === 'end' && depth) depth--
    }
  }
  return locations
}

function pageStyle (section: Part): string {
  const size = child(section, 'w:pgSz')
  const width = number(attr(size, 'w'), 11906, 2000)
  const height = number(attr(size, 'h'), 16838, 2000)
  const margins = child(section, 'w:pgMar')
  const padding = ['top', 'right', 'bottom', 'left'].map(side =>
    `min(14%, ${number(attr(margins, side), 1200) / 20}pt)`
  )
  return style({ width: `min(100%, ${width / 20}pt)`, 'aspect-ratio': `${width}/${height}`, padding: padding.join(' ') })
}

async function renderWord (zip: JSZip): Promise<string> {
  async function readPart (name: string): Promise<Part> {
    const xml = await zip.file(`word/${name}`)?.async('string')
    if (!xml) return
    return new DOMParser().parseFromString(xml, 'application/xml').documentElement ?? undefined
  }
  const document = await readPart('document.xml')
  const body = child(document, 'w:body')
  if (!document || !body) throw new Error('The DOCX file is missing word/document.xml or w:body')
  const paragraphs = paragraphLocations(document)
  const styles = await readPart('styles.xml')
  const resolve = styleResolver(styles)
  const defaults = child(styles, 'w:docDefaults')
  const font: Css = {}
  applyFont(font, child(child(defaults, 'w:rPrDefault'), 'w:rPr'))
  const markerFor = listMarkers(await readPart('numbering.xml'))
  const image = await imageRenderer(zip, await readPart('_rels/document.xml.rels'))

  const pageBreak = '<br data-word-page>'
  function wrapInline (content: string, attributes: string): string {
    return content.split(pageBreak).map(part => part ? `<span${attributes}>${part}</span>` : '').join(pageBreak)
  }

  function inline (el: Element): string {
    switch (el.tagName) {
      case 'w:t':
      case 'm:t': return escapeHtml(el.textContent ?? '')
      case 'w:cr':
      case 'w:br': return attr(el, 'type') === 'page' ? pageBreak : '<br>'
      case 'w:tab': return '\t'
      case 'w:noBreakHyphen': return '‑'
      case 'w:softHyphen': return '&shy;'
      case 'w:del':
      case 'w:moveFrom':
      case 'w:pPr':
      case 'w:rPr': return ''
      case 'mc:AlternateContent': return children(child(el, 'mc:Choice') ?? child(el, 'mc:Fallback')).map(inline).join('')
      case 'w:drawing':
      case 'w:pict': {
        const textBox = el.getElementsByTagName('w:txbxContent')[0]
        if (textBox) return children(textBox, 'w:p').map(inline).join('<br>')
        return image(el)
      }
      case 'w:r': {
        const props = child(el, 'w:rPr')
        if (enabled(child(props, 'w:vanish'))) return ''
        const css: Css = {}
        for (const entry of resolve(value(props, 'w:rStyle'))) applyFont(css, child(entry, 'w:rPr'))
        applyFont(css, props)
        const content = children(el).map(inline).join('')
        return Object.keys(css).length ? wrapInline(content, style(css)) : content
      }
      case 'w:hyperlink': return wrapInline(children(el).map(inline).join(''), ' class="wb-docx-link"')
      default: return children(el).map(inline).join('')
    }
  }

  function paragraph (node: Element, editable: boolean): string {
    const props = child(node, 'w:pPr')
    const id = value(props, 'w:pStyle')
    const chain = resolve(id, true)
    const name = value(chain.at(-1), 'w:name')
    const heading = /(?:heading|标题)\s*([1-6])/i.exec(`${id} ${name}`)
    const tag = heading ? `h${heading[1]}` : /^(title|标题)$/i.test(id) ? 'h1' : 'p'
    const css: Css = {}
    let list: Part
    for (const entry of chain) {
      const paragraphStyle = child(entry, 'w:pPr')
      applyParagraph(css, paragraphStyle)
      applyFont(css, child(entry, 'w:rPr'))
      list = child(paragraphStyle, 'w:numPr') ?? list
    }
    applyParagraph(css, props)
    list = child(props, 'w:numPr') ?? list
    const marker = list && markerFor(list, css)
    const index = paragraphs.get(node)
    const anchor = editable && index != null && plainParagraph(node) ? ` data-office-paragraph="${index}"` : ''
    const label = marker ? ` data-marker="${escapeHtml(marker)}"` : ''
    const parts = inline(node).split(pageBreak)
    return parts.map((part, i) => {
      if (parts.length > 1 && !part) return ''
      return `<${tag}${anchor}${i ? '' : label}${style(css)}>${part}</${tag}>`
    }).join(pageBreak)
  }

  function table (node: Element, editable: boolean): string {
    const widths = children(child(node, 'w:tblGrid'), 'w:gridCol').map(col => number(attr(col, 'w')))
    const total = widths.reduce((sum, width) => sum + width, 0)
    const cols = total ? `<colgroup>${widths.map(width => `<col style="width:${width / total * 100}%">`).join('')}</colgroup>` : ''
    interface Cell { width: number; height: number; css: Css; html: string }
    const merged = new Map<number, Cell>()
    const rows = children(node, 'w:tr').map(row => {
      const cells: Cell[] = []
      let column = 0
      for (const el of children(row, 'w:tc')) {
        const props = child(el, 'w:tcPr')
        const width = Math.floor(number(value(props, 'w:gridSpan'), 1, 1, 1000))
        const merge = child(props, 'w:vMerge')
        const above = merged.get(column)
        if (merge && attr(merge) !== 'restart' && above?.width === width) {
          above.height++
          if (el.getElementsByTagName('w:t').length || el.getElementsByTagName('w:drawing').length) above.html += blocks(el, false)
        } else {
          const css: Css = {}
          shading(css, props)
          const align = value(props, 'w:vAlign')
          if (align === 'center' || align === 'bottom') css['vertical-align'] = align === 'center' ? 'middle' : 'bottom'
          const cell = { width, height: 1, css, html: blocks(el, editable) }
          cells.push(cell)
          if (merge) merged.set(column, cell)
          else merged.delete(column)
        }
        column += width
      }
      return cells
    })
    const body = rows.map(row => '<tr>' + row.map(cell => {
      const span = (cell.width > 1 ? ` colspan="${cell.width}"` : '') + (cell.height > 1 ? ` rowspan="${cell.height}"` : '')
      return `<td${span}${style(cell.css)}>${cell.html}</td>`
    }).join('') + '</tr>').join('')
    return `<table>${cols}<tbody>${body}</tbody></table>`
  }

  function blocks (container: Element, editable: boolean): string {
    return children(container).map(node => {
      if (node.tagName === 'w:p') return paragraph(node, editable)
      if (node.tagName === 'w:tbl') return table(node, editable)
      if (['w:sdt', 'w:sdtContent', 'w:customXml', 'w:ins'].includes(node.tagName)) return blocks(node, false)
      return ''
    }).join('')
  }

  // Paginate only at explicit breaks. Continuous text can reflow with the panel.
  const pages: string[] = []
  let content = ''
  const section = child(body, 'w:sectPr')
  function flush (layout = section) {
    if (content) pages.push(`<article class="wb-docx-page"${pageStyle(layout)}>${content}</article>`)
    content = ''
  }
  for (const node of children(body)) {
    if (node.tagName === 'w:p') {
      const props = child(node, 'w:pPr')
      if (enabled(child(props, 'w:pageBreakBefore'))) flush()
      const parts = paragraph(node, true).split(pageBreak)
      for (const [index, part] of parts.entries()) {
        if (index) flush()
        content += part
      }
      const layout = child(props, 'w:sectPr')
      if (layout && value(layout, 'w:type') !== 'continuous') flush(layout)
    } else if (node.tagName === 'w:tbl') content += table(node, true)
    else if (['w:sdt', 'w:customXml', 'w:ins'].includes(node.tagName)) content += blocks(node, false)
  }
  flush()
  if (!pages.length) {
    content = t('mainDialog.emptyDocumentPreviewText')
    flush()
  }
  return `<div class="wb-docx" data-preview-kind="word"${style(font)}>${pages.join('')}</div>`
}

const WORD_CSS = `
.wb-docx{font:12pt/1.55 "Cambria","Songti SC","SimSun",serif;color:#192336;overflow-wrap:anywhere;tab-size:4}
.wb-docx-page{margin:0 auto;background:#fff;box-sizing:border-box;box-shadow:0 1px 4px #1e293b20;display:flow-root}
.wb-docx-page+.wb-docx-page{margin-top:18px}
.wb-docx-page :is(p,h1,h2,h3,h4,h5,h6){white-space:pre-wrap;min-height:1lh}
.wb-docx-page p{margin:0 0 .55em}
.wb-docx-page :is(h1,h2,h3,h4,h5,h6){margin:1.1em 0 .55em;line-height:1.3;font-weight:700}
.wb-docx-page h1{font-size:1.85em}.wb-docx-page h2{font-size:1.45em}.wb-docx-page h3{font-size:1.2em}
.wb-docx-page>:first-child{margin-top:0}
.wb-docx-page [data-marker]{position:relative}
.wb-docx-page [data-marker]::before{content:attr(data-marker);position:absolute;right:calc(100% + .55em);color:inherit;white-space:nowrap}
.wb-docx-page table{border-collapse:collapse;table-layout:fixed;width:100%;margin:.6em 0}
.wb-docx-page td{border:1px solid #b9c4cf;padding:4px 7px;vertical-align:top}
.wb-docx-page td p{margin:0}
.wb-docx-page img{display:inline-block;max-width:100%;height:auto;vertical-align:bottom}
.wb-docx-link{color:#1f55a5;text-decoration:underline}.wb-docx-missing{color:#64748b;font-size:.9em}`

export async function buildWordHtmlPreview (filePath: string): Promise<string> {
  const outputPath = await resolveHtmlPreviewCachePath(filePath)
  if (await fileExists(outputPath)) return outputPath
  const zip = await JSZip.loadAsync(await fs.readFile(filePath))
  const body = await renderWord(zip)
  await writeHtmlPreviewCache(outputPath, wrapHtmlPreviewDocument(path.basename(filePath), body, WORD_CSS))
  return outputPath
}
