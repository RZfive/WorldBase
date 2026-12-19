import assert from 'node:assert/strict'
import test from 'node:test'
import { Readable } from 'node:stream'
import { gzipSync } from 'node:zlib'
import sharp from 'sharp'
import './register-ts-hooks.mjs'
import {
  canBrowseSource, collectionSite, detectMedia, isSocialPost, matchesSearchPage, materialKey, materialSourceUrl, metricValue, platformFor, postKind,
} from '@worldbase/creative-canvas/contracts/material-collection'
import {
  candidatesFor, combineHits, feedsFor, insightRequest, interpretPlan, localOriginal, localPlan, popularity, readInsight, resultsFor, ruleMatches, sharedLinks,
} from '../../../packages/creative-canvas/src/material-collection.ts'
import { checkedWorks } from '../src/shared/material-public-cards.ts'
import {
  allowedDestination, CollectionError, fetchMaterial, MATERIAL_LIMITS, publicMaterialUrl,
} from '../electron/main-process/material-network.ts'
const { parseMaterialPage } = await import('../electron/main-process/material-pages.ts')
const { parseMaterialResults, resultCounts, searchAddress } = await import('../electron/main-process/material-search.ts')
const { MaterialCollectorService } = await import('../electron/main-process/material-service.ts')

const url = 'https://media.example/post/42'
const xhs = 'https://www.xiaohongshu.com/explore/6600000000000000'
const dy = 'https://www.douyin.com/video/1234567890'
const page = (html, address = url) => parseMaterialPage({ url: address, type: 'text/html', data: Buffer.from(html) })
const post = (overrides = {}) => ({ url: dy, title: 'Coffee', platform: 'douyin', kind: 'video', ...overrides })

test('copied share text accepts multiple posts, punctuation and short links, never authentication data', () => {
  assert.deepEqual(sharedLinks('复制此链接 https://v.douyin.com/Abc/ 。 小红书【https://xhslink.com/a/abc】\nhttps://v.douyin.com/Abc/'), [
    'https://v.douyin.com/Abc/', 'https://xhslink.com/a/abc',
  ])
  assert.deepEqual(sharedLinks('https://user:pass@website.example/video'), [])
  assert.deepEqual(sharedLinks('v.douyin.com/post,http://xhslink.com/share'), ['https://v.douyin.com/post', 'https://xhslink.com/share'])
  assert.equal(platformFor('https://v.douyin.com/Abc/'), 'douyin')
  assert.equal(platformFor('https://www.iesdouyin.com/share/video/1234'), 'douyin')
  assert.equal(platformFor('https://weixin.qq.com/sph/example'), 'channels')
  assert.equal(platformFor('https://mp.weixin.qq.com/s/abc'), 'web')
  assert.equal(postKind('https://weixin.qq.com/sph/example'), 'video')
  assert.equal(postKind(dy), 'video')
  assert.equal(postKind(dy.replace('/video/', '/note/')), 'image')
  assert.equal(postKind(xhs), undefined)
  assert.equal(postKind('https://example.com/video/123'), undefined)
  assert.equal(platformFor('https://xiaohongshu.com.example.com/post'), 'web')
  assert.equal(materialSourceUrl(xhs + '?utm_source=feed&xsec_token=temporary'), xhs)
  assert.equal(materialSourceUrl('https://www.douyin.com/search/test?modal_id=1234567890'), dy)
  assert.equal(materialSourceUrl('https://example.org/file?vid=20&signature=temp#hi'), 'https://example.org/file?vid=20')
  assert.notEqual(materialKey(url + '?asset=1'), materialKey(url + '?asset=2'))
  assert.equal(materialKey(url + '?utm_source=wechat'), url)
})

