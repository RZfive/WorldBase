import { app, ipcMain, shell, type BrowserWindow, type IpcMainEvent, type IpcMainInvokeEvent } from 'electron'
import { randomUUID } from 'node:crypto'
import { getMainLocale } from '../../src/main/i18n/main-i18n.js'
import { focusMainWindow, showAppNotification } from '../../src/main/notifications.js'
import type { ScheduledTaskRunReport } from '../../src/main/settings/scheduled-task-store.js'
import type { Conversation } from '../../src/main/settings/chat-history.js'
import {
  desktopCounts, desktopTargetKey, mergeDesktopActivities,
  type DesktopActivity, type DesktopPreferences, type DesktopSnapshot, type DesktopTarget
} from '../../src/shared/desktop-notifications.js'
import { mainState } from './state.js'
import { resolveProviderConfig } from './ai/agent-context.js'
import { startSelectedRustHarness } from './ai/selected-execution-engine.js'
import { DesktopNative } from './desktop-native.js'
import { DesktopQuickSession } from './desktop-quick-chat.js'
import { DesktopResults } from './desktop-results.js'
import {
  chatActivities, desktopPreferences, notificationCopy, validDesktopShortcut, validTarget, type DesktopAlert
} from './desktop-policy.js'

const studio: DesktopTarget = { kind: 'studio', id: 'queue' }
const platform = process.platform === 'darwin' || process.platform === 'win32' ? process.platform : 'linux'
const zh = () => getMainLocale() === 'zh-CN'
const quickLabel = () => zh() ? '快速对话' : 'Quick chat'
const studioLabel = () => zh() ? '绘制任务队列' : 'Studio queue'
type Sender = IpcMainEvent | IpcMainInvokeEvent

function fromWindow (event: Sender, win: BrowserWindow | null): boolean {
  return Boolean(win && !win.isDestroyed() && win.webContents === event.sender &&
    event.senderFrame && event.senderFrame === event.sender.mainFrame)
}

function sendTo (win: BrowserWindow | null, channel: string, ...args: unknown[]): void {
  if (win && !win.isDestroyed() && !win.webContents.isDestroyed()) win.webContents.send(channel, ...args)
}

export class DesktopService {
  private readonly settings = mainState.settingsStore!
  private readonly results = new DesktopResults(app.getPath('userData'))
  private readonly native: DesktopNative
  private readonly quick: DesktopQuickSession
  private readonly catalogSave: (conversation: Conversation) => void
  private preferences: DesktopPreferences
  private chatRows: DesktopActivity[] = []
  private reportRows: DesktopActivity[] = []
  private reportTitles = new Map<string, string>()
  private lastSnapshot?: DesktopSnapshot
  private readonly studioRunning = new Map<string, number>()
  private readonly lastMention = new Map<string, number>()
  private readonly pending = new Map<string, { target: DesktopTarget; failed: boolean }>()
  private quietTimer?: NodeJS.Timeout
  private resultTimer?: NodeJS.Timeout
  private active = true
  private quickStart = 0
  private pendingOpen?: DesktopTarget
  private firstPublish = true
  private readonly listeners: Array<() => void> = []

  constructor (catalogSave: (conversation: Conversation) => void) {
    this.catalogSave = catalogSave
    this.preferences = desktopPreferences(this.settings.read().desktopNotifications,
      this.settings.getAIExecutionPreferences().notifyOnTaskComplete, platform)
    this.native = new DesktopNative({
      getMainWindow: () => mainState.mainWindow,
      onVisible: (visible, mode) => {
        if (visible) this.refreshPanel()
        sendTo(this.native.panel, 'desktop:visible', visible, mode)
      },
      onOpen: target => this.open(target),
      onSettings: () => this.open({ kind: 'settings', id: '' }),
      onToggleQuiet: () => {
        try { this.configure({ quietUntil: this.quiet ? 0 : Date.now() + 3600000 }) } catch {
          console.warn('[desktop] Could not change notification preferences')
        }
      }
    })
    this.quick = new DesktopQuickSession({
      provider: () => resolveProviderConfig(),
      async *stream (messages, options) {
        const engine = await startSelectedRustHarness()
        yield *engine.chatStream(messages, undefined, options)
      },
      save: async conversation => {
        await mainState.chatHistory!.save(conversation)
        this.catalogSave(conversation)
      },
      label: type => ({
        title: quickLabel(),
        provider: zh() ? '请先在主窗口配置对话模型。' : 'Configure a chat model in the main window.',
        failure: zh() ? '回复失败，请检查模型或网络后重试。' : 'Check your model and network, then try again.',
        storage: zh() ? '无法保存对话，请检查本地存储。' : 'Could not save chat. Check local storage.'
      })[type],
      updated: () => {
        if (this.quick.snapshot?.running) this.refreshPanel(this.lastSnapshot)
        else {
          this.quickStart = 0
          this.refresh()
        }
      },
      finished: (conversation, failed) => {
        const target: DesktopTarget = { kind: 'conversation', id: conversation.id, refresh: true }
        this.results.put(target, conversation.title, failed)
        this.quickStart = 0
        sendTo(mainState.mainWindow, 'desktop:history', conversation.id)
        this.refresh()
        this.result(target, failed)
      }
    })
    this.register()
  }

