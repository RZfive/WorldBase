/**
 * PowerPoint (pptx) → self-contained HTML preview generator.
 *
 * Renders decks produced by any authoring tool (PowerPoint, WPS, LibreOffice,
 * Keynote export, or this app's officegen writer) by walking the OOXML parts:
 * slide order from presentation.xml, placeholder geometry inherited through the
 * slideLayout → slideMaster chain, theme colours resolved against the related theme
 * (with lumMod/lumOff/tint/shade transforms), grouped shapes recursed with
 * their child coordinate systems, images inlined as data URLs, and tables from
 * a:tbl. Basic cached column/bar/line charts render as SVG, unsupported chart
 * types, SmartArt and OLE degrade to labelled placeholders.
 *
 * Slides are laid out as aspect-correct canvases scaled purely with CSS
 * container-query units (cqw), so the output has no scripts and survives the
 * renderer's sanitizer. Like the Word/Excel previews the HTML is cached on
 * disk keyed by path/size/mtime and restores instantly after a restart.
 */
import JSZip from 'jszip'
import { createHash } from 'node:crypto'
import fs from 'node:fs/promises'
import path from 'node:path'
import { loadPresentation, loadRels, zipXml } from '../document-workbench/pptx-package.js'
import { t } from '../i18n/main-i18n.js'
import { applyPptxColorMods, normalizeHex, type PptxColorMods } from './color-utils.js'
import {
  escapeHtml,
  fileExists,
  resolveHtmlPreviewCachePath,
  writeHtmlPreviewCache,
  wrapHtmlPreviewDocument
} from './preview-cache.js'

type XmlElement = import('@xmldom/xmldom').Element
type XmlNode = import('@xmldom/xmldom').Node
type XmlDocument = import('@xmldom/xmldom').Document

const EMU_PER_PT = 12700
const DEFAULT_SLIDE_W = 9144000
const DEFAULT_SLIDE_H = 6858000
const MAX_SLIDES = 500
const MAX_IMAGE_BYTES = 6 * 1024 * 1024
const MAX_TOTAL_IMAGE_BYTES = 48 * 1024 * 1024
const CJK_PATTERN = /[\u3400-\u9fff\uf900-\ufaff\u3000-\u303f]/
const COLOR_TAGS = new Set(['srgbClr', 'schemeClr', 'sysClr'])

type ThemePalette = Record<string, string>
type Transform = (xfrm: Xfrm) => Xfrm

interface Xfrm {
  x: number
  y: number
  cx: number
  cy: number
  rot?: number
}

interface PhRef {
  type: string
  idx: string
}

interface RunSpec {
  text: string
  bold?: boolean
  italic?: boolean
  underline?: boolean
  strike?: boolean
  color?: string
  sizePt?: number
  fontFamily?: string
}

interface ParaSpec {
  sourceIndex?: number
  sizePt?: number
  runs: RunSpec[]
  align?: 'left' | 'center' | 'right'
  bullet?: string
  bulletNumber?: number
  indentEmu?: number
  lineRatio?: number
}

interface CategoryDefaults {
  sizePt?: number
  bold?: boolean
  color?: string
}

interface BodyInsets {
  l: number
  t: number
  r: number
  b: number
}

interface SlideRenderContext {
  zip: JSZip
  paragraphIndexes?: Map<XmlElement, number>
  palette: ThemePalette
  slideW: number
  slideH: number
  rels: Map<string, string>
  layout: XmlDocument | null
  master: XmlDocument | null
  masterTextStyles: Map<string, Map<number, CategoryDefaults>> | null
  imageClasses: Map<string, string | null>
  imageRules: string[]
  imageBudget: { remaining: number }
}

// ---------------------------------------------------------------------------
// DOM helpers (namespace-agnostic)
// ---------------------------------------------------------------------------

function localName (node: XmlNode): string {
  const name = node.nodeName
  const idx = name.indexOf(':')
  return idx >= 0 ? name.slice(idx + 1) : name
}

function childEl (parent: XmlNode | null, name: string): XmlElement | null {
  if (!parent) return null
  for (let node = parent.firstChild; node; node = node.nextSibling) {
    if (node.nodeType === 1 && localName(node) === name) return node as XmlElement
  }
  return null
}

function childEls (parent: XmlNode | null, name: string): XmlElement[] {
  const result: XmlElement[] = []
  if (!parent) return result
  for (let node = parent.firstChild; node; node = node.nextSibling) {
    if (node.nodeType === 1 && localName(node) === name) result.push(node as XmlElement)
  }
  return result
}

/** All direct element children regardless of local name. */
function allChildEls (parent: XmlNode | null): XmlElement[] {
  const result: XmlElement[] = []
  if (!parent) return result
  for (let node = parent.firstChild; node; node = node.nextSibling) {
    if (node.nodeType === 1) result.push(node as XmlElement)
  }
  return result
}

function descendantEl (parent: XmlElement | null, name: string): XmlElement | null {
  if (!parent) return null
  const found = parent.getElementsByTagName('*')
  for (let i = 0; i < found.length; i++) {
    if (localName(found[i]) === name) return found[i]
  }
  return null
}

function attrStr (el: XmlElement | null, name: string): string | undefined {
  if (!el) return undefined
  const value = el.getAttribute(name)
  return value === '' || value === null ? undefined : value
}

function attrNum (el: XmlElement | null, name: string): number | undefined {
  const value = attrStr(el, name)
  if (value === undefined) return undefined
  const parsed = Number(value)
  return Number.isFinite(parsed) ? parsed : undefined
}

function elText (el: XmlElement | null): string {
  return el?.textContent ?? ''
}

// ---------------------------------------------------------------------------
// Theme / colour resolution
// ---------------------------------------------------------------------------

function parseThemePalette (themeXml: XmlDocument | null): ThemePalette {
  const palette: ThemePalette = {}
  const scheme = descendantEl(themeXml?.documentElement ?? null, 'clrScheme')
  if (!scheme) return palette
  const slots = ['dk1', 'lt1', 'dk2', 'lt2', 'accent1', 'accent2', 'accent3', 'accent4', 'accent5', 'accent6', 'hlink', 'folHlink']
  for (const slot of slots) {
    const entry = childEl(scheme, slot)
    if (!entry) continue
    const hex = normalizeHex(
      attrStr(childEl(entry, 'srgbClr'), 'val') ??
      attrStr(childEl(entry, 'sysClr'), 'lastClr') ?? ''
    )
    if (hex) palette[slot] = hex
  }
  return palette
}

