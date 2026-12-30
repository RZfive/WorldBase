import type { BrowserWindow, IpcMainInvokeEvent, MessageBoxOptions, MessageBoxReturnValue } from 'electron'
import { vaultAction, type VaultStore } from './connect-vault.js'
import { isAccountName, isPreferenceUpdate, type ConnectOp, type ConnectRequest, type Directory, type Project } from '../../src/shared/connect.js'

type Call = (params: ConnectRequest) => Promise<unknown>
type NativeDialog = (options: MessageBoxOptions) => Promise<MessageBoxReturnValue>
type Translate = (key: string, params?: Record<string, string | number>) => string

export function isTrustedConnectFrame (event: IpcMainInvokeEvent, owner?: BrowserWindow | null): boolean {
  return !!owner && !owner.isDestroyed() && event.sender === owner.webContents &&
    !!event.senderFrame && event.senderFrame === owner.webContents.mainFrame
}

// Only the app's main frame can call this adapter. No generic RPC or relay
// endpoint is exposed. Positive decisions use fresh identities from the host.
const allowed = new Set<ConnectOp>([
  'accounts', 'register', 'login', 'pair', 'finish', 'cancel', 'directory',
  'link', 'claim', 'decide', 'invite', 'groups', 'removeMember', 'revokeGroupLink', 'projects',
  'grant', 'trustPhone', 'unshare', 'revoke', 'models', 'vault', 'saveProfile', 'logout', 'signOutWeb', 'webControl',
  'preferences', 'savePreferences', 'renameAccount'
])
function printable (name: string): string {
  return name.replace(/[\p{C}\p{Zl}\p{Zp}]/gu, ' ').slice(0, 100)
}
function invalid (): never {
  throw new Error('Invalid WorldBase Connect request')
}

