/**
 * Sandboxed, self-contained document builder for inline interactive HTML demos
 * in chat messages. The frame runs with `sandbox="allow-scripts"` (no
 * same-origin, forms, popups or top navigation) and a restrictive CSP, so the
 * only way it communicates with the app is the small postMessage bridge below.
 */

export type HtmlPreviewTheme = 'light' | 'dark'

export const HTML_PREVIEW_CSP = [
  "default-src 'none'",
  "script-src 'unsafe-inline'",
  "style-src 'unsafe-inline'",
  'img-src data: blob:',
  'font-src data:',
  'media-src data: blob:',
  "connect-src 'none'",
  "frame-src 'none'",
  "object-src 'none'",
  "form-action 'none'",
  "base-uri 'none'"
].join('; ')

const THEME_FALLBACKS: Record<HtmlPreviewTheme, Record<string, string>> = {
  light: {
    '--wb-bg': '#ffffff',
    '--wb-surface': '#f3f5fa',
    '--wb-text': '#202735',
    '--wb-text-strong': '#0f1220',
    '--wb-muted': '#4f5c70',
    '--wb-border': 'rgba(29, 33, 51, 0.12)',
    '--wb-accent': '#5262b3',
    '--wb-accent-strong': '#3242c4',
    '--wb-accent-soft': 'rgba(82, 98, 179, 0.12)',
    '--wb-danger': '#c23a3a',
    '--wb-success': '#177e4e'
  },
  dark: {
    '--wb-bg': '#151d29',
    '--wb-surface': '#1e2938',
    '--wb-text': '#eef2f8',
    '--wb-text-strong': '#f8fafc',
    '--wb-muted': '#a7b4c6',
    '--wb-border': 'rgba(148, 163, 184, 0.18)',
    '--wb-accent': '#7d89ff',
    '--wb-accent-strong': '#a1adeb',
    '--wb-accent-soft': 'rgba(125, 137, 255, 0.16)',
    '--wb-danger': '#f87171',
    '--wb-success': '#22c55e'
  }
}

const HOST_VARIABLE_SOURCES: Record<string, string> = {
  '--wb-bg': '--app-panel-strong',
  '--wb-surface': '--app-panel-muted',
  '--wb-text': '--app-text',
  '--wb-text-strong': '--app-text-strong',
  '--wb-muted': '--app-text-muted',
  '--wb-border': '--app-border',
  '--wb-accent': '--app-accent',
  '--wb-accent-strong': '--app-accent-strong',
  '--wb-accent-soft': '--app-accent-soft',
  '--wb-danger': '--app-danger',
  '--wb-success': '--app-success'
}

export function currentHtmlPreviewTheme (): HtmlPreviewTheme {
  if (typeof document === 'undefined') return 'light'
  return document.documentElement.dataset.theme === 'dark' ? 'dark' : 'light'
}

