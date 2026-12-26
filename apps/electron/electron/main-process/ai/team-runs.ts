import { app, dialog, ipcMain, type IpcMainInvokeEvent } from 'electron'
import { BotTeamHost } from '../../../src/main/teams/bot.js'
import { isBotWorkspaceId } from '../../../src/shared/bot-workspace.js'
import { requestRoomWorkspaceApproval } from './room-workspace-approval.js'
import { TeamProcesses } from '../../../src/main/teams/processes.js'
import { TeamJournal } from '../../../src/main/teams/journal.js'
import { TeamFollowups } from '../../../src/main/teams/followups.js'
import { TeamFiles } from '../../../src/main/teams/files.js'
import { t } from '../../../src/main/i18n/main-i18n.js'
import { onRendererGone } from '../../../src/main/renderer-lifetime.js'
import { mainState, activeChatSessions } from '../state.js'
import type { TeamChange, TeamSeen, TeamContact, TeamQuestion, TeamFileRequest, TeamReadRequest } from '../../../src/shared/team.js'

/** Keep a single writer and only broadcast invalidations, never raw logs. */
export function registerTeamRuns (checkSender: (event: IpcMainInvokeEvent) => void) {
  const queued = new Map<string, TeamChange>()
  let timer: ReturnType<typeof setTimeout> | undefined
  const notify = (conversationId: string, rootId: string) => {
    queued.set(rootId, { conversationId, rootId })
    timer ??= setTimeout(() => {
      timer = undefined
      const window = mainState.mainWindow
      if (window && !window.isDestroyed() && !window.webContents.isDestroyed()) {
        for (const change of queued.values()) window.webContents.send('team:changed', change)
      }
      queued.clear()
    }, 120)
  }
  const directory = app.getPath('userData')
  const journal = new TeamJournal(directory, notify)
  const files = new TeamFiles(directory, journal)
  const processes = new TeamProcesses()
  const followups = new TeamFollowups(journal, files, processes)
  mainState.shutdownTeams = async () => {
    const stopped = processes.shutdown()
    mainState.botTeams?.shutdown()
    for (const [id, active] of activeChatSessions) {
      const run = journal.session(id)
      if (run?.info.options.mode !== 'team') continue
      run.finish('interrupted')
      active.abortController.abort()
    }
    await stopped
  }
  const release = async (root: string) => {
    mainState.localAgentRegistry?.releaseRoomSessionsWhenIdle('team:' + root)
    await files.release(root)
  }

  ipcMain.handle('team:installed', event => {
    checkSender(event)
    return mainState.localAgentRegistry?.installedNames() ?? []
  })
  ipcMain.handle('team:active', event => {
    checkSender(event)
    // The chat transcript writer only reattaches ordinary conversations.
    return journal.live().filter(run => !isBotWorkspaceId(run.conversationId))
  })
  ipcMain.handle('team:inbox', event => {
    checkSender(event)
    return journal.inbox()
  })
  ipcMain.handle('team:acknowledge', (event, query: TeamSeen) => {
    checkSender(event)
    return journal.acknowledge(query)
  })
  ipcMain.handle('team:attach', (event, query: TeamReadRequest) => {
    checkSender(event)
    const id = journal.attach(query.conversationId, query.rootId, event.sender.id, sessionId => {
      const host = activeChatSessions.get(sessionId)
      return !!host && !host.isGroup && !host.abortController.signal.aborted && host.conversationId === query.conversationId
    })
    if (!id) return null
    const active = activeChatSessions.get(id)
    const team = journal.session(id)
    if (!active || active.isGroup || active.abortController.signal.aborted || !team) return null
    active.senderId = event.sender.id
    team.detach = onRendererGone(event.sender, () => journal.detach(team))
    return id
  })
  ipcMain.handle('team:list', (event, conversation: string) => {
    checkSender(event)
    return journal.list(conversation, event.sender.id)
  })
  ipcMain.handle('team:read', (event, query: TeamReadRequest) => {
    checkSender(event)
    return journal.read(query.conversationId, query.rootId, event.sender.id, query.after)
  })
  ipcMain.handle('team:ask', (event, request: TeamQuestion) => {
    checkSender(event)
    return followups.ask(request, mainState.localAgentRegistry, async (executor, model, question) => {
      const window = mainState.mainWindow
      if (!window || window.isDestroyed() || window.webContents.id !== event.sender.id) return false
      const answer = await dialog.showMessageBox(window, {
        type: 'question', message: t('team.askTitle', { executor, model: model ?? t('team.defaultModel') }),
        detail: [t('team.askWarning'), question].join('\n\n'),
        buttons: [t('team.cancel'), t('team.confirmAsk')], defaultId: 0, cancelId: 0, noLink: true
      })
      return answer.response === 1
    })
  })
  ipcMain.handle('team:stop-question', (event, request: TeamContact) => {
    checkSender(event)
    return followups.stop(request)
  })
  ipcMain.handle('team:release', async (event, query: TeamReadRequest) => {
    checkSender(event)
    if (followups.busy(query.rootId) || !journal.release(query.conversationId, query.rootId)) return false
    await release(query.rootId)
    return true
  })
  ipcMain.handle('team:preview', async (event, request: TeamFileRequest) => {
    checkSender(event)
    return await files.preview(request)
  })
  ipcMain.handle('team:apply', async (event, request: TeamFileRequest) => {
    checkSender(event)
    return await files.apply(request, async file => {
      const window = mainState.mainWindow
      if (!window || window.isDestroyed()) return false
      const answer = await dialog.showMessageBox(window, {
        type: 'warning', message: t('team.applyTitle'), detail: t('team.applyDetail', { file, version: request.version.slice(0, 12) }),
        buttons: [t('team.cancel'), t('team.apply')], defaultId: 0, cancelId: 0, noLink: true
      })
      return answer.response === 1
    })
  })

  const remove = async (conversation: string) => {
    const runs = journal.list(conversation, -1)
    for (const [id, session] of activeChatSessions) {
      if (session.conversationId === conversation && !session.isGroup) {
        session.abortController.abort()
        void mainState.rustHarness?.stopSession(id).catch(() => {})
      }
    }
    followups.remove(conversation)
    journal.remove(conversation)
    for (const run of runs) {
      if (run.retained) await release(run.rootId)
      notify(conversation, run.rootId)
    }
  }
  mainState.botTeams = new BotTeamHost({
    journal, files, processes, translate: t, purge: remove,
    preferences: () => mainState.settingsStore?.getAIExecutionPreferences().subagents,
    registry: () => mainState.localAgentRegistry,
    sender: () => mainState.mainWindow?.webContents?.id ?? -1,
    authorize: (id, conversation, approval, signal) => {
      const window = mainState.mainWindow
      if (!window || window.isDestroyed() || window.webContents.isDestroyed()) return Promise.resolve(false)
      return requestRoomWorkspaceApproval(window.webContents, id, conversation, approval, signal)
    },
    stop: id => { void mainState.rustHarness?.stopSession(id).catch(() => {}) }
  })
  return { journal, files, processes, remove }
}