export function connectHandler (call: Call, t: Translate, vault?: VaultStore) {
  let asking = false
  return async (input: unknown, trusted: () => boolean, show: NativeDialog) => {
    if (!trusted() || !input || typeof input !== 'object' || Array.isArray(input)) return invalid()
    const req = input as ConnectRequest
    const { op, spaceId, peerId, safetyCode, linkId, project } = req
    if (!allowed.has(op)) return invalid()
    if (op === 'renameAccount') {
      const name = typeof req.name === 'string' ? req.name.trim() : ''
      if (!spaceId || typeof spaceId !== 'string' || !isAccountName(name) || !isAccountName(req.previousName)) return invalid()
      return call({ op, spaceId, name, previousName: req.previousName })
    }
    if (op === 'preferences' || op === 'savePreferences') {
      if (!spaceId || typeof spaceId !== 'string') return invalid()
      if (op === 'preferences') return call({ op, spaceId })
      // Never pass a settings object or arbitrary renderer fields through to the account.
      if (!isPreferenceUpdate(req.preferences) || Object.keys(req.preferences).length !== 3) return invalid()
      const { revision, theme, chatFontSize } = req.preferences
      return call({ op, spaceId, preferences: { revision, theme, chatFontSize } })
    }
    const groupAction = op === 'groups' && typeof req.action === 'string' ? req.action.trim() : ''
    const destructive = ['leave', 'delete'].includes(groupAction)
    if (op !== 'grant' && op !== 'trustPhone' && op !== 'revoke' && op !== 'logout' && op !== 'signOutWeb' && op !== 'webControl' && op !== 'removeMember' &&
        op !== 'decide' && op !== 'vault' && !destructive) return call(req)
    if (asking || !spaceId || typeof spaceId !== 'string') return invalid()
    asking = true
    try {
      const confirm = async (message: string, detail: string, action: string) => {
        if (!trusted()) return invalid()
        const result = await show({
          type: 'warning', defaultId: 0, cancelId: 0, noLink: true,
          message, detail, buttons: [t('common.cancel'), action]
        })
        if (result.response !== 1 || !trusted()) throw new Error(t('connect.cancelled'))
      }
      if (op === 'vault') {
        if (!vault) return invalid()
        return await vaultAction({ ...req, spaceId }, { call, vault, trusted, t, confirm, invalid, printable })
      }
      if (op === 'signOutWeb') {
        await confirm(t('connect.signOutWeb'), t('connect.webSessionsDetail'), t('connect.confirm'))
        return call({ op, spaceId })
      }
      if (op === 'logout') {
        await confirm(t('connect.logout'), t(req.localOnly === true ? 'connect.purgeWarning' : 'connect.logoutWarning'), t('connect.confirm'))
        return call({ op, spaceId, localOnly: req.localOnly === true })
      }
      const table = await call({ op: 'directory', spaceId }) as Directory
      if (!trusted() || table.spaceId !== spaceId) return invalid()
      if (op === 'webControl') {
        const item = table.webControls?.find(item => item.id === req.requestId && item.safetyCode === safetyCode)
        if (!item || typeof req.approved !== 'boolean' || table.device.kind !== 'desktop') return invalid()
        let conversations = false
        if (req.approved) {
          if (item.approved || !table.connected || item.expiresAt * 1000 <= Date.now()) return invalid()
          const message = t('connect.controlTitle', { code: item.safetyCode })
          if (item.renewable) {
            const choice = await show({
              type: 'warning', defaultId: 0, cancelId: 0, noLink: true, message,
              detail: t('connect.controlDetails'),
              buttons: [t('common.cancel'), t('connect.allowConversations'), t('connect.allowTasksOnly')]
            })
            if (![1, 2].includes(choice.response) || !trusted()) throw new Error(t('connect.cancelled'))
            // The renderer cannot choose text access on the user's behalf.
            conversations = choice.response === 1
          } else {
            await confirm(message, t('connect.controlFixed'), t('connect.allowControl'))
          }
          if (item.expiresAt * 1000 <= Date.now()) return invalid()
        }
        return call({ op, spaceId, requestId: item.id, safetyCode: item.safetyCode, approved: req.approved, ...(conversations ? { conversations: true } : {}) })
      }
      if (op === 'decide') {
        const item = table.requests.find(r => r.id === linkId && r.safetyCode === safetyCode)
        if (!item || typeof req.approved !== 'boolean') return invalid()
        const browser = item.kind === 'browser'
        if (browser !== (item.purpose === 'web')) return invalid()
        if (!req.approved) return call({ op, spaceId, safetyCode, linkId, approved: false, browser })
        if (item.purpose === 'group' && table.officialGroups) {
          const group = table.officialGroups.find(room => room.groupId === item.groupId && room.role === 'owner')
          if (!group || !item.accountId || item.accountId === table.account.id) return invalid()
          await confirm(t('connect.approveGroupRequest', { group: printable(group.name) }),
            [printable(item.accountName || item.name), item.accountId, item.safetyCode, t('connect.inviteHint')].join('\n'),
            t('connect.approve'))
          return call({ op, spaceId, safetyCode, linkId, approved: true })
        }
        const details = [printable(item.name), item.accountId, item.groupId, t(browser ? 'connect.webDetail' : 'connect.compare')].filter(Boolean).join('\n')
        await confirm(t('connect.approveRequest', { code: item.safetyCode }), details, t('connect.' + item.purpose))
        return call({ op, spaceId, safetyCode, linkId, approved: true, ...(browser ? { browser } : {}) })
      }
      if (destructive || op === 'removeMember') {
        const groupId = destructive && Array.isArray(req.args) ? req.args[0] : req.groupId
        if (table.officialGroups) {
          const group = table.officialGroups.find(room => room.groupId === groupId)
          if (!group) return invalid()
          if (destructive) {
            if ((group.role === 'owner') !== (groupAction === 'delete')) return invalid()
            const action = t('connect.' + groupAction)
            await confirm(action, [printable(group.name), group.groupId, t(groupAction === 'delete' ? 'connect.disbandGroup' : 'connect.leaveGroup')].join('\n'), action)
            return call({ op: 'groups', spaceId, action: groupAction, args: [group.groupId] })
          }
          const member = group.members.find(person => person.accountId === req.accountId)
          if (group.role !== 'owner' || !member || member.role === 'owner' || member.accountId === table.account.id) return invalid()
          const action = t('connect.removeMember')
          await confirm(action, [printable(group.name), printable(member.accountName), member.accountId, t('connect.removeAccount')].join('\n'), action)
          return call({ op, spaceId, groupId: group.groupId, accountId: member.accountId })
        }
        if (req.accountId !== undefined) return invalid()
        const id = destructive ? table.device.id : peerId
        const member = table.members.find(m => m.peerId === id && m.groupId === groupId)
        if (!member) return invalid()
        const action = t('connect.' + (destructive ? groupAction : 'removeMember'))
        await confirm(action, [printable(member.name), member.safetyCode, member.groupId].join('\n'), action)
        return call(req)
      }
      const peer = table.devices.find(d => d.id === peerId && d.id !== table.device.id)
      if (!peer) return invalid()
      const title = [printable(peer.name), peer.accountId, peer.safetyCode].join('\n')
      if (op === 'revoke') {
        if (peer.accountId !== table.account.id) return invalid()
        await confirm(t('connect.revoke'), title + '\n\n' + t('connect.revokeWarning'), t('connect.revoke'))
        return call({ op, spaceId, peerId })
      }
      if (op !== 'grant' && op !== 'trustPhone') return invalid()
      const persistent = op === 'trustPhone'
      if (persistent && (peer.accountId !== table.account.id || table.device.accountId !== table.account.id)) return invalid()
      if (table.device.kind !== 'desktop' || peer.kind !== 'mobile' || !peer.online || peer.safetyCode !== safetyCode ||
          !/^[0-9A-F]{4} [0-9A-F]{4} [0-9A-F]{4}$/.test(peer.safetyCode)) return invalid()
      const scoped = project != null
      const target = scoped
        ? (await call({ op: 'projects', spaceId }) as Project[]).find(p => p.project === project)
        : null
      if ((scoped && !target) || !trusted()) return invalid()
      // The window can request a disclosure, never silently extend a task
      // grant. Label each affirmative native button with its actual scope.
      const chats = req.shareChats === true
      const buttons = [t('common.cancel'), t(chats ? 'connect.phoneRead' : 'onlineGroups.taskRead'),
        t(chats ? 'connect.phoneSend' : 'onlineGroups.taskControl')]
      if (!scoped) buttons.push(t(chats ? 'connect.phoneTeam' : 'onlineGroups.teamControl'))
      const { response, checkboxChecked } = await show({
        type: 'question', defaultId: 0, cancelId: 0, noLink: true,
        message: t(persistent ? 'connect.trustTitle' : 'onlineGroups.shareTasksTitle', { code: peer.safetyCode }),
        detail: [title, target ? t('connect.scope', { title: printable(target.title) }) : t('connect.allTasks'),
          ...(chats ? [t('connect.phoneChatDetail')] : []),
          t(persistent ? 'connect.trustDetail' : 'connect.grantDetail'), ...(!scoped ? [t('onlineGroups.teamControlDetail')] : [])].join('\n\n'),
        ...(!scoped ? { checkboxLabel: t('onlineGroups.shareLocalRooms'), checkboxChecked: false } : {}),
        buttons
      })
      if (!trusted() || ![1, 2, 3].includes(response) || response >= buttons.length) throw new Error(t('connect.cancelled'))
      return call({ op, peerId, safetyCode, spaceId, project: target?.project ?? null,
        ...(chats ? { shareChats: true } : {}),
        control: response >= 2, shareTeam: !scoped && response === 3, shareRooms: !scoped && checkboxChecked === true })
    } finally {
      asking = false
    }
  }
}