test('follow-ups reuse a topic and only user-requested numeric thresholds can filter it', () => {
  const plan = localPlan('帮我搜索露营的爆款短视频')
  assert.deepEqual([plan.query, plan.kind, plan.platform], ['露营', 'video', 'all'])
  const follow = localPlan('只看小红书，点赞破万', plan)
  assert.deepEqual([follow.query, follow.kind, follow.platform, follow.maxSeconds, follow.heat], ['露营', 'video', 'xiaohongshu', 180, 'required'])
  assert.deepEqual(follow.minimum, { metric: 'likes', value: 10000 })
  assert.equal(localPlan('换成夜景，只看点赞破万', plan).query, '露营 夜景')
  assert.equal(localPlan('播放量超过 2.3 万', plan).minimum.value, 23000)
  assert.equal(localPlan('只看 5 千收藏以上', plan).minimum.metric, 'saves')
  assert.equal(localPlan('上班通勤', plan).query, '上班通勤')
  assert.equal(localPlan('视频号美食图片').kind, 'image')
  assert.equal(localPlan('找一些自然音效').kind, 'audio')
  const model = JSON.stringify({ query: '露营 夜景', platform: 'douyin', kind: 'all', minimum: 99999 })
  assert.equal(interpretPlan(model, follow, '只看小红书').platform, 'xiaohongshu')
  assert.equal(interpretPlan(model, follow, '夜景', 'channels').platform, 'channels')
  assert.deepEqual(interpretPlan(model, follow, '夜景').minimum, follow.minimum)
  for (const bad of ['bad', '{}', model.replace('露营', 'https://example.org'), model.replace('douyin', 'ad')]) {
    assert.equal(interpretPlan(bad, follow, '夜景'), undefined)
  }
  assert.deepEqual(feedsFor(localPlan('海浪音效')), [{ feed: 'openAudio' }])
  assert.ok(feedsFor(follow).every(feed => feed.platform === 'xiaohongshu'))
})

test('time and engagement limits apply together and do not treat unknown durations as short videos', () => {
  const plan = localPlan('只看 30 秒以内、点赞过万的', localPlan('露营'))
  assert.equal(plan.query, '露营')
  assert.equal(plan.maxSeconds, 30)
  assert.equal(localPlan('不超过 1.5 分钟的短片').maxSeconds, 90)
  const many = { likes: 11000 }
  const works = [post({ duration: '00:30', counts: many }), post({ counts: many }), post({ duration: '00:10' }),
    post({ duration: '00:31', counts: many }), post({ duration: '01:00:00', counts: many })]
  assert.deepEqual(resultsFor(works, plan, 'threshold', true), [works[0]])
  assert.equal(resultsFor(works, plan, 'all', true).length, 5)
})

test('heat uses labelled metrics only, merges permalinks, preserves unknown results for discovery', () => {
  assert.equal(metricValue('3.6 万+'), 36000)
  assert.equal(metricValue('7.8K'), 7800)
  assert.equal(metricValue('1,234'), 1234)
  assert.equal(metricValue('2026-10-03'), undefined)
  assert.deepEqual(resultCounts('2026年 03:24 · by someone'), {})
  assert.deepEqual(resultCounts('点赞：1.1万  ·  20K views · 432 收藏 · 评论 23'), { likes: 11000, views: 20000, saves: 432, comments: 23 })
  const hits = combineHits([post(), post({ url: dy + '?utm=1', counts: { likes: 9400 } }),
    post({ url: xhs, platform: 'xiaohongshu', counts: { saves: 6000 } }), post({ url, platform: 'web' })])
  assert.equal(hits.length, 3)
  assert.equal(popularity(), 0)
  assert.equal(resultsFor(hits, localPlan('coffee'), 'all', true)[0].url, xhs)
  assert.equal(resultsFor(hits, localPlan('coffee'), 'all', false)[0].url, dy)
  assert.equal(resultsFor(hits, localPlan('coffee'), 'popular', false).length, 1)
  assert.equal(resultsFor(hits, localPlan('coffee 万赞'), 'threshold', true).length, 0)
})

test('site searches use the official search surface and keep the query inside its URL component', () => {
  const q = '海边 / 夏天 & #日落'
  const dyUrl = new URL(searchAddress(q, 'site', 'douyin'))
  assert.equal(dyUrl.origin, 'https://www.douyin.com')
  assert.equal(dyUrl.pathname, '/search/' + encodeURIComponent(q))
  assert.equal(dyUrl.search, '')
  assert.equal(dyUrl.hash, '')
  assert.equal(matchesSearchPage(dyUrl.href, 'douyin', q), true)
  assert.equal(matchesSearchPage(dyUrl.href, 'douyin', '咖啡'), false)
  assert.equal(matchesSearchPage('https://www.douyin.com/', 'douyin', q), false)
  assert.equal(matchesSearchPage('https://www.douyin.com/search/%', 'douyin', q), false)
  for (const [site, route] of [['xiaohongshu', 'https://www.xiaohongshu.com/search_result/'], ['bilibili', 'https://search.bilibili.com/all']]) {
    const value = new URL(searchAddress(q, 'site', site))
    assert.equal(value.origin + value.pathname, route)
    assert.equal(value.searchParams.get('keyword'), q)
    assert.equal(matchesSearchPage(value.href, site, q), true)
    assert.equal(matchesSearchPage(value.href, site, '旧主题'), false)
    assert.equal(matchesSearchPage(value.href, 'douyin', q), false)
  }
  assert.equal(new URL(searchAddress(q, 'site', 'channels')).origin, 'https://channels.weixin.qq.com')
  for (const args of [['', 'site', 'douyin'], [q, 'site'], [q, 'site', 'web'], [q, 'openImages', 'douyin'], [q, 'unknown']]) {
    assert.throws(() => searchAddress(...args), CollectionError)
  }
})