  start (): void {
    if (!this.native.setShortcut(this.preferences.shortcut)) this.preferences.shortcut = ''
    this.updateQuietTimer()
    this.reportsChanged(mainState.scheduledTaskService?.listReports() ?? [])
    this.hydrate()
  }

  get panelVisible (): boolean {
    const panel = this.native.panel
    return Boolean(panel && !panel.isDestroyed() && panel.isVisible())
  }
  hidePanel (): void { this.native.hide() }
  private get quiet (): boolean { return this.preferences.quietUntil > Date.now() }

  private hydrate (): void {
    const restored = this.results.rows().filter(row => row.target.kind === 'conversation')
    if (!restored.length) return
    void mainState.chatHistory!.list().then(items => {
      const titles = new Map(items.map(item => [item.id, item.title]))
      for (const row of restored) {
        if (titles.has(row.target.id)) row.title = titles.get(row.target.id)!
        else this.results.read(row.target)
      }
      this.refresh()
    }).catch(() => { /* Keep unread IDs until storage recovers. */ })
  }

  private updateQuietTimer (): void {
    clearTimeout(this.quietTimer)
    if (this.quiet) {
      this.pending.clear()
      this.quietTimer = setTimeout(() => {
        this.updateQuietTimer()
        this.refresh()
      }, Math.min(86400000, this.preferences.quietUntil - Date.now() + 50))
    }
  }

  private configure (patch: Partial<DesktopPreferences>): void {
    if (!patch || typeof patch !== 'object') throw new Error('Invalid preferences')
    if ('shortcut' in patch && (typeof patch.shortcut !== 'string' || !validDesktopShortcut(patch.shortcut, platform))) {
      throw new Error('Invalid shortcut')
    }
    const next = desktopPreferences({ ...this.preferences, ...patch }, false, platform)
    if (!this.native.setShortcut(next.shortcut)) throw new Error('Shortcut unavailable')
    try {
      this.settings.write({ desktopNotifications: next })
    } catch {
      this.native.setShortcut(this.preferences.shortcut)
      throw new Error('Could not save preferences')
    }
    this.preferences = next
    this.updateQuietTimer()
    this.refresh()
  }

  private snapshot (): DesktopSnapshot {
    const activity = this.chatRows.map(row => row.mentioned && !this.settings.getOnlineGroupMessageReminders(row.target.id)
      ? { ...row, mentioned: false } : row)
    const quick = this.quick.snapshot
    if (quick?.running || quick?.unsaved) activity.push({
      target: { kind: 'conversation', id: quick.id, refresh: true },
      title: quickLabel(), running: quick.running, unread: quick.unsaved, failed: quick.unsaved,
      startedAt: this.quickStart, updatedAt: this.quickStart
    })
    if (this.studioRunning.size) {
      const count = this.studioRunning.size
      const startedAt = this.studioRunning.values().next().value
      activity.push({ target: studio, title: studioLabel(), running: true, startedAt, updatedAt: startedAt,
        detail: zh() ? count + ' 项生成中' : count + ' generating' })
    }
    for (const row of this.results.rows()) {
      const { target } = row
      if (target.kind === 'report') {
        const title = this.reportTitles.get(target.reportId!)
        if (title !== undefined) activity.push({ ...row, title })
      } else if (target.kind === 'bot') {
        const bot = mainState.longTermGoalService?.getGoal(target.id)
        if (bot && bot.status !== 'archived') activity.push({ ...row, title: bot.title })
      } else activity.push({ ...row, title: target.kind === 'studio' ? studioLabel() : row.title || quickLabel() })
    }
    const rows = mergeDesktopActivities([...activity, ...this.reportRows])
    return { platform, locale: getMainLocale(), theme: this.settings.getThemePreference(),
      themePalette: this.settings.getThemePalette(), preferences: this.preferences,
      rows, ...desktopCounts(rows) }
  }