function sanitizeCssValue (value: string | undefined | null): string | undefined {
  const trimmed = (value || '').trim()
  if (!trimmed || /[\r\n;{}<>]/.test(trimmed)) return undefined
  if (/\b(?:var|url|expression)\s*\(/i.test(trimmed)) return undefined
  return trimmed
}

export function resolveHtmlPreviewVariables (
  theme: HtmlPreviewTheme,
  provided: Record<string, string> = {}
): Record<string, string> {
  const resolved = { ...THEME_FALLBACKS[theme] }
  for (const [name, value] of Object.entries(provided)) {
    if (!/^--wb-[a-z-]+$/.test(name)) continue
    const safe = sanitizeCssValue(value)
    if (safe) resolved[name] = safe
  }
  return resolved
}

export function readHtmlPreviewThemeVariables (
  theme: HtmlPreviewTheme = currentHtmlPreviewTheme()
): Record<string, string> {
  const provided: Record<string, string> = {}
  if (typeof document !== 'undefined' && typeof getComputedStyle === 'function') {
    const styles = getComputedStyle(document.documentElement)
    for (const [name, source] of Object.entries(HOST_VARIABLE_SOURCES)) {
      const value = styles.getPropertyValue(source)
      if (value) provided[name] = value
    }
  }
  return resolveHtmlPreviewVariables(theme, provided)
}

const BASE_STYLE = `
*, *::before, *::after { box-sizing: border-box; }
html { background: transparent; }
body {
  margin: 0;
  padding: 0;
  display: flow-root;
  background: transparent;
  color: var(--wb-text, #202735);
  font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", "Microsoft YaHei", sans-serif;
  font-size: 14px;
  line-height: 1.55;
  -webkit-font-smoothing: antialiased;
}
button, input, select, textarea { font: inherit; color: inherit; }
`

export const HTML_PREVIEW_BRIDGE_SCRIPT = `(function () {
  var root = document.documentElement;
  var lastHeight = 0;
  var frame = 0;
  function post(message) {
    try {
      window.parent.postMessage(Object.assign({ type: 'worldbase-html-preview' }, message), '*');
    } catch (error) {}
  }
  function measure() {
    var body = document.body;
    if (!body || !body.isConnected) return;
    var rect = body.getBoundingClientRect();
    var style = window.getComputedStyle(body);
    var height = Math.ceil(rect.height + (parseFloat(style.marginTop) || 0) + (parseFloat(style.marginBottom) || 0));
    if (!(height > 0)) return;
    if (Math.abs(height - lastHeight) < 1) return;
    lastHeight = height;
    post({ event: 'resize', height: height });
  }
  function schedule() {
    if (frame) return;
    frame = window.requestAnimationFrame(function () {
      frame = 0;
      measure();
    });
  }
  function applyTheme(theme, vars) {
    if (theme === 'dark' || theme === 'light') {
      root.dataset.theme = theme;
      root.style.colorScheme = theme;
    }
    if (vars && typeof vars === 'object') {
      Object.keys(vars).forEach(function (name) {
        if (name.indexOf('--wb-') === 0 && typeof vars[name] === 'string') {
          root.style.setProperty(name, vars[name]);
        }
      });
    }
    schedule();
  }
  window.addEventListener('message', function (event) {
    if (event.source !== window.parent) return;
    var data = event.data;
    if (!data || data.type !== 'worldbase-html-preview-host') return;
    if (data.event === 'theme') applyTheme(data.theme, data.vars);
  });
  document.addEventListener('click', function (event) {
    var target = event.target instanceof Element ? event.target.closest('a[href]') : null;
    if (!target) return;
    var href = target.getAttribute('href') || '';
    if (href.charAt(0) === '#') return;
    event.preventDefault();
  }, true);
  document.addEventListener('submit', function (event) {
    event.preventDefault();
  }, true);
  function settle() {
    schedule();
    setTimeout(schedule, 120);
    setTimeout(schedule, 450);
  }
  function observe() {
    schedule();
    if (typeof ResizeObserver === 'function') {
      var observer = new ResizeObserver(schedule);
      observer.observe(document.documentElement);
      if (document.body) observer.observe(document.body);
    }
    if (document.fonts && document.fonts.ready) document.fonts.ready.then(schedule);
  }
  if (document.readyState === 'complete') {
    observe();
    settle();
  } else {
    document.addEventListener('DOMContentLoaded', function () {
      observe();
      schedule();
    }, { once: true });
    window.addEventListener('load', settle, { once: true });
  }
  schedule();
  post({ event: 'ready' });
})();`

function createHeadInjection (theme: HtmlPreviewTheme, variables: Record<string, string>): string {
  const declarations = Object.entries(variables)
    .map(([name, value]) => `${name}: ${value};`)
    .join(' ')
  const themeScript = `document.documentElement.dataset.theme=${JSON.stringify(theme)};document.documentElement.style.colorScheme=${JSON.stringify(theme)};`
  return [
    '<meta charset="utf-8">',
    `<meta http-equiv="Content-Security-Policy" content="${HTML_PREVIEW_CSP}">`,
    `<meta name="color-scheme" content="${theme}">`,
    `<style id="worldbase-html-preview-style">:root { color-scheme: ${theme}; ${declarations} }${BASE_STYLE}</style>`,
    `<script>${themeScript}</script>`
  ].join('')
}

function insertBeforeDocumentEnd (document: string, tail: string): string {
  const lower = document.toLowerCase()
  const bodyEnd = lower.lastIndexOf('</body>')
  if (bodyEnd >= 0) return document.slice(0, bodyEnd) + tail + document.slice(bodyEnd)
  const htmlEnd = lower.lastIndexOf('</html>')
  if (htmlEnd >= 0) return document.slice(0, htmlEnd) + tail + document.slice(htmlEnd)
  return document + tail
}

export interface HtmlPreviewDocumentOptions {
  theme?: HtmlPreviewTheme
  vars?: Record<string, string>
}

export function buildHtmlPreviewDocument (code: string, options: HtmlPreviewDocumentOptions = {}): string {
  const theme: HtmlPreviewTheme = options.theme === 'dark' ? 'dark' : 'light'
  const variables = resolveHtmlPreviewVariables(theme, options.vars)
  const head = createHeadInjection(theme, variables)
  const tail = `<script>${HTML_PREVIEW_BRIDGE_SCRIPT}</script>`
  const source = code || ''
  const leading = source.replace(/^\s*(?:<!--[\s\S]*?-->\s*)*/, '')
  const isDocument = /^(?:<!doctype\s+html|<html[\s>]|<head[\s>]|<body[\s>])/i.test(leading)

  if (!isDocument) {
    return `<!doctype html><html lang="en" data-theme="${theme}"><head>${head}</head><body>${source}${tail}</body></html>`
  }

  const headOpen = /<head(?:\s[^>]*)?>/i.exec(source)
  let document: string
  if (headOpen) {
    const end = headOpen.index + headOpen[0].length
    document = source.slice(0, end) + head + source.slice(end)
  } else {
    const htmlOpen = /<html(?:\s[^>]*)?>/i.exec(source)
    if (htmlOpen) {
      const end = htmlOpen.index + htmlOpen[0].length
      document = source.slice(0, end) + `<head>${head}</head>` + source.slice(end)
    } else {
      const doctype = /<!doctype[^>]*>/i.exec(source)
      if (doctype) {
        const end = doctype.index + doctype[0].length
        document = source.slice(0, end) + `<head>${head}</head>` + source.slice(end)
      } else {
        document = `<head>${head}</head>` + source
      }
    }
  }
  return insertBeforeDocumentEnd(document, tail)
}
