/**
 * Excel (xlsx) → self-contained HTML preview generator.
 *
 * Renders any OOXML spreadsheet (produced by Excel, WPS, LibreOffice, or this
 * app's own ExcelJS writer): multi-sheet tab strip (CSS-only switching, no
 * scripts so the output survives the renderer's sanitizer), merged cells,
 * column widths / row heights, cell fonts, fills, borders, alignment, number
 * results, and theme colours resolved against the workbook's own theme part.
 *
 * Charts, embedded images, slicers, and conditional formatting are outside
 * HTML table fidelity and are not rendered (cell data stays complete).
 * Output is cached on disk exactly like the Word mammoth preview, so restored
 * tabs re-display instantly without re-parsing the workbook.
 */
import { excelCellValue, excelValueText } from '../document-workbench/excel-values.js'
import ExcelJS from 'exceljs'
import { columnLabel, parseCellInput } from '../../shared/office-edits.js'
import JSZip from 'jszip'
import path from 'node:path'
import { DOMParser } from '@xmldom/xmldom'
import { applyXlsxTint, normalizeHex } from './color-utils.js'
import { escapeHtml, wrapHtmlPreviewDocument } from './html-utils.js'

const MAX_ROWS = 10000
const MAX_COLS = 256
/** Hard ceiling on rendered cells so pathological sheets cannot hang the renderer. */
const MAX_CELLS = 20_000
const ROW_HEADER_WIDTH = 46

/**
 * clrScheme slot order used for palette lookups: [dk1, lt1, dk2, lt2, accent1..6].
 * Style `theme` indices follow the UI order (0=bg1/lt1, 1=tx1/dk1, 2=bg2/lt2,
 * 3=tx2/dk2, 4..9=accent1..6), so the first four are swapped.
 */
const THEME_INDEX_TO_PALETTE = [1, 0, 3, 2, 4, 5, 6, 7, 8, 9]

const BORDER_STYLE_CSS: Record<string, string> = {
  thin: '1px solid',
  medium: '2px solid',
  thick: '3px solid',
  hair: '1px solid',
  dotted: '1px dotted',
  dashed: '1px dashed',
  dashDot: '1px dashed',
  dashDotDot: '1px dashed',
  mediumDashed: '2px dashed',
  mediumDashDot: '2px dashed',
  mediumDashDotDot: '2px dashed',
  slantDashDot: '2px dashed',
  double: '3px double'
}

interface RunView {
  text: string
  bold?: boolean
  italic?: boolean
  underline?: boolean
  strike?: boolean
  color?: string
  size?: number
  name?: string
}

interface SheetRender {
  name: string
  html: string
  columns: number
  tabColor?: string
}

type XmlElement = import('@xmldom/xmldom').Element

function firstElementByTag (root: XmlElement | null, tag: string): XmlElement | null {
  if (!root) return null
  const found = root.getElementsByTagName(tag)
  return found.length > 0 ? found[0] : null
}

function readSchemeColor (entry: XmlElement): string {
  const srgb = firstElementByTag(entry, 'a:srgbClr')
  const srgbVal = srgb?.getAttribute('val')
  if (srgbVal) return srgbVal
  const sys = firstElementByTag(entry, 'a:sysClr')
  const sysVal = sys?.getAttribute('lastClr')
  if (sysVal) return sysVal
  return ''
}

/** Reads the workbook theme palette (xl/theme/theme1.xml) for theme-colour fills/fonts. */
async function readThemePalette (buffer: Buffer): Promise<string[] | null> {
  try {
    const zip = await JSZip.loadAsync(buffer)
    const themeFile = zip.file('xl/theme/theme1.xml')
    if (!themeFile) return null
    const doc = new DOMParser().parseFromString(await themeFile.async('string'), 'application/xml')
    const scheme = firstElementByTag(doc.documentElement, 'a:clrScheme')
    if (!scheme) return null
    const slots = ['a:dk1', 'a:lt1', 'a:dk2', 'a:lt2', 'a:accent1', 'a:accent2', 'a:accent3', 'a:accent4', 'a:accent5', 'a:accent6']
    return slots.map(slot => {
      const entry = firstElementByTag(scheme, slot)
      return entry ? readSchemeColor(entry) : ''
    })
  } catch {
    return null
  }
}

