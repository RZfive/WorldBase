import fs from 'node:fs'
import path from 'node:path'
import type { Conversation, ChatMessage } from './chat-history.js'

const inboxFile = /^(cli-[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12})\.json(\.pending)?$/

// This is a text projection, not a desktop save. Never import permissions,
// tools, agent bindings, browser tabs, attachments or a trusted workspace.
function snapshot (id: string, raw: string): Conversation | null {
  let row
  try { row = JSON.parse(raw) } catch { return null }
  if (row?.id !== id || typeof row.title !== 'string' || !Array.isArray(row.messages) ||
      !row.messages.length || !Number.isFinite(Date.parse(row.updatedAt)) ||
      !Number.isFinite(Date.parse(row.createdAt))) return null
  const messages: ChatMessage[] = []
  for (const msg of row.messages) {
    if (typeof msg?.id !== 'string' || !/^cli-[1-9]\d*$/.test(msg.id) ||
        !['user', 'assistant'].includes(msg.role) || typeof msg.content !== 'string') return null
    messages.push({ id: msg.id, role: msg.role, content: msg.content })
  }
  const root = typeof row.workspaceRootPath === 'string' && path.isAbsolute(row.workspaceRootPath) &&
    !row.workspaceRootPath.includes('\0') ? row.workspaceRootPath : undefined
  return {
    id, title: row.title, messages, authMode: 'strict',
    createdAt: new Date(row.createdAt).toISOString(), updatedAt: new Date(row.updatedAt).toISOString(),
    ...(root && { workspaceRootPath: root, workspaceRootName: path.basename(root) || root })
  }
}

// The CLI publishes a complete file by atomic rename. Claim that version
// before reading, so a concurrent new turn is never removed by our cleanup.
// A crash leaves a .pending file, which is replayed before the newer version.
export function cliInbox (home: string, accept: (row: Conversation) => void) {
  const directory = path.join(home, 'cli-conversations')
  let watching = false
  function drain () {
    let files: string[]
    try {
      if (!fs.lstatSync(directory).isDirectory()) return
      files = fs.readdirSync(directory).filter(name => inboxFile.test(name)).sort().reverse()
    } catch { return }
    for (const file of files) {
      const [, id, pending] = inboxFile.exec(file)!
      const source = path.join(directory, file)
      const claim = path.join(directory, id + '.json.pending')
      try {
        const info = fs.lstatSync(source)
        if (!info.isFile() || info.size > 64 * 1024 * 1024) continue
        if (!pending) {
          if (fs.existsSync(claim)) continue
          fs.renameSync(source, claim)
        }
        const row = snapshot(id, fs.readFileSync(claim, 'utf8'))
        if (!row) {
          // Keep malformed data for diagnosis without blocking a future turn.
          fs.renameSync(claim, claim + '.' + Date.now() + '.invalid')
          continue
        }
        accept(row)
        fs.unlinkSync(claim)
      } catch {
        // Leave the claim in place for recovery. An unavailable inbox must
        // never prevent ordinary desktop history from opening.
      }
    }
  }
  try {
    fs.mkdirSync(directory, { recursive: true, mode: 0o700 })
    if (fs.lstatSync(directory).isDirectory()) {
      // Native watchers can miss the first atomic rename on macOS and
      // network filesystems. Stat just the directory, never poll transcripts.
      fs.watchFile(directory, { persistent: false, interval: 1200 }, drain)
      watching = true
    }
  } catch { /* Still scan on list when native file notifications aren't available. */ }
  return {
    drain,
    close () { if (watching) fs.unwatchFile(directory, drain) }
  }
}
