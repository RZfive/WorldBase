import { isUtf8 } from 'node:buffer'
import fs from 'node:fs'
import fsp from 'node:fs/promises'
import path from 'node:path'
import { randomUUID } from 'node:crypto'
import { parse as parseYaml } from 'yaml'
import type { MCPStateSnapshot } from '../mcp/mcp-service.js'
import { t } from '../i18n/main-i18n.js'
import { MAX_PREVIEW_BYTES, type SkillFile, type SkillImportResult, type SkillInfo } from '../../shared/skill-types.js'
import { copySkillPackage, ignoreSkillFile, readSkillPackages, safeSkillPath, type SkillPackage } from './skill-package.js'

export interface Skill extends Omit<SkillInfo, 'fileCount'> {
  content: string
}

const FLAT_EXTENSIONS = ['.yaml', '.yml', '.md', '.markdown', '.mdx']
const TEXT_FILE_EXTENSIONS = new Set([
  '.md', '.markdown', '.mdx', '.txt',
  '.json', '.yaml', '.yml', '.toml', '.ini',
  '.js', '.jsx', '.ts', '.tsx', '.mjs', '.cjs',
  '.py', '.rb', '.go', '.java', '.kt', '.rs', '.php',
  '.html', '.htm', '.css', '.scss', '.sass', '.less',
  '.xml', '.svg', '.csv'
])
const SCRIPT_EXTENSIONS: Record<string, string> = {
  '.sh': 'shell',
  '.bash': 'shell',
  '.zsh': 'shell',
  '.py': 'python',
  '.js': 'javascript',
  '.mjs': 'javascript',
  '.cjs': 'javascript',
  '.ts': 'typescript',
  '.tsx': 'typescript',
  '.rb': 'ruby',
  '.go': 'go',
  '.php': 'php'
}

function text (value: unknown) {
  return typeof value === 'string' ? value.trim() : ''
}

function parseSkill (content: string, fallback: string, yaml = false) {
  const raw = content.replace(/^\uFEFF/, '')
  const frontmatter = raw.match(/^---[ \t]*\r?\n([\s\S]*?)^---[ \t]*(?:\r?\n|$)/m)
  const header = yaml ? raw : frontmatter?.index === 0 ? frontmatter[1] : ''
  let fields: Record<string, unknown> = {}
  if (header) {
    try {
      const parsed = parseYaml(header, { maxAliasCount: 50, logLevel: 'error' })
      if (parsed && typeof parsed === 'object') fields = parsed
    } catch {
      throw new Error(t('mainDialog.skillBadYaml'))
    }
  }
  const instructions = yaml
    ? text(fields.instructions ?? fields.content)
    : raw.slice(frontmatter?.index === 0 ? frontmatter[0].length : 0).trim()
  const name = text(fields.name) || instructions.match(/^#+[ \t]+(.+)$/m)?.[1].trim() || fallback
  const description = text(fields.description) || instructions.split('\n').map(line => line.trim())
    .find(line => line && !line.startsWith('#'))?.slice(0, 200) || ''
  const allowed = fields.allowedTools ?? fields['allowed-tools'] ?? fields.allowed_tools ?? fields.tools
  const tools = Array.isArray(allowed) ? allowed.map(text).filter(Boolean)
    : text(allowed).match(/(?:[^,()\s]+|\([^)]*\))+/g) || []
  return { name, description, tools, instructions }
}

function fileInfo (relativePath: string, size: number): SkillFile {
  const ext = path.extname(relativePath).toLowerCase()
  const type = ['.md', '.markdown', '.mdx', '.txt'].includes(ext) ? 'markdown'
    : SCRIPT_EXTENSIONS[ext] ? 'script'
      : ['.json', '.yaml', '.yml', '.toml', '.ini'].includes(ext) ? 'config'
        : TEXT_FILE_EXTENSIONS.has(ext) ? 'code' : 'other'
  return { relativePath, size, type }
}

function scriptsFor (files: SkillFile[]) {
  return files.filter(file => file.type === 'script').map(({ relativePath }) => ({
    relativePath, language: SCRIPT_EXTENSIONS[path.extname(relativePath).toLowerCase()]
  }))
}

function stat (file: string) {
  return fs.lstatSync(file, { throwIfNoEntry: false })
}

