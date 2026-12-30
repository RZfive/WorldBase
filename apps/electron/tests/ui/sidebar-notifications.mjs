import assert from 'node:assert/strict'
import { planetBlue } from './planet-blue.mjs'

// Called from the regular BusinessFixture sidebar suite. The test inbox has
// three manual decisions, one unread failure, one plain result and two runs.
export async function verifySidebarNotifications ({ call, evaluate, waitFor, clickElement, capturePolish }) {
  const bell = "document.querySelector('.sidebar-bell')"
  const popup = "document.querySelector('.sidebar-notifications')"
  const tab = name => "document.querySelector('[data-notification-tab=\"" + name + "\"]')"
  const key = async (key, windowsVirtualKeyCode) => {
    for (const type of ['keyDown', 'keyUp']) await call('Input.dispatchKeyEvent', {
      type, key, code: key, windowsVirtualKeyCode, ...(key === 'Enter' && type === 'keyDown' ? { text: '\r' } : {})
    })
  }
  const opened = async () => waitFor(popup + "?.querySelector('[aria-selected=true]') === document.activeElement")
  const closed = async () => waitFor('!' + popup)
  const counts = "[...document.querySelectorAll('.notification-count')].map(e => e.textContent.trim())"
  const kinds = "[...document.querySelectorAll('[data-notification-kind]')].map(e => e.dataset.notificationKind)"
  const inside = "(() => {const p = " + popup + "; const r=p.getBoundingClientRect(); return r.left>=0 && r.top>=0 && r.right<=innerWidth && r.bottom<=innerHeight && p.scrollWidth<=p.clientWidth && p.querySelector('.notification-list').clientHeight>0})()"
  await waitFor(bell)
  assert.equal(await evaluate(bell + ".querySelector('.sidebar-bell-badge')?.textContent.trim()"), '4')
  await clickElement(bell)
  await opened()
  assert.deepEqual(await evaluate(counts), ['4', '1', '2'])
  assert.deepEqual((await evaluate(kinds)).sort(), ['ask', 'auth', 'failed', 'password'])
  assert.equal(await evaluate(inside), true)
  await capturePolish('sidebar-notifications')
  await key('ArrowRight', 39)
  await waitFor(tab('unread') + "?.getAttribute('aria-selected') === 'true'")
  assert.deepEqual(await evaluate(kinds), ['unread'])
  await key('ArrowRight', 39)
  await waitFor(tab('running') + "?.getAttribute('aria-selected') === 'true'")
  assert.deepEqual((await evaluate(kinds)).sort(), ['reviewing', 'running'])
  await key('ArrowDown', 40)
  assert.ok(await evaluate('document.activeElement.hasAttribute("data-notification-kind")'))
  await key('Escape', 27)
  await closed()
  assert.equal(await evaluate('document.activeElement === ' + bell), true)
  await key('Enter', 13)
  await opened()
  await clickElement("document.querySelector('.notification-filter')")
  await closed()
  await waitFor("document.querySelectorAll('.conv-history .conv-item').length === 3")
  await clickElement(bell)
  await opened()
  await clickElement("document.querySelector('.notification-filter[aria-pressed=true]')")
  await closed()
  await waitFor("document.querySelectorAll('.conv-history .conv-item').length === 60")
  await clickElement(bell)
  await opened()
  await evaluate("document.body.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true }))")
  await closed()
  console.log('Sidebar notifications: separate counts, keyboard, outside dismissal and existing sidebar filters passed')
}

