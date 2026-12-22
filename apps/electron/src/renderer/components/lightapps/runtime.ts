import type { LightAppDefinition } from '../../../shared/lightapps'
import { currentHtmlPreviewTheme, readHtmlPreviewThemeVariables } from '../chat/html-preview'
import guest from './guest.js?raw'

const policy = [
  "default-src 'none'", "script-src 'unsafe-inline' 'wasm-unsafe-eval'", "style-src 'unsafe-inline'",
  "img-src data: blob:", "font-src data:", "media-src data: blob:", "connect-src 'none'",
  "frame-src 'none'", "object-src 'none'", "form-action 'none'", "base-uri 'none'"
].join('; ')

interface Compiled { css: string; code: string }
const cache = new Map<string, Compiled>()
function compileView (source: string) {
  return new Promise<Compiled>((resolve, reject) => {
    const cached = cache.get(source)
    if (cached) { resolve(cached); return }
    const worker = new Worker(new URL('./compiler.worker.ts', import.meta.url), { type: 'module' })
    const timer = window.setTimeout(() => { worker.terminate(); reject(new Error('Compilation timed out')) }, 10000)
    const stop = () => { clearTimeout(timer); worker.terminate() }
    worker.onerror = event => { stop(); reject(new Error(event.message || 'Compiler unavailable')) }
    worker.onmessage = ({ data }) => {
      stop()
      if (data.error) return reject(new Error(data.error))
      if (source.length < 100000 && data.css.length < 200000) {
        if (cache.size >= 6) cache.delete(cache.keys().next().value!)
        cache.set(source, data)
      }
      resolve(data)
    }
    worker.postMessage(source)
  })
}

const escapeEnd = (s: string) => s.replace(/<\/(script|style)/gi, '<\\/$1')
export async function lightAppDocument (app: LightAppDefinition, nonce: string, lang: string) {
  const theme = currentHtmlPreviewTheme()
  const vars = Object.entries(readHtmlPreviewThemeVariables(theme)).map(([k, v]) => k + ':' + v).join(';')
  const head = [
    '<!doctype html><html lang="' + (lang.startsWith('zh') ? 'zh' : 'en') + '" data-theme="' + theme + '"><head>',
    '<meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="' + policy + '">',
    '<meta name="viewport" content="width=device-width,initial-scale=1">',
    '<style>:root{color-scheme:' + theme + ';' + vars + '}body{margin:0;font:14px/1.5 system-ui,sans-serif;background:var(--wb-bg);color:var(--wb-text)}button{cursor:pointer}button:disabled{cursor:default}</style>',
    '<script data-nonce="' + nonce + '">' + guest + '</script>'
  ].join('')
  // Always put policy and guest *before* the first byte of untrusted input.
  if (!app.tsx) return head + '</head><body>' + (app.html || '') + '</body></html>'
  const [{ code, css }, react, three, pixi] = await Promise.all([
    compileView(app.tsx), import('virtual:wb-react'),
    /['"]three['"]/.test(app.tsx) ? import('virtual:wb-three') : null,
    /['"]pixi\.js['"]/.test(app.tsx) ? import('virtual:wb-pixi') : null
  ])
  return head + '<style>' + escapeEnd(css) + '</style></head><body><div id="root"></div><script>' +
    escapeEnd([react.default, three?.default, pixi?.default].join(';\n')) + '</script><script>' +
    '(function(){const exports={};const require=name=>{switch(name){' +
    'case "react":return React;case "react-dom/client":return ReactDOM;case "@worldbase/sdk":return {wb,...wb};' +
    'case "three":return window.THREE;case "pixi.js":return window.PIXI;default:throw Error("Unsupported module: "+name)}};' +
    escapeEnd(code) + '\n;ReactDOM.createRoot(document.getElementById("root")).render(React.createElement(exports.default));})();' +
    '</script></body></html>'
}