// Never follow a link in an installed entry path read from metadata.
function installedFile (root: string, relative: string) {
  if (!safeSkillPath(relative) || !stat(root)?.isDirectory()) return null
  let file = root
  for (const part of relative.split('/')) {
    file = path.join(file, part)
    if (stat(file)?.isSymbolicLink()) return null
  }
  return stat(file)?.isFile() ? file : null
}

function installedFiles (root: string, result: SkillFile[] = [], prefix = ''): SkillFile[] {
  for (const entry of fs.readdirSync(root, { withFileTypes: true })) {
    if (ignoreSkillFile(entry.name)) continue
    const file = path.join(root, entry.name)
    const relative = prefix + entry.name
    if (entry.isDirectory()) installedFiles(file, result, relative + '/')
    else if (entry.isFile()) result.push(fileInfo(relative, fs.statSync(file).size))
  }
  return result
}

function primaryFile (files: SkillFile[]) {
  return files.filter(file => /(^|\/)skill\.md$/i.test(file.relativePath))
    .sort((a, b) => a.relativePath.split('/').length - b.relativePath.split('/').length)[0]?.relativePath
}

export function skillPreviewText (bytes: Buffer): string {
  if (bytes.length > MAX_PREVIEW_BYTES || bytes.includes(0) || !isUtf8(bytes)) {
    throw new Error(t('mainDialog.skillPreviewLimit'))
  }
  return bytes.toString('utf8')
}

export function remoteSkillInfo (state: MCPStateSnapshot): SkillInfo[] {
  return state.servers.filter(server => server.enabled && server.status === 'connected')
    .flatMap(server => (server.skills || []).map(skill => {
      const files = skill.dynamic ? [fileInfo('SKILL.md', 0)] : skill.files.map(file => fileInfo(file.relativePath, file.size))
      return {
        id: skill.id, name: skill.name, description: skill.description,
        mcp: { serverId: server.id, serverName: server.name, uri: skill.uri, dynamic: skill.dynamic, revision: skill.revision },
        readOnly: true, entryFile: 'SKILL.md', files, fileCount: files.length,
        scripts: scriptsFor(files), tools: [], createdAt: '', updatedAt: server.updatedAt || ''
      }
    }))
}

interface Installation {
  skill: Skill
  // Folder containing the package, before resolving legacy nested entries.
  root?: string
  entry?: string
  source: string
}

export class SkillStore {
  private dir: string

  constructor (userDataPath: string) {
    this.dir = path.join(userDataPath, 'skills')
    fs.mkdirSync(this.dir, { recursive: true })
  }

