import assert from 'node:assert/strict'
import { fileURLToPath } from 'node:url'

// The browser test uses the real library, provider selection, IndexedDB and
// object URLs. Only the networks are replaced with deterministic responses.
export function installCollectionFixture () {
  const state = window.__collectionTest = { queries: [], reviews: [], art: [], calls: [], feeds: [] }
  const external = window.electronAPI.openExternalUrl
  window.electronAPI.openExternalUrl = async value => {
    if (!value.startsWith('https://www.xiaohongshu.com/explore/')) return external?.(value) ?? { ok: false }
    state.source = value
    return { ok: true }
  }
  const prompt = window.electronAPI.requestCanvasText
  window.electronAPI.requestCanvasText = async request => {
    if (request.instruction.startsWith('Compare media titles')) {
      state.analysis = JSON.parse(request.input)
      return { ok: true, text: JSON.stringify({
        observation: '标题把具体场景和拍摄手法放在一起，能让人快速判断是否值得收藏。',
        idea: '用一束窗光串起一天，分别记录玻璃、咖啡和车窗上的反射。',
        query: '窗光 反射 电影感',
      }) }
    }
    if (request.instruction.startsWith('Review search results')) {
      const review = JSON.parse(request.input)
      state.reviews.push(review)
      const matches = review.works.map(item => ({
        id: item.id, score: item.title.includes('测试无关') ? 0 : item.title.startsWith('跟着') ? 97 : item.title.startsWith('只用') ? 95 : 89,
        reason: item.kind === 'video' ? '镜头随光线变化，适合观察构图' : '画面明暗对照突出主体',
      }))
      return { ok: true, text: JSON.stringify(matches) }
    }
    if (!request.instruction.startsWith('Plan a first-party media search')) return prompt(request)
    const input = JSON.parse(request.input)
    state.queries.push(input)
    if (input.request.includes('降级')) return { ok: false, error: 'Test outage' }
    if (input.request.includes('登录测试')) return { ok: true, text: JSON.stringify({ query: '登录测试', kind: 'all' }) }
    return { ok: true, text: JSON.stringify({ query: '短片 光影 构图', platform: input.platform || 'all', kind: 'all' }) }
  }
  const video = (id, title, author, likes, art, views) => ({
    url: 'https://www.douyin.com/video/' + id, title, author, kind: 'video', platform: 'douyin',
    cover: 'https://preview.example/' + art, counts: { likes, views }, duration: '00:3' + art,
  })
  const photo = (id, title, author, likes, art) => ({
    url: 'https://www.xiaohongshu.com/explore/' + id, title, author, kind: 'image', platform: 'xiaohongshu',
    cover: 'https://preview.example/' + art, counts: { likes }, files: [{ url: 'https://media.example/' + art, kind: 'image' }],
  })
  const hits = [
    video(191, '跟着光线去旅行，海边列车的夏日转场', '沿海放映室', 26800, 0, 361000),
    photo('6700000000000000', '只用一扇窗，拍出香氛广告里的光影', '光影笔记', 18500, 2),
    { ...video(311, '一杯咖啡的时间，记录街角小店的清晨', '早安日记', 8900, 1, 124000), url: 'https://weixin.qq.com/sph/abc', platform: 'channels' },
    photo('6700000000000001', '在山谷等一场月升，冷暖色的电影感构图', '蓝调时刻', 5700, 3),
    video(192, '玻璃和倒影的微距镜头，收好这组布光思路', '静物工作室', 2900, 2, 26000),
    photo('6700000000000002', '夏日车厢里的风，整理了四个旅行灵感', '旅行手札', 1200, 0),
    video(999, '测试无关的高播放推荐', '推荐', 5000000, 1, 9000000),
  ].map(item => ({ ...item, description: '短片光影与构图' }))
  window.electronAPI.collectMaterial = async req => {
    state.calls.push(req.type)
    if (req.type === 'search') {
      state.feeds.push({ feed: req.feed, platform: req.platform })
      if (req.query.includes('登录测试')) {
        if (state.holdSite === req.platform) await new Promise(resolve => { state.resumeSite = resolve })
        if (state.signedIn !== 'all' && state.signedIn !== req.platform) return { type: 'error', reason: 'login' }
        const work = req.platform === 'douyin' ? hits[0] : hits[1]
        return { type: 'results', items: [{ ...work, title: '登录测试的搜索结果' }] }
      }
      const items = req.query.includes('降级') ? [] : hits.filter(hit => hit.platform === req.platform)
      return { type: 'results', items: structuredClone(items) }
    }
    if (req.type === 'resolve') {
      if (req.url.includes('blocked') || req.url === hits[0].url) return { type: 'error', reason: 'restricted' }
      return { type: 'page', page: { ...hits[1], url: req.url, files: [{ url: 'https://media.example/2', kind: 'image' }] } }
    }
    if (req.type === 'cancel') return { type: 'error', reason: 'cancelled' }
    const index = Number(req.url.slice(-1))
    const bytes = new Uint8Array(await (await fetch(state.art[index])).arrayBuffer())
    return { type: 'file', mime: 'image/jpeg', digest: String(index).repeat(64), bytes }
  }
}