function resolveSchemeName (palette: ThemePalette, name: string): string | undefined {
  if (Object.hasOwn(palette, name)) return palette[name]
  const aliases: Record<string, string> = { tx1: 'dk1', bg1: 'lt1', tx2: 'dk2', bg2: 'lt2', phClr: 'accent1' }
  const aliased = Object.hasOwn(aliases, name) ? aliases[name] : undefined
  return aliased ? palette[aliased] : undefined
}

function modsOf (colorEl: XmlElement): PptxColorMods {
  const mods: PptxColorMods = {}
  for (const mod of allChildEls(colorEl)) {
    const name = localName(mod)
    const value = attrNum(mod, 'val')
    if (value === undefined) continue
    if (name === 'lumMod') mods.lumMod = value / 100000
    else if (name === 'lumOff') mods.lumOff = value / 100000
    else if (name === 'tint') mods.tint = value / 100000
    else if (name === 'shade') mods.shade = value / 100000
    else if (name === 'satMod') mods.satMod = value / 100000
  }
  return mods
}

/** Parses a colour element (srgbClr / schemeClr / sysClr) with its transforms; returns raw RRGGBB. */
function parseColorEl (colorEl: XmlElement, palette: ThemePalette): string | undefined {
  const tag = localName(colorEl)
  let base: string | undefined
  if (tag === 'srgbClr' || tag === 'sysClr') {
    base = normalizeHex(attrStr(colorEl, 'val') ?? '') ?? normalizeHex(attrStr(colorEl, 'lastClr') ?? '') ?? undefined
  } else if (tag === 'schemeClr') {
    base = resolveSchemeName(palette, attrStr(colorEl, 'val') ?? '')
  }
  if (!base) return undefined
  const mods = modsOf(colorEl)
  return Object.keys(mods).length ? applyPptxColorMods(base, mods) : base
}

/** First explicit colour under a fill container (solidFill / gradFill first stop); raw RRGGBB. */
function solidColorUnder (container: XmlElement | null, palette: ThemePalette): string | undefined {
  if (!container) return undefined
  const scan = (el: XmlElement): string | undefined => {
    const found = el.getElementsByTagName('*')
    for (let i = 0; i < found.length; i++) {
      if (COLOR_TAGS.has(localName(found[i]))) return parseColorEl(found[i], palette)
    }
    return undefined
  }
  for (const node of Array.from(container.childNodes)) {
    if (node.nodeType !== 1) continue
    const el = node as XmlElement
    const tag = localName(el)
    if (COLOR_TAGS.has(tag)) return parseColorEl(el, palette)
    if (tag === 'solidFill' || tag === 'gradFill' || tag === 'pattFill') return scan(el)
  }
  return undefined
}

// ---------------------------------------------------------------------------
// geometry / placeholders
// ---------------------------------------------------------------------------

const identityTransform: Transform = xfrm => xfrm

function composeGroupTransform (
  outer: Transform,
  group: Xfrm,
  chOff: { x: number; y: number },
  chExt: { cx: number; cy: number }
): Transform {
  const scaleX = chExt.cx > 0 ? group.cx / chExt.cx : 1
  const scaleY = chExt.cy > 0 ? group.cy / chExt.cy : 1
  return xfrm => outer({
    x: group.x + (xfrm.x - chOff.x) * scaleX,
    y: group.y + (xfrm.y - chOff.y) * scaleY,
    cx: xfrm.cx * scaleX,
    cy: xfrm.cy * scaleY,
    rot: xfrm.rot
  })
}

function parseXfrm (container: XmlElement | null): Xfrm | null {
  const xfrm = childEl(container, 'xfrm')
  if (!xfrm) return null
  const off = childEl(xfrm, 'off')
  const ext = childEl(xfrm, 'ext')
  if (!off && !ext) return null
  const rotRaw = attrNum(xfrm, 'rot')
  return {
    x: attrNum(off, 'x') ?? 0,
    y: attrNum(off, 'y') ?? 0,
    cx: attrNum(ext, 'cx') ?? 0,
    cy: attrNum(ext, 'cy') ?? 0,
    rot: rotRaw !== undefined ? rotRaw / 60000 : undefined
  }
}

function readPh (el: XmlElement): PhRef | null {
  const ph = descendantEl(el, 'ph')
  if (!ph) return null
  return { type: attrStr(ph, 'type') ?? 'body', idx: attrStr(ph, 'idx') ?? '0' }
}

const SAME_PLACEHOLDER_TYPES = new Set(['title', 'ctrTitle'])

/** Placeholder geometry lookup across the layout and master spTrees. */
function inheritPhXfrm (ph: PhRef | null, ctx: SlideRenderContext): Xfrm | null {
  if (!ph) return null
  for (const doc of [ctx.layout, ctx.master]) {
    const spTree = descendantEl(doc?.documentElement ?? null, 'spTree')
    if (!spTree) continue
    for (const sp of allChildEls(spTree)) {
      const tag = localName(sp)
      if (tag !== 'sp' && tag !== 'pic' && tag !== 'graphicFrame' && tag !== 'cxnSp') continue
      const candidate = readPh(sp)
      if (!candidate) continue
      const typeMatches = candidate.type === ph.type ||
        (SAME_PLACEHOLDER_TYPES.has(ph.type) && SAME_PLACEHOLDER_TYPES.has(candidate.type)) ||
        (ph.type === 'body' && candidate.type === 'obj' && candidate.idx === ph.idx)
      if (!typeMatches || candidate.idx !== ph.idx) continue
      const xfrm = parseXfrm(descendantEl(sp, 'spPr'))
      if (xfrm) return xfrm
    }
  }
  return null
}

function phCategory (ph: PhRef | null): 'title' | 'body' | 'other' {
  const type = ph?.type ?? 'body'
  if (type === 'title' || type === 'ctrTitle') return 'title'
  if (type === 'dt' || type === 'ftr' || type === 'sldNum') return 'other'
  return 'body'
}