  /** A settings tool can save appearance and alert options in one write.
   * Preserve the live shortcut, which may have failed to register at startup. */
  reloadNotificationPreferences (): void {
    const saved = desktopPreferences(this.settings.read().desktopNotifications,
      this.settings.getAIExecutionPreferences().notifyOnTaskComplete, platform)
    this.preferences = { ...saved, shortcut: this.preferences.shortcut }
    this.updateQuietTimer()
    this.refresh()
  }

  refresh (): void {
    if (!this.active) return
    const state = this.snapshot()
    this.lastSnapshot = state
    this.native.update(state)
    sendTo(mainState.mainWindow, 'desktop:change', state)
    this.refreshPanel(state)
  }

  private refreshPanel (state?: DesktopSnapshot): void {
    if (this.active && this.panelVisible) {
      sendTo(this.native.panel, 'desktop:change', { ...(state ?? this.snapshot()), quick: this.quick.snapshot })
    }
  }

  private publish (input: unknown, visible: string | null): void {
    const previous = new Map(this.chatRows.map(row => [desktopTargetKey(row.target), row]))
    this.chatRows = chatActivities(input)
    for (const row of this.chatRows) {
      const old = previous.get(desktopTargetKey(row.target))
      if (row.running) row.startedAt ??= old?.startedAt || Date.now()
      row.updatedAt ??= old?.updatedAt || Date.now()
      if (row.attention && row.attention !== old?.attention) {
        row.updatedAt = Date.now()
        if (!this.firstPublish) this.notify('waiting', row.target, row.title)
      }
      if (row.unread && !old?.unread && !this.firstPublish) {
        this.result(row.target, Boolean(row.failed))
      }
    }
    this.firstPublish = false
    if (visible && mainState.mainWindow?.isFocused()) {
      const seen = this.results.rows().find(row => desktopTargetKey(row.target) === visible)
      if (seen?.target.kind === 'conversation') {
        this.quick.release(seen.target.id)
        this.read(seen.target)
      }
    }
    this.refresh()
  }

  private read (target: DesktopTarget): void {
    if (this.results.read(target)) this.pending.delete(desktopTargetKey(target))
  }

  reportsChanged (reports: ScheduledTaskRunReport[]): void {
    // The scheduler already provides the visible reports. Do not clone full
    // transcripts on every token, and exclude deleted/hidden automations.
    this.reportTitles = new Map(reports.map(report => [report.id, report.taskTitle]))
    for (const { target } of this.results.rows()) {
      if ((target.kind === 'report' || target.kind === 'bot') && target.reportId &&
        !this.reportTitles.has(target.reportId) && !mainState.scheduledTaskService?.getReport(target.reportId)) {
        this.read(target)
      }
    }
    this.reportRows = reports.filter(r => r.status === 'running' || r.status === 'retrying').map(report => ({
      target: { kind: 'report', id: report.taskId, reportId: report.id },
      title: report.taskTitle, running: true, startedAt: Date.parse(report.startedAt), updatedAt: Date.parse(report.updatedAt),
      detail: report.status === 'retrying' ? (zh() ? '等待重试' : 'Retry pending')
        : report.progress.at(-1)?.stage?.slice(0, 60) || (zh() ? '自动化执行中' : 'Automation running')
    }))
    this.refresh()
  }

  reportEnded (report: ScheduledTaskRunReport, botId?: string): void {
    if (report.status !== 'completed' && report.status !== 'failed') return
    const target: DesktopTarget = { kind: botId ? 'bot' : 'report', id: botId || report.taskId, reportId: report.id }
    if (this.results.rows().some(row => row.target.reportId === report.id)) return
    const failed = report.status === 'failed'
    this.results.put(target, report.taskTitle, failed)
    this.refresh()
    this.result(target, failed)
  }

  studioJob (key: string, status: 'running' | 'success' | 'error'): void {
    if (status === 'running') {
      if (this.studioRunning.has(key)) return
      this.studioRunning.set(key, Date.now())
    } else {
      if (!this.studioRunning.delete(key)) return
      const target = { ...studio, receiptId: randomUUID() }
      this.results.put(target, studioLabel(), status === 'error')
      this.result(target, status === 'error')
    }
    this.refresh()
  }