test('interactive searches do not switch sources on login, verification or client-only pages', async () => {
  const calls = []
  const service = new MaterialCollectorService(async () => assert.fail('unexpected network fallback'), async (site, q, signal) => {
    calls.push([site, q])
    assert.equal(signal.aborted, false)
    if (q === '作品') return [post(), post({ platform: 'xiaohongshu', url: xhs }), post({ url: 'https://www.douyin.com/user/1' })]
    throw new CollectionError({ douyin: 'verify', xiaohongshu: 'login', channels: 'clientRequired' }[site])
  })
  const request = { id: 'site', type: 'search', feed: 'site', query: ' 海边 ' }
  for (const [platform, reason] of [['douyin', 'verify'], ['xiaohongshu', 'login'], ['channels', 'clientRequired']]) {
    assert.deepEqual(await service.run({ ...request, platform }), { type: 'error', reason })
  }
  assert.deepEqual(calls, [['douyin', '海边'], ['xiaohongshu', '海边'], ['channels', '海边']])
  assert.deepEqual(await service.run({ ...request, query: '作品', platform: 'douyin' }), { type: 'results', items: [post()] })
  assert.equal((await service.run({ ...request, platform: 'unknown' })).reason, 'invalid')
  assert.equal((await new MaterialCollectorService().run({ ...request, platform: 'douyin' })).reason, 'unavailable')
})

test('first-party video filters use only the platform controls and stay on the requested search', async () => {
  const options = { short: true, days: 7, page: 2 }
  const address = new URL(collectionSite('bilibili', '手冲咖啡', options))
  assert.equal(address.origin + address.pathname, 'https://search.bilibili.com/video')
  assert.equal(address.searchParams.get('duration'), '1')
  assert.equal(address.searchParams.get('page'), '2')
  assert.equal(matchesSearchPage(address.href, 'bilibili', '手冲咖啡'), true)
  const start = new Date(Number(address.searchParams.get('pubtime_begin_s')) * 1000)
  const end = new Date(Number(address.searchParams.get('pubtime_end_s')) * 1000)
  assert.equal(start.getHours(), 0)
  assert.equal(end.getHours(), 23)
  start.setDate(start.getDate() + 6)
  assert.equal(start.toDateString(), end.toDateString())
  const request = { id: 'filtered', type: 'search', feed: 'site', platform: 'bilibili', query: '手冲咖啡', filters: options }
  const service = new MaterialCollectorService(async () => assert.fail('required the interactive page'), async (site, query, signal, filters) => {
    assert.equal(site, 'bilibili')
    assert.equal(query, request.query)
    assert.equal(signal.aborted, false)
    assert.deepEqual(filters, options)
    return []
  })
  assert.equal((await service.run(request)).type, 'results')
  for (const filters of [{ days: -1 }, { days: 0 }, { days: 0.9 }, { short: 'true' }, { page: 10 }]) {
    assert.equal((await service.run({ ...request, filters })).reason, 'invalid')
  }
  assert.equal((await service.run({ ...request, platform: 'douyin' })).reason, 'invalid')
  assert.equal(isSocialPost('https://channels.weixin.qq.com/web/pages/feed'), false)
  assert.equal(isSocialPost('https://channels.weixin.qq.com/web/pages/feed?feedId=123'), true)
})

