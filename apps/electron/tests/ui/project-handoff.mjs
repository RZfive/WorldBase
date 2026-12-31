import assert from 'node:assert/strict'

// Keep the real App, sidebar, task listener, message sender and history saves.
// Only the preload boundary and the main process's history are simulated.
function prepareHandoff (projects) {
  localStorage.setItem('conversation-sidebar-grouping', JSON.stringify({ mode: 'project', collapsedGroups: {} }))
  const now = new Date().toISOString()
  const source = { id: 'wb-companion-owner', title: '管家私有记录', createdAt: now, updatedAt: now, messages: [] }
  const regular = { ...source, id: 'ordinary', title: '普通对话' }
  const rows = new Map([[source.id, source], [regular.id, regular]])
  const listeners = new Map()
  const subscribe = key => listener => {
    listeners.set(key, listener)
    return () => listeners.delete(key)
  }
  const summary = ({ messages, ...row }) => structuredClone(row)
  const requests = []
  const briefings = []
  const receipts = []
  const saves = []
  Object.assign(window.electronAPI, {
    listProjects: async () => projects.filter(project => !project.rootPath),
    listCustomProjects: async () => projects.filter(project => project.rootPath),
    getCompanionBriefContext: async ({ companionId, reports }) => {
      if (companionId !== source.id) throw new Error('Incorrect companion')
      return {
        conversations: [{ id: regular.id, title: '发布计划', updatedAt: now,
          turns: [{ user: '检查下载页和版本清单', assistant: '安装包已更新到 2.1.3，下载页仍指向 2.1.2。请确认是否保留旧版下载入口。' }] }],
        reports: reports.map(({ id, reportId }) => ({ id, reportId,
          result: id === 'daily' ? '已检查桌面端的 6 个安装包，均通过签名校验。' : '周报已汇总本周交付清单。' })),
        handoffs: [], bots: [], incomplete: false
      }
    },
    quickAsk: async ({ mode, selection }) => {
      if (mode !== 'companion-briefing') return { ok: false }
      const { records } = JSON.parse(selection)
      briefings.push(records)
      if (window.__handoff.failBrief) return { ok: false, error: 'private-model-error' }
      const review = records.find(row => row.status === 'interrupted')
      const decision = records.find(row => row.turns?.at(-1)?.assistant.includes('请确认是否保留'))
      return { ok: true, answer: JSON.stringify({
        recent: '核对了桌面端安装包和下载页，整理了本周交付清单。命令行版本的核对中途暂停。',
        conclusions: '6 个安装包均通过签名校验。安装包已更新到 2.1.3，下载页仍指向 2.1.2。',
        actions: [
          { number: review?.number, text: '核对已返回的版本信息，决定是否继续检查命令行版本。' },
          { number: decision?.number, text: '确认下载页是否保留旧版入口。', quote: '请确认是否保留旧版下载入口' }
        ]
      }) }
    },
    getDailySuggestionSnapshot: async () => ({
      preferences: { enabled: true }, explore: [], knowledge: [],
      daily: [{
        id: 'plan', title: '核对本周发布清单', prompt: '列出发布前还要确认的事项。', layer: 'daily',
        source: 'llm', type: 'improve-project', validUntil: new Date(Date.now() + 3600000).toISOString(),
        scene: { targetProjectId: 'managed-site', computerUse: true, authMode: 'auto' }, sendMode: 'send'
      }]
    }),
    listConversationTasks: async () => [{
      taskId: 'review', sourceId: source.id, sourceTitle: '我的管家', conversationId: regular.id,
      targetTitle: '核对桌面端与命令行版本', status: 'interrupted', createdAt: now
    }],
    listScheduledTasks: async () => [
      { id: 'daily', title: '项目进展日报', lastReportId: 'daily1', lastStatus: 'completed', lastRunAt: now },
      { id: 'weekly', title: '每周工作周报 · 汇总本周交付物与下周重点安排', lastReportId: 'week1', lastStatus: 'completed', lastRunAt: now }
    ],
    listConversations: async () => [...rows.values()].map(summary),
    getConversation: async id => structuredClone(rows.get(id) ?? null),
    saveConversation: async (item, version) => {
      const row = structuredClone(item)
      saves.push({ ...summary(row), count: row.messages.length, version })
      rows.set(row.id, row)
      return { success: true, summary: summary(row) }
    },
    onConversationEdit: subscribe('conversations:edited'),
    onConversationTask: subscribe('conversations:task'),
    onStreamEvent: (id, callback) => subscribe(id)(callback),
    chatStream: async (messages, taskId, conversationId, _provider, _model, targetProjectId, authMode,
      _reasoning, _agent, _group, _channel, _page, _temperature, folderWorkspaceRoot) => {
      requests.push({ taskId, conversationId, targetProjectId, authMode, folderWorkspaceRoot, text: messages.at(-1).content })
      const content = conversationId === source.id ? [
        '**桌面端的发布清单已经核对完了。** 安装包标记为 2.1.3，下载页仍在介绍上一个版本。命令行版本的核对中途暂停了，还需要确认它和桌面端是否一致。',
        '### 发布前还需要同步两处',
        '- **下载页**　把桌面端安装包链接更新到 2.1.3，保留旧版链接供回退使用。\n- **更新日志**　补上命令行的安装说明，让首次使用的同事可以直接复制命令。',
        '### 下一步',
        '建议先检查命令行构建记录，确认它对应的版本和下载地址。等两个版本都核对完，再一起更新下载页和发布说明，方便同事按同一份清单验收。'
      ].join('\n\n') : '已完成核对 ' + conversationId
      listeners.get(taskId)({ type: 'done', message: { role: 'assistant', content } })
    },
    resolveConversationTask: receipt => { receipts.push(receipt) },
    desktopNotifications: {
      onOpen: subscribe('desktop:open'),
      onHistoryChanged: () => () => {},
      onChange: () => () => {},
      getState: async () => ({ rows: [], preferences: { badge: true } }),
      publish: () => {}, viewed: () => {}
    }
  })
  window.__handoff = {
    requests, briefings, receipts, saves,
    ready: () => ['conversations:edited', 'conversations:task', 'desktop:open'].every(key => listeners.has(key)),
    create (index, id, title) {
      const project = projects[index]
      const createdAt = new Date().toISOString()
      rows.set(id, {
        id, title, messages: [], manualTitle: true, createdAt, updatedAt: createdAt, authMode: 'strict',
        projectId: project.id, targetProjectId: project.id,
        ...(project.rootPath ? { folderWorkspace: { rootPath: project.rootPath, rootName: project.name } } : {})
      })
      listeners.get('conversations:edited')({ id })
    },
    send (id, message, sourceId) {
      return listeners.get('conversations:task')({
        conversationId: id, sourceId, taskId: 'task-' + id, createdAt: new Date().toISOString(), message
      })
    },
    rename (id, title) {
      rows.get(id).title = title
      listeners.get('conversations:edited')({ id, title })
    },
    remove (id) {
      rows.delete(id)
      listeners.get('conversations:edited')({ id })
    },
    open: id => listeners.get('desktop:open')({ kind: 'conversation', id })
  }
}