function parseMasterTextStyles (
  master: XmlDocument | null,
  palette: ThemePalette
): Map<string, Map<number, CategoryDefaults>> | null {
  if (!master) return null
  const txStyles = descendantEl(master.documentElement, 'txStyles')
  if (!txStyles) return null
  const result = new Map<string, Map<number, CategoryDefaults>>()
  const categories: Array<{ key: string; tag: string }> = [
    { key: 'title', tag: 'titleStyle' },
    { key: 'body', tag: 'bodyStyle' },
    { key: 'other', tag: 'otherStyle' }
  ]
  for (const { key, tag } of categories) {
    const styleEl = childEl(txStyles, tag)
    if (!styleEl) continue
    const levels = new Map<number, CategoryDefaults>()
    for (let level = 0; level <= 8; level++) {
      const lvlPr = childEl(styleEl, `lvl${level + 1}pPr`)
      const defRPr = childEl(lvlPr, 'defRPr')
      if (!defRPr) continue
      const sizeRaw = attrNum(defRPr, 'sz')
      const defaults: CategoryDefaults = {}
      if (sizeRaw !== undefined) defaults.sizePt = sizeRaw / 100
      if (attrStr(defRPr, 'b') === '1') defaults.bold = true
      const color = solidColorUnder(defRPr, palette)
      if (color) defaults.color = `#${color}`
      levels.set(level, defaults)
    }
    result.set(key, levels)
  }
  return result.size > 0 ? result : null
}

// ---------------------------------------------------------------------------
// text parsing
// ---------------------------------------------------------------------------

function runFontFamily (rPr: XmlElement | null, text: string): string | undefined {
  const latin = attrStr(childEl(rPr, 'latin'), 'typeface')
  const ea = attrStr(childEl(rPr, 'ea'), 'typeface')
  const family = ea && CJK_PATTERN.test(text) ? ea : latin
  if (family && /^[\p{L}\p{M}\p{N} ._-]{1,100}$/u.test(family)) return `'${family}', sans-serif`
  return undefined
}

function parseRun (run: XmlElement, ctx: SlideRenderContext, fallback: CategoryDefaults): RunSpec | null {
  const tag = localName(run)
  if (tag === 'br') return { text: '\n' }
  const text = elText(childEl(run, 't'))
  if (!text) return null

  const rPr = childEl(run, 'rPr')
  const sizeRaw = attrNum(rPr, 'sz')
  const spec: RunSpec = {
    text,
    sizePt: sizeRaw !== undefined ? sizeRaw / 100 : fallback.sizePt
  }
  if (attrStr(rPr, 'b') === '1' || (attrStr(rPr, 'b') === undefined && fallback.bold)) spec.bold = true
  if (attrStr(rPr, 'i') === '1') spec.italic = true
  const underline = attrStr(rPr, 'u')
  if (underline && underline !== 'none') spec.underline = true
  if (attrStr(rPr, 'strike') === 'sngStrike') spec.strike = true
  const color = solidColorUnder(rPr, ctx.palette)
  spec.color = color ? `#${color}` : fallback.color
  const family = runFontFamily(rPr, text)
  if (family) spec.fontFamily = family
  return spec
}

function parseTxBody (
  txBody: XmlElement | null,
  ctx: SlideRenderContext,
  ph: PhRef | null
): { paras: ParaSpec[]; anchor: string; fontScale?: number; insets: BodyInsets } {
  if (!txBody) {
    return { paras: [], anchor: 'flex-start', insets: { l: 91440, t: 45720, r: 91440, b: 45720 } }
  }
  const bodyPr = childEl(txBody, 'bodyPr')
  const anchorAttr = attrStr(bodyPr, 'anchor')
  const anchor = anchorAttr === 'ctr' ? 'center' : anchorAttr === 'b' ? 'flex-end' : 'flex-start'
  const fontScaleRaw = attrNum(descendantEl(bodyPr, 'normAutofit'), 'fontScale')
  const fontScale = fontScaleRaw !== undefined ? fontScaleRaw / 100000 : undefined
  const insets: BodyInsets = {
    l: attrNum(bodyPr, 'lIns') ?? 91440,
    t: attrNum(bodyPr, 'tIns') ?? 45720,
    r: attrNum(bodyPr, 'rIns') ?? 91440,
    b: attrNum(bodyPr, 'bIns') ?? 45720
  }

  const category = phCategory(ph)
  const lstStyle = childEl(txBody, 'lstStyle')
  const paras: ParaSpec[] = []
  let autoNumber = 0

  for (const p of childEls(txBody, 'p')) {
    const pPr = childEl(p, 'pPr')
    const levelRaw = attrNum(pPr, 'lvl')
    const level = levelRaw !== undefined ? Math.max(0, Math.min(8, Math.round(levelRaw))) : 0

    const masterDefaults = ctx.masterTextStyles?.get(category)?.get(level) ??
      ctx.masterTextStyles?.get(category)?.get(0) ?? {}
    const localPr = lstStyle ? childEl(lstStyle, `lvl${level + 1}pPr`) : null
    const defaults = childEl(pPr, 'defRPr') ?? childEl(localPr, 'defRPr')
    const localSize = attrNum(defaults, 'sz')
    const localColor = solidColorUnder(defaults, ctx.palette)
    const fallback: CategoryDefaults = {
      sizePt: localSize !== undefined ? localSize / 100 : masterDefaults.sizePt ?? (category === 'title' ? 40 : 18),
      bold: attrStr(defaults, 'b') === undefined ? masterDefaults.bold : attrStr(defaults, 'b') === '1',
      color: localColor ? `#${localColor}` : masterDefaults.color
    }

    // Fields and explicit breaks cannot be replaced by a single plain-text
    // edit. Leave them readable and retain their slots in the source indices.
    const sourceIndex = childEl(p, 'fld') || childEl(p, 'br') ? undefined : ctx.paragraphIndexes?.get(p)
    const para: ParaSpec = { runs: [], sourceIndex, sizePt: fallback.sizePt }
    const algn = attrStr(pPr, 'algn')
    if (algn === 'l' || algn === 'ctr' || algn === 'r' || algn === 'just') {
      para.align = algn === 'ctr' ? 'center' : algn === 'r' ? 'right' : 'left'
    }
    const marL = attrNum(pPr, 'marL')
    if (marL !== undefined && marL > 0) para.indentEmu = marL
    const buChar = childEl(pPr, 'buChar')
    const buAutoNum = childEl(pPr, 'buAutoNum')
    const buNone = childEl(pPr, 'buNone')
    if (!buNone) {
      if (buChar) para.bullet = attrStr(buChar, 'char') ?? '•'
      else if (buAutoNum) para.bulletNumber = ++autoNumber
      else if (marL !== undefined && marL > 0 && category === 'body') para.bullet = '•'
    }
    const lnSpc = childEl(childEl(pPr, 'lnSpc'), 'spcPct')
    if (lnSpc) {
      const pctValue = attrNum(lnSpc, 'val')
      if (pctValue !== undefined) para.lineRatio = Math.max(0.5, Math.min(4, pctValue / 100000))
    }

    for (const node of Array.from(p.childNodes)) {
      if (node.nodeType !== 1) continue
      const el = node as XmlElement
      const tag = localName(el)
      if (tag !== 'r' && tag !== 'br' && tag !== 'fld') continue
      const run = parseRun(el, ctx, fallback)
      if (run) para.runs.push(run)
    }
    if (para.runs.length > 0 || sourceIndex !== undefined) paras.push(para)
  }
  return { paras, anchor, fontScale, insets }
}

