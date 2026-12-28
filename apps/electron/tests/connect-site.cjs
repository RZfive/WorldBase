// Run with the official website dev server on 127.0.0.1:18889, a sibling
// worldbase-admin checkout and a debug app-server. No production access.
const { app, BrowserWindow } = require('electron')
const { spawn } = require('node:child_process')
const assert = require('node:assert/strict')
const { once } = require('node:events')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const readline = require('node:readline')
const { setTimeout: delay } = require('node:timers/promises')

const subscriptions = process.env.WB_FIXTURE_PUBLIC_SUBSCRIPTIONS === '1'
const site = 'http://127.0.0.1:18889'
const origin = 'http://127.0.0.1:18791'
const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'wb-site-profile-'))
app.setPath('userData', profile)
app.on('window-all-closed', () => {})
let window
let spaceId
const js = code => window.webContents.executeJavaScript(code, true)
async function wait (code, label) {
  for (let n = 0; n < 140; n++) {
    if (await js(code)) return
    await delay(120)
  }
  const error = await js("document.querySelector('[role=alert]')?.textContent || document.querySelector('[role=status]')?.textContent")
  throw new Error('Missing ' + label + ' ' + (error || ''))
}
const see = text => wait(`document.body.innerText.includes(${JSON.stringify(text)})`, text)
async function click (text, selector = 'button') {
  const button = `Array.from(document.querySelectorAll(${JSON.stringify(selector)})).find(b=>!b.disabled && (b.innerText.trim()===${JSON.stringify(text)} || b.getAttribute('aria-label')===${JSON.stringify(text)}))`
  await wait(`(() => { const button = ${button}; if (!button) return false; button.click(); return true })()`, text)
}
async function fill (selector, value) {
  await js(`(() => {
    const el = document.querySelector(${JSON.stringify(selector)})
    Object.getOwnPropertyDescriptor(Object.getPrototypeOf(el),'value').set.call(el,${JSON.stringify(value)})
    el.dispatchEvent(new Event('input',{bubbles:true}))
  })()`)
}
async function size (width, name, capture = true) {
  window.setContentSize(width, width < 750 ? 860 : 925)
  await delay(300)
  const layout = await js(`({
    body:document.documentElement.scrollWidth, available:window.innerWidth,
    right:document.querySelector('.account-link, button[aria-controls=profile-panel]').getBoundingClientRect().right,
    visible:document.querySelector('.account-link, button[aria-controls=profile-panel]').getBoundingClientRect().width,
    icon:document.querySelector('.account-link svg, button[aria-controls=profile-panel] span').getBoundingClientRect().width
  })`)
  assert.ok(layout.body <= layout.available + 1 && layout.right <= layout.available && layout.visible > 0 && layout.icon >= 17, name + ' ' + JSON.stringify(layout))
  if (capture && process.env.WB_SITE_SCREENSHOTS) {
    const png = await window.webContents.capturePage()
    fs.writeFileSync(path.join(process.env.WB_SITE_SCREENSHOTS, 'account-' + name + '.png'), png.resize({ width }).toPNG())
  }
}
async function run () {
  const mailbox = fs.mkdtempSync(path.join(profile, 'mail-'))
  const server = spawn('node', ['--experimental-strip-types', '--import', './tests/register-ts-hooks.mjs',
    'tests/connect-host.mjs', '--website'], {
    cwd: path.resolve(__dirname, '..'), stdio: ['pipe', 'pipe', 'inherit'],
    env: { ...process.env, WORLDBASE_CONNECT_ORIGIN: origin, WB_FIXTURE_MAILBOX: mailbox }
  })
  const end = once(server, 'exit')
  const lines = readline.createInterface({ input: server.stdout })[Symbol.asyncIterator]()
  async function command (op, data = {}, decision = 0, id = 'a') {
    server.stdin.write(JSON.stringify({ id, input: { op, spaceId, ...data }, decision }) + '\n')
    const raw = await lines.next()
    assert.ok(!raw.done, 'desktop fixture closed')
    const reply = JSON.parse(raw.value)
    assert.ok(!reply.error, reply.error)
    return reply.result
  }
  const review = action => command('review', { action })
  try {
    assert.deepEqual((await command('accounts')).accounts, [])
    window = new BrowserWindow({
      show: false, frame: false, width: 1260, height: 900, useContentSize: true,
      webPreferences: { partition: 'worldbase-test', sandbox: true, nodeIntegration: false, contextIsolation: true, backgroundThrottling: false }
    })
    window.webContents.setWindowOpenHandler(() => ({ action: 'deny' }))
    window.webContents.session.webRequest.onBeforeRequest((details, done) => {
      const u = new URL(details.url)
      done({ cancel: ![site, origin, site.replace('http:', 'ws:')].includes(u.origin) && !['data:', 'blob:'].includes(u.protocol) })
    })
    await window.loadURL(site + '/account')
    await see('使用通行密钥登录')
    await see('获取验证码')
    await see('登录或注册')
    await wait('!!document.querySelector("#wb-email")', 'email-first entry')
    assert.equal(await js('!!document.querySelector("#account-name")'), false)
    await wait('[...document.images].every(img=>img.complete)', 'page images')
    await size(1280, 'login')
    await size(375, 'phone-login')
    await size(320, 'narrow', false)
    assert.equal(await js("/配对码|设备注册|中继|订阅/.test(document.body.innerText)"), false)
    const mail = async (address) => {
      const prior = new Set(fs.readdirSync(mailbox))
      await fill('#wb-email', address)
      await click('获取验证码')
      await wait('!!document.querySelector("#wb-otp")', 'verification input')
      const items = fs.readdirSync(mailbox).filter(file => !prior.has(file))
      assert.equal(items.length, 1)
      const { code } = JSON.parse(fs.readFileSync(path.join(mailbox, items[0]), 'utf8'))
      assert.match(code, /^\d{6}$/)
      assert.ok(!await js(`document.body.innerText.includes(${JSON.stringify(code)})`))
      return code
    }
    const email = 'studio@example.test'
    const otp = await mail(email)
    const retryAt = Date.now() + 61000
    await size(1280, 'mail')
    await size(320, 'mail-small')
    await fill('#wb-otp', otp === '111111' ? '222222' : '111111')
    await click('验证并登录')
    await see('验证码不正确')
    await fill('#wb-otp', otp)
    await click('验证并登录')
    await see('还没有设备')
    await click('账号与安全')
    await see('登录与找回邮箱')
    await see('s***@e***.test')
    const firstAccount = await js('document.querySelector("dl code").innerText')
    await click('退出登录')
    await see('获取验证码')
    await click('找回账号')
    await see('输入已绑定的邮箱')
    await size(390, 'recover')
    const other = await mail('not-registered@example.test')
    await fill('#wb-otp', other)
    await click('验证并登录')
    await see('尚未绑定账号')
    await click('返回登录')
    await size(1280, 'desktop-again', false)
    await click('用通行密钥注册')
    await see('显示名称')
    assert.equal(await js("!!document.querySelector('select, #pair-code')"), false)
    await size(1280, 'registration')
    assert.ok(firstAccount)
    console.log('Email signup, failed attempt, masked address and unknown-account recovery passed')

    // Simulate the OS reclaiming the app while the system browser is open.
    // The restarted native process may keep only the signed completion path.
    const started = await command('login', { name: 'Studio Mac', region: 'apac' })
    spaceId = started.spaceId
    assert.equal(new URL(started.loginUrl).origin, origin)
    await window.loadURL(started.loginUrl)
    await see('确认设备登录')
    await see('获取验证码')
    assert.equal(await js('location.hash.length'), 0)
    assert.equal(await js('document.querySelector("output").innerText.trim()'), started.safetyCode)
    const { pending } = await command('restartPending')
    assert.equal(pending.spaceId, spaceId)
    assert.equal(pending.browserLogin, true)
    assert.equal(pending.loginUrl, undefined)
    assert.equal(pending.stateHash, undefined)
    assert.equal((await command('finish')).pending, true)
    await fill('#wb-otp', await mail('studio.mac@example.test'))
    await click('验证并连接设备')
    await see('已确认登录')
    const desktop = await command('finish')
    const accountId = desktop.account.id
    assert.notEqual(accountId, firstAccount)
    assert.equal(desktop.spaceId, spaceId)
    assert.equal(desktop.device.name, 'Studio Mac')
    assert.equal((await command('accounts')).pending, null)
    await click('账号与安全')
    await see('账号 ID')
    assert.equal(await js('document.querySelector("dl code").innerText'), accountId)
    await click('我的设备')
    await click('刷新状态')
    console.log('One-time email and certificate-bound browser confirmation survived a native app restart')
    await see('Studio Mac')
    await see('在线')
    assert.equal(await js("document.cookie.includes('wb-account')"), false)
    await size(1280, 'workspace')
    await size(390, 'devices')
    await size(320, 'devices-compact', false)
    await click('添加设备')
    await see('添加设备')
    await wait('document.querySelector("dialog")?.open', 'link guide')
    await click('关闭')
    assert.equal(await js("document.body.innerText.includes('安全码')"), false)
    await click('设备详情，Studio Mac')
    await see('绑定时间')
    await see('安全码')
    await click('关闭')
    if (!subscriptions) {
      // Return to a public route with this same cookie, then approve a second
      // native process. No extra OTP or server-side web login may be created.
      const signedIn = 'document.querySelector(".account-link")?.dataset.signedIn === "true"'
      await window.loadURL(site + '/')
      await wait(signedIn, 'Chinese header identity')
      assert.ok((await js('document.querySelector(".account-link").title')).includes(desktop.account.name))
      await size(1440, 'home-signed-in')
      await size(1280, 'home-compact')
      await size(390, 'home-phone')
      await window.loadURL(site + '/en')
      await wait(signedIn, 'English header identity')
      await size(320, 'home-english-phone')
      const before = fs.readdirSync(mailbox).length
      const second = await command('login', { spaceId: undefined, name: 'Second desktop', region: 'apac' }, 0, 'b')
      await window.loadURL(second.loginUrl)
      await see('确认并连接此设备')
      await see('Second desktop')
      assert.equal(await js('location.hash.length'), 0)
      assert.equal(await js('!!document.querySelector("#wb-email, #wb-otp")'), false)
      assert.equal(await js('document.querySelector("output").innerText.trim()'), second.safetyCode)
      await size(390, 'confirm-app-phone')
      await size(1280, 'confirm-app')
      assert.equal((await command('finish', { spaceId: second.spaceId }, 0, 'b')).pending, true)
      await click('确认并连接此设备')
      await see('已确认登录')
      const linked = await command('finish', { spaceId: second.spaceId }, 0, 'b')
      assert.equal(linked.account.id, accountId)
      assert.equal((await command('directory')).webSessions, 1)
      assert.equal(fs.readdirSync(mailbox).length, before)
      await click('刷新状态')
      console.log('Public navigation and second device reused the same verified session without mail')
      const { title } = await command('startTestChat')
      const requestControl = async (en = false) => {
        await wait(`(() => {
          const card = [...document.querySelectorAll("article")].find(e => e.querySelector("h2")?.innerText === "Studio Mac")
          const button = [...(card?.querySelectorAll("button") ?? [])].find(e => e.innerText.trim() === ${JSON.stringify(en ? 'Request control' : '申请控制')})
          if (!button || button.disabled) return false
          button.click()
          return true
        })()`, 'request Studio Mac control')
        await see(en ? 'Waiting for approval' : '等待电脑批准')
        const [pending] = (await command('directory')).webControls
        assert.equal(pending.renewable, true)
        assert.equal(await js('document.querySelector("article output").innerText.trim()'), pending.safetyCode)
        const decision = { requestId: pending.id, safetyCode: pending.safetyCode, approved: true }
        await command('webControl', decision, 1)
        await wait('!!document.querySelector("dialog[open] textarea")', 'chat composer')
        await see(title)
        assert.equal(await js('document.body.innerText.includes("限时授权")'), false)
        return decision
      }
      const checkWidth = async (width, name) => {
        await size(width, name)
        assert.ok(await js(`(() => {
          const dialog = document.querySelector("dialog[open]")
          const composer = dialog?.querySelector("textarea")?.getBoundingClientRect()
          return dialog && dialog.scrollWidth <= dialog.clientWidth + 1 && composer &&
            composer.width > 130 && composer.bottom <= innerHeight && composer.right < innerWidth
        })()`), name)
      }
      const grant = await requestControl()
      const text = '请先核对本次更新的改动，再整理验证结果。'
      await fill('dialog[open] textarea', text)
      await js('document.querySelector("dialog[open] textarea").dispatchEvent(new KeyboardEvent("keydown",{bubbles:true,key:"Enter",isComposing:true}))')
      assert.equal((await command('receivedSteer')).texts.length, 0)
      await click('收起会话')
      await click('云同步')
      await see('尚未备份密钥')
      await click('我的设备')
      await click('打开会话')
      await wait('!!document.querySelector("dialog[open] textarea")', 'restored composer')
      assert.equal(await js('document.querySelector("dialog[open] textarea").value'), text)
      await click('刷新任务')
      await wait('!!document.querySelector("dialog[open] button[aria-label=发送消息]:enabled")', 'reload without losing draft')
      await click('发送消息')
      await see('电脑已接收')
      for (let i = 0; i < 30 && !(await command('receivedSteer')).texts.length; i++) await delay(150)
      assert.deepEqual((await command('receivedSteer')).texts, [text])
      await checkWidth(1280, 'conversation')
      await checkWidth(390, 'conversation-phone')
      await checkWidth(320, 'conversation-small')
      await js('document.documentElement.dataset.siteTheme = "dark"')
      await checkWidth(1280, 'conversation-dark')
      await js('document.documentElement.dataset.siteTheme = "light"')
      const soak = Number(process.env.WB_SITE_CONTROL_SOAK_MS || 0)
      if (soak > 0) {
        const until = Date.now() + soak
        console.log('Control soak started', new Date().toISOString())
        while (Date.now() < until) {
          await delay(Math.min(120000, until - Date.now()))
          const live = (await command('directory')).webControls.find(c => c.id === grant.requestId && c.approved)
          assert.ok(live && live.expiresAt * 1000 > Date.now(), 'original control grant is active')
          console.log('Control still live', new Date().toISOString(), live.expiresAt - Math.floor(Date.now() / 1000))
        }
      }
      const again = '整理好后给我一份简短的摘要。'
      await fill('dialog[open] textarea', again)
      await js('document.querySelector("dialog[open] textarea").dispatchEvent(new KeyboardEvent("keydown",{bubbles:true,key:"Enter"}))')
      await wait('document.body.innerText.split("电脑已接收").length === 3', 'second native receipt')
      for (let i = 0; i < 30 && (await command('receivedSteer')).texts.length < 2; i++) await delay(150)
      assert.deepEqual((await command('receivedSteer')).texts, [text, again])
      await click('Shared name', 'dialog nav button strong')
      await click('暂停', 'dialog button')
      await wait('!!document.querySelector("dialog[open] button[data-action=resume]:enabled")', 'paused state confirmed')
      assert.equal(await command('executions'), 1)
      await click('恢复', 'dialog button')
      await wait('!!document.querySelector("dialog[open] button[data-action=pause]:enabled")', 'resumed state confirmed')
      assert.equal(await command('executions'), 2)
      await click('结束控制', 'dialog button')
      await wait('!document.querySelector("dialog[open]")', 'control ended')
      await wait('document.body.innerText.includes("申请控制")', 'control available')
      for (let n = 0; n < 20 && (await command('directory')).webControls.length; n++) await delay(150)
      assert.equal((await command('directory')).webControls.length, 0)
      await window.loadURL(site + '/en/account')
      await requestControl(true)
      await checkWidth(390, 'conversation-english-phone')
      await window.loadURL(site + '/account')
      await see('Studio Mac')
      for (let n = 0; n < 30 && (await command('directory')).webControls.length; n++) await delay(150)
      assert.equal((await command('directory')).webControls.length, 0)
      console.log('Real web chat steering, task receipts, draft isolation, navigation and page-close verified')
    }
    if (subscriptions) {
      await click('订阅与额度')
      await see('申请体验')
      await size(390, 'phone-plan')
      await size(1280, 'plan')
      assert.equal(await js("document.cookie.includes('wb-account')"), false)
      const directory = await command('directory')
      assert.equal(directory.devices.length, 1)
      assert.equal(directory.webSessions, 1)
      await click('申请体验')
      await see('体验申请审核中')
      const detail = await review({ op: 'account', accountId })
      assert.equal(detail.trialRequest.status, 'pending')
      await review({ op: 'subscription', plan: 'trial', days: 7, accountId, reason: 'Local acceptance', confirmed: true,
        requestId: require('node:crypto').randomUUID(), revision: detail.entitlements.revision })
      await click('刷新')
      await see('结束体验')
      assert.equal((await command('models')).entitlements.plan, 'trial')
      console.log('Web sign-in, desktop auto-link, trial request, admin review and entitlement refresh passed')
    } else {
      assert.equal(await js("/订阅|额度|模型与|中继|APAC|申请体验/.test(document.body.innerText)"), false)
      await click('用量')
      await see('用量统计正在开发中')
      await size(390, 'usage')
    }
    await click('云同步')
    await see('尚未备份密钥')
    // The site header has a separate theme picker, independent of synced preferences.
    await click('深色', 'form fieldset button[aria-pressed]')
    await fill('#chat-size', '19')
    await click('保存到账号')
    await see('已保存到账号')
    const saved = await command('preferences')
    assert.equal(saved.theme, 'dark')
    assert.equal(saved.chatFontSize, 19)
    assert.equal(saved.revision, 1)
    await command('savePreferences', { preferences: { theme: 'light', chatFontSize: 15, revision: 1 } })
    await click('跟随系统', 'form fieldset button[aria-pressed]')
    await click('保存到账号')
    await see('其他窗口或设备已更新账号')
    await click('刷新')
    await wait('document.querySelector("#chat-size")?.value==="15"', 'preference conflict resolved')
    console.log('Website, desktop and conflict-safe settings sync verified')
    const code = (await command('vault', { action: 'generate' })).code
    const source = (await command('vault', { action: 'sources' })).sources[0]
    const stored = await command('vault', { action: 'put', recovery: code, revision: 0, sourceId: source.id, expectedUrl: source.baseUrl }, 1)
    assert.equal(stored.revision, 1)
    await click('刷新')
    await see('已加密备份')
    await see('ML‑KEM‑1024')
    assert.equal(await js("document.body.innerHTML.includes('fixture-only') || document.body.innerHTML.includes('desktop.example.test') || document.body.innerHTML.includes('WBPQ1-') || document.querySelector('input[type=password]') !== null"), false)
    assert.equal((await review({ op: 'account', accountId })).vault.revision, 1)
    console.log('User center and admin see encrypted-backup status only')
    await size(1240, 'sync')
    await size(390, 'phone-sync')
    if (subscriptions) {
      await click('模型与 Token')
      await see('保存设置')
      await js("document.querySelector('input[type=checkbox]').click()")
      await fill('input[type=number]', '500')
      await click('保存设置')
      await see('已保存')
      const { profile } = await command('models')
      assert.equal(profile.dailyTokens, 500)
      assert.deepEqual(profile.allowedHostIds, [desktop.device.id])
      await size(390, 'models')
    }
    await click('账号与安全')
    await see('当前浏览器')
    await size(1240, 'security')
    await size(320, 'security-compact', false)
    await window.loadURL(site + '/en/account')
    await see('Studio Mac')
    await click('Sync')
    await size(1201, 'english')
    await size(320, 'english-compact', false)

    await see('Encrypted backup')
    await size(320, 'key-sync-compact', false)
    await click('Account & security')
    await click('Sign out')
    await see('Sign in with a passkey')
    assert.equal((await command('directory')).webSessions, 0)
    await window.loadURL(site + '/account')
    await see('使用通行密钥登录')
    await click('找回账号')
    // Respect the same resend interval as the deployed service.
    await delay(Math.max(0, retryAt - Date.now()))
    await fill('#wb-otp', await mail(email))
    await click('验证并登录')
    await see('我的设备')
    await click('账号与安全')
    await see('账号 ID')
    assert.equal(await js('document.querySelector("dl code").innerText'), firstAccount)
    await click('退出登录')
    await see('获取验证码')
    console.log('Email access restored to the same ID, responsive layouts, locales, backup and sign-out passed')
    await command('logout', {}, 1)
  } finally {
    window?.destroy()
    server.stdin.end()
    const [code] = await end
    assert.equal(code, 0)
  }
}
app.whenReady().then(run).then(() => app.exit(0), e => {
  console.error(e)
  app.exit(1)
})
app.on('quit', () => fs.rmSync(profile, { recursive: true, force: true }))