  mention (id: string, title: string): void {
    if (!this.settings.getOnlineGroupMessageReminders(id)) return
    const now = Date.now()
    if (now - (this.lastMention.get(id) ?? 0) < 10000) return
    this.lastMention.set(id, now)
    this.notify('mention', { kind: 'group', id }, title)
  }

  /** A brief collection window gives read receipts time to arrive and turns
   * simultaneous completions into a single actionable notification. */
  result (target: DesktopTarget, failed: boolean): void {
    if (!this.active || this.quiet || mainState.mainWindow?.isFocused() || !this.enabled(failed ? 'failed' : 'completed')) return
    this.pending.set(desktopTargetKey(target), { target, failed })
    if (this.resultTimer) return
    this.resultTimer = setTimeout(() => {
      this.resultTimer = undefined
      const rows = this.snapshot().rows
      const batch = [...this.pending.entries()].filter(([key, value]) =>
        this.enabled(value.failed ? 'failed' : 'completed') && rows.some(row => desktopTargetKey(row.target) === key && row.unread && !row.attention))
      this.pending.clear()
      if (batch.length > 1) this.notify('digest')
      else if (batch.length) {
        const [key, { target, failed }] = batch[0]
        const row = rows.find(row => desktopTargetKey(row.target) === key)
        this.notify(failed ? 'failed' : 'completed', target, row?.title)
      }
    }, 1200)
  }

  private enabled (kind: DesktopAlert): boolean {
    if (kind === 'waiting') return this.preferences.notifyWaiting
    if (kind === 'failed') return this.preferences.notifyFailure
    if (kind === 'completed') return this.settings.getAIExecutionPreferences().notifyOnTaskComplete
    return true
  }

  private notify (kind: DesktopAlert, target?: DesktopTarget, title?: string): void {
    if (!this.active || (kind !== 'test' && (this.quiet || !this.enabled(kind) || mainState.mainWindow?.isFocused()))) return
    // Quick chat titles are generated from the prompt, not a separate name.
    const preview = this.preferences.showTitles && !target?.refresh ? title : undefined
    const message = notificationCopy(kind, zh(), preview)
    showAppNotification(message.title, message.body, () => {
      if (!this.active) return
      const row = target && this.snapshot().rows.find(item => desktopTargetKey(item.target) === desktopTargetKey(target))
      if (kind === 'mention' && target) this.open(target)
      else if (row && (!target?.reportId || row.target.reportId === target.reportId)) this.open(row.target)
      else this.native.show('tasks')
    })
  }

  private open (target: DesktopTarget): void {
    if (target.kind === 'bot' && this.chatRows.some(row => row.attention && row.target.kind === 'bot' && row.target.id === target.id)) {
      target = { kind: 'bot', id: target.id }
    }
    if (target.kind === 'conversation' && target.id === this.quick.snapshot?.id &&
      (this.quick.snapshot.running || this.quick.snapshot.unsaved)) {
      this.native.show('chat')
      return
    }
    this.native.hide()
    const win = mainState.mainWindow
    if (!win || win.isDestroyed()) return
    if (win.webContents.isLoadingMainFrame()) {
      this.pendingOpen = target
      win.webContents.once('did-finish-load', () => {
        const deferred = this.pendingOpen
        this.pendingOpen = undefined
        if (deferred) this.open(deferred)
      })
      return
    }
    if (target.kind === 'report' || (target.kind === 'bot' && target.reportId)) {
      const report = mainState.scheduledTaskService?.getReport(target.reportId!)
      if (report) sendTo(win, 'scheduler:reportRequested', report)
      else if (target.kind === 'bot') sendTo(win, 'desktop:open', target)
      else { this.native.show('tasks'); return }
    } else if (target.kind !== 'conversation' || target.id) {
      if (target.kind === 'conversation') this.quick.release(target.id)
      sendTo(win, 'desktop:open', target)
    }
    focusMainWindow(win)
  }

  renameChat (id: string, title: string): void {
    if (!id.startsWith('quick-')) return
    this.quick.rename(id, title)
    const row = this.results.rows().find(item => item.target.kind === 'conversation' && item.target.id === id)
    if (row) {
      row.title = title
      this.refresh()
    }
  }

  releaseChat (id: string, deleted = false): void {
    if (typeof id !== 'string' || !id.startsWith('quick-')) return
    if (this.quick.snapshot?.id !== id && !deleted) return
    this.quick.release(id)
    // A background save is not evidence that the user has seen a result.
    if (deleted) this.read({ kind: 'conversation', id })
    this.refresh()
  }

