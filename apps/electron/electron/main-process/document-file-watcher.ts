/**
 * 文档文件监听服务。
 *
 * 覆盖草稿流之外的一切磁盘变化（用户在 WPS/Word 中直接修改、其他程序写盘、
 * 直写工具兜底）：文档页打开时注册路径，变化时通知渲染层展示
 * "文件已在磁盘被修改" 提示条。同一文件的监听按引用计数共享。
 */
import fs from 'node:fs'
import path from 'node:path'
import type { WebContents } from 'electron'
import { onRendererGone } from '../../src/main/renderer-lifetime.js'

const DEBOUNCE_MS = 400

interface WatchEntry {
  watcher: fs.FSWatcher | null
  poller: NodeJS.Timeout | null
  refCount: number
  /** 去抖定时器：merge 短时间内的多次事件。 */
  pending: NodeJS.Timeout | null
  lastMtimeMs: number
  lastSize: number
}

export interface DocumentFileChange {
  filePath: string
  mtimeMs: number
  size: number
}

export class DocumentFileWatcher {
  private readonly entries = new Map<string, WatchEntry>()
  private readonly listeners = new Set<(change: DocumentFileChange) => void>()
  private readonly owners = new Map<WebContents, { counts: Map<string, number>; detach: () => void }>()

  // Share a single filesystem watch across windows, while retaining each
  // renderer's own reference counts for crash/reload and unbalanced releases.
  watchFor (sender: WebContents, rawPath: string): boolean {
    if (sender.isDestroyed()) return false
    const filePath = path.resolve(rawPath)
    if (!this.watch(filePath)) return false
    let owner = this.owners.get(sender)
    if (!owner) {
      const counts = new Map<string, number>()
      const detach = onRendererGone(sender, () => {
        this.owners.delete(sender)
        for (const [file, count] of counts) this.release(file, count)
      })
      owner = { counts, detach }
      this.owners.set(sender, owner)
    }
    owner.counts.set(filePath, (owner.counts.get(filePath) ?? 0) + 1)
    return true
  }

  unwatchFor (sender: WebContents, rawPath: string): void {
    const owner = this.owners.get(sender)
    if (!owner) return
    const filePath = path.resolve(rawPath)
    const count = owner.counts.get(filePath)
    if (!count) return
    if (count > 1) owner.counts.set(filePath, count - 1)
    else owner.counts.delete(filePath)
    if (!owner.counts.size) {
      owner.detach()
      this.owners.delete(sender)
    }
    this.release(filePath, 1)
  }

  /**
   * Register (or ref-count) a watch for an absolute file path. Returns false
   * when the file does not exist.
   */
  watch (rawPath: string): boolean {
    const filePath = path.resolve(rawPath)
    const existing = this.entries.get(filePath)
    if (existing) {
      existing.refCount += 1
      return true
    }

    let stat: fs.Stats
    try {
      stat = fs.statSync(filePath)
    } catch {
      return false
    }
    if (!stat.isFile()) return false

    const entry: WatchEntry = {
      watcher: this.startWatcher(filePath),
      poller: null,
      refCount: 1,
      pending: null,
      lastMtimeMs: stat.mtimeMs,
      lastSize: stat.size
    }
    // fs.watch 在部分平台/文件系统上不可靠（网络盘、某些临时目录），失败时
    // 回退为轮询 stat。
    if (!entry.watcher) {
      entry.poller = setInterval(() => this.check(filePath), 2_000)
    }
    this.entries.set(filePath, entry)
    return true
  }

  unwatch (rawPath: string): void {
    this.release(path.resolve(rawPath), 1)
  }

  private release (filePath: string, count: number): void {
    const entry = this.entries.get(filePath)
    if (!entry) return
    entry.refCount -= count
    if (entry.refCount > 0) return
    this.disposeEntry(filePath, entry)
  }

  dispose (): void {
    for (const owner of this.owners.values()) owner.detach()
    this.owners.clear()
    for (const [filePath, entry] of this.entries) {
      this.disposeEntry(filePath, entry)
    }
  }

  onChange (listener: (change: DocumentFileChange) => void): () => void {
    this.listeners.add(listener)
    return () => this.listeners.delete(listener)
  }

  watchedPaths (): string[] {
    return [...this.entries.keys()]
  }

  private disposeEntry (filePath: string, entry: WatchEntry): void {
    entry.watcher?.close()
    if (entry.poller) clearInterval(entry.poller)
    if (entry.pending) clearTimeout(entry.pending)
    this.entries.delete(filePath)
  }
  private startWatcher (filePath: string): fs.FSWatcher | null {
    try {
      const watcher = fs.watch(filePath, () => this.check(filePath))
      watcher.on('error', () => {
        // 监听失效（文件被删除/重命名）：保留 entry，由轮询兜底恢复或等 unwatch。
      })
      return watcher
    } catch {
      return null
    }
  }

  private check (filePath: string): void {
    const entry = this.entries.get(filePath)
    if (!entry) return
    if (entry.pending) clearTimeout(entry.pending)
    entry.pending = setTimeout(() => {
      entry.pending = null
      let stat: fs.Stats
      try {
        stat = fs.statSync(filePath)
      } catch {
        // 文件消失：不发事件（页面已有 missing 状态卡片处理该情况）。
        return
      }
      if (stat.mtimeMs === entry.lastMtimeMs && stat.size === entry.lastSize) return
      entry.lastMtimeMs = stat.mtimeMs
      entry.lastSize = stat.size
      const change: DocumentFileChange = {
        filePath,
        mtimeMs: stat.mtimeMs,
        size: stat.size
      }
      for (const listener of this.listeners) {
        try {
          listener(change)
        } catch {
          // 单个监听者异常不影响其他通知。
        }
      }
    }, DEBOUNCE_MS)
  }
}
