import assert from 'node:assert/strict'
import test from 'node:test'
import {
  HTML_PREVIEW_CSP,
  buildHtmlPreviewDocument,
  resolveHtmlPreviewVariables
} from '../src/renderer/components/chat/html-preview.ts'

test('wraps fragments in a sandboxed, offline document with theme variables', () => {
  const html = buildHtmlPreviewDocument('<button id="go">Try</button><script>document.getElementById("go").textContent="ok"</script>', {
    theme: 'dark'
  })
  assert.ok(html.startsWith('<!doctype html>'))
  assert.ok(html.includes(`<meta http-equiv="Content-Security-Policy" content="${HTML_PREVIEW_CSP}">`))
  assert.ok(html.includes('default-src \'none\''))
  assert.ok(html.includes("connect-src 'none'"))
  assert.ok(html.includes("form-action 'none'"))
  assert.ok(html.includes('data-theme="dark"'))
  assert.ok(html.includes('--wb-bg: #151d29'))
  assert.ok(html.includes('--wb-accent: #396ecf'))
  assert.ok(html.includes('--wb-accent-strong: #88b7ff'))
  assert.ok(html.includes('<button id="go">Try</button>'))
  assert.ok(html.includes('worldbase-html-preview'))
  const cspIndex = html.indexOf('Content-Security-Policy')
  const userScriptIndex = html.indexOf('getElementById("go")')
  assert.ok(cspIndex < userScriptIndex, 'CSP must be declared before user scripts')
})

test('injects the security policy and bridge into full documents', () => {
  const source = '<!DOCTYPE html><html><head><script>window.ready = false</script></head><body><div id="app"></div></body></html>'
  const html = buildHtmlPreviewDocument(source, { theme: 'light' })
  const headIndex = html.indexOf('<head>')
  const cspIndex = html.indexOf('Content-Security-Policy')
  const userScriptIndex = html.indexOf('window.ready = false')
  assert.ok(headIndex < cspIndex && cspIndex < userScriptIndex, 'policy precedes document scripts')
  assert.ok(html.endsWith('</body></html>'))
  assert.ok(html.includes('<div id="app"></div><script>'))
  assert.ok(html.includes('--wb-bg: #ffffff'))
})

test('adds a missing head to a full document and keeps the bridge at the end', () => {
  const source = '<!doctype html><html lang="zh"><body><p>demo</p></body></html>'
  const html = buildHtmlPreviewDocument(source, { theme: 'light' })
  assert.ok(html.includes('<html lang="zh"><head>'))
  assert.ok(html.includes('<p>demo</p><script>'))
  assert.ok(html.includes('</script></body></html>'))
})

test('theme variables are sanitized and reject CSS or markup escape attempts', () => {
  const variables = resolveHtmlPreviewVariables('light', {
    '--wb-text': '#112233',
    '--wb-accent': 'red; } </style><script>alert(1)</script>',
    '--wb-border': 'var(--host-secret)',
    '--not-a-theme-variable': 'red',
    '--wb-bg': 'url(https://example.invalid/x.png)'
  })
  assert.equal(variables['--wb-text'], '#112233')
  assert.equal(variables['--wb-accent'], '#3168cc')
  assert.equal(variables['--wb-accent-strong'], '#2658b1')
  assert.equal(variables['--wb-border'], 'rgba(29, 33, 51, 0.12)')
  assert.equal(variables['--wb-bg'], '#ffffff')
  assert.equal(variables['--not-a-theme-variable'], undefined)
  const html = buildHtmlPreviewDocument('<b>hi</b>', { vars: { '--wb-text': '#112233' } })
  assert.ok(html.includes('--wb-text: #112233;'))
})

test('the bridge reports height and only accepts parent theme messages', () => {
  const html = buildHtmlPreviewDocument('<div>demo</div>', { theme: 'light' })
  assert.ok(html.includes("data.type !== 'worldbase-html-preview-host'"))
  assert.ok(html.includes('window.parent.postMessage'))
  assert.ok(html.includes("event: 'resize'"))
  assert.ok(html.includes('ResizeObserver'))
  assert.ok(html.includes('preventDefault()'))
})