// ---------------------------------------------------------------------------
// element rendering
// ---------------------------------------------------------------------------

function pct (value: number, total: number): string {
  return `${(value / total * 100).toFixed(3)}%`
}

function cqwOf (emu: number, slideW: number): string {
  return `${(emu / slideW * 100).toFixed(3)}cqw`
}

function positionCss (xfrm: Xfrm, ctx: SlideRenderContext): string {
  const styles = [
    `left:${pct(xfrm.x, ctx.slideW)}`,
    `top:${pct(xfrm.y, ctx.slideH)}`,
    `width:${pct(xfrm.cx, ctx.slideW)}`,
    `height:${pct(xfrm.cy, ctx.slideH)}`
  ]
  if (xfrm.rot) styles.push(`transform:rotate(${xfrm.rot.toFixed(2)}deg)`)
  return styles.join(';')
}

function runCss (run: RunSpec, ctx: SlideRenderContext, fontScale?: number): string {
  const styles: string[] = []
  if (run.sizePt !== undefined) {
    styles.push(`font-size:${cqwOf(run.sizePt * (fontScale ?? 1) * EMU_PER_PT, ctx.slideW)}`)
  }
  if (run.bold) styles.push('font-weight:700')
  if (run.italic) styles.push('font-style:italic')
  const decorations: string[] = []
  if (run.underline) decorations.push('underline')
  if (run.strike) decorations.push('line-through')
  if (decorations.length) styles.push(`text-decoration:${decorations.join(' ')}`)
  if (run.color) styles.push(`color:${run.color}`)
  if (run.fontFamily) styles.push(`font-family:${run.fontFamily}`)
  return styles.join(';')
}

function renderTextBody (txBody: XmlElement | null, ctx: SlideRenderContext, ph: PhRef | null): string {
  const { paras, anchor, fontScale, insets } = parseTxBody(txBody, ctx, ph)
  if (paras.length === 0) return ''
  const paragraphs = paras.map(para => {
    const styles = ['margin:0', `line-height:${(para.lineRatio ?? 1.16).toFixed(2)}`]
    const sizePt = para.runs[0]?.sizePt ?? para.sizePt
    if (sizePt) styles.push(`font-size:${cqwOf(sizePt * (fontScale ?? 1) * EMU_PER_PT, ctx.slideW)}`)
    if (para.align) styles.push(`text-align:${para.align}`)
    if (para.indentEmu !== undefined) styles.push(`padding-left:${cqwOf(para.indentEmu, ctx.slideW)}`)
    const prefix = para.bullet ?? (para.bulletNumber !== undefined ? `${para.bulletNumber}.` : '')
    const marker = prefix ? ` data-marker="${escapeHtml(prefix)}"` : ''
    const runs = para.runs.map(run => {
      const css = runCss(run, ctx, fontScale)
      const text = escapeHtml(run.text)
      return css ? `<span style="${css}">${text}</span>` : text
    }).join('')
    const editAttr = para.sourceIndex === undefined ? '' : ` data-office-paragraph="${para.sourceIndex}"`
    const raw = prefix && editAttr ? ` data-office-text="${escapeHtml(para.runs.map(run => run.text).join(''))}"` : ''
    return `<p class="wb-pptx-p"${editAttr}${raw}${marker} style="${styles.join(';')}">${runs}</p>`
  }).join('')
  const padding = `${cqwOf(insets.t, ctx.slideW)} ${cqwOf(insets.r, ctx.slideW)} ${cqwOf(insets.b, ctx.slideW)} ${cqwOf(insets.l, ctx.slideW)}`
  return `<div class="wb-pptx-text" style="justify-content:${anchor};padding:${padding}">${paragraphs}</div>`
}

async function imageClass (ctx: SlideRenderContext, zipPath: string): Promise<string | null> {
  if (ctx.imageClasses.has(zipPath)) return ctx.imageClasses.get(zipPath) ?? null
  let result: string | null = null
  const file = ctx.zip.file(zipPath)
  if (file) {
    const bytes = await file.async('nodebuffer')
    if (bytes.length <= MAX_IMAGE_BYTES && bytes.length <= ctx.imageBudget.remaining) {
      const ext = path.posix.extname(zipPath).slice(1).toLowerCase()
      const mime = ext === 'jpg' || ext === 'jpeg'
        ? 'image/jpeg'
        : ext === 'svg'
          ? 'image/svg+xml'
          : ext === 'webp'
            ? 'image/webp'
            : ext === 'gif'
              ? 'image/gif'
              : ext === 'bmp'
                ? 'image/bmp'
                : 'image/png'
      // Master artwork and logos may occur on every page. Keep one copy of
      // the data URI in the preview instead of repeating it for each shape.
      result = 'wb-pptx-img-' + createHash('sha256').update(bytes).digest('hex').slice(0, 20)
      ctx.imageRules.push(`.${result}{background-image:url(data:${mime};base64,${bytes.toString('base64')});background-size:100% 100%}`)
      ctx.imageBudget.remaining -= bytes.length
    }
  }
  ctx.imageClasses.set(zipPath, result)
  return result
}

function degradedBoxCss (xfrm: Xfrm, ctx: SlideRenderContext): string {
  return `${positionCss(xfrm, ctx)};font-size:${cqwOf(14 * EMU_PER_PT, ctx.slideW)}`
}

