import assert from 'node:assert/strict'
import { verifySidebarDestinations, verifySidebarNotifications } from './sidebar-notifications.mjs'

// This is the layout written by the pre-tabs sidebar. Seed once, then mount
// the real App with its own chat, settings, workspace, navigation and store.
// Only the IPC boundary is simulated. The second mount reuses saved records.
async function seed (reset) {
  const store = (k, value) => localStorage.setItem(k, JSON.stringify(value))
  const names = ['旅行行程清单', '分析拍摄预算', '整理本周会议纪要', '周末徒步路线规划', '夏日影像手记', '阅读打卡小程序', '每周拍摄进度汇总', '核对活动报名表']
  if (reset) {
    const items = Array.from({ length: 52 }, (_, i) => {
      const updatedAt = new Date(Date.now() - (i * 240000 + Math.floor(i / 4) * 86400000)).toISOString()
      return {
        id: 'chat-' + i, title: names[i] || '街区走访 · 第 ' + (i - 7) + ' 期', createdAt: updatedAt, updatedAt,
        ...([1, 2].includes(i) ? { projectId: 'switchwan' } : {}),
        ...(i === 3 ? { workspaceRootPath: '/tmp/frontend', workspaceRootName: 'frontend' } : {})
      }
    })
    const agent = { ...items[0], id: 'agent-chat', title: '编程助手讨论', agentId: 'code' }
    const group = { ...items[0], id: 'group-chat', title: '产品研发组', groupId: 'product' }
    store('fixture-records', [...items, agent, group])
    const folders = [
      { id: 'folder_trip', name: '山谷旅行', conversationIds: ['chat-0', 'chat-3'], collapsed: true },
      { id: 'folder_photo', name: '拍摄资料', conversationIds: ['chat-2', 'chat-1'], collapsed: false }
    ]
    store('conversation-sidebar-layout', {
      folders, topLevelOrder: ['folder:folder_trip', 'folder:folder_photo', ...items.slice(4).map(row => 'conversation:' + row.id)],
      pinnedIds: ['chat-4']
    })
    store('conversation-sidebar-grouping', { mode: 'project', collapsedGroups: { 'proj:switchwan': true, 'time:older': true } })
    store('conversation-sidebar-sections', { agents: true, groups: false, longTermGoals: true, conversations: false })
    // The business fixture has one project of its own, including after a reboot.
    store('conversation-sidebar-project-groups', { 'proj:ui-project': '', 'proj:switchwan': '产品工作区', 'ws:/tmp/frontend': '协作项目' })
    store('conversation-sidebar-workspace-folders', { '/tmp/frontend': ['/tmp/docs', '/tmp/api'] })
    localStorage.removeItem('conversation-sidebar-views-v1')
    localStorage.removeItem('conversation-sidebar-visits-v1')
  }
  const records = () => JSON.parse(localStorage.getItem('fixture-records'))
  const now = new Date().toISOString()
  const agents = ['WorldBase AI', '编程助手', '产品经理', '设计助手', '数据分析师'].map((name, i) => ({
    name, id: ['agent_default', 'code', 'product', 'visual', 'insight'][i], isDefault: !i,
    icon: 'svg:' + ['bot', 'code', 'globe', 'palette', 'document'][i], providerId: 'main', modelId: 'gpt-test',
    systemPrompt: name, enabled: true, description: '', allowedTools: [], deniedTools: [], skillIds: [], memoryScopes: ['user']
  }))
  const groups = ['产品研发组', '设计交流群', '办公室协作群'].map((name, i) => ({
    name, id: ['product', 'studio', 'office'][i], coordinatorAgentId: 'code',
    memberAgentIds: ['visual', 'product'], icon: 'svg:people', description: '', enabled: true
  }))
  const goals = ['核对差旅预算', '整理每周纪要', '项目资料归档', '检查协作清单', '输出项目周报'].map((title, i) => ({
    title, id: 'goal-' + i, objective: title, createdAt: now, updatedAt: now, lastRunAt: now,
    status: ['active', 'active', 'paused', 'active', 'completed'][i],
    openInterventions: i === 3 ? [{ id: 'request', type: 'question', status: 'open', message: '请确认文件范围' }] : [],
    lastRunStatus: i < 2 ? 'running' : 'completed', currentPhase: i === 1 ? '汇总记录' : '核对预算',
    gapSummary: '', progressSummary: '', milestones: [], acceptanceCriteria: [], specificTasks: [],
    nextTasks: [], upcomingSchedule: []
  }))
  const api = window.electronAPI
  window.sidebarWrites = []
  window.sidebarDecisions = []
  Object.assign(api, {
    listAgents: async () => structuredClone(agents),
    listAgentGroups: async () => structuredClone(groups),
    listChannelBindings: async () => [],
    listLongTermGoals: async () => structuredClone(goals),
    listConversations: async () => records().map(({ messages, ...item }) => item),
    getConversation: async id => {
      const item = records().find(item => item.id === id)
      if (!item) return null
      return { ...item, messages: item.messages || [
        { role: 'user', content: item.title + '，帮我整理一下。', timestamp: Date.now() },
        { role: 'assistant', content: '## 行程准备\n\n- 确认路线和集合时间\n- 核对设备与物资清单\n- 整理费用，提前预留应急预算', timestamp: Date.now() }
      ] }
    },
    saveConversation: async item => {
      const copy = JSON.parse(JSON.stringify(item))
      window.sidebarWrites.push(copy)
      store('fixture-records', [copy, ...records().filter(row => row.id !== copy.id)])
      const { messages, ...summary } = copy
      return { success: true, summary }
    },
    respondToAuthRequest: async data => window.sidebarDecisions.push(data)
  })
  const { sharedChatPanelState } = await import('/src/renderer/components/chat/panel/shared-state.ts')
  window.sideState = sharedChatPanelState
  sharedChatPanelState.conversationResults.set('chat-1', { outcome: 'completed', unread: true })
  sharedChatPanelState.conversationResults.set('chat-6', { outcome: 'failed', unread: true })
}

