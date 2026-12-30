import assert from 'node:assert/strict'

// Exercise the real desktop dialog in the Electron test renderer. The Rust
// harness and local Worker are covered independently by connect_ffi_test.
function install (restart) {
  const account = { name: '工作室', id: '00000000-0000-0000-0000-000000518703', dataRegion: 'apac' }
  const device = { kind: 'desktop', id: 'host', accountId: account.id, safetyCode: '1B70 9285 7B96', name: '工作室 Mac', relayRegion: 'apac' }
  const phone = { kind: 'mobile', id: 'phone', accountId: account.id, safetyCode: 'F45B 84AC 9B34', name: '随身手机', relayRegion: 'weur', online: true }
  const binding = { spaceId: 'space', device, account }
  const listeners = new Set()
  window.electronAPI.onConnectChanged = listener => {
    listeners.add(listener)
    return () => listeners.delete(listener)
  }
  window.__renameElsewhere = (name, notify = true) => {
    account.name = name
    if (notify) listeners.forEach(listener => listener({ spaceId: binding.spaceId, directory: true }))
  }
  const members = [], groups = [], calls = [], groupInvites = []
  const fake = { name: 'Example', baseUrl: 'https://example.test/v1', apiProtocol: 'openai-chat', activeModel: 'demo' }
  let revision = 0
  let joined = false
  // Legacy pending device links can be cancelled but never started by this UI.
  let pending = restart
    ? { pending: true, spaceId: binding.spaceId, browserLogin: true, safetyCode: device.safetyCode, expiresAt: Math.floor(Date.now() / 1000) + (restart === 'expired' ? -1 : 120) }
    : { pending: true, spaceId: 'previous', safetyCode: device.safetyCode, expiresAt: Math.floor(Date.now() / 1000) + 60 }
  const origin = 'https://connect.worldbase.world'
  window.__approved = false
  window.__prefs = { revision: 0, theme: 'system', chatFontSize: 16, updatedAt: null }
  window.__theme = 'light'
  window.__font = { fontFamily: 'Local Font', fontSize: 16 }
  window.electronAPI.getChatFontPreferences = async () => structuredClone(window.__font)
  window.electronAPI.saveChatFontPreferences = async font => { window.__font = font; return { success: true } }
  window.electronAPI.getThemePreference = async () => window.__theme
  window.electronAPI.saveThemePreference = async theme => { window.__theme = theme; return { success: true } }
  window.__opened = []
  window.electronAPI.openExternalUrl = async url => { window.__opened.push(url); return { ok: true } }
  window.__connectCalls = calls
  window.electronAPI.connect = async req => {
    calls.push(structuredClone(req))
    switch (req.op) {
      case 'accounts': return { accounts: joined ? [structuredClone(binding)] : [], origin, pending }
      case 'login':
        device.name = req.name
        pending = { pending: true, spaceId: binding.spaceId, safetyCode: device.safetyCode, expiresAt: Math.floor(Date.now() / 1000) + 120 }
        pending.loginUrl = origin + '/oauth/authorize?state=' + 'A'.repeat(43)
        return pending
      case 'cancel': pending = undefined; return { ok: true }
      case 'finish':
        if (!window.__approved) return pending
        pending = undefined
        joined = true
        return structuredClone(binding)
      case 'renameAccount':
        if (req.previousName !== account.name) throw new Error('conflict')
        account.name = req.name
        return structuredClone(account)
      case 'logout': joined = false; return { ok: true, revoked: true }
      case 'directory': return structuredClone({
        ...binding, devices: [device, phone], connected: true, requests: window.__groupRequests ?? [], members, groupInvites,
        groupQuota: { used: groups.length, limit: 3 },
        officialGroups: groups.map(g => ({
          groupId: g.id, role: 'owner', name: g.name, ownerAccountId: account.id, ownerPeerId: phone.id,
          members: [{ accountId: account.id, accountName: account.name, role: 'owner',
            devices: [device, phone].map(d => ({ ...d, peerId: d.id })) }]
        }))
      })
      case 'projects': return [{ project: 'example', title: '演示项目' }]
      case 'grant': return {}
      case 'trustPhone':
        phone.trust = { host: device.id, phone: phone.id, version: 'trust', project: req.project, control: false, shareChats: req.shareChats }
        return phone.trust
      case 'unshare': delete phone.trust; return { ok: true }
      case 'link': {
        const entry = { ...req, id: 'code-' + req.groupId, used: 0, expiresAt: Math.floor(Date.now() / 1000) + (req.seconds || 120) }
        if (req.purpose === 'group') groupInvites.push(entry)
        return { ...entry, code: '0123-ABCD-EF01-2345-ABCD' }
      }
      case 'revokeGroupLink':
        groupInvites.splice(groupInvites.findIndex(item => item.id === req.linkId), 1)
        return { ok: true }
      case 'claim': return { pending: true, purpose: 'group', groupId: 'new-group' }
      case 'vault': {
        if (req.action === 'generate') return { code: 'WBPQ1-' + 'A'.repeat(86) }
        if (req.action === 'sources') return { sources: [{ ...fake, id: 'from-local' }] }
        if (req.action === 'put' || req.action === 'remove' || req.action === 'clear') revision++
        if (req.action === 'import') return { saved: true }
        return { revision, enabled: revision > 0 && revision < 3, updatedAt: 1800000000,
          entries: revision === 1 && req.action !== 'status' ? [{ ...fake, id: 'on-cloud' }] : [] }
      }
      case 'preferences': {
        const prefs = structuredClone(window.__prefs)
        if (window.__delayPreferenceRead) await new Promise(resolve => { window.__resumePreferences = resolve })
        return prefs
      }
      case 'savePreferences':
        if (window.__prefs.revision !== req.preferences.revision) throw new Error('conflict')
        window.__prefs = { ...req.preferences, revision: window.__prefs.revision + 1, updatedAt: Math.floor(Date.now() / 1000) }
        return structuredClone(window.__prefs)
      case 'groups':
        if (req.action === 'sidebar') return groups.map(g => ({
          id: g.id, name: g.name, unreadCount: g.id === 'group-0' ? 3 : 0, mentioned: false
        }))
        if (req.action === 'create') {
          const id = 'group-' + groups.length
          members.push({ ...device, peerId: device.id, groupId: id, accountName: account.name, owner: device.id })
          const group = { id, name: req.args[0].name, ownerPeerId: phone.id, messages: [], members: [{ peerId: device.id }] }
          groups.push(group)
          return structuredClone(group)
        }
        if (req.action === 'state') {
          const state = structuredClone({ groups, inbox: [] })
          if (window.__groupRequests && state.groups.length > 1) {
            state.groups[1].messages = Array.from({ length: 91 }, (_, index) => ({
              id: 'incoming-' + index, senderPeerId: 'phone', senderName: '随身手机',
              content: '消息 ' + index, createdAt: new Date().toISOString()
            }))
          }
          return state
        }
        if (req.action === 'sendMessage') {
          groups.find(g => g.id === req.args[0]).messages.push({
            id: req.args[3].messageId, content: req.args[1], senderPeerId: device.id, senderName: device.name, createdAt: new Date().toISOString()
          })
          return { deliveryErrors: [] }
        }
        return true
      default: throw Error('Unexpected operation ' + req.op)
    }
  }
  if (!restart) window.__businessTest.polish('online')
}