function colorToCss (color: Partial<ExcelJS.Color> | undefined, palette: string[] | null): string | undefined {
  if (!color) return undefined
  const tint = typeof (color as { tint?: number }).tint === 'number' ? (color as { tint?: number }).tint! : 0
  if (typeof color.theme === 'number' && palette) {
    const slot = THEME_INDEX_TO_PALETTE[color.theme]
    const base = slot !== undefined ? palette[slot] : ''
    if (base) return `#${applyXlsxTint(base, tint)}`
  }
  const raw = typeof color.argb === 'string'
    ? color.argb
    : typeof (color as { rgb?: string }).rgb === 'string' ? (color as { rgb: string }).rgb : undefined
  const hex = raw ? normalizeHex(raw.slice(-6)) : null
  if (!hex) return undefined
  return tint ? `#${applyXlsxTint(hex, tint)}` : `#${hex}`
}

function isNumericLike (value: ExcelJS.CellValue): boolean {
  return typeof value === 'number' || value instanceof Date ||
    (typeof value === 'object' && value !== null && ('formula' in value || 'sharedFormula' in value) &&
      typeof (value as { result?: unknown }).result === 'number')
}

/** Visible text runs for a cell: richText segments when present, otherwise one plain run. */
function displayValue (cell: ExcelJS.Cell): string {
  const number = excelCellValue(cell)
  if (typeof number !== 'number' || !cell.numFmt) return excelValueText(number)
  // Basic decimal, grouped, percentage and currency formats. Unknown custom
  // formats fall back to the original value instead of guessing a scale.
  const mask = /^([$¥€£]?)\s*(#,##)?0(?:\.(0{1,10}))?(%?)$/.exec(cell.numFmt)
  if (!mask) return String(number)
  const digits = mask[3]?.length ?? 0
  return mask[1] + (number * (mask[4] ? 100 : 1)).toLocaleString('en-US', {
    useGrouping: Boolean(mask[2]), minimumFractionDigits: digits, maximumFractionDigits: digits
  }) + mask[4]
}

function editAttributes (cell: ExcelJS.Cell, display: string): string[] {
  const raw = cell.value
  let input = excelValueText(raw)
  if (raw && typeof raw === 'object') {
    // Shared/array formulas, dates, hyperlinks and rich text need specialized
    // editing to avoid turning them into plain strings.
    if (!('formula' in raw) || !raw.formula || 'shareType' in raw && raw.shareType) {
      return [`data-office-static-cell="${cell.address}"`]
    }
    input = '=' + raw.formula
  } else if (typeof raw === 'string') {
    const parsed = parseCellInput(raw)
    if ('formula' in parsed || parsed.value !== raw) input = "'" + raw
  }
  const attrs = [`data-office-cell="${cell.address}"`]
  if (display !== input) attrs.push(`data-office-text="${escapeHtml(input)}"`)
  if (input.startsWith('=')) attrs.push(`title="${escapeHtml(input)}"`)
  return attrs
}

function cellRunViews (cell: ExcelJS.Cell): { text: string; runs: RunView[] } {
  const rich = typeof cell.value === 'object' && cell.value !== null && 'richText' in cell.value
    ? (cell.value as { richText?: ExcelJS.RichText[] }).richText
    : undefined
  if (rich && rich.length > 0) {
    const runs: RunView[] = rich.map(run => ({
      text: run.text ?? '',
      bold: run.font?.bold ?? cell.font?.bold,
      italic: run.font?.italic ?? cell.font?.italic,
      underline: run.font?.underline ? true : undefined,
      strike: run.font?.strike ?? cell.font?.strike
    }))
    return { text: runs.map(run => run.text).join(''), runs }
  }
  const text = displayValue(cell)
  return { text, runs: text ? [{ text }] : [] }
}

function colNameToIndex (name: string): number {
  let index = 0
  for (const ch of name.toUpperCase()) {
    index = index * 26 + (ch.charCodeAt(0) - 64)
  }
  return index
}

interface MergePlan {
  anchorToSpan: Map<string, { rowspan: number; colspan: number }>
  covered: Set<string>
}

function collectMerges (sheet: ExcelJS.Worksheet): MergePlan {
  const merges: string[] = (sheet as unknown as { model?: { merges?: string[] } }).model?.merges ?? []
  const anchorToSpan = new Map<string, { rowspan: number; colspan: number }>()
  const covered = new Set<string>()
  const pattern = /^([A-Za-z]+)(\d+):([A-Za-z]+)(\d+)$/
  for (const merge of merges) {
    const match = pattern.exec(merge.trim())
    if (!match) continue
    const c1 = colNameToIndex(match[1])
    const r1 = Number(match[2])
    const c2 = colNameToIndex(match[3])
    const r2 = Number(match[4])
    if (c2 < c1 || r2 < r1) continue
    anchorToSpan.set(`${r1}:${c1}`, { rowspan: r2 - r1 + 1, colspan: c2 - c1 + 1 })
    for (let r = r1; r <= Math.min(r2, MAX_ROWS); r++) {
      for (let c = c1; c <= Math.min(c2, MAX_COLS); c++) {
        if (r !== r1 || c !== c1) covered.add(`${r}:${c}`)
      }
    }
  }
  return { anchorToSpan, covered }
}

function columnWidthPx (sheet: ExcelJS.Worksheet, colNumber: number): number {
  const column = sheet.columns?.[colNumber - 1]
  const chars = column?.width ?? sheet.properties.defaultColWidth
  if (chars && chars > 0) return Math.min(600, Math.max(24, Math.round(chars * 7 + 5)))
  // Unformatted exports often omit column widths. Fit a bounded sample
  // without measuring empty rows or letting a long note dominate the sheet.
  let width = 100
  for (let r = 1; r <= Math.min(64, sheet.rowCount); r++) {
    const cell = sheet.findRow(r)?.findCell(colNumber)
    if (!cell || cell.isMerged || cell.alignment?.wrapText) continue
    const text = displayValue(cell)
    const units = text.slice(0, 64).replace(/[^\x00-\xff]/g, 'xx').length
    width = Math.max(width, 18 + units * 8)
    if (width >= 260) return 260
  }
  return width
}

function runViewHtml (run: RunView): string {
  const styles: string[] = []
  if (run.bold) styles.push('font-weight:700')
  if (run.italic) styles.push('font-style:italic')
  if (run.underline) styles.push('text-decoration:underline')
  if (run.strike) styles.push('text-decoration:line-through')
  const style = styles.join(';')
  return style
    ? `<span style="${style}">${escapeHtml(run.text)}</span>`
    : escapeHtml(run.text)
}

function buildSheetHtml (sheet: ExcelJS.Worksheet, palette: string[] | null, sheetIndex: number, notice: string): SheetRender {
  const { anchorToSpan, covered } = collectMerges(sheet)

  let lastRow = Math.max(sheet.rowCount, sheet.actualRowCount)
  let lastCol = Math.max(sheet.columnCount, sheet.actualColumnCount)
  for (const [key, span] of anchorToSpan.entries()) {
    const [r, c] = key.split(':').map(Number)
    lastRow = Math.max(lastRow, r + span.rowspan - 1)
    lastCol = Math.max(lastCol, c + span.colspan - 1)
  }
  // Small sheets should fill the viewport with real, addressable cells.
  // Avoid padding a tall sparse export with hundreds of thousands of cells.
  if (lastRow < 1000 && lastCol < 100) {
    lastRow = Math.max(56, lastRow + 4)
    lastCol = Math.max(18, lastCol + 2)
  }

  let truncated = false
  if (lastCol > MAX_COLS) {
    lastCol = MAX_COLS
    truncated = true
  }
  if (lastRow * lastCol > MAX_CELLS) {
    lastRow = Math.max(1, Math.floor(MAX_CELLS / lastCol))
    truncated = true
  }
  if (lastRow > MAX_ROWS) {
    lastRow = MAX_ROWS
    truncated = true
  }

  const widths = Array.from({ length: lastCol }, (_, i) => sheet.getColumn(i + 1).hidden ? 0 : columnWidthPx(sheet, i + 1))
  const totalWidth = widths.reduce((total, n) => total + n, ROW_HEADER_WIDTH)
  const noGrid = sheet.views?.[0]?.showGridLines === false ? ' data-grid="hidden"' : ''
  const parts = [`<table class="wb-xlsx-table" data-office-sheet="${escapeHtml(sheet.name)}"${noGrid} style="width:${totalWidth}px">`]
  parts.push('<colgroup>')
  parts.push(`<col style="width:${ROW_HEADER_WIDTH}px">`)
  for (let c = 1; c <= lastCol; c++) {
    parts.push(`<col style="width:${widths[c - 1]}px${widths[c - 1] ? '' : ';visibility:collapse'}">`)
  }
  parts.push('</colgroup><thead><tr><th class="wb-xlsx-gutter"></th>')
  for (let c = 1; c <= lastCol; c++) {
    const label = columnLabel(c)
    parts.push(`<th data-col="${label}" scope="col">${label}</th>`)
  }
  parts.push('</tr></thead><tbody>')

  for (let r = 1; r <= lastRow; r++) {
    const row = sheet.getRow(r)
    const rowStyles: string[] = []
    if (typeof row.height === 'number' && row.height > 0) {
      rowStyles.push(`height:${Math.round(row.height * 4 / 3)}px`)
    }
    if (row.hidden) rowStyles.push('display:none')
    parts.push(`<tr${rowStyles.length ? ` style="${rowStyles.join(';')}"` : ''}>`)
    parts.push(`<th class="wb-xlsx-gutter" scope="row">${r}</th>`)

    for (let c = 1; c <= lastCol; c++) {
      const anchor = anchorToSpan.get(`${r}:${c}`)
      if (covered.has(`${r}:${c}`)) continue
      const cell = row.getCell(c)
      const { text, runs } = cellRunViews(cell)
      const attrs = !widths[c - 1] || row.hidden ? [] : editAttributes(cell, text)
      const styles: string[] = []

      if (anchor) {
        if (anchor.rowspan > 1) attrs.push(`rowspan="${anchor.rowspan}"`)
        if (anchor.colspan > 1) attrs.push(`colspan="${anchor.colspan}"`)
      }

      const font = cell.font
      if (font?.name) styles.push(`font-family:'${font.name.replace(/[^\p{L}\p{N} ._-]/gu, '')}',sans-serif`)
      if (font?.size) styles.push(`font-size:${font.size}pt`)
      if (font?.bold) styles.push('font-weight:700')
      if (font?.italic) styles.push('font-style:italic')
      if (font?.underline) styles.push('text-decoration:underline')
      if (font?.strike) styles.push('text-decoration:line-through')
      const fontColor = colorToCss(font?.color, palette)
      if (fontColor) styles.push(`color:${fontColor}`)

      const fill = cell.fill
      if (fill && typeof fill === 'object' && fill.type === 'pattern' && fill.pattern === 'solid') {
        const fillColor = colorToCss(fill.fgColor, palette)
        if (fillColor) styles.push(`background:${fillColor}`)
      }

      const alignment = cell.alignment
      const horizontal = alignment?.horizontal
      if (horizontal === 'left' || horizontal === 'center' || horizontal === 'right' || horizontal === 'justify' || horizontal === 'distributed') {
        styles.push(`text-align:${horizontal === 'distributed' ? 'center' : horizontal === 'justify' ? 'left' : horizontal}`)
      } else if (isNumericLike(cell.value)) {
        styles.push('text-align:right')
      }
      const vertical = alignment?.vertical
      if (vertical === 'top') styles.push('vertical-align:top')
      else if (vertical === 'middle') styles.push('vertical-align:middle')
      else if (vertical === 'bottom' || vertical === 'justify' || vertical === 'distributed') styles.push('vertical-align:bottom')

      if (alignment?.wrapText) styles.push('white-space:pre-wrap')
      if (alignment?.textRotation === 90 || alignment?.textRotation === 255) styles.push('writing-mode:vertical-rl')

      const border = cell.border
      const sideToCss = (side?: Partial<ExcelJS.Border>) => {
        if (!side?.style) return undefined
        const borderCss = BORDER_STYLE_CSS[side.style]
        if (!borderCss) return undefined
        const borderColor = colorToCss(side.color, palette)
        return borderColor ? `${borderCss} ${borderColor}` : borderCss
      }
      const top = sideToCss(border?.top)
      const right = sideToCss(border?.right)
      const bottom = sideToCss(border?.bottom)
      const left = sideToCss(border?.left)
      if (top) styles.push(`border-top:${top}`)
      if (right) styles.push(`border-right:${right}`)
      if (bottom) styles.push(`border-bottom:${bottom}`)
      if (left) styles.push(`border-left:${left}`)

      const styleAttr = styles.length ? ` style="${escapeHtml(styles.join(';'))}"` : ''
      const content = runs.length
        ? runs.map(runViewHtml).join('')
        : ''
      parts.push(`<td${attrs.length ? ' ' + attrs.join(' ') : ''}${styleAttr}>${content}</td>`)
    }
    parts.push('</tr>')
  }
  parts.push('</tbody></table>')

  if (truncated) {
    parts.push(`<div class="wb-xlsx-notice">${escapeHtml(notice.replace('{rows}', String(lastRow)).replace('{cols}', String(lastCol)))}</div>`)
  }

  return {
    name: sheet.name || `Sheet${sheetIndex + 1}`,
    html: parts.join(''),
    columns: lastCol,
    tabColor: colorToCss(sheet.properties.tabColor, palette)
  }
}

const XLSX_PREVIEW_CSS = `
.wb-xlsx {
  --grid-line: #e2e6ea;
  --axis-line: #d5dce1;
  --axis-ink: #576470;
  --axis-paper: #f5f7f9;
  --sheet-green: #10845c;
  --sheet-selection: #dcf3e9;
  --sheet-ui: -apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", "Microsoft YaHei", sans-serif;
  display: flex;
  flex-direction: column;
  position: relative;
  height: 100%;
  min-height: 0;
  min-width: 0;
  overflow: hidden;
  isolation: isolate;
  color-scheme: light;
  background: #fff;
  color: #202a33;
  font: 13px/1.4 var(--sheet-ui);
  font-variant-numeric: tabular-nums;
}
.wb-xlsx *, .wb-xlsx *::before, .wb-xlsx *::after { box-sizing: border-box }
.wb-xlsx-radio {
  position: absolute;
  width: 1px;
  height: 1px;
  bottom: 0;
  opacity: 0;
  pointer-events: none;
}
.wb-xlsx-panes, .wb-xlsx-pane {
  min-height: 0;
  min-width: 0;
  flex: 1 1 auto;
}
.wb-xlsx-panes { display: flex; overflow: hidden }
.wb-xlsx-pane {
  display: none;
  overflow: auto;
  overscroll-behavior: contain;
  scroll-padding: 32px 12px 12px ${ROW_HEADER_WIDTH + 6}px;
  scrollbar-color: #c1c9d0 transparent;
  scrollbar-width: thin;
}
.wb-xlsx-single .wb-xlsx-pane { display: block }
.wb-xlsx-table {
  min-width: 100%;
  border-collapse: separate;
  border-spacing: 0;
  table-layout: fixed;
  margin: 0;
  color: inherit;
  font: 14px/1.3 "Aptos", "Calibri", var(--sheet-ui);
}
.wb-xlsx-table[data-grid="hidden"] { --grid-line: transparent }
.wb-xlsx-table th {
  position: sticky;
  user-select: none;
  font: 500 12px/1.2 var(--sheet-ui);
  text-align: center;
  vertical-align: middle;
  padding: 0;
  color: var(--axis-ink);
  background: var(--axis-paper);
  border: solid var(--axis-line);
  border-width: 0 1px 1px 0;
}
.wb-xlsx-table thead th { top: 0; height: 29px; z-index: 2; letter-spacing: .02em }
.wb-xlsx-table .wb-xlsx-gutter { left: 0; z-index: 1; font-size: 11px }
.wb-xlsx-table thead .wb-xlsx-gutter { z-index: 3; background: #eef1f4 }
.wb-xlsx-table thead .wb-xlsx-gutter::after {
  content: "";
  position: absolute;
  bottom: 5px;
  right: 6px;
  border: 5px solid transparent;
  border-right-color: #a4b0ba;
  border-bottom-color: #a4b0ba;
}
.wb-xlsx-table tbody tr { height: 27px }
.wb-xlsx-table td {
  border: solid var(--grid-line);
  border-width: 0 1px 1px 0;
  padding: 2px 7px;
  text-align: left;
  vertical-align: middle;
  white-space: pre;
  overflow: hidden;
  overflow-wrap: anywhere;
}
.wb-xlsx-table tbody tr:hover > th { background: #ebeff2 }
.wb-xlsx-table tbody tr:has(> .office-selected) > th {
  background: var(--sheet-selection);
  color: #096446;
  font-weight: 650;
  box-shadow: inset -2px 0 var(--sheet-green);
}
.wb-xlsx.office-editing .wb-xlsx-table td[data-office-cell]:hover {
  cursor: cell;
  box-shadow: inset 0 0 0 1px #73bda1;
  background-color: #f4fbf8;
}
.wb-xlsx .wb-xlsx-table td.office-selected,
.wb-xlsx .wb-xlsx-table td.office-match {
  outline: 2px solid var(--sheet-green);
  outline-offset: -2px;
  background-image: linear-gradient(#10845c0b, #10845c0b);
}
.wb-xlsx-notice {
  position: sticky;
  bottom: 0;
  left: 0;
  z-index: 2;
  padding: 7px 12px;
  color: #884b10;
  background: #fff7de;
  border-top: 1px solid #f3dfac;
  font-size: 12px;
}
.wb-xlsx-rail {
  display: flex;
  align-items: stretch;
  flex: none;
  min-width: 0;
  height: 37px;
  border-top: 1px solid var(--axis-line);
  background: #f6f8f9;
  user-select: none;
}
.wb-xlsx-navigation {
  display: none;
  flex: none;
  align-items: center;
  padding: 0 5px;
  gap: 2px;
  border-right: 1px solid var(--axis-line);
}
.wb-xlsx-navigation > * {
  display: grid;
  place-items: center;
  width: 26px;
  height: 26px;
  color: #697780;
  border-radius: 5px;
}
.wb-xlsx-navigation > *::after {
  content: "";
  width: 7px;
  height: 7px;
  border: solid currentColor;
  border-width: 1.5px 1.5px 0 0;
  transform: translateX(1px) rotate(-135deg);
}
.wb-xlsx-navigation > :last-child::after { transform: translateX(-1px) rotate(45deg) }
.wb-xlsx-navigation > span { color: #bec6cc }
.wb-xlsx-navigation > label { cursor: pointer }
.wb-xlsx-navigation > label:hover { background: #e3e9ec; color: #283845 }
.wb-xlsx-tabs {
  display: flex;
  flex: 1;
  min-width: 0;
  overflow-x: auto;
  overflow-y: hidden;
  scrollbar-width: none;
  overscroll-behavior-x: contain;
}
.wb-xlsx-tab {
  position: relative;
  display: inline-flex;
  flex: none;
  align-items: center;
  justify-content: center;
  gap: 7px;
  max-width: min(240px, 100%);
  padding: 0 16px;
  color: #56646f;
  cursor: pointer;
  font: 500 12px/1.2 var(--sheet-ui);
  border-right: 1px solid #e1e6ea;
  box-shadow: inset 0 -2px var(--tab-color, transparent);
}
.wb-xlsx-tab > span { white-space: nowrap; text-overflow: ellipsis; overflow: hidden; min-width: 0 }
.wb-xlsx-tab:hover { background: #ebeff2; color: #24343e }
.wb-xlsx-single .wb-xlsx-tab { cursor: default }
.wb-xlsx-tab::before {
  content: "";
  display: var(--sheet-icon, none);
  flex: none;
  width: 13px;
  height: 12px;
  border-radius: 2px;
  border: 1px solid;
  background:
    linear-gradient(currentColor,currentColor) left 3px top / 1px 100% no-repeat,
    linear-gradient(currentColor,currentColor) left top 3px / 100% 1px no-repeat;
}
`

/** Labels dispatch native radio changes, including previous/next navigation.
 * Keeping each pane mounted also preserves its scroll position on a tab switch.
 */
function workbookHtml (rendered: SheetRender[], active: number): string {
  const group = `wbx${Math.random().toString(36).slice(2, 10)}`
  const id = (index: number) => `${group}s${index}`
  const arrow = (index: number) => rendered[index]
    ? `<label aria-hidden="true" for="${id(index)}" title="${escapeHtml(rendered[index].name)}"></label>`
    : '<span aria-hidden="true"></span>'
  const radios: string[] = []
  const tabs: string[] = []
  const navigation: string[] = []
  const panes: string[] = []
  const rules: string[] = []
  const single = rendered.length === 1
  for (const [i, sheet] of rendered.entries()) {
    const name = escapeHtml(sheet.name)
    const key = id(i)
    const checked = `#${key}:checked`
    const tab = `.wb-xlsx-rail .wb-xlsx-tab[for="${key}"]`
    const color = sheet.tabColor ? ` style="--tab-color:${sheet.tabColor}"` : ''
    radios.push(`<input class="wb-xlsx-radio" type="radio" name="${group}" id="${key}" aria-label="${name}"${i === active ? ' checked' : ''}>`)
    tabs.push(`<label class="wb-xlsx-tab" for="${key}" title="${name}"${color}><span>${name}</span></label>`)
    panes.push(`<div class="wb-xlsx-pane">${sheet.html}</div>`)
    if (!single) {
      navigation.push(`<div class="wb-xlsx-navigation" data-for="${key}">${arrow(i - 1)}${arrow(i + 1)}</div>`)
      rules.push(`${checked} ~ .wb-xlsx-rail [data-for="${key}"]{display:flex}`)
      rules.push(`${checked} ~ .wb-xlsx-panes .wb-xlsx-pane:nth-child(${i + 1}){display:block}`)
    }
    rules.push(`${checked} ~ ${tab}{--sheet-icon:block;background:#fff;color:#096446;font-weight:650;box-shadow:inset 0 -2px var(--tab-color,var(--sheet-green))}`)
    rules.push(`#${key}:focus-visible ~ ${tab}{outline:2px solid var(--sheet-green);outline-offset:-3px}`)
  }

  // Match only the header of the selected column. Repeating a :has() search
  // on the entire cell grid for every column would make large sheets sluggish.
  const columns = rendered.reduce((max, sheet) => Math.max(max, sheet.columns), 0)
  const selectors = Array.from({ length: columns }, (_, i) => {
    const label = columnLabel(i + 1)
    return `.wb-xlsx-table[data-active-column="${label}"] th[data-col="${label}"]`
  })
  if (selectors.length) rules.push(`#${group} .wb-xlsx-table:has(.office-selected) :is(${selectors.join(',')}){background:var(--sheet-selection);color:#096446;font-weight:650;box-shadow:inset 0 -2px var(--sheet-green)}`)

  return `<div id="${group}" class="wb-xlsx${single ? ' wb-xlsx-single' : ''}" data-preview-kind="workbook">` +
    radios.join('') + `<div class="wb-xlsx-panes">${panes.join('')}</div>` +
    `<div class="wb-xlsx-rail">${navigation.join('')}<div class="wb-xlsx-tabs">${tabs.join('')}</div></div>` +
    `<style>${rules.join('\n')}</style></div>`
}

export async function renderWorkbookHtml (
  workbook: ExcelJS.Workbook, buffer: Buffer, filePath: string,
  labels: { notice: string; empty: string }
): Promise<string> {
  const palette = await readThemePalette(buffer)

  const rendered: SheetRender[] = []
  let active = 0
  workbook.worksheets.forEach((sheet, index) => {
    if (sheet.state === 'hidden' || sheet.state === 'veryHidden') return
    if (index === workbook.views?.[0]?.activeTab) active = rendered.length
    rendered.push(buildSheetHtml(sheet, palette, rendered.length, labels.notice))
  })

  const body = rendered.length
    ? workbookHtml(rendered, active)
    : `<div class="wb-xlsx wb-xlsx-single" data-preview-kind="workbook"><div class="wb-xlsx-pane"><div style="padding:24px;color:#64748b">${escapeHtml(labels.empty.replace(/<[^>]+>/g, ''))}</div></div></div>`

  return wrapHtmlPreviewDocument(path.basename(filePath), body, XLSX_PREVIEW_CSS)
}
