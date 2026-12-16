import hljs from 'highlight.js/lib/common'

// Keep the worker small. The renderer already has the full registry and can
// handle the less common grammars as well as environments without workers.
self.onmessage = ({ data: { id, code, language } }: MessageEvent<{ id: number; code: string; language: string }>) => {
  const html = hljs.getLanguage(language) ? hljs.highlight(code, { language, ignoreIllegals: true }).value : null
  self.postMessage({ id, html })
}