async function verifyGroupEntries ({ evaluate, waitFor, clickElement, capturePolish }) {
  await evaluate(`window.__groupRequests = [{ id:'request-1', purpose:'group', groupName:'技术同步', groupId:'group-1',
    accountId:'guest', name:'手机', safetyCode:'FF00 1212 3333', expiresAt:Math.floor(Date.now()/1000)+100 }]
    window.__businessTest.polish('group-entries')`)
  const target = selector => 'document.querySelector(' + JSON.stringify(selector) + ')'
  const click = async selector => {
    await waitFor('!!' + target(selector))
    await clickElement(target(selector))
  }
  const close = async () => {
    await click('.online-groups-close')
    await waitFor("!document.querySelector('.online-groups-dialog')")
  }
  const jump = async detail => {
    await evaluate("window.dispatchEvent(new CustomEvent('test-group-entry', { detail:" + JSON.stringify(detail) + " }))")
  }
  await waitFor("document.querySelectorAll('[data-room-type=official]').length === 2")
  await waitFor("document.querySelector('.room-count')?.textContent === '3'")
  const reads = () => evaluate("window.__connectCalls.filter(c=>c.op==='directory').length")
  const before = await reads()
  await click('[data-menu=create]')
  await waitFor("document.querySelectorAll('.room-menu [role=menuitem]').length === 3")
  await capturePolish('group-entries-create')
  await click('[data-action=create-online]')
  await waitFor("!!document.querySelector('.wb-connect input[placeholder=群名称]')")
  assert.equal(await reads(), before)
  await close()
  await click('[data-menu=join]')
  await click('[data-action=join-online]')
  await waitFor(`!!document.querySelector('.wb-connect input[placeholder^="粘贴群邀"]')`)
  await close()
  await click('[data-room-type=official] .room-invite')
  await waitFor("document.querySelector('.wb-connect')?.innerText.includes('生成邀请')")
  assert.equal(await evaluate("document.querySelector('.wb-connect select').value"), 'group-0')
  await close()
  await click('[data-room-type=official] + [data-room-type=official] .room-name')
  await waitFor("document.querySelector('.wb-connect select')?.value === 'group-1'")
  await close()
  await jump({ action: 'open-online', groupId: 'group-1', itemId: 'incoming-3' })
  await waitFor("document.activeElement?.dataset.incoming === 'incoming-3'")
  await close()
  await jump({ action: 'inbox-online', groupId: 'group-1', itemId: 'request-1' })
  await waitFor("document.activeElement?.dataset.request === 'request-1'")
  assert.equal(await evaluate("window.__connectCalls.some(c => c.op === 'decide')"), false)
  await close()
  await jump({ action: 'invite-online', groupId: 'removed' })
  await waitFor("document.querySelector('.wb-connect')?.innerText.includes('无法访问这个群聊')")
  assert.equal(await evaluate("document.querySelector('.wb-connect').innerText.includes('生成邀请')"), false)
  await close()
  await click('[data-menu=join]')
  await click('[data-action=join-lan]')
  await waitFor("!!document.querySelector('.online-status-card')")
  assert.equal(await evaluate("!!document.querySelector('.wb-connect')"), false)
  await close()
  await click('[data-menu=create]')
  await click('[data-action=create-lan]')
  await waitFor("!!document.querySelector('.online-create-backdrop')")
  await evaluate("document.querySelector('.online-create-backdrop').click()")
  await waitFor("!document.querySelector('.online-create-backdrop')")
  await close()
  await click('[data-menu=create]')
  await click('[data-action=create-ai]')
  await waitFor("document.querySelector('.group-entries-fixture').dataset.last === 'create-ai'")
  await click('[data-room-type=lan] .room-name')
  await waitFor("document.querySelector('.group-entries-fixture').dataset.last === 'online:local'")
  await evaluate("document.querySelector('[data-room-type=official] .room-more button').click()")
  await waitFor("document.querySelector('.group-entries-fixture').dataset.pin === 'online:group-0'")
  await evaluate("document.querySelector('[data-room-type=ai] .room-delete').click()")
  await waitFor("document.querySelector('.group-entries-fixture').dataset.last === 'chat-agent'")
  await evaluate("window.__applyWorkspaceTheme('dark'); import('/src/renderer/i18n.ts').then(({i18n}) => {i18n.global.locale.value = 'en-US'})")
  await click('[data-menu=join]')
  await waitFor("document.querySelector('.room-menu')?.innerText.includes('Use an invitation')")
  assert.equal(await evaluate("(()=>{const el=document.querySelector('.sidebar-groups'); return el.scrollWidth <= el.clientWidth+1})()"), true)
  await capturePolish('group-entries-join-dark')
  await evaluate("window.__applyWorkspaceTheme('light'); import('/src/renderer/i18n.ts').then(({i18n}) => {i18n.global.locale.value = 'zh-CN'})")
  assert.equal(await reads(), before)
  await evaluate("delete window.__groupRequests; window.__businessTest.polish('online')")
  console.log('Sidebar groups passed create/join routes, owner invites, scoped notifications, pin, history deletion and shared reads')
}

