import assert from 'node:assert/strict'

// Exercise the real desktop dialog in the Electron test renderer. The Rust
// harness and local Worker are covered independently by connect_ffi_test.
function install (restart) {
  const account = { name: '工作室', id: '00000000-0000-0000-0000-000000518703' }
  const device = { kind: 'desktop', id: 'host', accountId: account.id, safetyCode: '1B70 9285 7B96', name: '工作室 Mac', relayRegion: 'apac' }
  const phone = { kind: 'mobile', id: 'phone', accountId: account.id, safetyCode: 'F45B 84AC 9B34', name: '随身手机', relayRegion: 'weur', online: true }
  const binding = { spaceId: 'space', device, account }
  const members = [], groups = [], calls = []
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
      case 'accounts': return { accounts: joined ? [binding] : [], origin, pending }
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
        return binding
      case 'logout': joined = false; return { ok: true, revoked: true }
      case 'directory': return structuredClone({ ...binding, devices: [device, phone], connected: true, requests: [], members })
      case 'projects': return [{ project: 'example', title: '演示项目' }]
      case 'grant': return {}
      case 'link': return { id: 'code', purpose: req.purpose, code: '0123-ABCD-EF01-2345-ABCD', expiresAt: Math.floor(Date.now() / 1000) + 120 }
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
        if (req.action === 'create') {
          const id = 'group-' + groups.length
          members.push({ ...device, peerId: device.id, groupId: id, accountName: account.name, owner: device.id })
          const group = { id, name: req.args[0].name, ownerPeerId: device.id, messages: [], members: [{ peerId: device.id }] }
          groups.push(group)
          return structuredClone(group)
        }
        if (req.action === 'state') return structuredClone({ groups, inbox: [] })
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
  await press('账号与主机')
  await waitFor("document.querySelector('.wb-connect .login')?.innerText.includes('上次连接尚未完成')")
  await evaluate("window.dispatchEvent(new Event('focus'))")
  assert.equal(await evaluate("window.__connectCalls.some(c=>c.op==='finish')"), false)
  await press('取消', '.wb-connect')
  await press('通过浏览器继续', '.wb-connect')
  await waitFor("document.querySelector('.wb-connect .verification')")
  await evaluate("window.__approved = true; window.dispatchEvent(new Event('focus'))")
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
  await press('选择权限')
  await waitFor("window.__connectCalls.some(c=>c.op==='grant' && c.peerId==='phone' && c.safetyCode==='F45B 84AC 9B34' && c.project==='example')")
  await press('账号群聊')
  for (const name of ['产品设计', '技术同步']) {
    await input('input[placeholder="群名称"]', name)
    await press('建群')
    await waitFor(`document.querySelector('.wb-connect select')?.selectedOptions[0]?.textContent.includes('${name}')`)
    await input('textarea', '来自桌面 · ' + name)
    await press('发送')
    await waitFor(`document.querySelector('.wb-connect .bubble')?.textContent==='来自桌面 · ${name}'`)
  }
  await checkFit()
  await capturePolish('connect-groups')
  await call('Emulation.setDeviceMetricsOverride', { width: 700, height: 560, deviceScaleFactor: 1, mobile: false })
  await checkFit()
  await capturePolish('connect-narrow')
  await call('Emulation.clearDeviceMetricsOverride')
  assert.equal(await evaluate("document.querySelector('.wb-connect').innerText.match(/订阅|Token|APAC|WEUR|中继|添加设备|配对|扫码/)"), null)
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
  await evaluate('window.__mountChatShell()')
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
    await evaluate('window.__mountChatShell()')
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
