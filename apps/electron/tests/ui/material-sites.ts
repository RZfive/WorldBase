import assert from 'node:assert/strict'
import { once } from 'node:events'
import { readdir } from 'node:fs/promises'
import { app, BrowserWindow, session, type WebContents } from 'electron'
import { COLLECTION_PARTITION, MATERIAL_MAX_BYTES } from '@worldbase/creative-canvas/contracts/material-collection'
import { receiveMaterialDownload } from '../../electron/main-process/material-downloads.js'
import { protectMaterialPage, searchMaterialSite } from '../../electron/main-process/material-sites.js'

app.setPath('userData', __dirname)
app.setPath('temp', __dirname)
app.on('window-all-closed', () => {})

async function verifyGuestDownloads () {
  const profile = session.fromPartition(COLLECTION_PARTITION)
  const host = new BrowserWindow({ show: false, webPreferences: { webviewTag: true } })
  const sender = host.webContents
  await host.loadURL('about:blank')
  const source = 'https://www.douyin.com/video/123456'
  const attached = once(sender, 'did-attach-webview')
  await sender.executeJavaScript(`(() => {
    const view = document.createElement('webview')
    view.partition = '${COLLECTION_PARTITION}'
    view.src = '${source}'
    document.body.append(view)
  })()`)
  const [, guest] = await attached as [unknown, WebContents]
  protectMaterialPage(guest)
  if (guest.isLoading() || !guest.getURL()) await once(guest, 'did-stop-loading')
  const signal = AbortSignal.timeout(10000)
  const input = { type: 'siteDownload' as const, id: 'one', guestId: guest.id, source }
  const act = async (gesture: boolean, size = 16, type = 'audio/wav') => {
    const emitted = once(profile, 'will-download', { signal })
    await guest.executeJavaScript(`(() => {
      const file = new Blob([new Uint8Array(${size})], { type: '${type}' })
      const a = document.createElement('a')
      a.download = 'export.wav'
      a.href = URL.createObjectURL(file)
      document.body.append(a)
      a.click()
    })()`, gesture)
    const [event] = await emitted
    return event.defaultPrevented
  }
  assert.equal(await act(false), true, 'unrequested download is blocked')
  await assert.rejects(receiveMaterialDownload(guest, input, signal), { reason: 'restricted' })
  await assert.rejects(receiveMaterialDownload(sender, { ...input, source: source + '9' }, signal), { reason: 'restricted' })
  const first = receiveMaterialDownload(sender, input, signal)
  await assert.rejects(receiveMaterialDownload(sender, input, signal), { reason: 'busy' })
  assert.equal(await act(false), true, 'no click from the user')
  assert.ok(!await act(true))
  const file = await first
  assert.equal(file.data.length, 16)
  assert.equal(file.url, source)
  assert.equal(file.type, 'audio/wav')
  assert.equal(await act(true), true, 'one authorized gesture only')
  for (const [length, mime, reason] of [[1, 'text/html', 'unsupported'], [MATERIAL_MAX_BYTES + 1, 'video/mp4', 'tooLarge']] as const) {
    const denied = assert.rejects(receiveMaterialDownload(sender, input, signal), { reason })
    assert.equal(await act(true, length, mime), true)
    await denied
  }
  const attachedFile = receiveMaterialDownload(sender, input, signal)
  await guest.executeJavaScript(`(() => {
    const a = document.createElement('a')
    a.href = '/authorized-download'
    document.body.append(a)
    a.click()
  })()`, true)
  const delivered = await attachedFile
  assert.equal(delivered.type, 'video/mp4')
  assert.equal(delivered.data.toString(), 'site-attachment')
  assert.equal(delivered.url, source)
  const inProgress = new AbortController()
  const aborted = assert.rejects(receiveMaterialDownload(sender, input, inProgress.signal), { reason: 'cancelled' })
  const starting = once(profile, 'will-download', { signal })
  await guest.executeJavaScript(`(() => {
    const a = document.createElement('a')
    a.href = '/pending-download'
    document.body.append(a)
    a.click()
  })()`, true)
  const [event, item] = await starting
  assert.ok(!event.defaultPrevented)
  const done = once(item, 'done', { signal })
  inProgress.abort()
  assert.equal((await done)[1], 'cancelled')
  await aborted
  const controller = new AbortController()
  const cancelled = assert.rejects(receiveMaterialDownload(sender, input, controller.signal), { reason: 'cancelled' })
  controller.abort()
  await cancelled
  assert.equal(await act(true), true)
  const moved = assert.rejects(receiveMaterialDownload(sender, input, signal), { reason: 'cancelled' })
  await guest.executeJavaScript('history.pushState({}, "", "/video/999")')
  await moved
  assert.equal(await act(true), true)
  const waiting = assert.rejects(receiveMaterialDownload(sender, { ...input, source: guest.getURL() }, signal), { reason: 'cancelled' })
  host.destroy()
  await waiting
  assert.deepEqual((await readdir(__dirname)).filter(name => name.startsWith('worldbase-media-')), [])
}