// Only the IPC data is simulated. Mount the real shell and verify the actual
// focus or highlight, including a target outside the newest message batch.
async function prepareDestinations () {
  const api = window.electronAPI
  const get = api.getConversation
  api.getConversation = async id => {
    if (id === 'chat-3') await new Promise(resolve => setTimeout(resolve, 140))
    return get(id)
  }
  const now = new Date().toISOString()
  const goals = await api.listLongTermGoals()
  const goal = goals.find(row => row.id === 'goal-3')
  goal.openInterventions = [1, 2].map(i => ({
    id: 'decision-' + i, goalId: goal.id, status: 'open', severity: 'decision', title: '确认问题 ' + i,
    summary: '需要你选择', questions: [], createdAt: now
  }))
  api.listLongTermGoals = async () => structuredClone(goals)
  api.getLongTermGoalSnapshot = async () => ({
    goals: structuredClone(goals), runs: [], conversations: [], reviews: [], requests: [], changeSets: []
  })
  const lan = await api.getOnlineGroupState()
  const self = lan.identity.instanceId
  const members = [self, 'peer-ui'].map((peerId, i) => ({
    kind: 'human', id: 'm-' + peerId, peerId, peerName: i ? '小林' : '我',
    role: '同事', accessRole: i ? 'member' : 'owner', joinedAt: now, updatedAt: now
  }))
  const messages = Array.from({ length: 196 }, (_, i) => ({
    id: 'message-' + i, groupId: 'room', kind: 'human', senderPeerId: 'peer-ui', senderName: '小林',
    content: i === 7 ? '@我 帮忙看一下这版方案' : '更晚发来的消息 ' + i,
    attachments: [], createdAt: new Date(Date.now() - (250 - i) * 3000).toISOString(),
    ...(i === 7 ? { mentionPeerIds: [self] } : {})
  }))
  lan.groups = [{
    id: 'room', name: '办公室协作群', ownerPeerId: self, ownerName: '我', accessRole: 'owner',
    joinPolicy: 'approval', members, messages, createdAt: now, updatedAt: now,
    delegations: [{
      id: 'delegate', toOwnerPeerId: self, toAgentName: '演示助手', fromPeerId: 'peer-ui', fromName: '小林',
      task: '演示文稿', groupId: 'room', status: 'pending_owner_approval', createdAt: now, updatedAt: now
    }]
  }]
  lan.mentionGroupIds = ['room']
  lan.inbox = [{
    id: 'invite-1', groupId: 'lan-room', groupName: '同城工作群', fromPeerId: 'peer-ui',
    fromName: '小林', type: 'invitation', direction: 'incoming', status: 'pending', createdAt: now, updatedAt: now
  }]
  api.getOnlineGroupState = async () => structuredClone(lan)
  api.refreshOnlineGroups = async () => structuredClone(lan)
  api.markOnlineGroupMessagesRead = async () => {}
  const account = { name: '工作室', id: 'account' }
  const device = { kind: 'desktop', id: 'host', accountId: account.id, safetyCode: '12AB EFFE 23CD', name: '工作室电脑' }
  const binding = { spaceId: 'space', account, device }
  const expiresAt = Math.floor(Date.now() / 1000) + 180
  api.connect = async req => {
    if (req.op === 'accounts') return { accounts: [binding], origin: 'https://example.invalid' }
    if (req.op === 'directory') return {
      ...binding, connected: true, devices: [device], members: [], officialGroups: [],
      requests: [{ id: 'join-1', purpose: 'group', groupId: 'official-room', groupName: '在线项目组',
        accountId: 'guest', name: '新同事', safetyCode: '0912 CAAC 401C', expiresAt }],
      webControls: [{ id: 'control-1', safetyCode: 'F09C 8AF3 8A2B', expiresAt, approved: false }]
    }
    if (req.op === 'projects') return []
    if (req.op === 'groups' && req.action === 'state') return { groups: [], inbox: [] }
    if (req.op === 'groups' && req.action === 'setViewedGroup') return true
    if (req.op === 'decide' || req.op === 'webControl') window.sidebarDecisions.push(req)
    throw Error('Unexpected operation ' + req.op)
  }
  for (const action of ['respondAuth', 'respondAskUser', 'respondSudoPassword', 'decideOnlineGroupDelegation',
    'answerLongTermGoalIntervention', 'acceptOnlineGroupInvitation', 'declineOnlineGroupInvitation']) {
    api[action] = async (...args) => { window.sidebarDecisions.push([action, ...args]) }
  }
}

