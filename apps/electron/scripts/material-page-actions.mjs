import { build } from 'esbuild'
import { fileURLToPath } from 'node:url'

// Function.prototype.toString() has no usable source after bytecode
// compilation. Embed the page-side code as a string before that step.
export async function materialPageActions () {
  const result = await build({
    entryPoints: [fileURLToPath(new URL('../src/shared/material-page-actions.ts', import.meta.url))],
    bundle: true, platform: 'browser', format: 'iife', globalName: 'siteActions',
    target: 'es2022', write: false, minify: true, legalComments: 'none',
  })
  return { __MATERIAL_PAGE_ACTIONS__: JSON.stringify(result.outputFiles[0].text) }
}