export async function verifySidebar ({ port, call, evaluate, waitFor, clickElement, capturePolish, pause }) {
  await call('Emulation.setDeviceMetricsOverride', { width: 1260, height: 806, deviceScaleFactor: 1.25, mobile: false })
  const q = selector => 'document.querySelector(' + JSON.stringify(selector) + ')'
  const exists = selector => waitFor(q(selector) + '?.checkVisibility({visibilityProperty:true})')
  const click = async selector => { await exists(selector); await clickElement(q(selector), false) }
  const key = async (key, windowsVirtualKeyCode, modifiers = 0) => {
    for (const type of ['keyDown', 'keyUp']) await call('Input.dispatchKeyEvent', { type, key, code: key === 'k' ? 'KeyK' : key, windowsVirtualKeyCode, modifiers })
  }
  const read = name => evaluate('JSON.parse(localStorage.getItem("conversation-sidebar-' + name + '"))')
  const legacy = () => Promise.all(['layout', 'grouping', 'sections', 'project-groups', 'workspace-folders'].map(read))
  const tab = async name => {
    await click('[data-view="' + name + '"]')
    await waitFor(q('[data-view="' + name + '"]') + '?.getAttribute("aria-selected") === "true"')
  }
  const dismiss = async selector => {
    await key('Escape', 27)
    await waitFor('!' + q(selector))
  }
  const load = async () => {
    await call('Page.navigate', { url: 'http://127.0.0.1:' + port + '/tests/ui/business.html' })
    await waitFor('Boolean(window.__businessTest)')
  }
  const mount = async reset => {
    await evaluate('window.__chatShellReady = window.__mountChatShell(() => (' + seed.toString() + ')(' + reset + '))')
    await exists('.app-root .dock-top > .dock-item')
    await click('.app-root .dock-top > .dock-item')
    await exists('.chat-shell-full .conv-mode-select')
    await waitFor(q('.conv-list') + '.scrollHeight > 900')
    await pause(350)
  }
  const mode = async name => {
    await click('.conv-mode-select')
    await exists('[data-slot=select-content] [role=option]')
    await clickElement('[...document.querySelectorAll("[data-slot=select-content] [role=option]")].find(e=>e.textContent.trim()===' + JSON.stringify(name) + ')', false)
    await waitFor(q('.conv-mode-select') + '.textContent.trim()===' + JSON.stringify(name) + ' && !document.querySelector("[data-slot=select-content]")')
  }
  await load()
  await evaluate("window.__businessTest.polish('sidebar')")
  await verifySidebarNotifications({ call, evaluate, waitFor, clickElement, capturePolish })
  await mount(true)
  const state = await legacy()
  const list = q('.conv-list')
  const editor = q('.chat-shell-full .chat-input textarea')
  const panel = '.sidebar-switcher'
  const first = '.conv-group-head-project'
  const activeTitle = '.conv-history .conv-item.active .conv-title'
  const current = name => waitFor(q(activeTitle) + '?.textContent.trim() === ' + JSON.stringify(name))
  const input = async text => { await call('Input.insertText', { text }) }
  assert.equal(state[1].mode, 'project')
  assert.equal(state[0].topLevelOrder.length, 50)
  assert.deepEqual(state[0].folders.map(f => f.conversationIds), [['chat-0', 'chat-3'], ['chat-2', 'chat-1']])
  assert.equal(await evaluate(q('.conv-mode-select') + '.textContent.trim()'), '项目')
  assert.equal(await evaluate(q(first) + '.getAttribute("aria-expanded")'), 'false')
  assert.equal(await evaluate(q('.conv-workspace-edit') + '.textContent.trim()'), '3')
  assert.equal(await evaluate(q('.conv-sidebar') + '.offsetWidth'), 260)
  assert.ok(await evaluate(`(() => {
    const rows = [...document.querySelectorAll('.conv-history .conversation-item-compact .conv-main')]
    return rows.length > 0 && rows.every(row =>
      Math.abs(row.querySelector('.conv-title').getBoundingClientRect().left - row.getBoundingClientRect().left) < 1)
  })()`), 'Conversation titles start at the content edge without space for an icon')
  assert.equal(await evaluate(q('.conv-search-shell') + '.offsetHeight'), 33)
  assert.equal(await evaluate(q('.conv-search-shell') + '.scrollWidth <= ' + q('.conv-search-shell') + '.clientWidth'), true)
  await capturePolish('sidebar-project-upgrade')
  const scroll = await evaluate(list + '.scrollTop = 510')
  const button = await evaluate(q('.conv-new-btn') + '.getBoundingClientRect().x')
  const checkTabWeights = async () => {
    const weights = await evaluate(`[...document.querySelectorAll('.conv-view-tabs [role=tab]')].map(el => getComputedStyle(el).fontWeight)`)
    assert.deepEqual(weights, ['500', '500', '500', '500'], 'Selected and inactive sidebar tabs share the same medium weight')
  }
  for (const name of ['agents', 'groups', 'longTermGoals', 'all']) {
    await tab(name)
    await checkTabWeights()
    assert.equal(await evaluate(q('.conv-new-btn') + '.getBoundingClientRect().x'), button)
    if (name === 'longTermGoals') assert.deepEqual(await evaluate("[...document.querySelectorAll('[data-bot-bucket]')].map(el=>el.dataset.botBucket)"), ['waiting', 'running', 'paused', 'done'])
    if (name === 'agents') await exists('[data-shortcut="agent:code"]')
    if (name === 'groups') {
      await click('.start-room')
      await exists('[data-action="create-ai"]')
    }
    await capturePolish('sidebar-' + name)
  }
  assert.equal(await evaluate(list + '.scrollTop'), scroll)
  assert.deepEqual(await legacy(), state, 'views do not rewrite any old grouping preferences')
  await key('k', 75, 2)
  await exists(panel + ' input')
  await input('协作项目')
  await exists('[data-target="chat:chat-3"]')
  await key('Enter', 13)
  await current('周末徒步路线规划')
  assert.equal(await evaluate(list + '.scrollTop'), scroll)
  await key('k', 75, 4)
  await exists(panel + ' input')
  await exists('[data-target="chat:chat-3"][aria-selected=true]')
  await capturePolish('sidebar-quick')
  await key('ArrowDown', 40)
  assert.notEqual(await evaluate(q(panel + ' [aria-selected=true]') + '.dataset.target'), 'chat:chat-3')
  await dismiss(panel)
  assert.deepEqual(await legacy(), state)
  await evaluate(list + '.scrollTop = 0')
  await mode('文件夹')
  await exists('.conv-folder-shell')
  await capturePolish('sidebar-folders')
  console.log('Sidebar D: 260px, legacy projects and workspaces, independent views, activity, shortcuts and anchored search passed')
  const drag = async (from, to, ratio) => {
    await evaluate('(' + ((from, to, ratio) => {
      const source = document.querySelector(from), dest = document.querySelector(to)
      if (!source?.draggable || !dest) throw Error('Missing draggable source or target: ' + from + ', ' + to)
      const transfer = new DataTransfer()
      for (const type of ['dragstart', 'dragover', 'drop', 'dragend']) {
        const element = (type === 'dragstart' || type === 'dragend') ? source : dest
        const r = element.getBoundingClientRect()
        element.dispatchEvent(new DragEvent(type, { bubbles: true, cancelable: true, dataTransfer: transfer,
          clientX: r.left + r.width / 2, clientY: r.top + r.height * ratio }))
      }
    }).toString() + ')(...' + JSON.stringify([from, to, ratio]) + ')')
  }
  const hover = async expression => {
    const point = await evaluate('(() => { const r = (' + expression + ').getBoundingClientRect(); return {x: r.left + 24, y:r.top + r.height / 2} })()')
    await call('Input.dispatchMouseEvent', { type: 'mouseMoved', ...point })
    await pause(185)
  }
  const folders = '.conv-history:not(.conv-pinned) .conv-folder'
  const trip = folders + ':first-child'
  const photo = folders + ':nth-child(2)'
  await click(trip + ' .conv-folder-toggle')
  assert.deepEqual((await read('layout')).folders.map(f => f.collapsed), [false, false])
  await drag(photo + ' .conv-folder-shell', trip + ' .conv-folder-shell', 0.06)
  assert.deepEqual((await read('layout')).topLevelOrder.slice(0, 2), ['folder:folder_photo', 'folder:folder_trip'])
  const firstFolder = trip, secondFolder = photo
  await drag(firstFolder + ' .conv-folder-children .conv-item', secondFolder + ' .conv-folder-shell', 0.5)
  assert.deepEqual((await read('layout')).folders.map(f => f.conversationIds), [['chat-0', 'chat-3', 'chat-2'], ['chat-1']])
  await drag(secondFolder + ' .conv-folder-children .conv-item:nth-child(3)', secondFolder + ' .conv-folder-children .conv-item', 0.08)
  assert.deepEqual((await read('layout')).folders[0].conversationIds, ['chat-2', 'chat-0', 'chat-3'])
  await click(secondFolder + ' .conv-folder-toggle')
  await hover(q(secondFolder + ' .conv-folder-shell'))
  await click(secondFolder + ' .conv-folder-action-btn')
  await waitFor('window.sidebarWrites.length > 0')
  const newId = await evaluate('window.sidebarWrites.at(-1).id')
  assert.deepEqual((await read('layout')).folders[0].conversationIds, [newId, 'chat-2', 'chat-0', 'chat-3'])
  assert.equal(await evaluate(q(secondFolder + ' .conv-folder-toggle') + '.getAttribute("aria-expanded")'), 'true')
  await click(firstFolder + ' .conv-folder-toggle')
  const reorganized = await legacy()
  await tab('agents')
  await hover(q('[data-shortcut="agent:code"]'))
  await click('[data-shortcut="agent:code"] .shortcut-pin')
  await tab('groups')
  const pinButton = "document.querySelector('.room-row button[aria-pressed]')"
  await hover(q('.room-row'))
  await clickElement(pinButton, false)
  await tab('all')
  await exists('.conv-pinned [data-shortcut="agent:code"]')
  await exists('.conv-pinned [data-shortcut="group:product"]')
  assert.deepEqual(await legacy(), reorganized)
  await click('.conv-toolbar-title')
  await exists('.conv-customize')
  await capturePolish('sidebar-customize')
  for (const option of ['agents', 'groups', 'longTermGoals']) await click('[data-toggle-tab="' + option + '"]')
  await waitFor('!' + q('.conv-view-tabs'))
  await click('[data-open-view=agents]')
  await exists('.conv-view-back')
  await waitFor('!' + q('.conv-customize'))
  await click('.conv-view-back')
  await exists('.conv-list')
  assert.deepEqual(await legacy(), reorganized)
  await load()
  await mount(false)
  await exists('.conv-folder-shell')
  assert.equal(await evaluate(q('.conv-mode-select') + '.textContent.trim()'), '文件夹')
  assert.equal(await evaluate('!!' + q('.conv-view-tabs')), false)
  assert.deepEqual(await legacy(), reorganized, 'restarting the renderer preserves memberships, order, pinned IDs and fold state')
  assert.equal(await evaluate(q(firstFolder + ' .conv-folder-toggle') + '.getAttribute("aria-expanded")'), 'false')
  await click('.conv-toolbar-title')
  await exists('.conv-customize')
  for (const option of ['agents', 'groups', 'longTermGoals']) await click('[data-toggle-tab="' + option + '"]')
  await click('[data-open-view=all]')
  await waitFor('!' + q('.conv-customize'))
  await mode('项目')
  await exists(first)
  await click(first + ' .conv-group-add-btn')
  await waitFor('window.sidebarWrites.some(row => row.projectId === "switchwan")')
  await waitFor(q(first) + '.getAttribute("aria-expanded") === "true"')
  await click('.conv-group:has(.conv-workspace-edit) .conv-group-add-btn')
  await waitFor('window.sidebarWrites.some(row => row.workspaceRootPath === "/tmp/frontend" || row.folderWorkspace?.rootPath === "/tmp/frontend")')
  await mode('时间')
  await click('.conv-search-shell')
  await exists(panel + ' input')
  await input('旅行行程')
  await exists('[data-target="chat:chat-0"]')
  await key('Enter', 13)
  await current('旅行行程清单')
  await evaluate(list + '.scrollTop=0')
  await capturePolish('sidebar-time')
  console.log('Sidebar D: folder reorder, moves and in-folder ordering, explicit creation, pinned shortcuts, hidden tabs, restart and project and workspace creation passed')
  const activeId = 'window.sideState.currentConversationId.value'
  const find = async (text, expected) => {
    await key('k', 75, 2)
    await exists(panel + ' input')
    await input(text)
    await exists('[data-target="' + expected + '"]')
    await click('[data-target="' + expected + '"]')
    await waitFor('!' + q(panel))
  }
  const history = await legacy()
  await click('.chat-shell-full .chat-input textarea')
  await input('这段还未发送')
  await waitFor(editor + '.value === "这段还未发送"')
  await tab('groups')
  await tab('agents')
  await tab('all')
  assert.equal(await evaluate(editor + '.value'), '这段还未发送')
  await find('编程助手', 'agent:code')
  await waitFor(activeId + ' === "agent-chat"')
  await find('产品研发', 'group:product')
  await waitFor(activeId + ' === "group-chat"')
  await find('山谷旅行', 'chat:chat-0')
  await waitFor(editor + '.value === "这段还未发送"')
  await click('.chat-shell-full .chat-input textarea')
  await waitFor('document.activeElement === ' + editor)
  await key('k', 75, 4)
  await exists(panel + ' input')
  await capturePolish('sidebar-recent-visits')
  assert.deepEqual(await evaluate("[...document.querySelectorAll('.switch-results [data-target]')].slice(0,3).map(row => row.dataset.target)"), ['chat:chat-0', 'group:product', 'agent:code'])
  await input('核对差旅')
  await exists('[data-target="bot:goal-0"]')
  await evaluate('document.activeElement.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", isComposing: true, bubbles: true }))')
  assert.equal(await evaluate(activeId), 'chat-0')
  await dismiss(panel)
  await waitFor('document.activeElement === ' + editor)
  await evaluate(list + '.scrollTop = 205')
  const at = await evaluate(list + '.scrollTop')
  await key('k', 75, 2)
  await exists(panel + ' input')
  await input('旅行行程')
  await click('.switch-actions button:last-child')
  const inline = q('.conv-search-shell input')
  await waitFor(inline + '?.value === "旅行行程" && document.activeElement === ' + inline)
  await tab('groups')
  await tab('all')
  await key('k', 75, 4)
  await waitFor('document.activeElement === ' + inline + ' && !' + q(panel))
  await key('Escape', 27)
  await exists('button.conv-search-shell')
  assert.equal(await evaluate(list + '.scrollTop'), at)
  await click('.sidebar-bell')
  await exists('[data-notification-kind=failed]')
  await capturePolish('sidebar-bell')
  await click('[data-notification-kind=failed]')
  await waitFor(activeId + ' === "chat-6"')
  assert.equal(await evaluate(list + '.scrollTop'), at)
  await find('旅行行程', 'chat:chat-0')
  await waitFor(editor + '.value === "这段还未发送"')
  assert.equal(await evaluate(list + '.scrollTop'), at)
  assert.deepEqual(await legacy(), history)
  assert.deepEqual(await evaluate('window.sidebarDecisions'), [])
  assert.equal(await evaluate("JSON.stringify(window.sidebarWrites).includes('这段还未发送')"), false)
  await click('.conv-tool-btn')
  await exists('.conversation-sidebar-capsule .capsule-search')
  await pause(650)
  await click('.conversation-sidebar-capsule .sidebar-bell')
  await exists('.sidebar-notifications')
  await capturePolish('sidebar-compact-notifications')
  await dismiss('.sidebar-notifications')
  await key('k', 75, 4)
  await exists(panel + ' input')
  await capturePolish('sidebar-compact-search')
  await dismiss(panel)
  await click('.conversation-capsule-new')
  await waitFor(activeId + ' === null && ' + editor + '.value === ""')
  await click('.conversation-capsule-btn')
  await pause(680)
  await exists('.conv-view-tabs')
  assert.equal(await evaluate(list + '.scrollTop'), at)
  await click('.chat-shell-full .chat-input textarea')
  await input('未命名对话草稿')
  await click('.sidebar-bell')
  await click('[data-notification-tab="unread"]')
  await click('[data-notification-kind="unread"]')
  await waitFor(activeId + ' === "chat-1"')
  const parked = await evaluate('window.sidebarWrites.at(-1)')
  assert.equal(parked.messages.length, 0)
  assert.ok(!JSON.stringify(parked).includes('未命名对话草稿'))
  await key('k', 75, 2)
  await exists(panel + ' input')
  await click('[data-target="chat:' + parked.id + '"]')
  await waitFor(editor + '.value === "未命名对话草稿"')
  assert.deepEqual(await evaluate('window.sidebarDecisions'), [])
  console.log('Sidebar D: filter and IME, cross-type visits, notification jumps, hidden sidebar, drafts and return position passed')
  for (const name of ['all', 'agents', 'groups', 'longTermGoals']) {
    await find('旅行行程', 'chat:chat-0')
    await waitFor(activeId + ' === "chat-0"')
    await tab(name)
    await click('.conv-new-btn')
    await waitFor(activeId + ' === null && ' + editor + '.value === ""')
    assert.equal(await evaluate("!!document.querySelector('.group-editor, .agent-builder, .room-menu, .conv-customize')"), false)
  }
  await tab('longTermGoals')
  await click('.new-bot')
  await exists('.bot-desk .samples')
  await tab('agents')
  await click('.new-agent')
  await exists('.agent-builder')
  await key('k', 75, 2)
  await waitFor('document.activeElement === ' + q('.nav-search input'))
  assert.equal(await evaluate('!!' + q(panel)), false)
  await click('.app-root .dock-top > .dock-item')
  await tab('groups')
  await click('.start-room')
  await click('[data-action="create-ai"]')
  await exists('.group-editor input[required]')
  await pause(240)
  assert.equal(await evaluate(q('.group-editor input[required]') + '.value'), '')
  await capturePolish('sidebar-ai-create')
  console.log('Sidebar D: ordinary new chat in all four tabs, dedicated Agent and AI group creation passed')

  // Check the default order without the extra empty chats created by the drag tests.
  await load()
  await mount(true)
  await mode('时间')
  await tab('agents')
  await hover(q('[data-shortcut="agent:code"]'))
  await click('[data-shortcut="agent:code"] .shortcut-pin')
  await tab('groups')
  await hover(q('.room-row'))
  await clickElement(pinButton, false)
  await tab('all')
  await find('编程助手', 'agent:code')
  await waitFor(activeId + ' === "agent-chat"')
  await find('产品研发', 'group:product')
  await waitFor(activeId + ' === "group-chat"')
  await find('旅行行程', 'chat:chat-0')
  await waitFor(activeId + ' === "chat-0" && ' + editor + '.value === ""')
  await evaluate(list + '.scrollTop = 0')
  await hover(editor)
  await capturePolish('sidebar-home')
  await key('k', 75, 4)
  await exists(panel + ' input')
  await capturePolish('sidebar-switch')
  await dismiss(panel)
  await click('.sidebar-bell')
  await exists('[data-notification-kind=failed]')
  await capturePolish('sidebar-inbox')
  await dismiss('.sidebar-notifications')
  await call('Emulation.setDeviceMetricsOverride', { width: 925, height: 620, deviceScaleFactor: 1.25, mobile: false })
  const locale = value => evaluate("(async () => (await import('/src/renderer/i18n.ts')).setLocale('" + value + "'))()")
  await evaluate("document.documentElement.dataset.theme='dark'")
  await locale('en-US')
  await waitFor(q('.conv-new-btn') + '.textContent.trim().startsWith("New")')
  await pause(280)
  await checkTabWeights()
  await capturePolish('sidebar-dark-en')
  const overflow = await evaluate(`[...document.querySelectorAll('.conv-toolbar-row, .conv-view-tabs, .conv-view-tabs button, .conv-new-btn')]
    .filter(el => !el.clientWidth || el.scrollWidth > el.clientWidth + 1)
    .map(el => [el.innerText,el.scrollWidth,el.clientWidth])`)
  assert.deepEqual(overflow, [])
  await locale('zh-CN')
  await evaluate("document.documentElement.dataset.theme='light'")
  await call('Emulation.setDeviceMetricsOverride', { width: 1260, height: 806, deviceScaleFactor: 1.25, mobile: false })
  console.log('Sidebar D: compact English, dark theme, list filter, Bot builder and Settings shortcut isolation passed')
  await verifySidebarDestinations({ call, evaluate, waitFor, clickElement, hover, capturePolish, pause, seed, load })
}
