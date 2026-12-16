import fs from 'node:fs'
import fsp from 'node:fs/promises'
import path from 'node:path'
import type { Readable } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import yauzl, { type Entry, type ZipFile } from 'yauzl'
import { t } from '../i18n/main-i18n.js'

// Match the native install_skill budget, applied to each independent package.
const MAX_FILES = 500
const MAX_SCAN_ENTRIES = 5_000
const MAX_BYTES = 20 * 1024 * 1024
const IGNORED = new Set(['.git', '.hg', '.svn', '.venv', 'node_modules', '__pycache__', '__macosx', '.ds_store'])

export function ignoreSkillFile (name: string): boolean {
  return IGNORED.has(name.toLowerCase()) || name.startsWith('._') ||
    (/^\.env(?:\.|$)/i.test(name) && name !== '.env.example')
}

export function safeSkillPath (relativePath: string): boolean {
  return relativePath.split('/').every(part => part && part !== '.' && part !== '..' && !/[\\:\0]/.test(part))
}

interface SourceFile {
  relativePath: string
  copy: (output: string, remaining: number) => Promise<number>
}

export interface SkillPackage {
  root: string
  entryFile: string
  files: SourceFile[]
}

function checkSize (bytes: number, remaining: number) {
  if (bytes > remaining) throw new Error(t('mainDialog.skillTooLarge'))
}

function localFile (file: string, relativePath: string): SourceFile {
  return {
    relativePath,
    async copy (output, remaining) {
      const stat = await fsp.lstat(file)
      if (!stat.isFile()) throw new Error(t('mainDialog.skillUnsafePath'))
      checkSize(stat.size, remaining)
      await fsp.copyFile(file, output, fs.constants.COPYFILE_EXCL)
      return stat.size
    }
  }
}

async function directoryFiles (root: string, storeDir: string): Promise<SourceFile[]> {
  const files: SourceFile[] = []
  let visited = 0
  async function visit (dir: string) {
    if (dir === storeDir) return
    for (const entry of await fsp.readdir(dir, { withFileTypes: true })) {
      if (ignoreSkillFile(entry.name) || entry.isSymbolicLink()) continue
      if (++visited > MAX_SCAN_ENTRIES) throw new Error(t('mainDialog.skillScanLimit'))
      const file = path.join(dir, entry.name)
      if (entry.isDirectory()) await visit(file)
      if (entry.isFile()) files.push(localFile(file, path.relative(root, file).split(path.sep).join('/')))
    }
  }
  await visit(root)
  return files
}

function zipFile (zip: ZipFile, entry: Entry, relativePath: string): SourceFile {
  return {
    relativePath,
    async copy (output, remaining) {
      checkSize(entry.uncompressedSize, remaining)
      const stream = await new Promise<Readable>((resolve, reject) => {
        zip.openReadStream(entry, (error, input) => error ? reject(error) : resolve(input))
      })
      const mode = (entry.externalFileAttributes >>> 16) & 0o111 ? 0o755 : 0o644
      await pipeline(stream, fs.createWriteStream(output, { flags: 'wx', mode }))
      return entry.uncompressedSize
    }
  }
}

async function archiveFiles (zip: ZipFile): Promise<SourceFile[]> {
  if (zip.entryCount > MAX_SCAN_ENTRIES) throw new Error(t('mainDialog.skillScanLimit'))
  return new Promise((resolve, reject) => {
    const files: SourceFile[] = []
    zip.on('error', () => reject(new Error(t('mainDialog.skillBadArchive'))))
    zip.on('end', () => resolve(files))
    zip.on('entry', (entry: Entry) => {
      const name = entry.fileName.replace(/^(\.\/)+/, '')
      const isLink = (entry.externalFileAttributes >>> 16 & 0o170000) === 0o120000
      if (!isLink && !name.endsWith('/') && !name.split('/').some(ignoreSkillFile)) {
        if (!safeSkillPath(name)) return reject(new Error(t('mainDialog.skillUnsafePath')))
        files.push(zipFile(zip, entry, name))
      }
      zip.readEntry()
    })
    zip.readEntry()
  })
}

