import { presentMermaidSvg } from './mermaid-presentation'

let mermaidModulePromise: Promise<typeof import('mermaid').default> | null = null
let renderQueue: Promise<unknown> = Promise.resolve()
let mermaidRenderCount = 0

export interface MarkdownSegment {
  type: 'markdown' | 'mermaid'
  text: string
}

export interface MermaidRender {
  /** Rendered SVG markup, keyed by the diagram code. */
  svg: string
  /** Root diagram id baked into the SVG; replace it to namespace per instance. */
  id: string
}

// Diagrams are deterministic for a given code block, so memoize the rendered SVG.
// The virtual message list re-mounts rows as they scroll in and out of view; without
// this cache every re-mount would re-run the async render (placeholder -> SVG), which
// changes the row height after measurement and makes the list jump while scrolling.
const MERMAID_CACHE_LIMIT = 60
const mermaidRenderCache = new Map<string, MermaidRender>()
const mermaidInflight = new Map<string, Promise<MermaidRender>>()

function rememberMermaidRender (key: string, render: MermaidRender): MermaidRender {
  if (mermaidRenderCache.has(key)) mermaidRenderCache.delete(key)
  mermaidRenderCache.set(key, render)
  while (mermaidRenderCache.size > MERMAID_CACHE_LIMIT) {
    const oldest = mermaidRenderCache.keys().next().value
    if (oldest === undefined) break
    mermaidRenderCache.delete(oldest)
  }
  return render
}

const MERMAID_BLOCK_RE = /```mermaid\s*\r?\n([\s\S]*?)```/gi

export function splitMarkdownWithMermaid (text: string): MarkdownSegment[] {
  if (!text) return []

  const segments: MarkdownSegment[] = []
  let lastIndex = 0

  for (const match of text.matchAll(MERMAID_BLOCK_RE)) {
    const matchIndex = match.index ?? 0
    if (matchIndex > lastIndex) {
      const markdown = text.slice(lastIndex, matchIndex)
      if (markdown.trim()) segments.push({ type: 'markdown', text: markdown })
    }

    const mermaidCode = match[1]?.trim()
    if (mermaidCode) segments.push({ type: 'mermaid', text: mermaidCode })
    lastIndex = matchIndex + match[0].length
  }

  if (lastIndex < text.length) {
    const markdown = text.slice(lastIndex)
    if (markdown.trim()) segments.push({ type: 'markdown', text: markdown })
  }

  return segments.length > 0 ? segments : [{ type: 'markdown', text }]
}

async function getMermaid () {
  if (!mermaidModulePromise) {
    mermaidModulePromise = import('mermaid').then(module => module.default)
  }

  const mermaid = await mermaidModulePromise
  return mermaid
}

export async function renderMermaidSvg (code: string): Promise<string> {
  return (await renderMermaid(code)).svg
}

/**
 * Synchronously return a previously rendered diagram, if any. Lets callers paint a
 * recycled row at its final height on mount (no async placeholder -> SVG resize).
 */
export type MermaidTheme = 'light' | 'dark'
export function currentMermaidTheme(): MermaidTheme {
  if (typeof document === 'undefined') return 'light'
  return document.documentElement.dataset.theme === 'dark' ? 'dark' : 'light'
}
function mermaidCacheKey(code: string, theme: MermaidTheme): string { return `presentation-v2:${theme}:${code.trim()}` }
export function getCachedMermaid (code: string, theme: MermaidTheme = currentMermaidTheme()): MermaidRender | null {
  return mermaidRenderCache.get(mermaidCacheKey(code, theme)) ?? null
}

export async function renderMermaid (code: string, theme: MermaidTheme = currentMermaidTheme()): Promise<MermaidRender> {
  const key = mermaidCacheKey(code, theme)
  const cached = mermaidRenderCache.get(key)
  if (cached) return cached

  const inflight = mermaidInflight.get(key)
  if (inflight) return inflight

  // initialize() mutates Mermaid's global configuration. Serialize themed
  // renders so a light preview cannot overwrite an in-flight dark diagram.
  const promise = renderQueue.then(async (): Promise<MermaidRender> => {
    const mermaid = await getMermaid()
    const dark = theme === 'dark'
    mermaid.initialize({
      startOnLoad: false, securityLevel: 'strict', theme: 'base',
      fontFamily: '-apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif',
      themeVariables: {
        darkMode: dark, background: dark ? '#111720' : '#f8f9fc',
        primaryColor: dark ? '#1d2530' : '#f7f8fb',
        primaryTextColor: dark ? '#d7dfeb' : '#3a4250',
        primaryBorderColor: dark ? '#394352' : '#d6dbe5',
        secondaryColor: dark ? '#1c2d31' : '#edf5f3',
        tertiaryColor: dark ? '#202531' : '#f3f4f8',
        lineColor: dark ? '#78869b' : '#9ba5b6',
        textColor: dark ? '#d7dfeb' : '#3a4250',
        edgeLabelBackground: dark ? '#161d28' : '#f8f9fc',
        fontSize: '13px'
      },
      themeCSS: `
        .nodeLabel, .edgeLabel { font-weight: 450; line-height: 1.55; }
        .nodeLabel p { margin: 0; }
        .flowchart-link { stroke-width: 1.25px; }
        .node.md-node-origin .md-node-surface {
          fill: ${dark ? '#283147' : '#eef1fb'};
          stroke: ${dark ? '#56648a' : '#b7c1dd'};
        }
      `,
      flowchart: { padding: 14, nodeSpacing: 24, rankSpacing: 44, diagramPadding: 12, curve: 'basis' }
    })
    const hasRandomUuid = typeof globalThis.crypto !== 'undefined' && typeof globalThis.crypto.randomUUID === 'function'
    const diagramId = hasRandomUuid
      ? globalThis.crypto.randomUUID()
      : `${Date.now()}-${mermaidRenderCount++}`
    const id = `chat-mermaid-diagram-${diagramId}`
    const { svg } = await mermaid.render(id, code.trim())
    return rememberMermaidRender(key, { svg: presentMermaidSvg(svg), id })
  })
  renderQueue = promise.catch(() => undefined)

  mermaidInflight.set(key, promise)
  try {
    return await promise
  } finally {
    mermaidInflight.delete(key)
  }
}