test('cancelling an in-app site search aborts the reader and discards late results', async () => {
  let readerSignal
  const service = new MaterialCollectorService(undefined, async (_site, _query, signal) => {
    readerSignal = signal
    await new Promise(done => signal.addEventListener('abort', done, { once: true }))
    return [post()]
  })
  const running = service.run({ type: 'search', id: 'tab', feed: 'site', platform: 'douyin', query: '咖啡' })
  await service.run({ type: 'cancel', id: 'tab' })
  assert.equal(readerSignal.aborted, true)
  assert.deepEqual(await running, { type: 'error', reason: 'cancelled' })
})

test('the open audio catalog keeps its public source, type and licence', () => {
  assert.equal(new URL(searchAddress('Waves', 'openAudio')).hostname, 'api.openverse.org')
  const open = { foreign_landing_url: url, creator: 'Ada', title: 'Waves', url: url + '.mp3', license: 'by', license_version: '4.0' }
  const audio = parseMaterialResults(JSON.stringify({ results: [open, { ...open, mature: true }] }), 'openAudio')
  assert.equal(audio.length, 1)
  assert.equal(audio[0].license, 'BY 4.0')
  assert.equal(audio[0].files[0].kind, 'audio')
})

test('public video search uses the plays field only, landing pages supply precise counts and no embedded player file', () => {
  const [hit] = parseMaterialResults('<div class="bili-video-card"><a href="//www.bilibili.com/video/BV1Aa111/?from=search"></a>' +
    '<h3 class="bili-video-card__info--tit">新手露营</h3><img src="//images.example/1.jpg">' +
    '<span class="bili-video-card__stats--item">13.2万</span><span class="bili-video-card__stats--item">78</span></div>', 'site', 'bilibili')
  const suggested = '<div class="bili-video-card"><a href="//www.bilibili.com/video/BV1Ab111/"></a>' +
    '<h3 class="bili-video-card__info--tit">美食挑战</h3><span class="bili-video-card__stats--item">90万</span>' +
    '<span class="bili-video-card__stats--item">888</span></div>'
  const items = parseMaterialResults(suggested, 'site', 'bilibili')
  assert.equal(ruleMatches(candidatesFor(items, localPlan('露营'))).length, 0)
  assert.equal(ruleMatches(candidatesFor(items, localPlan('美食'))).length, 1)
  assert.throws(() => parseMaterialResults('访问验证', 'site', 'bilibili'), error => error.reason === 'verify')
  assert.equal(hit.platform, 'bilibili')
  assert.deepEqual(hit.counts, { views: 132000 })
  assert.equal(hit.url, 'https://www.bilibili.com/video/BV1Aa111/')
  const full = page('<title>新手露营</title><meta name="description" content="视频播放量 132116、弹幕量 78、点赞数 5300、收藏人数 2011、转发人数 302">' +
    '<meta property="og:video:type" content="text/html"><meta property="og:video" content="/embedded-player">', hit.url)
  assert.deepEqual(full.counts, { likes: 5300, views: 132116, saves: 2011, shares: 302 })
  assert.equal(full.files.length, 0)
})

test('AI comparisons use at most six public titles and signals, never links or file handles', () => {
  const hit = post({ title: 'Morning coffee https://media.example/private', files: [{ url, kind: 'video' }], counts: { views: 240000 } })
  const request = insightRequest(Array(10).fill(hit), '这些作品有什么共同点？', true)
  assert.equal(JSON.parse(request).works.length, 6)
  assert.doesNotMatch(request, /https:|media\.example|private/)
  const answer = { observation: '一个场景', idea: '窗光', query: 'coffee window' }
  assert.deepEqual(readInsight(JSON.stringify(answer)), answer)
  assert.equal(readInsight(JSON.stringify({ ...answer, query: url })), undefined)
  assert.equal(readInsight('{"idea":42}'), undefined)
})

test('structured video, nested interactions, relative URLs and author survive resolution', () => {
  const structured = { '@context': 'https://schema.org', '@graph': [{ '@type': 'WebPage', mainEntity: {
    '@type': 'VideoObject', name: 'Ocean', author: { name: 'Alice' }, contentUrl: '/ocean.mp4', thumbnailUrl: ['cover.jpg'],
    duration: 'PT1M23S', interactionStatistic: [
      { interactionType: { '@type': 'LikeAction' }, userInteractionCount: '23456' },
      { interactionType: 'https://schema.org/WatchAction', userInteractionCount: 420000 },
    ],
  } }] }
  const hit = page('<script type="application/ld+json">' + JSON.stringify(structured) + '</script>')
  assert.equal(hit.kind, 'video')
  assert.equal(hit.title, 'Ocean')
  assert.equal(hit.author, 'Alice')
  assert.equal(hit.duration, '01:23')
  assert.equal(hit.cover, 'https://media.example/post/cover.jpg')
  assert.deepEqual(hit.files, [{ url: 'https://media.example/ocean.mp4', kind: 'video' }])
  assert.deepEqual(hit.counts, { likes: 23456, views: 420000 })
})