export async function verifyConnect ({ call, evaluate, clickElement, waitFor, capturePolish }) {
  await evaluate('(' + install.toString() + ')()')
  const btn = (text, parent = '.online-groups-dialog') =>
    `[...document.querySelectorAll('${parent} button')].find(b => b.textContent.trim() === '${text}' && !b.disabled)`
  const press = async (label, parent) => {
    const selector = btn(label, parent)
    await waitFor(`Boolean(${selector})`)
    await clickElement(selector)
  }
  const input = async (selector, value, index = 0) => {
    const field = `document.querySelectorAll('.wb-connect ${selector}')[${index}]`
    await waitFor(`Boolean(${field})`)
    await evaluate(`(() => { const f=${field}; f.value=${JSON.stringify(value)}; f.dispatchEvent(new Event('input',{bubbles:true})); })()`)
  }
  const checkFit = async () => {
    assert.equal(await evaluate("(()=>{const panel=document.querySelector('.wb-connect');return panel.clientHeight>170 && panel.scrollWidth<=panel.clientWidth+2})()"), true)
  }
  const sharing = "document.querySelector('.wb-connect details.sharing')"
  const toggleSharing = async open => {
    await clickElement(`${sharing}.querySelector('summary')`)
    await waitFor(`${sharing}.open === ${open}`)
  }
  const checkCollapsed = async () => {
    assert.equal(await evaluate(`${sharing}.open`), false)
    assert.equal(await evaluate("document.querySelector('.wb-connect .details-toggle').getAttribute('aria-expanded')"), 'false')
    assert.equal(await evaluate("document.querySelector('.wb-connect').innerText.match(/安全码|账号 ID|退出此账号|解绑|生成邀请码|1B70 9285|F45B 84AC|000000518703/)"), null)
    assert.equal(await evaluate("document.querySelector('.device-row .device-icon').getAttribute('aria-label')"), '手机')
    assert.equal(await evaluate("document.querySelector('.access-scope select').value"), '')
  }
  const toggleDetails = async open => {
    await press('账号详情', '.wb-connect .identity')
    await waitFor(`document.querySelector('.wb-connect .details-toggle').getAttribute('aria-expanded') === '${open}'`)
    if (open) {
      const text = await evaluate("document.querySelector('.account-details').innerText")
      for (const value of ['000000518703', '1B70 9285 7B96', 'F45B 84AC 9B34', '退出此账号', '解绑']) assert.ok(text.includes(value))
    }
  }
  await press('官方在线群')
  await waitFor("document.querySelector('.wb-connect .login')?.innerText.includes('上次连接尚未完成')")
  await evaluate("window.dispatchEvent(new Event('focus'))")
  assert.equal(await evaluate("window.__connectCalls.some(c=>c.op==='finish')"), false)
  await press('取消', '.wb-connect')
  await press('通过浏览器继续', '.wb-connect')
  await waitFor("document.querySelector('.wb-connect .verification')")
  await evaluate("window.__approved = true; window.dispatchEvent(new Event('focus'))")
  await waitFor("document.querySelector('.wb-connect .content')?.innerText.includes('已创建 0 / 3')")
  await press('设备与授权', '.wb-connect')
  await waitFor("document.querySelector('.wb-connect .content')?.innerText.includes('随身手机')")
  await checkFit()
  await checkCollapsed()
  await capturePolish('connect-devices')
  await toggleSharing(true)
  await input('input[placeholder="被邀请人的账号 ID"]', '00000000-0000-0000-0000-000000518709')
  await press('生成邀请码')
  await waitFor("document.querySelector('.wb-connect .content')?.innerText.includes('0123-ABCD-EF01-2345-ABCD')")
  assert.equal(await evaluate("window.__connectCalls.find(c => c.op==='link').purpose"), 'host')
  assert.equal(await evaluate("window.__connectCalls.find(c => c.op==='link').audience"), '00000000-0000-0000-0000-000000518709')
  await toggleSharing(false)
  await waitFor("!document.querySelector('.wb-connect .issued-link')")
  await toggleSharing(true)
  await press('关闭', '.wb-connect .content')
  await toggleSharing(false)
  await evaluate("(() => {const select = document.querySelector('.access-scope select'); select.value='example'; select.dispatchEvent(new Event('change', {bubbles:true}))})()")
  assert.equal(await evaluate("document.querySelector('.access-scope input[type=checkbox]').checked"), true)
  await press('信任手机')
  await waitFor("window.__connectCalls.some(c=>c.op==='trustPhone' && c.peerId==='phone' && c.safetyCode==='F45B 84AC 9B34' && c.project==='example' && c.shareChats===true)")
  await waitFor("document.querySelector('.wb-connect .device-row')?.innerText.includes('已信任 · 查看对话和任务 · 演示项目')")
  await checkFit()
  await press('取消信任')
  await waitFor("window.__connectCalls.some(c=>c.op==='unshare' && c.peerId==='phone')")
  await evaluate("document.querySelector('.access-scope input[type=checkbox]').click()")
  await press('临时授权')
  await waitFor("window.__connectCalls.some(c=>c.op==='grant' && c.peerId==='phone' && c.safetyCode==='F45B 84AC 9B34' && c.project==='example' && c.shareChats===false)")
  await press('官方在线群', '.wb-connect')
  for (const name of ['产品设计', '技术同步']) {
    await press('创建在线群')
    await input('input[placeholder="群名称"]', name)
    await press('创建并邀请')
    await waitFor(`document.querySelector('.wb-connect select')?.selectedOptions[0]?.textContent.includes('${name}')`)
    await press('生成邀请')
    await waitFor("document.querySelector('.wb-connect img[alt=群邀请二维码]')?.naturalWidth > 0")
    assert.equal(await evaluate("document.querySelector('.wb-connect code.link').textContent"), 'https://worldbase.world/account#group=0123-ABCD-EF01-2345-ABCD')
    await waitFor("window.__connectCalls.some(c=>c.op==='link' && c.purpose==='group' && c.maxUses===10 && c.seconds===86400 && c.approvalRequired===false)")
    if (name === '产品设计') {
      await capturePolish('connect-group-invite')
      await press('加入群聊', '.wb-connect')
      await evaluate(`(() => {
        const img = document.querySelector('.wb-connect img[alt=群邀请二维码]')
        const canvas = document.createElement('canvas')
        canvas.width = img.naturalWidth
        canvas.height = img.naturalHeight
        canvas.getContext('2d').drawImage(img, 0, 0)
        const field = document.querySelector('.wb-connect input[placeholder^="粘贴群邀"]')
        canvas.toBlob(blob => {
          const transfer = new DataTransfer()
          transfer.items.add(new File([blob], 'invitation.png', { type: 'image/png' }))
          field.dispatchEvent(new ClipboardEvent('paste', { clipboardData: transfer, bubbles: true, cancelable: true }))
        })
      })()`)
      await waitFor(`document.querySelector('.wb-connect input[placeholder^="粘贴群邀"]')?.value === '0123-ABCD-EF01-2345-ABCD'`)
      assert.equal(await evaluate("window.__connectCalls.some(c=>c.op==='claim')"), false)
      await press('加入群聊', '.wb-connect')
    }
    await press('撤销邀请')
    await press('确认撤销')
    await waitFor("!document.querySelector('.wb-connect img[alt=群邀请二维码]')")
    await press('关闭', '.wb-connect .content')
    await input('textarea', '来自桌面 · ' + name)
    await press('发送')
    await waitFor(`document.querySelector('.wb-connect .bubble')?.textContent==='来自桌面 · ${name}'`)
  }
  await checkFit()
  await capturePolish('connect-groups')
  await press('加入群聊', '.wb-connect')
  await input('input[placeholder^="粘贴群邀"]', 'https://worldbase.world/account#group=1234-5678-ABCD-ABCD-0123')
  await press('加入群聊', '.wb-connect form')
  await waitFor("window.__connectCalls.some(c=>c.op==='claim' && c.purpose==='group' && c.code==='1234-5678-ABCD-ABCD-0123')")
  await waitFor("document.querySelector('.wb-connect').innerText.includes('已提交申请')")
  await call('Emulation.setDeviceMetricsOverride', { width: 700, height: 560, deviceScaleFactor: 1, mobile: false })
  await checkFit()
  await capturePolish('connect-narrow')
  await call('Emulation.clearDeviceMetricsOverride')
  assert.equal(await evaluate("document.querySelector('.wb-connect').innerText.match(/订阅|Token|APAC|WEUR|中继|添加设备|配对|扫码/)"), null)
  await verifyGroupEntries({ evaluate, waitFor, clickElement, capturePolish })
  await press('官方在线群')
  await press('密钥同步')
  await press('创建恢复码')
  await press('显示恢复码二维码')
  await waitFor("document.querySelector('.key-sync img')?.naturalWidth > 0")
  await checkFit()
  await press('我已安全保存恢复码')
  await press('备份到云端')
  await waitFor("document.body.innerText.includes('已加密备份')")
  assert.equal(await evaluate("window.__connectCalls.find(c=>c.action==='put').sourceId"), 'from-local')
  await press('导入本机')
  await waitFor("document.body.innerText.includes('已存入本机模型设置')")
  await capturePolish('connect-vault')
  await press('立即锁定')
  await waitFor("!document.querySelector('.key-sync .secret') && !document.body.innerText.includes('example.test')")
  await input('.key-sync input[type=password]', 'WBPQ1-' + 'A'.repeat(86))
  await press('解锁')
  await press('移除云端条目')
  await waitFor("document.body.innerText.includes('已从云端移除')")
  await press('立即锁定')
  await press('清空云端备份')
  await input('.key-sync input[maxlength="8"]', '00518703')
  await press('清空云端备份')
  await waitFor("document.body.innerText.includes('云端备份已清空')")
  await checkFit()
  console.log('Connect dialog passed legacy cancel, browser connection, host invitation, grant, group chats, narrow layout, hidden plan and vault lifecycle')

  await toggleDetails(true)
  await press('退出此账号')
  await waitFor("document.querySelector('.wb-connect .login')")
  await evaluate('window.__approved = false; window.__opened.length = window.__connectCalls.length = 0')
  await evaluate('window.__chatShellReady = window.__mountChatShell()')
  const dock = "document.querySelector('.app-root .dock-account')"
  const chat = "document.querySelector('.app-root .dock-top > .dock-item')"
  const login = "document.querySelector('[data-page=connect] .wb-connect.standalone .login')"
  const general = "document.querySelector('[data-page=general]')"
  const action = key => `document.querySelector('.dock-account-menu [data-account-action=${key}]')`
  const menu = async () => {
    await clickElement(dock, false)
    await waitFor(`${action('user')}?.getBoundingClientRect().left > 0`)
  }
  const select = async key => {
    await clickElement(action(key), false)
    await waitFor(`!${action('user')}`)
  }
  await waitFor(`${dock}?.getAttribute('aria-label') === '用户菜单'`)
  assert.equal(await evaluate(`${dock}.innerText.trim() || ${dock}.title || ${dock}.dataset.tip || ''`), '')
  await clickElement(chat)
  await waitFor("document.querySelector('.chat-shell-full .conversation-sidebar-shell .conv-sidebar')")
  await menu()
  assert.equal(await evaluate("document.querySelector('.dock-account-menu').innerText.match(/登录|订阅|中继/)"), null)
  assert.equal(await evaluate("document.querySelectorAll('.dock-account-menu [data-account-action=user]').length"), 1)
  await capturePolish('connect-home-menu')
  await select('user')
  await waitFor(`${login}?.innerText.includes('通过浏览器继续')`)
  await checkFit()
  assert.equal(await evaluate(`${login}.innerText.match(/登录|中继|亚太|APAC|配对|注册|扫码/)`), null)
  assert.equal(await evaluate(`!!${login}.querySelector('select, input, img')`), false)
  assert.equal(await evaluate(`${login}.querySelectorAll('button').length`), 1)
  await capturePolish('connect-login')
  await evaluate("window.__applyWorkspaceTheme('dark'); import('/src/renderer/i18n.ts').then(({i18n}) => {i18n.global.locale.value = 'en-US'})")
  await call('Emulation.setDeviceMetricsOverride', { width: 460, height: 560, deviceScaleFactor: 1, mobile: false })
  await waitFor(`${login}?.innerText.includes('Continue in browser')`)
  await checkFit()
  assert.equal(await evaluate(`${login}.querySelectorAll('button').length`), 1)
  await capturePolish('connect-login-narrow-dark')
  await call('Emulation.clearDeviceMetricsOverride')
  await evaluate("window.__applyWorkspaceTheme('light'); import('/src/renderer/i18n.ts').then(({i18n}) => {i18n.global.locale.value = 'zh-CN'})")
  assert.deepEqual(await evaluate('window.__opened'), [])
  await press('通过浏览器继续', '.wb-connect')
  await waitFor("document.querySelector('.wb-connect .verification')?.textContent.includes('1B70 9285 7B96')")
  assert.deepEqual(await evaluate('window.__opened'), ['https://connect.worldbase.world/oauth/authorize?state=' + 'A'.repeat(43)])
  assert.equal(await evaluate("window.__connectCalls.find(c=>c.op==='login').name"), '我的电脑')
  assert.equal(await evaluate("window.__connectCalls.some(c=>c.op==='register'||c.op==='pair'||c.purpose==='device')"), false)
  await capturePolish('connect-waiting')
  await clickElement(chat)
  await waitFor(`!${login} && ${dock}.classList.contains('is-pending')`)
  await evaluate("window.__approved = true; window.dispatchEvent(new Event('focus'))")
  await waitFor(`${dock}.classList.contains('has-account') && ${dock}.textContent.includes('工')`)
  assert.equal(await evaluate("window.__connectCalls.filter(c => c.op==='login').length"), 1)
  assert.ok(await evaluate("window.__connectCalls.some(c => c.op==='finish' && c.spaceId==='space')"))
  await menu()
  await waitFor(`document.querySelector('.account-summary').innerText.includes('我的电脑')`)
  await capturePolish('connect-home-signed-in')
  await select('user')
  await waitFor("document.querySelector('.wb-connect .identity')?.innerText.includes('我的电脑') && document.querySelector('.wb-connect .content')?.innerText.includes('随身手机')")
  await checkCollapsed()
  await capturePolish('connect-signed-in')
  const identity = '.wb-connect .identity'
  const editName = async () => {
    await clickElement("document.querySelector('.wb-connect .identity [aria-label=修改用户名]')")
    await waitFor("document.activeElement?.autocomplete === 'nickname'")
  }
  await editName()
  assert.equal(await evaluate('document.activeElement.value'), '工作室')
  await input('input[autocomplete=nickname]', '   ')
  await waitFor("document.querySelector('.identity [role=alert]') && document.querySelector('.identity button[type=submit]')?.disabled")
  await press('取消', identity)
  assert.equal(await evaluate("window.__connectCalls.some(c=>c.op==='renameAccount')"), false)
  await editName()
  await input('input[autocomplete=nickname]', '  追风水獭  ')
  await capturePolish('connect-edit-name')
  await press('保存', identity)
  await waitFor(`document.querySelector('.identity h3')?.innerText === '追风水獭' && ${dock}.textContent.includes('追')`)
  assert.deepEqual(await evaluate("window.__connectCalls.find(c=>c.op==='renameAccount')"),
    { op: 'renameAccount', spaceId: 'space', name: '追风水獭', previousName: '工作室' })
  assert.ok(await evaluate("document.querySelector('.identity .device-state').innerText.includes('我的电脑')"))
  await editName()
  await input('input[autocomplete=nickname]', '保留草稿')
  await evaluate("window.__renameElsewhere('海星', false)")
  await press('保存', identity)
  await waitFor(`document.querySelector('.identity [role=alert]')?.innerText.includes('其他设备') && ${dock}.textContent.includes('海')`)
  assert.equal(await evaluate("document.querySelector('.identity input').value"), '保留草稿')
  await press('取消', identity)
  await press('刷新', identity)
  await waitFor("document.querySelector('.identity h3')?.innerText === '海星'")
  await evaluate("window.__renameElsewhere('松鼠探险家')")
  await waitFor(`document.querySelector('.identity h3')?.innerText === '松鼠探险家' && ${dock}.textContent.includes('松')`)
  await toggleDetails(true)
  await capturePolish('connect-account-details')
  await toggleDetails(false)
  await toggleSharing(true)
  await capturePolish('connect-sharing')
  await toggleSharing(false)
  await checkCollapsed()
  await call('Emulation.setDeviceMetricsOverride', { width: 460, height: 650, deviceScaleFactor: 1, mobile: false })
  await evaluate("window.__applyWorkspaceTheme('dark'); import('/src/renderer/i18n.ts').then(({i18n}) => {i18n.global.locale.value = 'en-US'})")
  await waitFor("document.querySelector('.wb-connect .details-toggle')?.innerText.includes('Account details')")
  await checkFit()
  await capturePolish('connect-devices-narrow-dark')
  await clickElement(`document.querySelector('.identity [aria-label="Edit display name"]')`)
  await waitFor("document.activeElement?.autocomplete === 'nickname'")
  await checkFit()
  await capturePolish('connect-edit-name-narrow-dark')
  await press('Cancel', identity)
  await call('Emulation.clearDeviceMetricsOverride')
  await evaluate("window.__applyWorkspaceTheme('light'); import('/src/renderer/i18n.ts').then(({i18n}) => {i18n.global.locale.value = 'zh-CN'})")
  await menu()
  await select('settings')
  await waitFor(general)
  await clickElement("document.querySelector('.cat-item[data-category=connect]')")
  await waitFor("document.querySelector('.wb-connect .identity')")
  await menu()
  await select('settings')
  await waitFor(general)
  await menu()
  assert.equal(await evaluate(`!!${action('plan')}`), false)
  await select('user')
  await waitFor("document.querySelector('.wb-connect .identity')")
  assert.equal(await evaluate("document.querySelector('.wb-connect').innerText.match(/订阅|Token|APAC|WEUR|中继|添加设备|配对|扫码/)"), null)
  assert.equal(await evaluate("window.__connectCalls.some(c=>c.op==='models' || c.op==='saveProfile')"), false)
  await press('设置同步', '.wb-connect')
  const sync = '.wb-connect .preferences'
  const cloud = "document.querySelector('[data-sync=cloud]')"
  await waitFor(`${cloud}?.innerText.includes('尚未上传')`)
  await press('上传本机设置', sync)
  await press('取消', sync)
  assert.equal(await evaluate("window.__connectCalls.some(c=>c.op==='savePreferences')"), false)
  await press('上传本机设置', sync)
  await press('确定', sync)
  await waitFor(`${cloud}?.innerText.includes('更新于')`)
  assert.deepEqual(await evaluate("window.__connectCalls.find(c=>c.op==='savePreferences')"),
    { op: 'savePreferences', spaceId: 'space', preferences: { revision: 0, theme: 'light', chatFontSize: 16 } })
  await evaluate("Object.assign(window.__prefs, {revision:2, theme:'dark', chatFontSize:20})")
  await press('刷新', '.wb-connect .identity')
  await waitFor(`${cloud}?.innerText.includes('20 px')`)
  await capturePolish('connect-sync')
  await press('上传本机设置', sync)
  await evaluate("window.__prefs.revision++")
  await press('确定', sync)
  await waitFor("document.querySelector('.preferences .warn')?.innerText.includes('请刷新')")
  assert.equal(await evaluate("window.__prefs.theme"), 'dark')
  assert.equal(await evaluate(`Boolean(${btn('上传本机设置',sync)})`), false)
  await press('刷新', sync)
  await press('应用到本机', sync)
  assert.equal(await evaluate("window.__theme"), 'light')
  await press('确定', sync)
  await waitFor("document.documentElement.dataset.theme === 'dark' && document.documentElement.style.getPropertyValue('--chat-font-size') === '20px'")
  assert.deepEqual(await evaluate("window.__font"), { fontFamily: 'Local Font', fontSize: 20 })
  assert.equal(await evaluate("window.__theme"), 'dark')
  await capturePolish('connect-sync-applied')
  await evaluate("window.dispatchEvent(new KeyboardEvent('keydown',{key:',',ctrlKey:true,cancelable:true}))")
  await waitFor(general)
  await evaluate("import('/src/renderer/utils/app-update-state.ts').then(({appUpdateState}) => {appUpdateState.state.value = {status:'update_available'}})")
  await waitFor(`${dock}.querySelector('.dock-update-dot')`)
  await menu()
  await select('update')
  await waitFor("document.querySelector('[data-page=general] [data-section=about]')")
  await menu()
  await select('website')
  assert.equal(await evaluate("window.__opened.at(-1)"), 'https://worldbase.world/')
  await menu()
  await select('user')
  await evaluate("Object.assign(window.__prefs, {revision:4, theme:'light', chatFontSize:13})")
  await press('设置同步', '.wb-connect')
  await waitFor(`${cloud}?.innerText.includes('13 px')`)
  await press('应用到本机', sync)
  await evaluate("window.__delayPreferenceRead = true")
  await press('确定', sync)
  await waitFor("typeof window.__resumePreferences === 'function'")
  await toggleDetails(true)
  await press('退出此账号', '.wb-connect')
  await waitFor(`${login} && !${dock}.classList.contains('has-account') && ${dock}.textContent.trim() === ''`)
  await evaluate('window.__resumePreferences(); new Promise(resolve => requestAnimationFrame(resolve))')
  assert.deepEqual(await evaluate('[window.__theme,window.__font.fontSize]'), ['dark', 20])
  console.log('Home account menu passed browser sign-in, automatic binding away from Settings, manual sync, conflict checks, deep links, keyboard, update badge and logout')

  // Replace the entire renderer. Only the native pending metadata survives,
  // so a restored request cannot depend on a URL or browser state in storage.
  const restart = async status => {
    await call('Page.reload')
    await waitFor('!!window.__businessTest && !window.__connectCalls')
    await evaluate('(' + install.toString() + ')(' + JSON.stringify(status) + ')')
    await evaluate('window.__chatShellReady = window.__mountChatShell()')
    await waitFor(`${dock}?.classList.contains('is-pending')`)
    await menu()
    await select('user')
    await waitFor(login)
    assert.deepEqual(await evaluate('window.__opened'), [])
    assert.equal(await evaluate(`${login}.querySelectorAll('button').length`), 1)
    assert.equal(await evaluate(`${login}.innerText.match(/重新打开浏览器|state=|oauth|配对|中继/)`), null)
  }
  await restart('expired')
  await waitFor(`${login}.innerText.includes('已过期')`)
  await evaluate("window.dispatchEvent(new Event('focus'))")
  assert.equal(await evaluate("window.__connectCalls.some(c=>c.op==='finish')"), false)
  await press('取消', '.wb-connect')
  await press('通过浏览器继续', '.wb-connect')
  await waitFor("window.__opened.length===1")
  assert.deepEqual(await evaluate("window.__connectCalls.find(c=>c.op==='cancel')"), { op: 'cancel', spaceId: 'space' })
  await restart('waiting')
  await waitFor(`${login}.innerText.includes('原浏览器页面') && ${login}.innerText.includes('1B70 9285 7B96')`)
  await checkFit()
  await capturePolish('connect-resumed')
  await waitFor("window.__connectCalls.some(c=>c.op==='finish')")
  assert.deepEqual(await evaluate("window.__connectCalls.find(c=>c.op==='finish')"), { op: 'finish', spaceId: 'space' })
  await clickElement(chat)
  await waitFor(`!${login} && ${dock}.classList.contains('is-pending')`)
  await evaluate('window.__approved = true')
  await waitFor(`${dock}.classList.contains('has-account')`)
  assert.equal(await evaluate("window.__connectCalls.some(c=>c.op==='login'||c.op==='cancel')"), false)
  assert.deepEqual(await evaluate('window.__opened'), [])
  console.log('Restored browser requests passed background completion without a URL, expiration, cancellation and retry')
}