async function renderSp (sp: XmlElement, ctx: SlideRenderContext, transform: Transform, isConnector: boolean): Promise<string | null> {
  const spPr = childEl(sp, 'spPr')
  const ph = readPh(sp)
  let xfrm = parseXfrm(spPr)
  if (!xfrm) xfrm = inheritPhXfrm(ph, ctx)
  if (!xfrm || (!isConnector && (xfrm.cx <= 0 || xfrm.cy <= 0))) return null
  xfrm = transform(xfrm)

  const fill = shapeFill(spPr, ctx.palette)
  const ln = childEl(spPr, 'ln')
  const lineColor = ln && !childEl(ln, 'noFill') ? solidColorUnder(ln, ctx.palette) : undefined
  const lineW = attrNum(ln, 'w')
  const textHtml = renderTextBody(childEl(sp, 'txBody'), ctx, ph)

  const styles = ['position:absolute', 'box-sizing:border-box', positionCss(xfrm, ctx)]
  if (isConnector) {
    // A horizontal or vertical line has one zero extent. The line's
    // diagonal is the hypotenuse of its bounding box, not a filled shape.
    if (childEl(ln, 'noFill')) return null
    const flip = childEl(spPr, 'xfrm')
    const x = attrStr(flip, 'flipH') === '1' ? -xfrm.cx : xfrm.cx
    const y = attrStr(flip, 'flipV') === '1' ? -xfrm.cy : xfrm.cy
    const length = Math.hypot(x, y)
    const width = lineW ?? EMU_PER_PT
    const line = {
      x: xfrm.x + (xfrm.cx - length) / 2,
      y: xfrm.y + (xfrm.cy - width) / 2,
      cx: length,
      cy: width,
      rot: (xfrm.rot ?? 0) + Math.atan2(y, x) * 180 / Math.PI
    }
    return `<div class="wb-pptx-el" style="${positionCss(line, ctx)};background:#${lineColor ?? '94a3b8'}"></div>`
  }
  const geometry = attrStr(childEl(spPr, 'prstGeom'), 'prst')
  if (geometry === 'ellipse') styles.push('border-radius:50%')
  if (geometry === 'roundRect') styles.push('border-radius:1cqw')
  if (fill) styles.push(`background:${fill}`)
  if (lineColor) {
    styles.push(`border:${cqwOf(lineW ?? EMU_PER_PT, ctx.slideW)} solid #${lineColor}`)
  }
  if (!textHtml && !fill && !lineColor) return null
  return `<div class="wb-pptx-el" style="${styles.join(';')}">${textHtml}</div>`
}

async function renderPic (pic: XmlElement, ctx: SlideRenderContext, transform: Transform): Promise<string | null> {
  const spPr = childEl(pic, 'spPr')
  const xfrmRaw = parseXfrm(spPr) ?? inheritPhXfrm(readPh(pic), ctx)
  if (!xfrmRaw || xfrmRaw.cx <= 0 || xfrmRaw.cy <= 0) return null
  const xfrm = transform(xfrmRaw)

  const blip = descendantEl(childEl(pic, 'blipFill'), 'blip')
  const rid = attrStr(blip, 'r:embed') ?? attrStr(blip, 'r:link')
  const zipPath = rid ? ctx.rels.get(rid) : undefined
  const asset = zipPath ? await imageClass(ctx, zipPath) : null

  if (!asset) {
    const label = escapeHtml(t('mainDialog.pptxImageOversize'))
    return `<div class="wb-pptx-el wb-pptx-ph" style="${degradedBoxCss(xfrm, ctx)}">${label}</div>`
  }
  const crop = childEl(childEl(pic, 'blipFill'), 'srcRect')
  const cropRatio = (side: string) => Math.max(-1, Math.min(1, (attrNum(crop, side) ?? 0) / 100000))
  const left = cropRatio('l')
  const top = cropRatio('t')
  const width = Math.max(0.01, 1 - left - cropRatio('r'))
  const height = Math.max(0.01, 1 - top - cropRatio('b'))
  const imageCss = `position:absolute;left:${pct(-left, width)};top:${pct(-top, height)};width:${pct(1, width)};height:${pct(1, height)};max-width:none;max-height:none`
  const alt = attrStr(descendantEl(pic, 'cNvPr'), 'descr') ?? ''
  return `<div class="wb-pptx-el" style="overflow:hidden;${positionCss(xfrm, ctx)}"><div class="${asset}" role="img" style="${imageCss}" aria-label="${escapeHtml(alt)}"></div></div>`
}

function renderTable (graphicFrame: XmlElement, xfrm: Xfrm, ctx: SlideRenderContext): string {
  const tbl = descendantEl(graphicFrame, 'tbl')
  if (!tbl) return ''
  const grid = childEls(descendantEl(tbl, 'tblGrid'), 'gridCol').map(col => attrNum(col, 'w') ?? 0)
  const totalGrid = grid.reduce((sum, w) => sum + w, 0) || 1

  const parts = ['<table class="wb-pptx-tbl" style="width:100%;height:100%;table-layout:fixed;border-collapse:collapse">']
  parts.push('<colgroup>')
  for (const w of grid) parts.push(`<col style="width:${(w / totalGrid * 100).toFixed(2)}%">`)
  parts.push('</colgroup>')

  for (const tr of childEls(tbl, 'tr')) {
    const height = attrNum(tr, 'h')
    parts.push(`<tr${height ? ` style="height:${pct(height, xfrm.cy)}"` : ''}>`)
    for (const tc of childEls(tr, 'tc')) {
      if (attrStr(tc, 'hMerge') === '1' || attrStr(tc, 'vMerge') === '1') continue
      const attrs: string[] = []
      const gridSpan = attrNum(tc, 'gridSpan')
      const rowSpan = attrNum(tc, 'rowSpan')
      if (gridSpan && gridSpan > 1) attrs.push(`colspan="${gridSpan}"`)
      if (rowSpan && rowSpan > 1) attrs.push(`rowspan="${rowSpan}"`)

      const tcPr = childEl(tc, 'tcPr')
      const styles = ['padding:0.6cqw', 'vertical-align:middle', 'word-break:break-word']
      if (tcPr && !childEl(tcPr, 'noFill')) {
        const fill = solidColorUnder(tcPr, ctx.palette)
        if (fill) styles.push(`background:#${fill}`)
        const lineColor = solidColorUnder(childEl(tcPr, 'lnL') ?? childEl(tcPr, 'lnT'), ctx.palette)
        if (lineColor) styles.push(`border:1px solid #${lineColor}`)
      }

      const textHtml = renderTextBody(childEl(tc, 'txBody'), ctx, null)
      parts.push(`<td${attrs.length ? ' ' + attrs.join(' ') : ''} style="${styles.join(';')}">${textHtml}</td>`)
    }
    parts.push('</tr>')
  }
  parts.push('</table>')
  return `<div class="wb-pptx-el" style="position:absolute;${positionCss(xfrm, ctx)}">${parts.join('')}</div>`
}

/** Read numeric/string caches only. Never evaluate chart formulas or open links. */
function chartPoints (container: XmlElement | null): Map<number, string> {
  const result = new Map<number, string>()
  const data = descendantEl(container, 'numCache') ?? descendantEl(container, 'strCache') ??
    childEl(container, 'numLit') ?? childEl(container, 'strLit')
  for (const point of childEls(data, 'pt')) {
    const index = attrNum(point, 'idx')
    const value = elText(childEl(point, 'v')).trim()
    if (index !== undefined && Number.isInteger(index) && index >= 0 && value) result.set(index, value)
    if (result.size > 64) break
  }
  return result
}

