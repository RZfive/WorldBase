import { execFileSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import { rm } from 'node:fs/promises'
import { homedir } from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

// The addon only needs Node-API C headers (not version-specific V8 or Electron headers).
export async function buildDesktopGlass (outputDir) {
  const output = path.join(outputDir, 'desktop-glass.node')
  await rm(output, { force: true })
  if (process.platform !== 'darwin') return
  const candidates = [
    process.env.npm_config_nodedir && path.join(process.env.npm_config_nodedir, 'include/node'),
    path.resolve(path.dirname(process.execPath), '../include/node'),
    path.join(homedir(), 'Library/Caches/node-gyp', process.versions.node, 'include/node')
  ]
  const headers = candidates.find(dir => dir && existsSync(path.join(dir, 'node_api.h')))
  if (!headers) {
    console.warn('[desktop-glass] Node-API headers not found; using macOS vibrancy instead. Set npm_config_nodedir to a Node installation for Liquid Glass.')
    return
  }
  const source = fileURLToPath(new URL('../electron/native/desktop-glass.m', import.meta.url))
  execFileSync('xcrun', [
    'clang', '-bundle', '-fobjc-arc', '-mmacosx-version-min=12.0', '-arch', process.arch,
    '-Wl,-undefined,dynamic_lookup', '-framework', 'AppKit', '-I', headers, source, '-o', output
  ], { stdio: 'inherit' })
  console.log('[desktop-glass] Built AppKit material for the desktop panel')
}
