import { randomUUID } from 'node:crypto'
import { lstatSync, mkdirSync } from 'node:fs'
import { lstat, realpath } from 'node:fs/promises'
import path from 'node:path'
import type { Debugger, DownloadItem, WebContents } from 'electron'
import type { BrowserUploadRequest, BrowserUploadResult } from '../../src/shared/browser-control.js'
import type { BrowserAutomationDownload, BrowserAutomationDownloads, PageAutomationRendererRequest } from '../../src/shared/page-automation-types.js'
import { automationOrigin } from '../../src/shared/page-automation-security.js'
import { watchBrowserConsent, whileBrowserActive } from './browser-lifetime.js'

const transfers = new WeakMap<WebContents, BrowserAutomationDownload[]>()
const reserved = new Set<string>()

function downloadKey (filename: string): string {
  return process.platform === 'darwin' || process.platform === 'win32'
    ? filename.normalize('NFC').toLowerCase() : filename
}

export function downloadInProgress (candidate: string): boolean {
  return reserved.has(downloadKey(candidate))
}

function downloadFilename (suggestion: string): string {
  let name = path.basename((suggestion || 'download').replace(/\\/g, '/')).trim()
    .replace(/[<>:"/\\|?*\x00-\x1F\x7F\u202A-\u202E\u2066-\u2069]/g, '_')
    .replace(/[. ]+$/, '')
  if (!name) return 'download'
  if (/^\.|^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(name)) name = '_' + name
  // Most filesystems limit a single component to 255 bytes. Leave room for
  // duplicate suffixes and Chromium's temporary extension, including for CJK.
  if (Buffer.byteLength(name) <= 180) return name
  const ext = path.extname(name)
  const suffix = Buffer.byteLength(ext) <= 64 ? ext : ''
  let remaining = 180 - Buffer.byteLength(suffix)
  let stem = ''
  for (const char of name) {
    remaining -= Buffer.byteLength(char)
    if (remaining < 0) break
    stem += char
  }
  return stem + suffix
}

export function browserDownloadPath (downloadsDir: string, suggestion: string): string {
  mkdirSync(downloadsDir, { recursive: true })
  const safe = downloadFilename(suggestion)
  const ext = path.extname(safe)
  const name = path.basename(safe, ext)
  for (let counter = 0; ; counter++) {
    const candidate = path.join(downloadsDir, counter ? `${name} (${counter})${ext}` : safe)
    // existsSync follows symbolic links and misses dangling ones.
    if (!downloadInProgress(candidate) && !lstatSync(candidate, { throwIfNoEntry: false })) return candidate
  }
}

// Track the initiating guest, never the whole persistent browser partition.
// A receipt only exposes the final path once the file has actually landed.
export function trackBrowserDownload (guest: WebContents | undefined, item: DownloadItem, filename: string): void {
  const key = downloadKey(filename)
  const receipt: BrowserAutomationDownload = {
    id: randomUUID(), filename: path.basename(filename), state: 'progressing',
    receivedBytes: 0, totalBytes: 0, updatedAt: Date.now()
  }
  function update (state: string) {
    receipt.state = state
    receipt.receivedBytes = item.getReceivedBytes()
    receipt.totalBytes = item.getTotalBytes()
    receipt.updatedAt = Date.now()
  }
  const tracked = guest && !guest.isDestroyed() && guest.getType() === 'webview'
  if (tracked) update(item.getState())
  const progress = (_event: unknown, state: string) => update(state)
  item.once('done', (_event, state) => {
    reserved.delete(key)
    if (!tracked) return
    item.removeListener('updated', progress)
    if (state === 'completed') receipt.path = item.getSavePath() || filename
    update(state)
  })
  reserved.add(key)
  if (!tracked) return
  try {
    const url = new URL(item.getURL())
    if (['http:', 'https:'].includes(url.protocol)) receipt.url = url.origin + url.pathname
  } catch { /* Local blob and data URLs are not sent back. */ }
  const history = transfers.get(guest) ?? []
  history.unshift(receipt)
  if (history.length > 100) history.length = 100
  transfers.set(guest, history)
  item.on('updated', progress)
}

export function getBrowserDownloads (guest: WebContents): BrowserAutomationDownloads {
  return { downloads: (transfers.get(guest) ?? []).map(entry => ({ ...entry })) }
}

interface UploadTicket {
  senderId: number
  selector: string
  files: string[]
  expectedOrigin?: string
  expectedWebContentsId?: number
  controller: AbortController
  used: boolean
}
const uploads = new Map<string, UploadTicket>()

export function registerBrowserUpload (requestId: string, senderId: number, request: PageAutomationRendererRequest): void {
  if (request.type !== 'action' || request.action.type !== 'upload') return
  uploads.set(requestId, {
    senderId, selector: request.action.selector, files: [...request.action.files],
    expectedOrigin: request.expectedOrigin, expectedWebContentsId: request.expectedWebContentsId,
    used: false, controller: new AbortController()
  })
}

export function cancelBrowserUpload (requestId: string, senderId: number): void {
  const ticket = uploads.get(requestId)
  if (!ticket || ticket.senderId !== senderId) return
  uploads.delete(requestId)
  ticket.controller.abort()
}

function allowedPath (filename: string, appData: string): boolean {
  if (!filename || !path.isAbsolute(filename) || filename.length > 4096 ||
      /[\x00-\x1f\x7f\u2028-\u202e\u2066-\u2069]/.test(filename) ||
      /^[/\\]{2}/.test(filename) || filename.slice(path.parse(filename).root.length).includes(':')) return false
  if (filename.split(/[/\\]/).some(part => part.startsWith('.'))) return false
  const normalized = path.resolve(filename).replace(/\\/g, '/').toLowerCase()
  const protectedRoot = path.resolve(appData).replace(/\\/g, '/').toLowerCase()
  if (normalized === protectedRoot || normalized.startsWith(protectedRoot + '/')) return false
  return !/^(?:\/(?:private\/)?(?:etc|proc|dev|sys|system|root|boot|run|var\/(?:db|root|run|log))|[a-z]:\/(?:windows|programdata))(?:\/|$)/.test(normalized)
    && !/\/(?:library\/(?:application support|keychains|cookies|safari)|appdata|keychains|credentials|secrets|login data|cookies|id_(?:rsa|ed25519|ecdsa|dsa)|(?:credentials|secrets|passwords?|tokens?|auth)(?:\.[^/]*)?)(?:\/|$)/.test(normalized)
    && !/\.(?:pem|key|pfx|p12|keychain(?:-db)?|kdbx|jks|keystore|ovpn|env|gpg|asc)$/.test(normalized)
}

async function verifyFiles (files: string[], appData: string): Promise<string[]> {
  const checked: string[] = []
  let size = 0
  for (const filename of files) {
    if (!allowedPath(filename, appData)) throw new Error()
    const resolved = await realpath(filename)
    // Permit the conventional macOS /tmp alias but reject symlinks to a
    // different parent and check the final canonical path independently.
    const expected = process.platform === 'darwin' ? filename.replace(/^\/(tmp|var)\//, '/private/$1/') : filename
    if (path.relative(resolved, expected) || !allowedPath(resolved, appData)) throw new Error()
    const stat = await lstat(resolved)
    if (!stat.isFile() || stat.nlink !== 1 || (size += stat.size) > 100 * 1024 * 1024) throw new Error()
    checked.push(resolved)
  }
  return checked
}

interface UploadConsent {
  appData: string
  pick: (origin: string, multiple: boolean) => Promise<string[]>
  confirm: (origin: string, files: string[], signal: AbortSignal) => Promise<boolean>
  acquire: (target: WebContents) => Promise<{ debugger: Pick<Debugger, 'sendCommand'>; release: () => void }>
}

// Resolve via the DevTools DOM domain, without executing model-supplied code
// or trusting a page's patched querySelector. Pin the same node across consent.
async function fileInput (cdp: Pick<Debugger, 'sendCommand'>, selector: string, signal: AbortSignal) {
  const read = (method: string, params: object) => whileBrowserActive(signal, () => cdp.sendCommand(method, params))
  const { root } = await read('DOM.getDocument', { depth: 0 })
  const { nodeIds } = await read('DOM.querySelectorAll', { nodeId: root.nodeId, selector })
  if (nodeIds.length !== 1) throw new Error('Expected one file input.')
  // A disabled fieldset can disable its descendants without changing the
  // input's own attributes. Ask Chromium for the effective state.
  const enabled = await read('DOM.querySelectorAll', { nodeId: root.nodeId, selector: 'input[type="file"]:enabled' })
  if (!enabled.nodeIds.includes(nodeIds[0])) throw new Error('Expected an enabled file input.')
  const { node } = await read('DOM.describeNode', { nodeId: nodeIds[0], depth: 0 })
  const attrs = new Map<string, string>()
  for (let i = 0; i < node.attributes?.length; i += 2) attrs.set(node.attributes[i], node.attributes[i + 1])
  if (node.localName !== 'input' || attrs.get('type')?.toLowerCase() !== 'file' ||
      attrs.has('disabled') || attrs.has('webkitdirectory') || !node.backendNodeId) {
    throw new Error('Expected a file input.')
  }
  return { id: node.backendNodeId, multiple: attrs.has('multiple') }
}

export async function uploadBrowserFiles (
  request: BrowserUploadRequest, guest: WebContents, sender: WebContents, consent: UploadConsent
): Promise<BrowserUploadResult> {
  const denied = { ok: false, error: 'File upload was not authorized or the page changed.' }
  const ticket = uploads.get(request.requestId)
  if (!ticket || ticket.used || ticket.senderId !== sender.id || ticket.selector !== request.selector ||
      !Array.isArray(request.files) || request.files.length !== ticket.files.length ||
      request.files.some((file, i) => file !== ticket.files[i]) ||
      (ticket.expectedOrigin && request.origin !== ticket.expectedOrigin) ||
      (ticket.expectedWebContentsId && guest.id !== ticket.expectedWebContentsId)) return denied
  ticket.used = true
  const { signal } = ticket.controller
  const cancel = () => ticket.controller.abort()
  const current = () => !signal.aborted && !sender.isDestroyed() && !guest.isDestroyed() &&
    guest.getType() === 'webview' && guest.hostWebContents === sender && guest.id === request.webContentsId &&
    automationOrigin(guest.getURL()) === request.origin
  const stop = watchBrowserConsent(guest, sender, cancel)
  let lease: Awaited<ReturnType<UploadConsent['acquire']>> | undefined
  try {
    if (!current() || ticket.files.length > 10 || ticket.files.some(file => !allowedPath(file, consent.appData))) return denied
    lease = await consent.acquire(guest)
    if (!current()) return denied
    const cdp = lease.debugger
    const readInput = () => fileInput(cdp, request.selector, signal)
    const input = await readInput()
    if (!current()) return denied
    const files = ticket.files.length ? ticket.files : await whileBrowserActive(signal, () => consent.pick(request.origin, input.multiple))
    if (!current() || !files.length || files.length > (input.multiple ? 10 : 1) ||
        files.some(file => !allowedPath(file, consent.appData))) return denied
    // Never probe model-supplied paths before the user approves the destination
    // and the exact paths. A cancelled native picker cannot authorize a late upload.
    if (!await whileBrowserActive(signal, () => consent.confirm(request.origin, files, signal)) || !current()) return denied
    const checked = await verifyFiles(files, consent.appData)
    const finalInput = await readInput()
    if (!current() || input.id !== finalInput.id || (checked.length > 1 && !finalInput.multiple)) return denied
    await whileBrowserActive(signal, () => cdp.sendCommand('DOM.setFileInputFiles', { backendNodeId: input.id, files: checked }))
    return { ok: true, files: checked.map(file => path.basename(file)) }
  } catch {
    return { ok: false, error: 'Upload unavailable. Check the file input, page, permission and file limits.' }
  } finally {
    stop()
    cancelBrowserUpload(request.requestId, sender.id)
    lease?.release()
  }
}