/** A bounded SVG for simple cached column/bar and line charts. Mixed,
 * stacked and non-linear charts retain the labelled placeholder. */
function renderCachedChart (chart: XmlElement, title: string, xfrm: Xfrm, ctx: SlideRenderContext): string {
  const plot = childEl(chart, 'plotArea')
  const groups = allChildEls(plot).filter(el => localName(el).endsWith('Chart'))
  if (groups.length !== 1 || childEls(plot, 'valAx').length > 1 || descendantEl(plot, 'logBase')) return ''
  const group = groups[0]
  const kind = localName(group)
  if (kind !== 'barChart' && kind !== 'lineChart') return ''
  if (/stacked/i.test(attrStr(childEl(group, 'grouping'), 'val') ?? '')) return ''
  const horizontal = attrStr(childEl(group, 'barDir'), 'val') === 'bar'
  const fallbackColors = ['4472C4', 'ED7D31', 'A5A5A5', 'FFC000', '5B9BD5', '70AD47']
  const sources = childEls(group, 'ser')
  if (!sources.length || sources.length > fallbackColors.length) return ''
  const series = sources.map((source, i) => {
    const tx = childEl(source, 'tx')
    const name = elText(childEl(tx, 'v')) || chartPoints(tx).get(0) || ''
    const shape = childEl(source, 'spPr')
    const color = solidColorUnder(kind === 'lineChart' ? childEl(shape, 'ln') : shape, ctx.palette) ??
      ctx.palette[`accent${i + 1}`] ?? fallbackColors[i]
    const points = chartPoints(childEl(source, 'val'))
    const labels = chartPoints(childEl(source, 'cat'))
    return { name, color, points, labels }
  })
  const values = series.flatMap(s => Array.from(s.points.values(), Number))
  const count = Math.max(...series.flatMap(s => [...s.points.keys()])) + 1
  if (!values.length || values.some(n => !Number.isFinite(n)) || count > (horizontal ? 16 : 48)) return ''
  const lo = Math.min(...values, 0)
  const hi = Math.max(...values, 0)
  const range = hi - lo
  if (!Number.isFinite(range) || range <= 0) return ''
  const width = 600
  const height = width * xfrm.cy / xfrm.cx
  if (height < 165 || height > 900) return ''
  const left = horizontal ? 114 : 70
  const top = title ? 46 : 14
  const showLegend = !!childEl(chart, 'legend') && series.some(s => s.name)
  const w = width - left - 32
  const h = height - top - (showLegend ? 64 : 34)
  const slot = (horizontal ? h : w) / count
  const thickness = slot * 0.72 / series.length
  const axis = (n: number) => horizontal ? left + (n - lo) / range * w : top + (hi - n) / range * h
  const labels = new Intl.NumberFormat('en-US', { notation: 'compact', maximumSignificantDigits: 3 })
  const truncate = (s: string, max: number) => {
    const chars = Array.from(s)
    return escapeHtml(chars.length > max ? chars.slice(0, max - 1).join('') + '…' : s)
  }
  const parts = [
    `<svg class="wb-pptx-chart" role="img" aria-label="${escapeHtml(title || t('mainDialog.pptxChartPlaceholder'))}" width="100%" height="100%" viewBox="0 0 ${width} ${height}" font-size="13" fill="#334155" text-anchor="middle">`,
    '<rect width="100%" height="100%" fill="white"/>'
  ]
  if (title) parts.push(`<text x="300" y="28" font-size="19" font-weight="600">${truncate(title, 29)}</text>`)
  for (let i = 0; i <= 4; i++) {
    const value = lo + range * (i / 4)
    const at = axis(value)
    const text = labels.format(value)
    parts.push(horizontal
      ? `<path d="M${at} ${top}v${h}" stroke="#e2e8f0"/><text x="${at}" y="${top + h + 19}">${text}</text>`
      : `<path d="M${left} ${at}h${w}" stroke="#e2e8f0"/><text text-anchor="end" x="${left - 9}" y="${at + 4}">${text}</text>`)
  }
  const stride = Math.max(1, Math.ceil((horizontal ? 15 : 54) / slot))
  for (let i = 0; i < count; i += stride) {
    const at = (i + 0.5) * slot
    const caption = series[0].labels.get(i) ?? String(i + 1)
    parts.push(horizontal
      ? `<text x="${left - 12}" y="${top + h - at + 4}" text-anchor="end">${truncate(caption, 7)}</text>`
      : `<text x="${left + at}" y="${top + h + 19}">${truncate(caption, Math.max(4, Math.floor(slot / 13)))}</text>`)
  }
  series.forEach(({ name, color, points, labels }, j) => {
    if (showLegend && name) {
      const x = 300 + (j - (series.length - 1) / 2) * 570 / series.length
      parts.push(`<text x="${x}" y="${height - 12}" font-weight="600" fill="#${color}">■ ${truncate(name, Math.floor(40 / series.length))}</text>`)
    }
    let previous = ''
    for (let i = 0; i < count; i++) {
      const value = points.get(i)
      if (value === undefined) { previous = ''; continue }
      const pos = axis(Number(value))
      const mid = (i + 0.5) * slot
      const caption = escapeHtml([name, labels.get(i), value].filter(Boolean).join(' · '))
      if (kind === 'lineChart') {
        const xy = `${left + mid} ${pos}`
        if (previous) parts.push(`<path d="M${previous}L${xy}" stroke="#${color}" stroke-width="3"/>`)
        parts.push(`<circle cx="${left + mid}" cy="${pos}" r="3.5" fill="#${color}"><title>${caption}</title></circle>`)
        previous = xy
      } else {
        const start = Math.min(pos, axis(0))
        const length = Math.abs(pos - axis(0))
        const offset = thickness * (j - series.length / 2)
        const box = horizontal
          ? `x="${start}" y="${top + h - mid + offset}" width="${length}" height="${thickness}"`
          : `x="${left + mid + offset}" y="${start}" width="${thickness}" height="${length}"`
        parts.push(`<rect ${box} fill="#${color}"><title>${caption}</title></rect>`)
      }
    }
  })
  parts.push('</svg>')
  return `<div class="wb-pptx-el" style="${positionCss(xfrm, ctx)}">${parts.join('')}</div>`
}