// Read the actual pixels in the hidden Electron window. A canvas with only
// CSS motion, or one that exists but never painted, must not pass this check.
async function sampleCompanionFrames (delays) {
  const selectors = ['.dock-companion .companion-avatar canvas', '.companion-intro .companion-avatar canvas']
  const previous = []
  const changes = []
  for (const [step, delay] of delays.entries()) {
    await new Promise(resolve => setTimeout(resolve, delay))
    const frame = selectors.map((selector, index) => {
      const canvas = document.querySelector(selector)
      if (!canvas?.checkVisibility({ opacityProperty: true, visibilityProperty: true }) ||
          !canvas.clientWidth || !canvas.clientHeight) throw new Error('Hidden companion canvas ' + selector)
      const pixels = canvas.getContext('2d').getImageData(0, 0, canvas.width, canvas.height).data
      let visible = 0
      for (let i = 3; i < pixels.length; i += 4) if (pixels[i] > 12) visible++
      if (visible < 10) throw new Error('Empty companion canvas ' + selector)
      const last = previous[index]
      previous[index] = pixels
      return last && pixels.some((byte, i) => byte !== last[i])
    })
    if (step > 0) changes.push(frame)
  }
  return changes
}

const companion = "document.querySelector('.app-root .dock-companion')"
const chat = "document.querySelector('.app-root .dock-top > .dock-item')"