test('resolves albums and audio, never treats player previews or login pages as downloadable files', () => {
  const album = page('<meta property="og:title" content="夏季手帐"><meta property="og:image" content="/a.jpg">' +
    '<meta property="og:image" content="/b.jpg"><meta property="og:xhs:note_like" content="2.3万"><meta property="og:xhs:note_collect" content="4321">', xhs)
  assert.equal(album.files.length, 2)
  assert.deepEqual(album.counts, { likes: 23000, saves: 4321 })
  const video = page('<title>Short</title><meta property="og:image" content="https://preview.example/image.jpg"><video src="blob:not-a-direct-file"></video>', dy)
  assert.equal(video.kind, 'video')
  assert.equal(video.files.length, 0)
  assert.equal(page('<title>Music</title><audio><source src="song.mp3"></audio>').files[0].kind, 'audio')
  assert.equal(page('<title>Page</title><meta property="og:image" content="/site-logo.png">').files, undefined)
  assert.throws(() => page('<title>安全验证</title>'), error => error.reason === 'restricted')
  assert.throws(() => page('<script>window.__STATE__={}</script>'), error => error.reason === 'restricted')
})

test('browser capture rejects other hosts, home pages and opaque streams; only the displayed post offers a file', () => {
  const input = { url: xhs, likes: '1.7w', title: 'A note', images: ['https://img.example/1', 'blob:fake', 'https://img.example/1'] }
  const home = 'https://www.xiaohongshu.com/search_result?keyword=Ocean'
  assert.equal(canBrowseSource('http://example.org/'), false)
  assert.equal(canBrowseSource('https://www.xiaohongshu.com.example.test/explore'), false)
  assert.equal(isSocialPost(home), false)
  assert.equal(checkedWorks([input], home)[0].files, undefined)
  const cards = checkedWorks([null, input, post(), { ...input, url: home }, { ...input, url: 'file:///tmp/example' }], xhs)
  assert.equal(cards.length, 1)
  assert.equal(cards[0].counts.likes, 17000)
  assert.equal(cards[0].files.length, 1)
  assert.equal(checkedWorks([{ ...input, video: true, movie: 'blob:example' }], xhs)[0].files, undefined)
})

function response (statusCode, headers, chunks = []) {
  return Object.assign(Readable.from(chunks), { statusCode, headers })
}
const expectReason = reason => error => error instanceof CollectionError && error.reason === reason

test('public networking validates every redirect and restricts protocols, addresses, response size and compressed payloads', async () => {
  const signal = new AbortController().signal
  for (const raw of ['file:///tmp/file', 'http://localhost/test', 'https://user:auth@example.org/', 'https://example.org:8080/',
    'http://127.0.0.1/', 'https://[::1]/', 'https://[::ffff:10.0.2.3]/', 'http://169.254.169.254/', 'https://198.18.0.10/']) {
    assert.throws(() => publicMaterialUrl(raw), expectReason('invalid'))
  }
  assert.equal(allowedDestination(new URL(url), '192.168.1.1'), false)
  assert.equal(allowedDestination(new URL(url), '::ffff:198.18.0.10'), false)
  assert.equal(allowedDestination(new URL(url), '1.1.1.1'), true)
  await assert.rejects(fetchMaterial(url, 'resolve', signal, async () => response(302, { location: 'http://127.0.0.1/' })), expectReason('invalid'))
  await assert.rejects(fetchMaterial(url, 'resolve', signal, async () => response(301, { location: 'http://public.example/' })), expectReason('restricted'))
  await assert.rejects(fetchMaterial(url, 'resolve', signal, async () => response(302, { location: '/loop' })), expectReason('unavailable'))
  await assert.rejects(fetchMaterial(url, 'download', signal, async () => response(200, { 'content-length': MATERIAL_LIMITS.download + 1 })), expectReason('tooLarge'))
  await assert.rejects(fetchMaterial(url, 'resolve', signal, async () => response(200, { 'content-encoding': 'gzip' },
    [gzipSync(Buffer.alloc(MATERIAL_LIMITS.resolve + 1))])), expectReason('tooLarge'))
  await assert.rejects(fetchMaterial(url, 'resolve', signal, async () => response(200, { 'content-type': 'application/vnd.apple.mpegurl' })), expectReason('unsupported'))
  const result = await fetchMaterial(url, 'resolve', signal, async target => target.href === url ? response(302, { location: '/posts/1' }) :
    response(200, { 'content-type': 'text/html' }, [Buffer.from('<title>Title</title>')]))
  assert.equal(result.url, 'https://media.example/posts/1')
})