async function renderGraphicFrame (frame: XmlElement, ctx: SlideRenderContext, transform: Transform): Promise<string | null> {
  const xfrmRaw = parseXfrm(frame)
  if (!xfrmRaw || xfrmRaw.cx <= 0 || xfrmRaw.cy <= 0) return null
  const xfrm = transform(xfrmRaw)

  const graphicData = descendantEl(frame, 'graphicData')
  const uri = attrStr(graphicData, 'uri') ?? ''
  if (graphicData && descendantEl(graphicData, 'tbl')) {
    return renderTable(frame, xfrm, ctx)
  }

  let label = t('mainDialog.pptxUnsupportedMedia', { kind: uri.split('/').pop() || 'graphic' })
  if (uri.includes('chart')) {
    label = t('mainDialog.pptxChartPlaceholder')
    const chartPath = ctx.rels.get(attrStr(descendantEl(graphicData, 'chart'), 'r:id') ?? '')
    const chartDoc = chartPath && await zipXml(ctx.zip, chartPath)
    const chart = chartDoc && childEl(chartDoc.documentElement, 'chart')
    if (chart) {
      const titleSource = childEl(childEl(chart, 'title'), 'tx')
      const title = elText(childEl(titleSource, 'rich')).replace(/\s+/g, ' ').trim() || chartPoints(titleSource).get(0) || ''
      const preview = renderCachedChart(chart, title, xfrm, ctx)
      if (preview) return preview
      if (title) label = `${label}：${title}`
    }
  }
  return `<div class="wb-pptx-el wb-pptx-ph" style="${degradedBoxCss(xfrm, ctx)}">${escapeHtml(label)}</div>`
}

async function renderGroup (grpSp: XmlElement, ctx: SlideRenderContext, transform: Transform): Promise<string | null> {
  const grpSpPr = childEl(grpSp, 'grpSpPr')
  const outer = parseXfrm(grpSpPr)
  const xfrmEl = childEl(grpSpPr, 'xfrm')
  if (!outer || !xfrmEl) return null
  const chOffEl = childEl(xfrmEl, 'chOff')
  const chExtEl = childEl(xfrmEl, 'chExt')
  const chOff = { x: attrNum(chOffEl, 'x') ?? 0, y: attrNum(chOffEl, 'y') ?? 0 }
  const chExt = { cx: attrNum(chExtEl, 'cx') ?? outer.cx, cy: attrNum(chExtEl, 'cy') ?? outer.cy }
  const inner = composeGroupTransform(transform, outer, chOff, chExt)
  return (await renderShapeChildren(grpSp, ctx, inner)) || null
}

async function renderShapeChildren (container: XmlElement, ctx: SlideRenderContext, transform: Transform): Promise<string> {
  const parts: string[] = []
  for (const node of Array.from(container.childNodes)) {
    if (node.nodeType !== 1) continue
    const el = node as XmlElement
    const tag = localName(el)
    // Master/layout placeholders contain instructions, not slide content.
    if (!ctx.paragraphIndexes && tag !== 'grpSp' && readPh(el)) continue
    let html: string | null = null
    try {
      if (tag === 'sp') html = await renderSp(el, ctx, transform, false)
      else if (tag === 'cxnSp') html = await renderSp(el, ctx, transform, true)
      else if (tag === 'pic') html = await renderPic(el, ctx, transform)
      else if (tag === 'graphicFrame') html = await renderGraphicFrame(el, ctx, transform)
      else if (tag === 'grpSp') html = await renderGroup(el, ctx, transform)
    } catch {
      // one broken shape must not take down the whole slide
    }
    if (html) parts.push(html)
  }
  return parts.join('')
}

interface SlideLayer {
  doc: XmlDocument | null
  rels: Map<string, string>
}

async function slideBackground (layers: SlideLayer[], ctx: SlideRenderContext): Promise<string> {
  for (const { doc, rels } of layers) {
    const bg = childEl(childEl(doc?.documentElement ?? null, 'cSld'), 'bg')
    if (!bg) continue
    const props = childEl(bg, 'bgPr') ?? childEl(bg, 'bgRef')
    if (!props || childEl(props, 'noFill')) return ''
    const blip = childEl(childEl(props, 'blipFill'), 'blip')
    const target = rels.get(attrStr(blip, 'r:embed') ?? '')
    if (target) {
      const asset = await imageClass(ctx, target)
      if (asset) return `<div class="wb-pptx-bg ${asset}"></div>`
    }
    const fill = shapeFill(props, ctx.palette)
    if (fill) return `<div class="wb-pptx-bg" style="background:${fill}"></div>`
  }
  return ''
}

function shapeFill (el: XmlElement | null, palette: ThemePalette): string | undefined {
  if (!el || childEl(el, 'noFill')) return
  const gradient = childEl(el, 'gradFill')
  if (gradient) {
    const stops = childEls(childEl(gradient, 'gsLst'), 'gs').flatMap(stop => {
      const color = solidColorUnder(stop, palette)
      return color ? [`#${color} ${pct(attrNum(stop, 'pos') ?? 0, 100000)}`] : []
    })
    if (stops.length >= 2) {
      const angle = (attrNum(childEl(gradient, 'lin'), 'ang') ?? 0) / 60000 + 90
      const type = childEl(gradient, 'path') ? 'radial-gradient(ellipse' : `linear-gradient(${angle}deg`
      return `${type},${stops.join(',')})`
    }
  }
  const color = solidColorUnder(el, palette)
  return color && `#${color}`
}

// ---------------------------------------------------------------------------
// entry point
// ---------------------------------------------------------------------------

const PPTX_PREVIEW_CSS = `
.wb-pptx{padding:4px 0}
.wb-pptx-slide{margin:0 auto 26px;max-width:960px}
.wb-pptx-canvas{position:relative;width:100%;overflow:hidden;border-radius: var(--ui-radius-sm);box-shadow:0 10px 30px rgba(15,23,42,.16);container-type:inline-size}
.wb-pptx-bg{position:absolute;inset:0;pointer-events:none}
.wb-pptx-el{position:absolute;box-sizing:border-box}
.wb-pptx-text{display:flex;flex-direction:column;box-sizing:border-box;width:100%;height:100%;word-break:break-word}
.wb-pptx-p{margin:0;white-space:pre-wrap}
.wb-pptx-p:empty{min-height:1.16em}
.wb-pptx-p[data-marker]::before{content:attr(data-marker);margin-right:.32em}
.wb-pptx-ph{display:flex;align-items:center;justify-content:center;color:#475569;background:#f1f5f9;border:1px dashed #cbd5e1;text-align:center}
.wb-pptx-tbl td{font-size:1.3cqw}
.wb-pptx-page{text-align:center;color:#64748b;font-size:12px;margin-top:8px}
.wb-pptx-notice{padding:8px 12px;margin:0 auto 16px;max-width:960px;color:#92400e;background:#fef3c7;border:1px solid #fcd34d;border-radius: var(--ui-radius-sm);font-size:12px}
`