function packageRoots (files: SourceFile[]): SkillPackage[] {
  // Only outermost SKILL.md files are entry points. A template or example
  // nested inside an actual skill belongs to that skill.
  const roots = new Map<string, SkillPackage>()
  for (const file of files) {
    const name = path.posix.basename(file.relativePath)
    if (name.toLowerCase() !== 'skill.md') continue
    const root = file.relativePath.slice(0, -name.length)
    if (roots.has(root)) throw new Error(t('mainDialog.skillDuplicateEntry'))
    roots.set(root, { root, entryFile: name, files: [] })
  }
  if (roots.size) {
    for (const file of files) {
      let root = ''
      for (const part of file.relativePath.split('/').slice(0, -1)) {
        if (roots.has(root)) break
        root += part + '/'
      }
      roots.get(root)?.files.push({ ...file, relativePath: file.relativePath.slice(root.length) })
    }
    return [...roots.values()].filter(pkg => pkg.files.length)
  }

  // Keep legacy single documents and packages with a README working. Do
  // not accidentally import a script, binary, or arbitrary configuration.
  let prefix = ''
  for (const part of files[0]?.relativePath.split('/').slice(0, -1) || []) {
    if (!files.every(file => file.relativePath.startsWith(prefix + part + '/'))) break
    prefix += part + '/'
  }
  const relative = files.map(file => ({ ...file, relativePath: file.relativePath.slice(prefix.length) }))
  const docs = relative.filter(file => !file.relativePath.includes('/') && /\.(md|markdown|mdx|txt)$/i.test(file.relativePath))
  const entry = ['readme.md', 'index.md', 'main.md']
    .map(name => docs.find(file => file.relativePath.toLowerCase() === name))
    .find(Boolean) || (docs.length === 1 ? docs[0] : undefined) ||
    (relative.length === 1 && /\.ya?ml$/i.test(relative[0].relativePath) ? relative[0] : undefined)
  if (!entry) throw new Error(t('mainDialog.skillNoEntry'))
  return [{ root: prefix, entryFile: entry.relativePath, files: relative }]
}

export async function readSkillPackages (source: string, storeDir: string): Promise<{ packages: SkillPackage[]; close?: () => void }> {
  const stat = await fsp.lstat(source)
  if (stat.isDirectory()) {
    const files = await directoryFiles(await fsp.realpath(source), await fsp.realpath(storeDir))
    return { packages: packageRoots(files) }
  }
  if (!stat.isFile()) throw new Error(t('mainDialog.skillUnsafePath'))
  if (!/\.(zip|skill)$/i.test(source)) {
    return { packages: packageRoots([localFile(source, path.basename(source))]) }
  }

  const zip = await new Promise<ZipFile>((resolve, reject) => {
    yauzl.open(source, { lazyEntries: true, autoClose: false, validateEntrySizes: true },
      (error, archive) => error ? reject(new Error(t('mainDialog.skillBadArchive'))) : resolve(archive))
  })
  try {
    const files = await archiveFiles(zip)
    if (!files.length) throw new Error(t('mainDialog.skillArchiveEmpty'))
    return { packages: packageRoots(files), close: () => zip.close() }
  } catch (error) {
    zip.close()
    throw error
  }
}

export async function copySkillPackage (pkg: SkillPackage, destination: string) {
  if (pkg.files.length > MAX_FILES) throw new Error(t('mainDialog.skillTooLarge'))
  let remaining = MAX_BYTES
  const files = []
  for (const file of pkg.files) {
    if (!safeSkillPath(file.relativePath)) throw new Error(t('mainDialog.skillUnsafePath'))
    const output = path.join(destination, file.relativePath)
    await fsp.mkdir(path.dirname(output), { recursive: true })
    const size = await file.copy(output, remaining)
    remaining -= size
    files.push({ relativePath: file.relativePath, size })
  }
  return files
}
