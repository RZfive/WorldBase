import fs from 'node:fs'
import path from 'node:path'
import { desktopTargetKey, type DesktopActivity, type DesktopTarget } from '../../src/shared/desktop-notifications.js'
import { validTarget } from './desktop-policy.js'

/** Ordinary chat uses the existing renderer read state. Only new host-owned
 * results need a receipt. No message, title, tool argument or live request is
 * persisted here. Each report replaces the previous result for that task. */
export class DesktopResults {
  private file: string
  private entries = new Map<string, DesktopActivity>()

  constructor (userData: string) {
    this.file = path.join(userData, 'desktop-unread.json')
    try {
      const saved = JSON.parse(fs.readFileSync(this.file, 'utf8'))
      if (!Array.isArray(saved)) return
      for (const entry of saved) {
        if (!validTarget(entry?.target) || !entry.target.id || !Number.isFinite(entry.updatedAt)) continue
        const { kind, id, reportId, receiptId } = entry.target
        if (kind === 'conversation' && !id.startsWith('quick-')) continue
        if (!['conversation', 'studio', 'bot', 'report'].includes(kind)) continue
        this.entries.set(desktopTargetKey(entry.target), {
          target: { kind, id, reportId, receiptId, refresh: kind === 'conversation' },
          title: '', unread: true, failed: entry.failed === true, updatedAt: entry.updatedAt
        })
      }
    } catch { /* New profile or unavailable storage. */ }
  }

  rows (): DesktopActivity[] { return [...this.entries.values()] }

  put (target: DesktopTarget, title: string, failed: boolean): void {
    this.entries.set(desktopTargetKey(target), { target, title, unread: true, failed, updatedAt: Date.now() })
    this.persist()
  }

  read (target: DesktopTarget): boolean {
    const key = desktopTargetKey(target)
    const current = this.entries.get(key)
    if (!current || target.reportId !== current.target.reportId || target.receiptId !== current.target.receiptId) return false
    this.entries.delete(key)
    this.persist()
    return true
  }

  private persist (): void {
    const metadata = this.rows().map(({ target, failed, updatedAt }) => ({ target, failed, updatedAt }))
    try {
      const tmp = this.file + '.tmp'
      fs.writeFileSync(tmp, JSON.stringify(metadata), { mode: 0o600 })
      fs.renameSync(tmp, this.file)
    } catch { console.warn('[desktop] Unable to persist unread metadata') }
  }
}