test('service validates media signatures, decodes thumbnails, hashes actual bytes and suppresses internal errors', async () => {
  const png = await sharp({ create: { width: 800, height: 500, channels: 3, background: '#4b59ab' } }).png().toBuffer()
  assert.equal(detectMedia(png), 'image/png')
  const service = new MaterialCollectorService(async input => {
    if (input.endsWith('failed')) throw new Error('internal details')
    return { url: input, type: 'image/png', data: input.endsWith('bad') ? Buffer.from('<html>Login</html>') : png }
  })
  const run = (type, target = url) => service.run({ id: crypto.randomUUID(), type, url: target })
  assert.equal((await run('resolve')).page.kind, 'image')
  const file = await run('download')
  assert.equal(file.bytes.byteLength, png.byteLength)
  assert.equal(file.digest.length, 64)
  assert.equal(file.digest, (await run('download', url + '?other=1')).digest)
  const supplied = await localOriginal(new File([png], 'input.mp4', { type: 'video/mp4' }))
  assert.equal(supplied.mime, 'image/png')
  assert.equal(supplied.digest, file.digest, 'same bytes from disk and the web must deduplicate')
  assert.equal((await localOriginal(new File(['<html>broken</html>'], 'art.jpg'))).reason, 'unsupported')
  assert.equal((await localOriginal({ size: MATERIAL_LIMITS.download + 1 })).reason, 'tooLarge')
  const preview = await run('thumbnail')
  assert.equal(preview.mime, 'image/jpeg')
  assert.equal((await sharp(preview.bytes).metadata()).width, 540)
  assert.deepEqual(await run('download', url + '/bad'), { type: 'error', reason: 'unsupported' })
  assert.deepEqual(await run('download', url + '/failed'), { type: 'error', reason: 'unavailable' })
  assert.deepEqual(await run('history'), { type: 'error', reason: 'invalid' })
  assert.deepEqual(await service.run({ id: '1', type: 'search', query: 'a', feed: 'unknown' }), { type: 'error', reason: 'invalid' })
})

test('request cancellation is scoped to its id and abortAll releases the rest', async () => {
  const service = new MaterialCollectorService(async (_input, _type, signal) => new Promise((_, reject) => {
    signal.addEventListener('abort', () => reject(signal.reason), { once: true })
  }))
  const run = id => service.run({ id, url, type: 'download' })
  const first = run('a')
  const second = run('b')
  assert.equal((await run('a')).reason, 'busy')
  await service.run({ type: 'cancel', id: 'a' })
  assert.equal((await first).reason, 'cancelled')
  assert.equal((await run('b')).reason, 'busy')
  service.abortAll()
  assert.equal((await second).reason, 'cancelled')
})

