export function escapeHtml (value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;')
}

/**
 * Wraps preview content into a standalone HTML document. Styles live inside
 * <body> so they survive the renderer's body-innerHTML extraction.
 */
export function wrapHtmlPreviewDocument (title: string, bodyHtml: string, styleCss: string): string {
  return [
    '<!doctype html>',
    '<html lang="zh-CN">',
    '<head>',
    '  <meta charset="utf-8">',
    `  <title>${escapeHtml(title)}</title>`,
    '</head>',
    '<body>',
    `<style>${styleCss}</style>`,
    bodyHtml,
    '</body>',
    '</html>'
  ].join('\n')
}