export async function verifySidebarDestinations ({ call, evaluate, waitFor, clickElement, hover, capturePolish, pause, seed, load }) {
  await call('Emulation.setDeviceMetricsOverride', { width: 1100, height: 714, deviceScaleFactor: 1, mobile: false })
  await load()
  await evaluate('window.__chatShellReady = window.__mountChatShell(async () => { await (' + seed.toString() +
    ')(true); await (' + prepareDestinations.toString() + ')() })')
  const q = selector => 'document.querySelector(' + JSON.stringify(selector) + ')'
  const visible = selector => waitFor(q(selector) + '?.checkVisibility({visibilityProperty:true})')
  const click = async selector => { await visible(selector); await clickElement(q(selector), false) }
  const selected = view => waitFor(q('[data-view="' + view + '"][aria-selected="true"]') + ' !== null')
  const choose = async (kind, text = '') => {
    await click('.sidebar-bell')
    const selector = '[data-notification-kind="' + kind + '"]'
    await visible(selector)
    await clickElement('[...document.querySelectorAll(' + JSON.stringify(selector) +
      ')].find(row => row.textContent.includes(' + JSON.stringify(text) + '))')
    await waitFor('!document.querySelector(".sidebar-notifications")')
  }
  await click('.app-root .dock-top > .dock-item')
  await visible('.chat-shell-full .conv-mode-select')
  await pause(350)
  await choose('intervention', '确认问题 1')
  await selected('longTermGoals')
  const activeBot = '.conv-secondary [data-shortcut="bot:goal-3"].active'
  await visible(activeBot)
  await waitFor('document.activeElement.dataset.notificationIntervention === "decision-1"')
  const newChat = q('.conv-new-btn')
  const botTab = '[data-view="longTermGoals"][aria-selected="true"]'
  for (const [theme, colors] of Object.entries(planetBlue)) {
    await evaluate(`document.documentElement.dataset.theme='${theme}'`)
    await waitFor(`getComputedStyle(${newChat}).backgroundColor === '${colors.fill}'`)
    assert.equal(await evaluate(`getComputedStyle(${newChat}).color`), 'rgb(255, 255, 255)')
    for (const selector of [botTab, activeBot + ' .task-icon', '.dock-active .dock-item-surface']) {
      await waitFor(`getComputedStyle(${q(selector)}).color === '${colors.ink}'`)
    }
    if (process.argv.includes('--screenshots')) {
      // The test BrowserWindow lacks the OS vibrancy behind the transparent rail.
      const color = theme === 'light' ? { r: 209, g: 223, b: 224 } : { r: 26, g: 36, b: 48 }
      await call('Emulation.setDefaultBackgroundColorOverride', { color })
      try {
        await capturePolish(theme === 'light' ? 'sidebar-bot-selected' : 'sidebar-bot-selected-dark')
      } finally {
        await call('Emulation.setDefaultBackgroundColorOverride', {})
      }
    }
    await hover(newChat)
    await waitFor(`getComputedStyle(${newChat}).backgroundColor === '${colors.hover}'`)
    await hover(q(botTab))
  }
  await evaluate("document.documentElement.dataset.theme='light'")
  await hover(q(activeBot))
  assert.ok(await evaluate(`(() => {
    const row = ${q(activeBot)}
    const tools = row.querySelector('.shortcut-tools')
    return getComputedStyle(tools).opacity === '1' &&
      row.querySelector('.shortcut-open').getBoundingClientRect().right <= tools.getBoundingClientRect().left
  })()`), 'Bot actions leave the title and status their own space on hover')
  await capturePolish('sidebar-bot-selected-hover')
  await evaluate('window.sideState.conversationResults.set("agent-chat", {outcome:"failed",unread:true});void 0')
  await choose('failed', '编程助手')
  await selected('agents')
  await visible('.conv-secondary [data-shortcut="agent:code"].active')
  await evaluate('window.sideState.pendingAuthRequestsByConversation.set("chat-3", [{conversationId:"chat-3",requestId:"req-3",reviewStatus:"manual",title:"请求访问项目",detail:"请检查本地执行权限。"}]);void 0')
  await choose('auth')
  await selected('all')
  await visible('.auth-detail')
  await waitFor('document.activeElement.matches(".task-panel")')
  await capturePolish('sidebar-notification-request')
  await click('.conv-toolbar .conv-tool-btn')
  await visible('.conversation-sidebar-capsule .sidebar-bell')
  await pause(500)
  await choose('intervention', '确认问题 2')
  await selected('longTermGoals')
  await waitFor('document.activeElement.dataset.notificationIntervention === "decision-2"')
  await capturePolish('sidebar-notification-intervention')
  await choose('mention')
  await selected('groups')
  await waitFor('document.querySelector(".jump-highlight")?.innerText.includes("帮忙看一下这版方案")')
  await capturePolish('sidebar-notification-mention')
  await choose('delegation')
  await waitFor('document.activeElement.dataset.notificationDelegation === "delegate"')
  await capturePolish('sidebar-notification-delegation')
  for (const kind of ['invite', 'join', 'control']) {
    await choose(kind)
    const attr = kind === 'invite' ? 'inbox' : 'request'
    await waitFor('document.activeElement.dataset.' + attr + ' === "' + kind + '-1"')
    assert.equal(await evaluate('document.activeElement.matches("button, a, input, [role=button]")'), false)
    await capturePolish('sidebar-notification-' + kind)
    await click('.online-groups-close')
    await waitFor("!document.querySelector('.online-groups-dialog')")
  }
  assert.deepEqual(await evaluate('window.sidebarDecisions'), [])
  console.log('Sidebar targets: cold request, exact Bot intervention, old LAN mention, delegation, invitation, group and web requests without answering or approving')
}