test('browser-delivered files follow the same media, size, cancellation and deduplication checks', async () => {
  const png = await sharp({ create: { width: 16, height: 9, channels: 3, background: '#336699' } }).png().toBuffer()
  let type = 'image/png'
  let data = png
  let calls = 0
  const site = { type: 'siteDownload', guestId: 4, id: 'native', source: xhs }
  const service = new MaterialCollectorService(
    async (target, purpose) => {
      assert.equal(target, url)
      assert.equal(purpose, 'download')
      return { url: target, type, data }
    }, undefined, async (input, signal) => {
      calls++
      assert.deepEqual(input, site)
      assert.equal(signal.aborted, false)
      return { type, data, url: input.source }
    })
  for (const override of [{ guestId: 0 }, { guestId: 0.5 }, { source: url }, { source: 'https://www.douyin.com/' }]) {
    assert.deepEqual(await service.run({ ...site, ...override }), { type: 'error', reason: 'invalid' })
  }
  assert.equal(calls, 0)
  const file = await service.run(site)
  assert.equal(file.mime, 'image/png')
  assert.equal(file.digest, (await service.run({ type: 'download', id: 'link', url })).digest)
  assert.deepEqual(Object.keys(file).sort(), ['bytes', 'digest', 'mime', 'type'])
  type = 'text/html'
  assert.deepEqual(await service.run(site), { type: 'error', reason: 'unsupported' })
  type = 'video/mp4'
  data = Buffer.from('<html>access denied</html>')
  assert.deepEqual(await service.run(site), { type: 'error', reason: 'unsupported' })
  data = png.subarray(0, 14)
  assert.deepEqual(await service.run(site), { type: 'error', reason: 'unsupported' })
  const waiting = new MaterialCollectorService(undefined, undefined, async (_, signal) =>
    new Promise((_, reject) => signal.addEventListener('abort', () => reject(signal.reason), { once: true })))
  const pending = waiting.run(site)
  await waiting.run({ type: 'cancel', id: site.id })
  assert.deepEqual(await pending, { type: 'error', reason: 'cancelled' })
})

test('publisher download links outrank previews, and the attribution travels separately from the delivery URL', () => {
  const html = '<meta property="og:type" content="video.other"><title>授权短片</title>' +
    '<meta name="author" content="工作室"><link rel="license" href="https://creativecommons.org/licenses/by-nc-nd/4.0/?ref=test">' +
    '<nav><a download href="/other.mp4">Other</a></nav><a download href="file:///hidden.mp4">Ignore</a>' +
    '<a download="poster.jpg" href="/jpg">封面</a><video src="/preview.mp4"></video>' +
    '<a download="original.mp4" href="/export?work=4&amp;temporary=signed">下载原件</a>'
  const hit = page(html)
  assert.equal(hit.author, '工作室')
  assert.equal(hit.license, 'CC BY-NC-ND 4.0')
  assert.deepEqual(hit.files, [{ url: 'https://media.example/export?work=4&temporary=signed', kind: 'video' }])
  const image = page('<title>Photo</title><script type="application/ld+json">' +
    JSON.stringify({ '@type': 'ImageObject', name: 'Photo', license: { name: 'For personal use only' }, contentUrl: '/preview.jpg' }) +
    '</script><a download type="image/jpeg" href="/delivery">Original</a>')
  assert.equal(image.license, 'For personal use only')
  assert.deepEqual(image.files, [{ url: 'https://media.example/delivery', kind: 'image' }])
  const audio = page('<title>Audio</title><a download href="/original.wav">授权下载</a>')
  assert.equal(audio.files[0].kind, 'audio')
  assert.equal(page('<title>Video</title><a download href="/playlist.m3u8">playlist</a>').files, undefined)
})

test('import can consume a single-use file entirely on the first response while keeping HTML bounded', async () => {
  const png = await sharp({ create: { width: 100, height: 100, channels: 3, background: '#123456' } }).png().toBuffer()
  const media = Buffer.concat([png, Buffer.alloc(MATERIAL_LIMITS.resolve)])
  const signal = AbortSignal.timeout(1500)
  let used = false
  const direct = new MaterialCollectorService((address, purpose, token) => fetchMaterial(address, purpose, token, async () => {
    if (used) return response(403, {})
    used = true
    return response(200, { 'content-type': 'application/octet-stream', 'content-length': media.length }, [media.subarray(0, 1200), media.subarray(1200)])
  }))
  const result = await direct.run({ type: 'resolve', id: 'authorized', includeFile: true, url: url + '?temporary=1' })
  assert.equal(result.type, 'page')
  assert.equal(result.page.cover, undefined)
  assert.equal(result.page.files, undefined)
  assert.equal(result.file.mime, 'image/png')
  assert.equal(result.file.bytes.length, media.length)
  assert.equal(result.file.digest.length, 64)
  assert.equal(materialSourceUrl(result.page.url), url)
  assert.equal((await direct.run({ type: 'download', id: 'again', url })).reason, 'restricted')
  await assert.rejects(fetchMaterial(url, 'import', signal, async () =>
    response(200, { 'content-type': 'text/html', 'content-length': media.length }, [media])), expectReason('tooLarge'))
})