  list (): Skill[] {
    const ids = new Set<string>()
    for (const entry of fs.readdirSync(this.dir, { withFileTypes: true })) {
      if (entry.isDirectory() && !entry.name.endsWith('.files')) ids.add(entry.name)
      if (entry.isFile() && [...FLAT_EXTENSIONS, '.json'].includes(path.extname(entry.name))) {
        ids.add(path.parse(entry.name).name)
      }
    }
    return Array.from(ids, id => this.get(id)).filter((s): s is Skill => !!s)
      .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))
  }

  listInfo (): SkillInfo[] {
    return this.list().map(({ content, mcp, ...skill }) => ({ ...skill, fileCount: skill.files.length }))
  }

  async readFile (id: string, relativePath: string): Promise<string> {
    const found = this.resolve(id)
    if (!found || !found.skill.files.some(file => file.relativePath === relativePath)) {
      throw new Error(t('mainDialog.skillUnsafePath'))
    }
    const file = found.root ? installedFile(found.root, relativePath) : found.entry
    if (!file || stat(file)?.isFile() !== true) throw new Error(t('mainDialog.skillUnsafePath'))
    const handle = await fsp.open(file, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0))
    try {
      const info = await handle.stat()
      if (!info.isFile() || info.size > MAX_PREVIEW_BYTES) throw new Error(t('mainDialog.skillPreviewLimit'))
      const bytes = Buffer.alloc(info.size)
      let offset = 0
      while (offset < bytes.length) {
        const { bytesRead } = await handle.read(bytes, offset, bytes.length - offset)
        if (!bytesRead) break
        offset += bytesRead
      }
      return skillPreviewText(bytes.subarray(0, offset))
    } finally {
      await handle.close()
    }
  }

  get (id: string): Skill | null {
    return this.resolve(id)?.skill ?? null
  }

  getSkillFilesDir (id: string): string | null {
    const found = this.resolve(id)
    return found?.root && found.entry ? path.dirname(found.entry) : found?.root ?? null
  }

  getEntryPath (id: string): string | null {
    return this.resolve(id)?.entry ?? null
  }

  // Keep the original document on disk. Only send instructions and the
  // relative path base to the model, never inline every reference or script.
  getPromptContent (id: string): string {
    const found = this.resolve(id)
    if (!found) return ''
    const { skill, root, entry, source } = found
    const yaml = /\.ya?ml$/i.test(source) || /\.ya?ml$/i.test(skill.entryFile || '')
    let instructions: string
    try {
      const content = entry && path.basename(source) === 'meta.json' ? fs.readFileSync(entry, 'utf-8') : skill.content
      instructions = parseSkill(content, skill.name, yaml).instructions
    } catch {
      // Older versions accepted malformed headers. Keep existing chats usable.
      instructions = skill.content.trim()
    }
    if (!instructions || !root) return instructions
    const base = entry ? path.dirname(entry) : root
    return '[Skill directory: ' + base + ']\n' + instructions
  }

  private resolve (id: string): Installation | null {
    if (typeof id !== 'string' || id.startsWith('.') || id.endsWith('.files') || id.includes('/') || !safeSkillPath(id)) return null
    try {
      const folder = path.join(this.dir, id)
      if (stat(folder)?.isDirectory()) {
        const direct = fs.readdirSync(folder).find(file => file.toLowerCase() === 'skill.md')
        if (direct && installedFile(folder, direct)) return this.loadNative(id, path.join(folder, direct), folder, true)
        const source = path.join(folder, 'meta.json')
        if (stat(source)?.isFile()) return this.loadManaged(id, source)
      }
      const legacy = folder + '.json'
      if (stat(legacy)?.isFile()) {
        const raw = JSON.parse(fs.readFileSync(legacy, 'utf-8'))
        return { source: legacy, skill: {
          id, name: text(raw.name), description: text(raw.description), content: String(raw.content || ''),
          files: [], scripts: [], tools: [], createdAt: text(raw.createdAt), updatedAt: text(raw.updatedAt)
        } }
      }
      for (const ext of FLAT_EXTENSIONS) {
        const source = folder + ext
        if (stat(source)?.isFile()) {
          const root = folder + '.files'
          return this.loadNative(id, source, stat(root)?.isDirectory() ? root : undefined)
        }
      }
    } catch { /* A corrupt installation must not hide the rest of the library. */ }
    return null
  }

  private loadManaged (id: string, source: string): Installation | null {
    const skill: Skill = JSON.parse(fs.readFileSync(source, 'utf-8'))
    if (skill.id !== id || !text(skill.name) || typeof skill.content !== 'string' || !Array.isArray(skill.files)) return null
    skill.description = text(skill.description)
    skill.createdAt = text(skill.createdAt)
    skill.updatedAt = text(skill.updatedAt) || skill.createdAt
    skill.tools = Array.isArray(skill.tools) ? skill.tools.map(text).filter(Boolean) : []
    skill.files = skill.files.filter(file => text(file?.relativePath) && safeSkillPath(file.relativePath))
      .map(file => fileInfo(file.relativePath, Number.isFinite(file.size) ? file.size : 0))
    skill.scripts = scriptsFor(skill.files)
    const root = path.join(path.dirname(source), 'files')
    const legacyEntry = !skill.entryFile && primaryFile(skill.files)
    skill.entryFile ||= legacyEntry || (skill.files.length === 1 ? skill.files[0].relativePath : undefined)
    const entry = skill.entryFile ? installedFile(root, skill.entryFile) : null
    // Older imports sometimes cached README.md instead of SKILL.md.
    if (legacyEntry && entry) {
      const content = fs.readFileSync(entry, 'utf-8')
      if (content !== skill.content) {
        const { name, description, tools } = parseSkill(content, skill.name)
        Object.assign(skill, { name, description, tools, content })
      }
    }
    return { skill, source, root: stat(root)?.isDirectory() ? root : undefined, entry: entry || undefined }
  }

  private loadNative (id: string, source: string, root?: string, readOnly = false): Installation {
    const content = fs.readFileSync(source, 'utf-8')
    const { name, description, tools } = parseSkill(content, id, /\.ya?ml$/i.test(source))
    const info = fs.statSync(source)
    const files = root ? installedFiles(root) : [fileInfo(path.basename(source), info.size)]
    const entryFile = primaryFile(files) || (files.length === 1 ? files[0].relativePath : undefined)
    const entry = root ? entryFile && installedFile(root, entryFile) : source
    return { source, root, entry: entry || undefined, skill: {
      id, name, description, tools, content, files, entryFile, scripts: scriptsFor(files), readOnly,
      createdAt: info.birthtime.toISOString(), updatedAt: info.mtime.toISOString()
    } }
  }

  // Resolve all packages in each selection independently. A failed package
  // never hides already committed successes from the renderer.
  async importPaths (paths: string[]): Promise<SkillImportResult> {
    const result: SkillImportResult = { imported: [], errors: [] }
    function failed (source: string, error: unknown) {
      result.errors.push({ source, message: error instanceof Error ? error.message : String(error) })
    }
    for (const file of paths) {
      const label = path.basename(file)
      try {
        const source = await readSkillPackages(file, this.dir)
        try {
          for (const pkg of source.packages) {
            try {
              const { id, name, description } = await this.install(file, pkg)
              result.imported.push({ id, name, description })
            } catch (error) { failed(pkg.root ? label + '/' + pkg.root : label, error) }
          }
        } finally { source.close?.() }
      } catch (error) { failed(label, error) }
    }
    return result
  }

  async importFromFile (file: string): Promise<Skill> {
    const source = await readSkillPackages(file, this.dir)
    try {
      if (source.packages.length !== 1) throw new Error(t('mainDialog.skillMultiple'))
      return await this.install(file, source.packages[0])
    } finally { source.close?.() }
  }

  private async install (source: string, pkg: SkillPackage): Promise<Skill> {
    const stage = await fsp.mkdtemp(path.join(this.dir, '.import-'))
    try {
      const root = path.join(stage, 'files')
      const copied = await copySkillPackage(pkg, root)
      const files = copied.map(file => fileInfo(file.relativePath, file.size))
      const content = await fsp.readFile(path.join(root, pkg.entryFile), 'utf-8')
      const fallback = path.posix.basename(pkg.root) || path.parse(source).name
      const skill = this.create(fallback, content, pkg.entryFile, files)
      await fsp.writeFile(path.join(stage, 'meta.json'), JSON.stringify(skill))
      await fsp.rename(stage, path.join(this.dir, skill.id))
      return skill
    } catch (error) {
      await fsp.rm(stage, { recursive: true, force: true })
      throw error
    }
  }

  importFromContent (name: string, content: string, description?: string): Skill {
    const skill = this.create('Imported Skill', content, 'SKILL.md', [fileInfo('SKILL.md', Buffer.byteLength(content))], name, description)
    const dir = path.join(this.dir, skill.id)
    fs.mkdirSync(dir)
    try {
      fs.mkdirSync(path.join(dir, 'files'))
      fs.writeFileSync(path.join(dir, 'files', 'SKILL.md'), content)
      fs.writeFileSync(path.join(dir, 'meta.json'), JSON.stringify(skill))
      return skill
    } catch (error) {
      fs.rmSync(dir, { recursive: true, force: true })
      throw error
    }
  }

  private create (fallback: string, content: string, entryFile: string, files: SkillFile[], name?: string, description?: string): Skill {
    const meta = parseSkill(content, fallback, /\.ya?ml$/i.test(entryFile))
    if (!meta.instructions || content.includes('\0')) throw new Error(t('mainDialog.skillEmpty'))
    const timestamp = new Date().toISOString()
    const slug = (text(name) || meta.name).toLowerCase().replace(/[^a-z0-9\u4e00-\u9fff]+/g, '_').slice(0, 40)
    return {
      id: 'skill_' + slug + '_' + randomUUID(), name: text(name) || meta.name,
      description: text(description) || meta.description, tools: meta.tools,
      content, entryFile, files, scripts: scriptsFor(files), createdAt: timestamp, updatedAt: timestamp
    }
  }

  delete (id: string): boolean {
    const found = this.resolve(id)
    if (!found || found.skill.readOnly) return false
    const { source, root } = found
    if (path.basename(source) === 'meta.json' && path.dirname(source) !== this.dir) {
      if (root) fs.rmSync(root, { recursive: true, force: true })
      fs.unlinkSync(source)
      const dir = path.dirname(source)
      if (!fs.readdirSync(dir).length) fs.rmdirSync(dir)
    } else {
      fs.unlinkSync(source)
      if (root && /_[0-9a-f]{8}\.yaml$/i.test(source)) fs.rmSync(root, { recursive: true, force: true })
    }
    return true
  }
}
