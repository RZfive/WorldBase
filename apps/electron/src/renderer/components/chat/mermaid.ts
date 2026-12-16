import { presentMermaidSvg } from './mermaid-presentation'

let mermaidModulePromise: Promise<typeof import('mermaid').default> | null = null
let renderQueue: Promise<unknown> = Promise.resolve()
let mermaidRenderCount = 0
let initializedTheme: MermaidTheme | undefined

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
const mermaidInflight = new Map<string, {
  promise: Promise<MermaidRender>
  consumers: Set<AbortSignal | undefined>
}>()

function readMermaidRender (key: string): MermaidRender | null {
  const hit = mermaidRenderCache.get(key)
  if (!hit) return null
  // Rows revisited while scrolling should outlive one-off renders.
  mermaidRenderCache.delete(key)
  mermaidRenderCache.set(key, hit)
  return hit
}

function rememberMermaidRender (key: string, render: MermaidRender): MermaidRender {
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

function getMermaid () {
  if (!mermaidModulePromise) {
    mermaidModulePromise = import('mermaid').then(module => {
      // A speculative import can finish before window.load. Only the chat
      // renderer should decide which diagrams get processed.
      module.default.startOnLoad = false
      return module.default
    }).catch(error => {
      mermaidModulePromise = null
      throw error
    })
  }
  return mermaidModulePromise
}

/** Start loading at the opening fence without parsing an incomplete graph. */
export function preloadMermaid (): void {
  if (!mermaidModulePromise) void getMermaid().catch(() => undefined)
}

export async function renderMermaidSvg (code: string): Promise<string> {
  return (await renderMermaid(code)).svg
}

export type MermaidTheme = 'light' | 'dark'
export function currentMermaidTheme(): MermaidTheme {
  if (typeof document === 'undefined') return 'light'
  return document.documentElement.dataset.theme === 'dark' ? 'dark' : 'light'
}
function mermaidCacheKey(code: string, theme: MermaidTheme): string { return `presentation-v2:${theme}:${code.trim()}` }
export function getCachedMermaid (code: string, theme: MermaidTheme = currentMermaidTheme()): MermaidRender | null {
  return readMermaidRender(mermaidCacheKey(code, theme))
}

function applyTheme (mermaid: typeof import('mermaid').default, theme: MermaidTheme): void {
  // Mermaid resets per-diagram directives to this site configuration on render.
  if (theme === initializedTheme) return
  const dark = theme === 'dark'
  mermaid.initialize({
    startOnLoad: false, securityLevel: 'strict', suppressErrorRendering: true, theme: 'base',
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
  initializedTheme = theme
}

export function renderMermaid (
  code: string, theme: MermaidTheme = currentMermaidTheme(), signal?: AbortSignal
): Promise<MermaidRender> {
  const key = mermaidCacheKey(code, theme)
  const cached = readMermaidRender(key)
  if (cached) return Promise.resolve(cached)

  const inflight = mermaidInflight.get(key)
  if (inflight) {
    inflight.consumers.add(signal)
    return inflight.promise
  }

  // initialize() mutates global configuration. Serialize renders across themes,
  // skipping queued work when all rows (including any preview) have gone away.
  const consumers = new Set([signal])
  const promise = renderQueue.then(async (): Promise<MermaidRender> => {
    try {
      const mermaid = await getMermaid()
      if ([...consumers].every(consumer => consumer?.aborted)) {
        throw new DOMException('Diagram no longer visible', 'AbortError')
      }
      applyTheme(mermaid, theme)
      const diagramId = globalThis.crypto?.randomUUID?.() ?? `${Date.now()}-${mermaidRenderCount++}`
      const id = `chat-mermaid-diagram-${diagramId}`
      const { svg } = await mermaid.render(id, code.trim())
      return rememberMermaidRender(key, { svg: presentMermaidSvg(svg), id })
    } finally {
      mermaidInflight.delete(key)
    }
  })
  // Let Chromium paint each finished diagram before the next layout, without
  // delaying an isolated diagram or waiting for an idle callback.
  renderQueue = promise.then(() => {
    if (mermaidInflight.size) return globalThis.scheduler?.yield?.()
  }).catch(() => undefined)
  mermaidInflight.set(key, { promise, consumers })
  return promise
}