  private register (): void {
    const main = (event: Sender) => fromWindow(event, mainState.mainWindow)
    const panel = (event: Sender) => fromWindow(event, this.native.panel)
    const handle = (channel: string, listener: (event: IpcMainInvokeEvent, ...args: any[]) => unknown) => {
      ipcMain.handle(channel, listener)
      this.listeners.push(() => ipcMain.removeHandler(channel))
    }
    const listen = (channel: string, listener: (event: IpcMainEvent, ...args: any[]) => void) => {
      ipcMain.on(channel, listener)
      this.listeners.push(() => ipcMain.removeListener(channel, listener))
    }
    const get = (event: Sender) => {
      if (main(event)) return this.snapshot()
      if (panel(event)) return { ...this.snapshot(), quick: this.quick.snapshot }
      throw new Error('Invalid desktop client')
    }
    handle('desktop:state', get)
    handle('desktop:configure', (event, patch) => {
      if (main(event)) this.configure(patch)
      else if (panel(event) && typeof patch?.quietUntil === 'number') this.configure({ quietUntil: patch.quietUntil })
      else throw new Error('Invalid desktop preferences')
      return get(event)
    })
    listen('desktop:publish', (event, rows, visible) => { if (main(event)) this.publish(rows, visible) })
    listen('desktop:show', (event, mode) => { if (main(event)) this.native.show(mode === 'chat' ? 'chat' : 'tasks') })
    listen('desktop:test', event => { if (main(event)) this.notify('test') })
    handle('desktop:systemSettings', event => {
      if (!main(event) || platform === 'linux') throw new Error('Unavailable')
      return shell.openExternal(platform === 'win32' ? 'ms-settings:notifications'
        : 'x-apple.systempreferences:com.apple.Notifications-Settings.extension')
    })
    listen('desktop:viewed', (event, target) => {
      if (!main(event) || !validTarget(target) || !mainState.mainWindow?.isFocused()) return
      if (target.kind !== 'studio' && !((target.kind === 'report' || target.kind === 'bot') && target.reportId)) return
      if (this.results.read(target)) {
        this.pending.delete(desktopTargetKey(target))
        this.refresh()
      }
    })
    listen('desktop:hide', event => { if (panel(event)) this.native.hide() })
    listen('desktop:resize', (event, height, composer) => {
      if (panel(event) && Number.isFinite(height)) this.native.resize(height, composer)
    })
    listen('desktop:open', (event, target) => {
      if (!panel(event) || !validTarget(target)) return
      if (target.kind === 'settings' || (target.kind === 'conversation' && !target.id)) {
        this.open({ kind: target.kind, id: '' })
        return
      }
      if (target.kind === 'conversation' && this.quick.snapshot?.id === target.id) {
        this.open({ kind: 'conversation', id: target.id, refresh: true })
        return
      }
      const row = this.snapshot().rows.find(item => desktopTargetKey(item.target) === desktopTargetKey(target))
      if (row) this.open(row.target)
      else this.refreshPanel()
    })
    handle('desktop:send', (event, text, id) => {
      if (!panel(event) || !this.panelVisible) throw new Error('Invalid chat client')
      this.quick.send(text, id)
      if (id) this.read({ kind: 'conversation', id })
      this.quickStart = Date.now()
      this.refresh()
    })
    handle('desktop:retrySave', (event, id, turnId) => {
      if (!panel(event) || !this.panelVisible) throw new Error('Invalid chat client')
      this.quick.retrySave(id, turnId)
      this.refresh()
    })
    listen('desktop:read', (event, id, turnId) => {
      // macOS nonactivating panels can have a focused editor while the
      // BrowserWindow reports isFocused() === false. The panel checks focus,
      // visibility and scroll position, the host checks the exact reply.
      const chat = this.quick.snapshot
      if (!panel(event) || !this.panelVisible || !chat || chat.running || chat.unsaved || id !== chat.id || turnId !== chat.turnId) return
      if (this.results.read({ kind: 'conversation', id })) {
        this.pending.delete('conversation:' + id)
        this.refresh()
      }
    })
  }

  dispose (): void {
    if (!this.active) return
    this.active = false
    clearTimeout(this.quietTimer)
    clearTimeout(this.resultTimer)
    for (const off of this.listeners) off()
    this.quick.release()
    this.native.dispose()
  }
}
