import fs from 'node:fs/promises'
import path from 'node:path'
import yauzl from 'yauzl'
import { canOpenLocally, localFileHref, type LocalFileRequest, type LocalFileResult } from '../../shared/local-file-link.js'
import { normalizeAdditionalRoots, workspacePathKey } from '../../shared/workspace-folders.js'
import { expandFolderWorkspacePath } from './folder-workspace-fs.js'

function localPath (value: string): boolean {
  return !!value && !/[\0\r\n]|^[\\/]{2}/.test(value) &&
    (!/^[a-z][a-z0-9+.-]*:/i.test(value) || (process.platform === 'win32' && /^[a-z]:[\\/]/i.test(value)))
}

function absolute (value: string): boolean {
  return typeof value === 'string' && localPath(value) && path.isAbsolute(value)
}

function inside (root: string, file: string): boolean {
  const relative = path.relative(root, file)
  return relative !== '..' && !relative.startsWith('..' + path.sep) && !path.isAbsolute(relative)
}

async function inspect (filePath: string, root?: string): Promise<LocalFileResult> {
  const missing = { filePath, kind: 'missing' } as const
  try {
    const stat = await fs.stat(filePath)
    if (root && !inside(await fs.realpath(root), await fs.realpath(filePath))) {
      throw new Error('File is outside the workspace')
    }
    if (!stat.isFile() && !stat.isDirectory()) throw new Error('Unsupported file type')
    return { filePath, kind: stat.isDirectory() ? 'directory' : 'file', size: stat.size, mtimeMs: stat.mtimeMs }
  } catch (error) {
    if (['ENOENT', 'ENOTDIR'].includes((error as NodeJS.ErrnoException).code || '')) return missing
    throw error
  }
}

// Use the real destination first. Only try a small set of known roots and
// completed writes when it is absent. Never scan directories or pick the
// first file in a set of ambiguous matches.
export async function resolveLocalFile (request: LocalFileRequest, projectsDir: string): Promise<LocalFileResult> {
  const raw = typeof request?.path === 'string' ? request.path.trim() : ''
  const parsed = /^file:/i.test(raw) ? localFileHref(raw) : raw
  const sandbox = /^sandbox:\//i.test(parsed || '')
  const source = expandFolderWorkspacePath((parsed || '').replace(/^sandbox:\//i, '/').replace(/\\/g, '/'))
  if (!localPath(source)) throw new Error('Invalid local file path')
  const primary = request.rootPath && absolute(request.rootPath) ? path.resolve(request.rootPath) : ''
  const roots = primary ? [primary, ...normalizeAdditionalRoots(primary, request.additionalRoots).filter(absolute)] : []
  const base = request.relativeTo && absolute(request.relativeTo) ? path.dirname(request.relativeTo) : ''
  const relative = !path.isAbsolute(source)
  const exact = path.resolve(base || primary || projectsDir, source)
  const boundary = base ? roots.find(root => inside(root, base)) || base : primary || projectsDir
  if (relative && !inside(boundary, exact)) throw new Error('File is outside the workspace')
  const target = await inspect(exact, relative ? boundary : undefined)
  if (target.kind !== 'missing') {
    if (target.kind === 'file' && request.includeArchive && /\.zip$/i.test(exact)) {
      target.archive = await listArchive(exact).catch(() => null)
    }
    return target
  }
  // Never substitute a different project for a deleted known output or
  // redirect a link relative to a document to an unrelated sibling.
  if (request.exact) return target
  const virtual = sandbox || source.startsWith('/mnt/data/')
  if ((base && relative) || (!relative && !virtual &&
      (roots.some(root => inside(root, exact)) || inside(projectsDir, exact)))) return target

  const candidates = new Map<string, { filePath: string; root?: string }>()
  function add (filePath: string, root?: string) {
    if (!absolute(filePath) || (root && !inside(root, filePath))) return
    const key = workspacePathKey(filePath)
    if (key !== workspacePathKey(exact)) candidates.set(key, { filePath, root })
  }
  const parts = (relative ? path.relative(boundary, exact) : exact).split(path.sep)
  const suffix = virtual ? source.replace(/^\/(?:mnt\/data\/)?/, '') : ''
  for (const root of roots) {
    if (relative) add(path.resolve(root, ...parts), root)
    if (virtual) add(path.resolve(root, suffix), root)
    // A model may report a stale /Users/.../projects/<name>/... prefix.
    // Anchor to a complete project component, never just a matching filename.
    const name = root === primary && request.rootName
    const index = Math.max(parts.lastIndexOf(path.basename(root), -2), name ? parts.lastIndexOf(name, -2) : -1)
    if (index >= 0) add(path.resolve(root, ...parts.slice(index + 1)), root)
  }
  if (virtual && !primary) add(path.resolve(projectsDir, suffix), projectsDir)

  const tail = virtual ? suffix : parts.slice(relative ? 0 : -2).join('/')
  if (tail && (relative || virtual || tail.includes('/')) && Array.isArray(request.writtenPaths)) {
    const key = workspacePathKey('/' + tail)
    for (const written of request.writtenPaths) {
      if (!absolute(written)) continue
      const normalized = path.normalize(written)
      if (workspacePathKey(normalized).endsWith(key)) add(normalized)
    }
  }
  if (candidates.size > 64) return target
  const found = await Promise.all(Array.from(candidates.values(), async ({ filePath, root }) => {
    try { return await inspect(filePath, root) } catch { return null }
  }))
  const files = found.filter(item => item?.kind === 'file')
  return files.length === 1 ? files[0]! : target
}

// Read only the central directory, and never extract or execute archive data.
function listArchive (filePath: string): Promise<NonNullable<LocalFileResult['archive']>> {
  return new Promise((resolve, reject) => {
    yauzl.open(filePath, { lazyEntries: true, autoClose: false }, (error, zip) => {
      if (error) return reject(error)
      const entries: Array<{ name: string; size: number }> = []
      const finish = () => {
        zip.close()
        resolve({ count: zip.entryCount, entries })
      }
      zip.once('error', error => { zip.close(); reject(error) })
      zip.once('end', finish)
      zip.on('entry', (entry: yauzl.Entry) => {
        entries.push({ name: entry.fileName.slice(0, 1024), size: entry.uncompressedSize })
        if (entries.length === 200) finish()
        else zip.readEntry()
      })
      zip.readEntry()
    })
  })
}

export async function localFileAction (
  filePath: string, action: 'open' | 'reveal',
  shell: { openPath: (path: string) => Promise<string>; showItemInFolder: (path: string) => void },
  errors: { invalid: string; missing: string; unsupported: string }
): Promise<void> {
  if (!absolute(filePath) || !['open', 'reveal'].includes(action)) throw new Error(errors.invalid)
  const target = await inspect(path.resolve(filePath))
  const destination = target.filePath
  if (action === 'reveal') {
    if (target.kind !== 'missing') return shell.showItemInFolder(destination)
    const parent = path.dirname(destination)
    if ((await inspect(parent)).kind !== 'directory') throw new Error(errors.missing)
    return shell.showItemInFolder(parent)
  }
  if (target.kind === 'missing') throw new Error(errors.missing)
  if (target.kind !== 'file' || !canOpenLocally(destination) || !canOpenLocally(await fs.realpath(destination))) {
    throw new Error(errors.unsupported)
  }
  const error = await shell.openPath(destination)
  if (error) throw new Error(error)
}