async function verifyDockSelection ({ evaluate, waitFor }, selected) {
  await waitFor(`${companion}?.getAttribute('aria-pressed') === '${selected}' &&
    ${companion}.querySelector('.companion-avatar')?.classList.contains('active') === ${selected} &&
    ${chat}?.classList.contains('dock-active') === ${!selected} &&
    getComputedStyle(${chat}, '::before').opacity === '${selected ? 0 : 1}'`)
  assert.ok(await evaluate(`(() => {
    const button = ${companion}
    const workbench = ${chat}.closest('.dock-top')
    const slot = button.closest('.companion-slot')
    const style = getComputedStyle(button)
    const transparent = color => color === 'rgba(0, 0, 0, 0)'
    const unpainted = pseudo => {
      const marker = getComputedStyle(button, pseudo)
      return marker.content === 'none' || marker.display === 'none' || marker.opacity === '0' ||
        (transparent(marker.backgroundColor) && marker.backgroundImage === 'none' && marker.boxShadow === 'none')
    }
    return button.matches('button[aria-label]') && button.getAttribute('aria-label').trim() &&
      slot && !button.closest('.dock-top, .dock-item') && !button.querySelector('.dock-item-surface') &&
      button.getBoundingClientRect().bottom < workbench.getBoundingClientRect().top &&
      transparent(style.backgroundColor) && style.backgroundImage === 'none' && style.boxShadow === 'none' &&
      unpainted('::before') && unpainted('::after')
  })()`), 'The companion has its own labelled button above the workbench, without a selection strip or background')
  if (!selected) {
    assert.ok(await evaluate(`(() => {
      const marker = getComputedStyle(${chat}, '::before')
      return marker.content !== 'none' && marker.backgroundColor !== 'rgba(0, 0, 0, 0)' &&
        parseFloat(marker.width) > 0 && parseFloat(marker.height) > 0
    })()`), 'The regular chat entry retains its active marker')
  }
}

async function verifyCompanionMotion ({ call, evaluate, waitFor, capturePolish }) {
  const motion = async value => {
    await call('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-reduced-motion', value }] })
    await waitFor(`matchMedia('(prefers-reduced-motion: ${value})').matches`)
  }
  const sample = delays => evaluate('(' + sampleCompanionFrames.toString() + ')(' + JSON.stringify(delays) + ')')
  await waitFor("document.querySelector('.dock-companion .companion-avatar canvas') && document.querySelector('.companion-intro .companion-avatar.active canvas')")
  await call('Input.dispatchMouseEvent', { type: 'mouseMoved', x: 900, y: 120 })
  await verifyDockSelection({ evaluate, waitFor }, true)
  await capturePolish('companion-avatar')
  // Sample again well after the opening animation, with no hover or further input.
  assert.deepEqual(await sample([200, 450, 2900, 500]), [[true, true], [true, true], [true, true]],
    'The Dock and conversation avatars continue animating after the opening transition')
  await motion('reduce')
  assert.deepEqual(await sample([250, 480, 520]), [[false, false], [false, false]],
    'Reduced motion keeps a visible, static frame in both places')
  await motion('no-preference')
  assert.deepEqual(await sample([250, 480, 520]), [[true, true], [true, true]],
    'Both animations resume without remounting or another click')
  await call('Emulation.setEmulatedMedia', { features: [] })
}

function companionMessagesFit (viewportWidth, expectedWidth) {
  const stream = document.querySelector('.companion-chat .message-stream')
  const markdown = stream?.querySelector('.message-row.assistant .chat-markdown')
  if (innerWidth !== viewportWidth || !markdown?.querySelector('li')) return false
  const bounds = stream.getBoundingClientRect()
  if (viewportWidth === 800 ? bounds.width >= 760 : bounds.width <= 800) return false
  const items = [...stream.querySelectorAll('.message-item:has(.message-row)')]
  return items.length >= 2 && bounds.left >= 0 && bounds.right <= innerWidth &&
    [...items, markdown].every(element => {
      const rect = element.getBoundingClientRect()
      return Math.abs(rect.width - expectedWidth) <= 16 &&
        rect.left >= bounds.left - 1 && rect.right <= bounds.right + 1 &&
        Math.abs((rect.left + rect.right) - (bounds.left + bounds.right)) <= 4 &&
        element.scrollWidth <= element.clientWidth + 1
    })
}