export async function verifyMaterialCollection ({ evaluate, clickElement, waitFor, call, capturePolish, fileChooserEvents, pause }) {
  const query = selector => 'document.querySelector(' + JSON.stringify(selector) + ')'
  const click = selector => clickElement(query(selector))
  const count = selector => 'document.querySelectorAll(' + JSON.stringify(selector) + ').length'
  const input = async value => {
    await evaluate("(() => { const field = document.querySelector('.collection-input'); field.value = " + JSON.stringify(value) +
      "; field.dispatchEvent(new Event('input', { bubbles: true })) })()")
    await click('.collection-submit')
  }
  const choosePhoto = async () => {
    const before = fileChooserEvents.length
    await call('Page.enable')
    await call('Page.setInterceptFileChooserDialog', { enabled: true })
    try {
      await click('.attach-original')
      for (let i = 0; i < 20 && before === fileChooserEvents.length; i++) await pause(50)
      assert.equal(fileChooserEvents.length, before + 1, 'local original picker should open once')
      const photo = fileURLToPath(new URL('../../../packages/creative-canvas/src/ui/artwork/cafe.jpg', import.meta.url))
      await call('DOM.setFileInputFiles', { backendNodeId: fileChooserEvents.at(-1).backendNodeId, files: [photo] })
    } finally { await call('Page.setInterceptFileChooserDialog', { enabled: false }) }
  }
  const size = (width, height) => call('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: 1, mobile: false })
  const theme = await evaluate('document.documentElement.dataset.theme')
  const setTheme = value => evaluate('document.documentElement.dataset.theme=' + JSON.stringify(value))
  await setTheme('light')
  await size(1280, 840)
  await capturePolish('collection-entry')
  await click('.canvas-assets .lib-collect')
  await waitFor("document.activeElement.matches('.collection-input')")
  await evaluate("window.__collectionTest.art = [...document.querySelectorAll('.example img')].map(img => img.src)")
  await capturePolish('collection-home')
  await size(360, 760)
  await capturePolish('collection-compact')
  assert.ok(await evaluate("document.querySelector('.composer-controls').scrollWidth <= document.querySelector('.composer-controls').clientWidth + 1"))
  await size(1280, 840)
  await click('.example')
  assert.ok(await evaluate("document.querySelector('.collection-input').value.includes('海边')"))
  await evaluate("document.querySelector('.collection-input').dispatchEvent(new KeyboardEvent('keydown',{key:'Enter',isComposing:true,bubbles:true}))")
  assert.equal(await evaluate('window.__collectionTest.queries.length'), 0, 'IME composition should not submit')
  await input('帮我搜集电影感素材，想参考光影和构图')
  await waitFor(count('.work-card .loaded') + ' >= 3')
  assert.equal(await evaluate(count('.work-card')), 6)
  assert.equal(await evaluate(count('.work-card .hot')), 0, 'relevance is the default')
  assert.equal(await evaluate(count('.work-card .review-reason')), 6)
  assert.equal(await evaluate("window.__collectionTest.reviews[0].works.length"), 7)
  assert.equal(await evaluate("document.querySelector('.works').innerText.includes('测试无关')"), false, 'a rejected high-play work stays hidden')
  assert.equal(await evaluate("JSON.stringify(window.__collectionTest.reviews).includes('counts')"), false)
  assert.ok(await evaluate("window.__collectionTest.feeds.filter(f=>f.platform).every(f=>f.feed==='site')"))
  await capturePolish('collection-results')
  await evaluate("(() => { const s = document.querySelector('select.format-filter'); s.value = 'video'; s.dispatchEvent(new Event('change',{ bubbles:true })) })()")
  await waitFor(count('.work-card') + ' === 3')
  await evaluate("(() => { const s = document.querySelector('select.format-filter'); s.value = 'all'; s.dispatchEvent(new Event('change',{ bubbles:true })) })()")
  await waitFor(count('.work-card') + ' === 6')
  await setTheme('dark')
  await capturePolish('collection-dark')
  await size(560, 780)
  await capturePolish('collection-narrow')
  assert.equal(await evaluate("document.querySelector('.material-collector').scrollWidth <= document.querySelector('.material-collector').clientWidth + 1"), true)
  await setTheme('light')
  await size(1280, 840)
  await click('.analyze-works')
  await waitFor(query('.idea-query'))
  assert.equal(await evaluate('window.__collectionTest.analysis.works.length'), 6)
  assert.equal(await evaluate("JSON.stringify(window.__collectionTest.analysis).includes('https:')"), false)
  await capturePolish('collection-analysis')
  await click('.idea-query')
  assert.equal(await evaluate("document.querySelector('.collection-input').value"), '窗光 反射 电影感')
  await click('[data-filter="popular"]')
  await waitFor(count('.work-card') + ' === 3')
  await input('只看小红书，点赞破万')
  await waitFor(count('.work-card') + ' === 1 && ' + query('[data-site="xiaohongshu"]') + ".getAttribute('aria-pressed') === 'true'")
  assert.equal(await evaluate('window.__collectionTest.queries[1].previous.query'), '短片 光影 构图')
  await click('[data-filter="ready"]')
  assert.equal(await evaluate(count('.work-card')), 1, 'direct import and engagement limits combine')
  await click('[data-filter="threshold"]')
  await waitFor(count('.work-card') + ' === 3')
  await click('.work-card:nth-child(1) .pick')
  await click('.work-card:nth-child(2) .pick')
  await waitFor(count('.work-card.marked') + ' === 2')
  await click('.import-selection')
  await waitFor(count('.work-card .saved') + ' === 2')
  await capturePolish('collection-batch')
  await input('分享作品 https://www.xiaohongshu.com/explore/6700000000000000?utm_source=copy ，https://weixin.qq.com/sph/blocked。')
  await waitFor(query('.batch-toolbar') + "?.textContent.includes('重复 1') && " + query('.failed') + "?.textContent.includes('需登录')")
  assert.equal(await evaluate('window.__collectionTest.queries.length'), 2, 'links bypass the language model')
  await click('.reveal-imported')
  await waitFor(query('.lib-collected') + "?.getAttribute('aria-pressed') === 'true' && " + count('.canvas-assets .lib-extra-preview img') + ' === 2')
  await capturePolish('collection-library')
  for (let remaining = 1; remaining >= 0; remaining--) {
    await click('.canvas-assets .lib-extra-preview')
    await waitFor(query('.lib-source') + ' && ' + query('.lib-media-lightbox .lib-lightbox-subtitle') + "?.textContent.includes('小红书')")
    await click('.lib-source')
    assert.match(await evaluate('window.__collectionTest.source'), /^https:\/\/www\.xiaohongshu\.com\/explore\/[\da-f]+$/)
    await evaluate('(() => {const backup = window.confirm; window.confirm = () => { window.confirm = backup; return true }})()')
    await click('.lib-media-remove')
    await waitFor(count('.canvas-assets .lib-extra-preview img') + ' === ' + remaining)
  }
  await click('.canvas-assets .lib-collect')
  await click('.previous-turn .reply button')
  await waitFor(query('.work-card .import-hit'))
  await click('.work-card .import-hit')
  await waitFor(query('.work-card .save-cover'))
  assert.equal(await evaluate(count('.work-card .saved')), 0)
  assert.ok(await evaluate(query('.platform-download') + "?.textContent.includes('平台下载')"))
  await capturePolish('collection-restricted')
  await choosePhoto()
  await waitFor(query('.work-card .failed') + "?.textContent.includes('类型不符')")
  assert.equal(await evaluate(count('.work-card .saved')), 0, 'do not treat an image as the original movie')
  await click('.work-card .save-cover')
  await waitFor(query('.work-card .failed') + "?.textContent.includes('封面已入库')")
  await click('.reveal-imported')
  await waitFor(query('.lib-extra-preview .lib-badge') + "?.textContent.includes('封面')")
  await click('.canvas-assets .lib-extra-preview')
  await waitFor(query('.lib-media-remove'))
  await evaluate('(() => {const backup = window.confirm; window.confirm = () => { window.confirm = backup; return true }})()')
  await click('.lib-media-remove')
  await waitFor('!' + query('.lib-collected'))
  await click('.canvas-assets .lib-collect')
  await input('https://www.xiaohongshu.com/explore/6700000000000008?blocked=1')
  await waitFor(query('.attach-original'))
  const requests = await evaluate('window.__collectionTest.calls.length')
  await choosePhoto()
  await waitFor(query('.work-card .saved') + ' && ' + query('.work-card img.loaded') + '?.naturalWidth > 0')
  assert.equal(await evaluate('window.__collectionTest.calls.length'), requests, 'local originals stay on the device')
  await click('.reveal-imported')
  await waitFor(query('.lib-extra-preview .lib-badge') + "?.textContent.includes('本地原件')")
  await capturePolish('collection-original')
  await click('.canvas-assets .lib-extra-preview')
  await waitFor(query('.lib-source'))
  await click('.lib-source')
  assert.equal(await evaluate('window.__collectionTest.source'), 'https://www.xiaohongshu.com/explore/6700000000000008')
  await evaluate('(() => {const backup = window.confirm; window.confirm = () => { window.confirm = backup; return true }})()')
  await click('.lib-media-remove')
  await waitFor('!' + query('.lib-collected'))
  await click('.canvas-assets .lib-collect')
  await input('https://www.xiaohongshu.com/explore/6700000000000009?blocked=1')
  await waitFor(query('.attach-link'))
  const plansBeforeLink = await evaluate('window.__collectionTest.queries.length')
  await click('.attach-link')
  await waitFor("document.activeElement.matches('.download-link input')")
  const setLink = value => evaluate("(() => { const field = document.querySelector('.download-link input'); field.value = " +
    JSON.stringify(value) + "; field.dispatchEvent(new Event('input', { bubbles: true })) })()")
  await setLink('http://example.org/1')
  assert.ok(await evaluate(query('.download-link [type=submit]') + '.disabled'))
  await setLink('https://media.example/works?temporary=1')
  await capturePolish('collection-direct')
  await size(390, 844)
  await waitFor(query('.download-link') + '.getBoundingClientRect().right <= 390')
  assert.ok(await evaluate(query('.download-link input') + '.offsetWidth > 100'))
  await capturePolish('collection-direct-compact')
  await size(1280, 840)
  await click('.download-link [type=submit]')
  await waitFor(query('.work-card .saved') + ' && ' + query('.work-card img.loaded') + '?.naturalWidth > 0')
  assert.equal(await evaluate('window.__collectionTest.queries.length'), plansBeforeLink)
  assert.equal(await evaluate(count('.download-link')), 0)
  await click('.reveal-imported')
  await waitFor(query('.lib-extra-preview .lib-badge') + "?.textContent.includes('授权链接')")
  await click('.canvas-assets .lib-extra-preview')
  await waitFor(query('.lib-source'))
  await click('.lib-source')
  assert.equal(await evaluate('window.__collectionTest.source'), 'https://www.xiaohongshu.com/explore/6700000000000009')
  await evaluate('(() => {const backup = window.confirm; window.confirm = () => { window.confirm = backup; return true }})()')
  await click('.lib-media-remove')
  await waitFor('!' + query('.lib-collected'))
  await click('.canvas-assets .lib-collect')
  await click('.new-session')
  await waitFor(query('.examples'))
  await input('只看抖音和小红书，登录测试')
  await waitFor(count('.site-action') + ' === 2 && ' + query('.empty-state'))
  assert.ok(await evaluate("document.querySelector('.site-action').textContent.includes('登录')"))
  await waitFor(query('.refresh-results') + '?.disabled === false')
  await capturePolish('collection-login')
  await size(390, 844)
  await waitFor(query('.refresh-results') + '.getBoundingClientRect().right <= 390')
  assert.ok(await evaluate(query('.refresh-results') + '.offsetWidth >= 40'))
  await capturePolish('collection-login-compact')
  await size(1280, 840)
  const plans = await evaluate('window.__collectionTest.queries.length')
  await evaluate("window.__collectionTest.signedIn = 'douyin'")
  await click('.refresh-results')
  await waitFor(count('.site-action') + ' === 1 && ' + query('.work-card') + "?.textContent.includes('登录测试的搜索结果')")
  assert.equal(await evaluate('window.__collectionTest.queries.length'), plans, 'refresh keeps the plan')
  assert.equal(await evaluate(count('.turns article.turn')), 1, 'refresh keeps the conversation')
  assert.ok(await evaluate(query('.site-action') + ".textContent.includes('小红书')"))
  await click('.work-card .pick')
  await click('.refresh-results')
  await waitFor(query('.refresh-results') + '?.disabled === false')
  assert.equal(await evaluate(query('.work-card .pick') + ".getAttribute('aria-pressed')"), 'true')
  await capturePolish('collection-refreshed')
  // The UI harness renders an inert webview. Site login and the real
  // guest download path are exercised separately by test:material-sites.
  await click('[data-action-site=xiaohongshu]')
  await waitFor(query('.source-browser .refresh-page'))
  const beforeReturn = await evaluate('window.__collectionTest.feeds.length')
  await evaluate("window.__collectionTest.signedIn = 'xiaohongshu'")
  await click('.source-close')
  await waitFor(count('.work-card') + ' === 2 && ' + count('.site-action') + ' === 0')
  assert.equal(await evaluate('window.__collectionTest.queries.length'), plans)
  assert.ok(await evaluate('window.__collectionTest.feeds.slice(' + beforeReturn + ').every(f=>f.platform==="xiaohongshu")'))
  assert.equal(await evaluate(count('.work-card.marked')), 1)
  await capturePolish('collection-return')

  await click('.new-session')
  await evaluate("window.__collectionTest.holdSite = 'xiaohongshu'")
  await input('只看抖音和小红书，登录测试')
  await waitFor(query('[data-action-site=douyin]') + ' && window.__collectionTest.resumeSite !== undefined')
  await click('[data-action-site=douyin]')
  await click('.source-close')
  await waitFor(query('.source-status') + "?.textContent.includes('等待刷新')")
  assert.equal(await evaluate(count('[data-action-site=douyin]')), 0, 'do not ask the user to sign in while waiting to refresh')
  await evaluate("Object.assign(window.__collectionTest,{signedIn:'all', holdSite:null}).resumeSite()")
  await waitFor(count('.work-card') + ' === 2 && ' + query('.refresh-results') + '?.disabled === false')
  assert.equal(await evaluate(count('.turns article.turn')), 1)
  await input('降级测试')
  await waitFor(query('.fallback') + ' && ' + query('.empty-state'))
  await click('.collection-back')
  await call('Emulation.clearDeviceMetricsOverride')
  await setTheme(theme)
  await waitFor(query('.canvas-assets .lib-card') + '?.offsetWidth')
  assert.equal(await evaluate(count('.material-collector')), 0, 'the cached collector does not intercept other studio controls')
  console.log('Material discovery: follow-ups, analysis, heat, batch import, deduplication, attribution, covers, local originals, authorized links, login refresh and fallback passed')
}