// Exercise the actual release-mode reader in Chromium. This partition
// serves only local test documents, with no network or personal session.
app.whenReady().then(async () => {
  const query = '海边 / 夏天 & 日落'
  const video = '<li data-e2e="search-result-video"><a href="/video/123456">' +
    '<span data-e2e="video-desc">海边转场</span><span class="video-duration">00:25</span>' +
    '<span data-e2e="video-like-count">1.3万</span></a></li>'
  const note = '<section class="note-item"><a href="/search_result/6600000000000001"></a>' +
    '<div class="footer"><span class="title">海边日落照片</span></div></section>'
  const channels = '<div class="search-result"><article class="feed-card">' +
    '<a href="/web/pages/feed?feedId=3001"><h3>海边日落视频</h3><span class="duration">00:39</span></a></article></div>'
  session.fromPartition(COLLECTION_PARTITION).protocol.handle('https', request => {
    const url = new URL(request.url)
    if (url.pathname === '/pending-download') {
      const body = new ReadableStream({ start (stream) { stream.enqueue(new Uint8Array(64 * 1024)) } })
      return new Response(body, { headers: { 'content-type': 'audio/wav', 'content-disposition': 'attachment; filename="sample.wav"' } })
    }
    if (url.pathname === '/authorized-download') return new Response('site-attachment', {
      headers: { 'content-type': 'video/mp4', 'content-disposition': 'attachment; filename="test.mp4"' },
    })
    const keyword = url.searchParams.get('keyword') || decodeURIComponent(url.pathname.slice('/search/'.length))
    let body = ''
    if (keyword === 'login') body = '<div role="dialog">登录后查看</div>' + video
    else if (keyword === 'restoring') body = '<div role="dialog">登录后查看</div>' +
      '<script>setTimeout(() => { document.body.innerHTML = ' + JSON.stringify(video + '<footer>登录后查看全部评论</footer>') + ' }, 540)</script>'
    else if (keyword === 'verify') body = '<div>安全验证</div>' + video
    else if (keyword === 'empty') body = '<div>没有找到相关作品</div>' + video
    else if (url.hostname === 'www.douyin.com' && keyword === query) body = video + video
    else if (url.hostname === 'www.xiaohongshu.com' && keyword === query) body = note
    else if (url.hostname === 'channels.weixin.qq.com') {
      body = '<article><a href="/web/pages/feed?feedId=99"><h3>无关首页推荐</h3></a></article>' +
        '<input type="search" placeholder="搜索"><main></main><script>' +
        'const field = document.querySelector("input"); field.addEventListener("keydown", event => {' +
        'if (event.key === "Enter" && field.value === ' + JSON.stringify(query) + ') document.querySelector("main").innerHTML = ' +
        JSON.stringify(channels) + '})</script>'
    }
    return new Response(body, { headers: { 'content-type': 'text/html; charset=utf-8' } })
  })
  const signal = AbortSignal.timeout(25000)
  const [dy, xhs, wx] = await Promise.all([
    searchMaterialSite('douyin', query, signal),
    searchMaterialSite('xiaohongshu', query, signal),
    searchMaterialSite('channels', query, signal),
  ])
  assert.deepEqual(dy.map(hit => [hit.title, hit.counts?.likes, hit.duration]), [['海边转场', 13000, '00:25']])
  assert.deepEqual(xhs.map(hit => [hit.kind, hit.title]), [['image', '海边日落照片']])
  assert.deepEqual(wx.map(hit => [hit.kind, hit.title, hit.duration]), [['video', '海边日落视频', '00:39']])
  for (const reason of ['login', 'verify']) {
    await assert.rejects(searchMaterialSite('douyin', reason, signal), { reason })
  }
  assert.deepEqual(await searchMaterialSite('douyin', 'empty', signal), [])
  assert.deepEqual(await searchMaterialSite('douyin', 'restoring', signal), dy)
  assert.equal(BrowserWindow.getAllWindows().length, 0, 'search windows are released')
  await verifyGuestDownloads()
  console.log('Material site tests passed. Verified bytecode, site search, sign-in recovery, verification, native downloads and cancellation.')
  app.exit(0)
}).catch(error => {
  console.error(error)
  app.exit(1)
})