export async function verifyProjectHandoff ({ evaluate, waitFor, clickElement, call, capturePolish }) {
  // Open the registered folder first. The next background task must not
  // inherit that foreground workspace when it targets a managed project.
  const projects = [
    { id: 'folder-release', name: '客户端源码', rootPath: '/tmp/ui-projects/release', createdAt: new Date().toISOString() },
    { id: 'managed-site', name: '发布站点' }
  ]
  await call('Emulation.setDeviceMetricsOverride', { width: 1200, height: 810, deviceScaleFactor: 1, mobile: false })
  await call('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-reduced-motion', value: 'no-preference' }] })
  await evaluate('window.__mountChatShell(() => (' + prepareHandoff.toString() + ')(' + JSON.stringify(projects) + '))')
  await waitFor(chat)
  await clickElement(chat)
  await waitFor("document.querySelector('.chat-shell-full .conversation-sidebar-shell') && window.__handoff.ready()")
  await verifyDockSelection({ evaluate, waitFor }, false)
  const sidebar = "document.querySelector('.chat-shell-full .conversation-sidebar-shell')"
  const composer = "document.querySelector('.chat-shell-full .chat-input textarea')"
  const activity = "document.querySelector('.chat-shell-full .chat-header .header-controls .companion-activity-toggle')"
  const historyPanel = "document.querySelector('.companion-activity')"
  const workTabs = `${historyPanel}.querySelectorAll('.work-tabs [role=tab]')`
  const briefAction = `${historyPanel}?.querySelector('.work-summary .brief-action')`
  const briefReady = `${historyPanel}?.querySelector('.work-summary .brief-recent')?.textContent.includes('核对了桌面端安装包') &&
    ${historyPanel}.querySelector('.brief-conclusions')?.textContent.includes('6 个安装包均通过签名校验') &&
    ${historyPanel}.querySelectorAll('.brief-action')[1]?.textContent.includes('确认下载页是否保留旧版入口') &&
    ${briefAction}?.textContent.includes('核对已返回的版本信息')`
  const chatLayout = () => evaluate(`new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(() => {
    resolve([${composer}.closest('.chat-panel'), ${composer}].map(el => el.getBoundingClientRect().toJSON()))
  })))`)
  const openActivity = async () => {
    // Finish the previous draft resize or window resize before recording the
    // baseline. A multiline draft animates back to one line over 260 ms.
    await waitFor(`${composer}.getBoundingClientRect().height === 20 &&
      !${composer}.closest('.composer-stage').getAnimations({ subtree: true }).some(a =>
        a instanceof CSSTransition && ['height', 'width'].includes(a.transitionProperty))`)
    const layout = await chatLayout()
    await clickElement(activity)
    await waitFor(`${activity}.getAttribute('aria-expanded') === 'true' &&
      ${briefReady} && !${historyPanel}.querySelector('.work-row') &&
      ${workTabs}[0].getAttribute('aria-selected') === 'true' &&
      ${historyPanel}.getBoundingClientRect().top >= ${activity}.getBoundingClientRect().bottom`)
    assert.deepEqual(await chatLayout(), layout, 'The activity dropdown leaves the chat and composer in place')
    assert.ok(await evaluate(`(() => {
      const panel = ${historyPanel}
      const rect = panel.getBoundingClientRect()
      const chat = ${composer}.closest('.chat-panel')
      const bounds = chat.getBoundingClientRect()
      return !panel.closest('.chat-shell-full') && rect.right <= innerWidth && rect.bottom <= innerHeight &&
        !${sidebar} && !chat.inert && !document.querySelector('.activity-panel') &&
        chat.contains(document.elementFromPoint(bounds.left + 20, bounds.top + bounds.height / 2))
    })()`), 'Activity is a floating dropdown with no sidebar or backdrop')
    return layout
  }
  const checkClosed = async layout => {
    await waitFor(`!${historyPanel} && ${activity}.getAttribute('aria-expanded') === 'false'`)
    assert.deepEqual(await chatLayout(), layout, 'Dismissing activity keeps the same chat layout')
  }
  const hints = "document.querySelector('.chat-shell-full .companion-hints')"
  await waitFor(`${sidebar}?.textContent.includes('普通对话')`)
  assert.equal(await evaluate(`${sidebar}.textContent.includes('管家私有记录')`), false)
  await clickElement(composer)
  await call('Input.insertText', { text: '普通草稿' })
  await waitFor(`${composer}?.value === '普通草稿'`)
  await clickElement(companion)
  await waitFor(`${activity} && ${composer} && !${sidebar} && ${hints} && document.querySelector('.companion-intro')`)
  assert.equal(await evaluate(composer + '.value'), '')
  assert.equal(await evaluate(`!!${historyPanel} || !!document.querySelector('.companion-tabs, .memory-page')`), false)
  await waitFor(`${activity}.querySelector('.activity-count')?.textContent === '1'`)
  assert.ok(await evaluate(`${activity}.textContent.includes('工作记录') &&
    ${activity}.closest('.header-controls').querySelector('button') === ${activity} &&
    ${activity}.getBoundingClientRect().left > innerWidth / 2`))
  await verifyCompanionMotion({ call, evaluate, waitFor, capturePolish })
  await evaluate("document.documentElement.dataset.theme = 'light'")
  const wideLayout = await openActivity()
  assert.equal(await evaluate('window.__handoff.briefings.length'), 1)
  assert.equal(await evaluate("window.__handoff.briefings[0].find(row => row.status === 'interrupted')?.title"), '核对桌面端与命令行版本')
  assert.equal(await evaluate("window.__handoff.briefings[0].find(row => row.title === '项目进展日报')?.result"), '已检查桌面端的 6 个安装包，均通过签名校验。')
  assert.equal(await evaluate("window.__handoff.briefings[0].find(row => row.turns)?.turns[0].user"), '检查下载页和版本清单')
  assert.deepEqual(await evaluate(`Array.from(${workTabs}, tab => tab.textContent.trim().replace(/\\s+/g, ''))`), ['摘要', '全部记录3'])
  assert.equal(await evaluate(`!!${historyPanel}.querySelector('.handoff')`), false)
  await waitFor(`${activity}.querySelector('.activity-count')?.textContent === '2' &&
    document.querySelector('.companion-intro')?.textContent.includes('有 2 件事等你处理')`)
  await capturePolish('companion-summary')
  await clickElement(workTabs + '[1]')
  await waitFor(`${workTabs}[1].getAttribute('aria-selected') === 'true' && ${historyPanel}.querySelectorAll('.work-row').length === 3`)
  await clickElement(workTabs + '[0]')
  await waitFor(`${workTabs}[0].getAttribute('aria-selected') === 'true' && ${briefReady}`)
  await clickElement(activity)
  await checkClosed(wideLayout)
  await openActivity()
  assert.equal(await evaluate('window.__handoff.briefings.length'), 1, 'Switching tabs and reopening unchanged activity reuse the briefing')
  await evaluate('window.__handoff.failBrief = true')
  await clickElement(historyPanel + ".querySelector('header button[aria-label=刷新进展]')")
  await waitFor(`${historyPanel}.textContent.includes('暂时无法生成 AI 摘要') &&
    ${briefAction}?.textContent.includes('核对桌面端与命令行版本')`)
  assert.equal(await evaluate(`${historyPanel}.textContent.includes('private-model-error')`), false)
  await evaluate('window.__handoff.failBrief = false')
  await clickElement(historyPanel + ".querySelector('.work-summary [role=status] button')")
  await waitFor(briefReady)
  assert.equal(await evaluate('window.__handoff.briefings.length'), 3, 'Refresh and retry each make one new request')
  await clickElement(briefAction)
  await waitFor(`${workTabs}[1].getAttribute('aria-selected') === 'true' &&
    ${historyPanel}.querySelector('.handoff')?.textContent.includes('核对桌面端与命令行版本') &&
    ${historyPanel}.querySelector('.handoff')?.textContent.includes('起草重新委托')`)
  assert.equal(await evaluate('window.__handoff.requests.length'), 0, 'Generating and following a briefing never sends a chat message')
  await capturePolish('companion-activity')
  await clickElement(activity)
  await checkClosed(wideLayout)
  const idea = "document.querySelector('.companion-starters button:nth-child(2)')"
  await waitFor(`${idea}?.textContent.includes('AI · 核对本周发布清单')`)
  await clickElement(idea)
  await waitFor(`${composer}.value === '列出发布前还要确认的事项。'`)
  assert.equal(await evaluate("!!document.querySelector('.chat-input .project-tag-bar')"), false)
  assert.ok(await evaluate("document.querySelector('.chat-input .auth-mode-btn').textContent.includes('严格模式')"))
  await clickElement("document.querySelector('.companion-starters button:nth-child(2)')")
  await waitFor(`${composer}.value.includes('先不要重试')`)
  const first = await evaluate(composer + '.value')
  await clickElement(hints)
  await waitFor("document.querySelector('.companion-suggestion')?.textContent.includes('完善这条要求')")
  await waitFor("document.querySelector('.companion-suggestions').getBoundingClientRect().bottom <= document.querySelector('.chat-shell-full .input-container').getBoundingClientRect().top")
  await capturePolish('companion-hints')
  await clickElement("document.querySelector('.companion-suggestion')")
  await waitFor(`${composer}.value.includes('先不要执行') && !document.querySelector('.companion-suggestions')`)
  assert.ok(await evaluate(`${composer}.value.startsWith(${JSON.stringify(first)})`))
  assert.equal(await evaluate('window.__handoff.requests.length'), 0)
  await clickElement(composer)
  await evaluate(composer + '.select()')
  await call('Input.insertText', { text: '帮我核对这次发布还有哪些事没做完。' })
  await waitFor(`${composer}?.value === '帮我核对这次发布还有哪些事没做完。'`)
  await clickElement(companion)
  await waitFor(`${composer}?.value === '帮我核对这次发布还有哪些事没做完。' && ${activity}`)
  const draftLayout = await openActivity()
  await clickElement(composer)
  await checkClosed(draftLayout)
  assert.equal(await evaluate(composer + '.value'), '帮我核对这次发布还有哪些事没做完。')
  await call('Emulation.setDeviceMetricsOverride', { width: 800, height: 640, deviceScaleFactor: 1, mobile: false })
  const narrowLayout = await openActivity()
  await capturePolish('companion-narrow')
  for (const type of ['keyDown', 'keyUp']) {
    await call('Input.dispatchKeyEvent', { type, key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 })
  }
  await checkClosed(narrowLayout)
  assert.equal(await evaluate(composer + '.value'), '帮我核对这次发布还有哪些事没做完。')
  await call('Emulation.setDeviceMetricsOverride', { width: 1200, height: 810, deviceScaleFactor: 1, mobile: false })
  await clickElement(chat)
  await waitFor(`${sidebar} && !${activity} && ${composer}?.value === '普通草稿'`)
  assert.equal(await evaluate(`${sidebar}.textContent.includes('管家私有记录')`), false)
  await verifyDockSelection({ evaluate, waitFor }, false)
  console.log('Companion Dock separation, activity dropdown, draft suggestions, canvas motion and reduced motion passed')
  const userRow = "document.querySelector('.chat-shell-full .message-row.user')"
  const sourceLink = `${userRow}?.querySelector('.handoff-source button')`
  const toggle = `${userRow}?.querySelector('.handoff-toggle')`
  const body = `${userRow}?.querySelector('.message-content-body')`
  for (const [index, project] of projects.entries()) {
    const id = 'chat-' + project.id
    const taskId = 'task-' + id
    const title = project.name + '发版核对'
    const message = index === 0 ? '请核对客户端源码的版本号' :
      '请核对发布站点的版本号，并与客户端源码中的版本记录逐项比较。请在这个对话中列出所有需要同步的下载链接、发布说明和更新时间，标明每一项对应的文件位置，核对完成后把结果发回原对话。'
    const group = `document.querySelector('.conv-group-name[title="${project.name}"]')?.closest('.conv-group')`
    const grouped = `${group}?.querySelector('.conv-title')?.textContent.trim() === ${JSON.stringify(title)}`
    const create = 'window.__handoff.create(...' + JSON.stringify([index, id, title]) + ')'
    const sourceId = index === 0 ? 'wb-companion-owner' : 'chat-folder-release'
    const send = 'window.__handoff.send(...' + JSON.stringify([id, message, sourceId]) + ')'
    if (index === 0) {
      // Deliver immediately, before the sidebar's asynchronous reload completes.
      await evaluate(create + '; ' + send)
    } else {
      // The edit event alone should make an empty project chat discoverable.
      await evaluate(create)
      await waitFor(grouped)
      await evaluate(send)
    }
    await waitFor('window.__handoff.receipts.length > ' + index)
    const { requests, receipts, saves } = await evaluate('window.__handoff')
    assert.deepEqual(receipts[index], { taskId, outcome: 'completed' })
    assert.equal(requests.length, index + 1)
    assert.deepEqual(requests[index], {
      taskId, conversationId: id, targetProjectId: project.id, authMode: 'strict', text: message,
      ...(project.rootPath ? { folderWorkspaceRoot: project.rootPath } : {})
    })
    const history = saves.filter(row => row.id === id)
    assert.equal(history[0].version.count, 0)
    assert.equal(history[0].count, 1)
    assert.equal(history.at(-1).count, 2)
    for (const row of history) {
      assert.equal(row.title, title)
      assert.equal(row.manualTitle, true)
      assert.equal(row.projectId, project.id)
      assert.equal(row.targetProjectId, project.id)
      assert.equal(row.folderWorkspace?.rootPath, project.rootPath)
    }
    await waitFor(grouped)
    assert.equal(await evaluate(`Boolean(${group}.querySelector('.conv-item.active'))`), false)
    await evaluate('window.__handoff.open(' + JSON.stringify(id) + ')')
    await waitFor(`${group}?.querySelector('.conv-item.active .conv-title')?.textContent.trim() === ${JSON.stringify(title)}`)
    await waitFor(`document.querySelector('.chat-shell-full .message-row.assistant')?.textContent.includes('已完成核对 ${id}')`)
    assert.equal(await evaluate(`${sourceLink}?.textContent.trim()`), index === 0 ? '我的管家' : '客户端源码发版核对')
    assert.equal(await evaluate(`${body}.textContent.trim()`), message)
    assert.equal(await evaluate(`${userRow}.innerHTML.includes('管家私有记录')`), false)
    if (index === 0) assert.equal(await evaluate(`Boolean(${toggle})`), false)
  }
  console.log('Project handoff: background dispatch, project and folder scope, history, grouping and desktop open passed')
  await waitFor(`${toggle}?.getAttribute('aria-expanded') === 'false' && ${body}.scrollHeight > ${body}.clientHeight`)
  await capturePolish('conversation-source')
  await clickElement(toggle)
  await waitFor(`${toggle}?.getAttribute('aria-expanded') === 'true' && ${body}.scrollHeight === ${body}.clientHeight`)
  await clickElement(toggle)
  await waitFor(`${toggle}?.getAttribute('aria-expanded') === 'false'`)
  const renamed = '新版客户端核对'.repeat(15)
  await evaluate(`window.__handoff.rename('chat-folder-release', ${JSON.stringify(renamed)})`)
  await waitFor(`${sourceLink}?.textContent.trim() === ${JSON.stringify(renamed)}`)
  assert.ok(await evaluate(`(() => {
    const link = ${sourceLink}
    const label = link.querySelector('bdi')
    const row = link.closest('.handoff-source')
    return label.scrollWidth > label.clientWidth && row.scrollWidth <= row.clientWidth && link.title.includes(label.textContent)
  })()`), 'Only the title truncates and the full title remains available on hover')
  await clickElement(sourceLink)
  await waitFor("document.querySelector('.chat-shell-full .message-row.assistant')?.textContent.includes('已完成核对 chat-folder-release')")
  await clickElement(sourceLink)
  await waitFor(`${activity} && !${sidebar} && ${composer}?.value === '帮我核对这次发布还有哪些事没做完。'`)
  await verifyDockSelection({ evaluate, waitFor }, true)
  await clickElement("document.querySelector('.chat-shell-full .chat-input .send-btn')")
  await waitFor("document.querySelector('.chat-shell-full .message-row.assistant')?.textContent.includes('桌面端的发布清单已经核对完了')")
  const verifyMessagesFit = async (width, height, expectedWidth) => {
    await call('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: 1, mobile: false })
    await waitFor(`(${companionMessagesFit.toString()})(${width}, ${expectedWidth})`)
  }
  await verifyMessagesFit(1200, 810, 760)
  await capturePolish('companion-thread')
  await clickElement(activity)
  await waitFor(`${briefReady} && document.querySelector('.message-row.assistant')?.textContent.includes('桌面端的发布清单已经核对完了')`)
  await evaluate("document.documentElement.dataset.theme = 'dark'")
  await capturePolish('companion-thread-dark')
  await evaluate("document.documentElement.dataset.theme = 'light'")
  await clickElement(activity)
  await waitFor(`!${historyPanel}`)
  // The reading column grows with the chat area up to its cap on ultra-wide displays.
  await verifyMessagesFit(1600, 900, 940)
  await capturePolish('companion-thread-wide')
  await verifyMessagesFit(2200, 1000, 960)
  await verifyMessagesFit(800, 640, 665)
  await capturePolish('companion-thread-narrow')
  await verifyMessagesFit(1200, 810, 760)
  assert.equal(await evaluate(`Boolean(${sourceLink})`), false, 'Ordinary messages have no handoff link')
  assert.equal(await evaluate("window.__handoff.requests.at(-1).conversationId"), 'wb-companion-owner')
  assert.equal(await evaluate("window.__handoff.requests.at(-1).text"), '帮我核对这次发布还有哪些事没做完。')
  const actions = "document.querySelectorAll('.chat-shell-full .message-user-actions button')"
  assert.equal(await evaluate(actions + '.length'), 1, 'No fork from a message in private history')
  await clickElement(actions + '[0]')
  await waitFor("document.querySelector('.chat-shell-full .message-edit-box')")
  assert.equal(await evaluate("!!document.querySelector('.chat-shell-full .message-edit-btn.primary')"), false, 'Only edit in place')
  await clickElement("document.querySelector('.chat-shell-full .message-edit-btn.ghost')")
  await clickElement(chat)
  await waitFor(`${sidebar} && document.querySelector('.chat-shell-full .message-row.assistant')?.textContent.includes('已完成核对 chat-folder-release')`)
  await clickElement(companion)
  await waitFor(`${activity} && !${historyPanel} && document.querySelector('.chat-shell-full .message-row.assistant')?.textContent.includes('桌面端的发布清单已经核对完了')`)
  await clickElement(activity)
  await waitFor(briefReady)
  await clickElement(workTabs + '[1]')
  await waitFor(`${historyPanel}?.querySelector('.work-row[aria-expanded=false]')`)
  await clickElement(historyPanel + ".querySelector('.work-row[aria-expanded=false]')")
  await waitFor(`${historyPanel}?.querySelector('.handoff-actions')`)
  await clickElement(historyPanel + ".querySelector('.handoff-actions button:last-child')")
  await waitFor(`!${historyPanel} && ${composer}.value.includes('retryOf=review')`)
  assert.equal(await evaluate('window.__handoff.requests.length'), 3, 'Reopening and retrying a handoff only creates a draft')
  await clickElement(chat)
  await waitFor(`${sidebar} && ${composer}.value === ''`)
  console.log('Companion and ordinary drafts, private navigation and notifications stayed separate')
  await evaluate("window.__handoff.open('chat-managed-site')")
  await waitFor(`${sourceLink}?.textContent.trim() === ${JSON.stringify(renamed)}`)
  await evaluate("window.__handoff.remove('chat-folder-release')")
  await waitFor(`${userRow}?.textContent.includes('来源对话不可用') && !${sourceLink}`)
  assert.equal(await evaluate(`${userRow}.textContent.includes('chat-folder-release')`), false)
  console.log('Handoff links, long message disclosure, renaming and unavailable sources passed')
}