/** Builds (or reuses from cache) a self-contained HTML preview of a pptx deck. */
export async function buildPptxHtmlPreview (filePath: string): Promise<string> {
  const outputPath = await resolveHtmlPreviewCachePath(filePath)
  if (await fileExists(outputPath)) return outputPath

  const buffer = await fs.readFile(filePath)
  const zip = await JSZip.loadAsync(buffer)

  const { presentation, slidePaths: orderedSlides } = await loadPresentation(zip)

  let slideW = DEFAULT_SLIDE_W
  let slideH = DEFAULT_SLIDE_H
  const sldSz = presentation ? descendantEl(presentation.documentElement, 'sldSz') : null
  const szCx = attrNum(sldSz, 'cx')
  const szCy = attrNum(sldSz, 'cy')
  if (szCx && szCy) {
    slideW = szCx
    slideH = szCy
  }

  const totalSlides = orderedSlides.length
  const slidePaths = orderedSlides.slice(0, MAX_SLIDES)

  // Resolve the actual master and theme per layout. A deck merged from
  // several templates may have a different palette for each section.
  const fallbackMaster = Object.keys(zip.files).find(name => /^ppt\/slideMasters\/slideMaster\d+\.xml$/.test(name))
  const layerCache = new Map<string, SlideLayer>()
  const palettes = new Map<string, ThemePalette>()
  const templateArt = new Map<XmlDocument, string>()
  async function loadLayer (part?: string): Promise<SlideLayer> {
    if (!part) return { doc: null, rels: new Map() }
    let layer = layerCache.get(part)
    if (!layer) {
      layer = { doc: await zipXml(zip, part), rels: await loadRels(zip, part) }
      layerCache.set(part, layer)
    }
    return layer
  }
  const imageClasses = new Map<string, string | null>()
  const imageRules: string[] = []
  const imageBudget = { remaining: MAX_TOTAL_IMAGE_BYTES }

  const slideSections: string[] = []
  for (let i = 0; i < slidePaths.length; i++) {
    const slidePath = slidePaths[i]
    const slideDoc = await zipXml(zip, slidePath)
    if (!slideDoc) {
      // Keep slide navigation and insertion positions aligned even if a part is unreadable.
      slideSections.push(`<section class="wb-pptx-slide" data-office-slide="${i + 1}"><div class="wb-pptx-notice">${i + 1} / ${totalSlides} · ${escapeHtml(t('mainDialog.emptyDocumentPreviewText').replace(/<[^>]+>/g, ''))}</div></section>`)
      continue
    }
    const rels = await loadRels(zip, slidePath)
    const layoutPath = [...rels.values()].find(target => /\/slideLayouts\/slideLayout\d+\.xml$/.test(target))
    const layoutLayer = await loadLayer(layoutPath)
    const masterPath = [...layoutLayer.rels.values()].find(target => /\/slideMasters\/slideMaster\d+\.xml$/.test(target)) ?? fallbackMaster
    const masterLayer = await loadLayer(masterPath)
    const themePath = [...masterLayer.rels.values()].find(target => /\/theme\/theme\d+\.xml$/.test(target)) ?? 'ppt/theme/theme1.xml'
    let palette = palettes.get(themePath)
    if (!palette) {
      palette = parseThemePalette(await zipXml(zip, themePath))
      palettes.set(themePath, palette)
    }
    const layout = layoutLayer.doc
    const master = masterLayer.doc
    const ctx: SlideRenderContext = {
      zip,
      paragraphIndexes: new Map(Array.from(slideDoc.getElementsByTagName('a:p'), (el, index) => [el, index])),
      palette,
      slideW,
      slideH,
      rels,
      layout,
      master,
      masterTextStyles: parseMasterTextStyles(master, palette),
      imageClasses,
      imageRules,
      imageBudget
    }

    const spTree = descendantEl(slideDoc.documentElement, 'spTree')
    const background = await slideBackground([{ doc: slideDoc, rels }, layoutLayer, masterLayer], ctx)
    const showMaster = [slideDoc, layout].every(doc => !['0', 'false'].includes(attrStr(doc?.documentElement ?? null, 'showMasterSp') ?? ''))
    const artwork: string[] = []
    for (const layer of showMaster ? [masterLayer, layoutLayer] : [layoutLayer]) {
      if (!layer.doc) continue
      if (!templateArt.has(layer.doc)) {
        const tree = descendantEl(layer.doc.documentElement, 'spTree')
        const inherited = { ...ctx, rels: layer.rels, paragraphIndexes: undefined }
        templateArt.set(layer.doc, tree ? await renderShapeChildren(tree, inherited, identityTransform) : '')
      }
      artwork.push(templateArt.get(layer.doc)!)
    }
    const bodyHtml = spTree ? await renderShapeChildren(spTree, ctx, identityTransform) : ''
    slideSections.push([
      `<section class="wb-pptx-slide" data-office-slide="${i + 1}">`,
      `<div class="wb-pptx-canvas" style="aspect-ratio:${slideW}/${slideH};background:#fff">`,
      background,
      ...artwork,
      bodyHtml,
      '</div>',
      `<div class="wb-pptx-page">${i + 1} / ${totalSlides}</div>`,
      '</section>'
    ].join(''))
  }

  const notices = totalSlides > MAX_SLIDES
    ? `<div class="wb-pptx-notice">${escapeHtml(t('mainDialog.pptxSlidesTruncated', { count: MAX_SLIDES }))}</div>`
    : ''
  const emptyBody = slideSections.length === 0
    ? `<div class="wb-pptx-notice">${escapeHtml(t('mainDialog.emptyDocumentPreviewText').replace(/<[^>]+>/g, ''))}</div>`
    : ''
  const body = `<div class="wb-pptx" data-preview-kind="slides">${notices}${emptyBody}${slideSections.join('')}` + '</div>'

  const html = wrapHtmlPreviewDocument(path.basename(filePath), body, [PPTX_PREVIEW_CSS, ...imageRules].join('\n'))
  await writeHtmlPreviewCache(outputPath, html)
  return outputPath
}
