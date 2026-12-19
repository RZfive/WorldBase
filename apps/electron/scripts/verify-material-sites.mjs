import { execFile } from 'node:child_process'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import bytenode from 'bytenode'
import { build } from 'esbuild'
import { materialPageActions } from './material-page-actions.mjs'

const require = createRequire(import.meta.url)
const dir = await mkdtemp(path.join(tmpdir(), 'worldbase-site-tests-'))
const filename = path.join(dir, 'sites.cjs')
const output = path.join(dir, 'sites.jsc')
const loader = path.join(dir, 'start.cjs')
const env = { ...process.env }
delete env.ELECTRON_RUN_AS_NODE
try {
  await build({
    entryPoints: [fileURLToPath(new URL('../tests/ui/material-sites.ts', import.meta.url))],
    platform: 'node', format: 'cjs', target: ['node22'], bundle: true, minify: true,
    external: ['electron'], outfile: filename, define: await materialPageActions(),
  })
  await bytenode.compileFile({ filename, output, electron: true, compileAsModule: true })
  await writeFile(loader, 'require(' + JSON.stringify(require.resolve('bytenode')) + '); require("./sites.jsc")')
  const { stdout } = await promisify(execFile)(require('electron'), [loader], { env, timeout: 35000 })
  if (!stdout.includes('Material site tests passed')) throw new Error('The site reader stopped before the assertions completed.')
  console.log(stdout.trim())
} finally {
  await rm(dir, { recursive: true, force: true })
}
