import assert from 'node:assert/strict'
import test from 'node:test'
import type { MaterialHit } from './contracts/material-collection.ts'
import {
  candidatesFor, feedsFor, focusedQuery, interpretPlan, localPlan, matchesLimits, minimums, publicAgeDays,
  readReview, requestedLimits, resultsFor, reviewRequest, ruleMatches, topicTerms,
} from './material-collection.ts'
import { askWithin, discover, refilterTurn, type CollectionTurn, type Send } from './material-discovery.ts'

function work (id: number, title: string, details: Partial<MaterialHit> = {}): MaterialHit {
  return { title, url: 'https://www.douyin.com/video/' + id, platform: 'douyin', kind: 'video', description: '作品介绍', ...details }
}
function turn (message: string): CollectionTurn {
  return { id: '1', message, plan: localPlan(message), method: 'ai', stage: 'planning', sources: [],
    hits: [], inspected: 0, reviewed: 0, visual: 0, reviewTotal: 0 }
}
const verdict = (id: number, score = 90, reason = '画面与描述一致') => ({ id, score, reason })
const signal = new AbortController().signal
const noNetwork: Send = async () => assert.fail('no network request expected')

test('colloquial requests separate the scene from time, interaction and negative conditions', () => {
  const plan = localPlan('给我找抖音上最近十四天的奶茶店制作过程短视频，三十秒以内，点赞过两万，不要出现人物')
  assert.equal(plan.query, '奶茶店制作过程')
  assert.equal(plan.maxDays, 14)
  assert.equal(plan.maxSeconds, 30)
  assert.deepEqual(plan.minimum, { metric: 'likes', value: 20000 })
  assert.deepEqual(plan.exclude, ['人物'])
  assert.equal(localPlan('最近七天的上海夜景').maxDays, 7)
  assert.equal(localPlan('抖音上海夜景').query, '上海夜景')
  assert.equal(localPlan('热度比较高的咖啡，尽量30秒以内').heat, 'required')
  assert.equal(localPlan('最好是高赞的旅行转场').heat, 'prefer')
  assert.equal(localPlan('音乐节海报图片').kind, 'image')
  assert.equal(localPlan('不要求是爆款，想看看小红书上猫咪跳舞的视频，不要搞笑剪辑').query, '猫咪跳舞')
})

test('the user controls scope, including multiple platforms, refinements and new topics', () => {
  const previous = localPlan('帮我找最近一周的户外搭帐篷短视频，不要综艺')
  const subset = localPlan('只看抖音和小红书，点赞破万', previous)
  assert.deepEqual(feedsFor(subset), [
    { feed: 'site', platform: 'douyin' }, { feed: 'site', platform: 'xiaohongshu' },
  ])
  assert.deepEqual(subset.exclude, ['综艺'])
  assert.equal(subset.query, '户外搭帐篷')
  assert.equal(subset.maxDays, 7)
  assert.equal(subset.maxSeconds, 180)
  const fresh = localPlan('只看抖音和小红书的咖啡店日常 Vlog', previous)
  assert.equal(fresh.query, '咖啡店日常 Vlog')
  assert.equal(fresh.maxDays, undefined)
  assert.equal(fresh.exclude, undefined)
  assert.equal(feedsFor(localPlan('只看视频号的咖啡店日常')).at(0)?.platform, 'channels')
  assert.deepEqual(feedsFor(localPlan('全部平台', subset)).map(f => f.platform), ['douyin', 'xiaohongshu', 'channels', 'bilibili'])
  assert.ok(!feedsFor(localPlan('露营视频，不要B站')).some(f => f.platform === 'bilibili'))
  assert.deepEqual(feedsFor(localPlan('夜景图片')), [
    { feed: 'site', platform: 'douyin' }, { feed: 'site', platform: 'xiaohongshu' }, { feed: 'openImages' },
  ])
})

test('popularity is opt-in, preferences are not requirements and thresholds combine', () => {
  for (const text of ['海边', '海边，不一定是爆款', '不一定要热门的海边', '海边，热度无所谓', '海边，不用看热度']) {
    const plan = localPlan(text)
    assert.equal(plan.query, '海边')
    assert.equal(plan.heat, undefined)
    assert.equal(requestedLimits(plan), false)
  }
  const prefer = localPlan('海边，高赞优先')
  assert.equal(prefer.heat, 'prefer')
  assert.equal(matchesLimits(work(1, '海边'), prefer), true)
  const hot = localPlan('高赞海边视频')
  assert.equal(hot.heat, 'required')
  assert.equal(matchesLimits(work(1, '海边', { counts: { views: 1000000 } }), hot), false)
  assert.equal(matchesLimits(work(1, '海边', { counts: { likes: 10000 } }), hot), true)
  assert.equal(localPlan('不一定是爆款', hot).heat, undefined)
  const plan = localPlan('抖音最近7天，30秒以内，点赞1万以上，收藏超过5000的海边短视频，不要广告和课程')
  assert.equal(plan.query, '海边')
  assert.deepEqual(plan.exclude, ['广告', '课程'])
  assert.deepEqual(minimums(plan), [{ metric: 'likes', value: 10000 }, { metric: 'saves', value: 5000, exclusive: true }])
  const edge = work(1, '海边', { counts: { views: 10000 } })
  assert.equal(matchesLimits(edge, localPlan('海边视频，播放量超过1万')), false)
  assert.equal(matchesLimits(edge, localPlan('海边视频，播放量至少1万')), true)
  assert.equal(matchesLimits(edge, localPlan('海边视频，播放量>=10000')), true)
  assert.equal(matchesLimits(edge, localPlan('海边视频，播放量>10000')), false)
  const ok = work(1, '海边', { duration: '00:30', published: '3小时前', counts: { likes: 12345, saves: 5001 } })
  assert.equal(matchesLimits(ok, plan), true)
  for (const changed of [{ duration: undefined }, { duration: '00:31' }, { published: '8天前' }, { published: undefined },
    { counts: { likes: 40000 } }, { counts: { saves: 0, likes: 99999 } }]) assert.equal(matchesLimits({ ...ok, ...changed }, plan), false)
  assert.equal(publicAgeDays('1周前'), 7)
  assert.equal(publicAgeDays('2026-02-30'), undefined)
  assert.equal(publicAgeDays('12-31', new Date(2026, 0, 1).getTime()), 1)
})

test('a model cannot change hard limits, take the search off site or drop the requested technique', () => {
  const plan = localPlan('抖音30秒内的海边转场视频，不要教程')
  const answer = { query: '海边 旅行 转场', kind: 'image', concepts: ['海边', '转场', 'https://invalid.example'],
    platform: 'bilibili', minimum: 10, maxSeconds: 99, heat: 'required', exclude: ['旅行'], alternative: '海边转场教程' }
  const parsed = interpretPlan(JSON.stringify(answer), plan, '抖音30秒内的海边转场视频，不要教程')
  assert.equal(parsed?.query, '海边 旅行 转场')
  assert.equal(parsed?.platform, 'douyin')
  assert.equal(parsed?.kind, 'video')
  assert.equal(parsed?.maxSeconds, 30)
  assert.deepEqual(parsed?.concepts, ['海边', '转场'])
  assert.deepEqual(parsed?.exclude, ['教程'])
  assert.equal(parsed?.heat, undefined)
  assert.equal(parsed?.alternative, undefined)
  assert.equal(parsed?.minimum, undefined)
  assert.equal(interpretPlan(JSON.stringify({ ...answer, query: '沙滩转场' }), plan, plan.query)?.query, '沙滩转场')
  for (const query of ['海边', '雪山旅行转场', '海边转场教程', 'site:example.org 海边转场', '手冲咖啡', 'https://example.org']) {
    assert.equal(interpretPlan(JSON.stringify({ ...answer, query }), plan, plan.query), undefined)
  }
  assert.deepEqual(topicTerms('手冲咖啡 拉花'), ['手冲', '咖啡', '拉花'])
  assert.equal(focusedQuery(localPlan('B站60秒内的手冲咖啡教程')), '手冲咖啡 教程')
})

test('broad signals, a huge audience and off-topic suggestions cannot satisfy core content requirements', () => {
  const plan = localPlan('不要教程的海边旅行转场短视频')
  const hits = [
    work(1, '海岸旅行转场'), work(2, '海边旅拍转场教学'), work(3, '雪山旅行转场', { cover: 'https://example.org/photo', counts: { views: 1e8 } }),
    work(4, '海边旅行日记'), work(5, '海边旅行转场', { kind: 'image' }),
  ]
  const batch = candidatesFor(hits, plan)
  assert.deepEqual(ruleMatches(batch).map(hit => hit.url), [hits[0].url])
  const allYes = batch.map((_, index) => verdict(index + 1, 100))
  assert.deepEqual(readReview(JSON.stringify(allYes), batch, new Set([1, 2, 3]))?.map(hit => hit.url), [hits[0].url])
  const game = work(6, '《游戏名》自驾露营', { description: '更多实用攻略教学，你不知道的游戏知识' })
  assert.equal(candidatesFor([game], localPlan('露营')).length, 0)
  assert.equal(candidatesFor([game], localPlan('游戏露营')).length, 1)
  const vlog = work(7, '户外第一次搭帐篷', { platform: 'bilibili', description: '-, 视频播放量 23，作者介绍，更多教学' })
  assert.equal(ruleMatches(candidatesFor([vlog], localPlan('户外搭帐篷教程'))).length, 0)
})

test('narrowing numeric criteria uses the same reviewed works and does not rerun a different query', () => {
  const original = turn('B站60秒内的手冲咖啡教程，不一定要爆款')
  original.stage = 'done'
  original.inspected = 42
  original.reviewed = 2
  original.hits = [75, 1536].map((views, i) => work(i, '手冲咖啡教程', { platform: 'bilibili', duration: '00:45',
    counts: { views }, review: { method: 'vision', score: 82, reason: '手冲步骤' } }))
  const filtered = turn('只看播放量超过1000的')
  filtered.plan = localPlan(filtered.message, original.plan)
  assert.equal(refilterTurn(original, filtered), true)
  assert.equal(filtered.stage, 'done')
  assert.equal(filtered.plan.maxSeconds, 60)
  assert.equal(filtered.hits.length, 2)
  assert.deepEqual(resultsFor(filtered.hits, filtered.plan, 'threshold', false), [original.hits[1]])
  const more = turn('只看播放量超过1万的')
  more.plan = localPlan(more.message, filtered.plan)
  assert.equal(refilterTurn(filtered, more), true)
  assert.equal(resultsFor(more.hits, more.plan, 'threshold', false).length, 0)
  assert.equal(resultsFor(more.hits, more.plan, 'relevant', false).length, 2)
  assert.equal(refilterTurn(original, turn('抖音手冲咖啡教程')), false)
  assert.equal(refilterTurn(original, turn('B站海边转场')), false)
  const raw = JSON.stringify({ query: 'B站 手冲咖啡教程 播放量超1万', kind: 'video' })
  assert.equal(interpretPlan(raw, original.plan, original.message)?.query, '手冲咖啡教程')
})

test('site video filters get one more page only when first-page results are sparse', async () => {
  const search = turn('B站最近一周，60秒以内的手冲咖啡教程')
  const pages: number[] = []
  await discover(search, { signal, zh: true, send: async input => {
    if (input.type !== 'search' || !input.filters) return assert.fail('expected only filtered site requests')
    assert.equal(input.platform, 'bilibili')
    assert.equal(input.filters.days, 7)
    assert.equal(input.filters.short, true)
    const page = input.filters.page ?? 1
    pages.push(page)
    return { type: 'results', items: [work(page, '手冲咖啡教程', { platform: 'bilibili', published: '昨天', duration: page === 1 ? '04:32' : '01:00' })] }
  } })
  assert.deepEqual(pages, [1, 2])
  assert.equal(search.inspected, 2)
  assert.equal(resultsFor(search.hits, search.plan, 'threshold', false)[0].duration, '01:00')
})

test('review payloads contain no links, files, author, counts or hidden frame claims', () => {
  const plan = localPlan('海边')
  const batch = candidatesFor([
    work(1, '海边 https://private.example/x', {
      author: 'private_name', counts: { views: 7654321 }, files: [{ url: 'https://private.example/image' }],
      description: '夕阳', cover: 'https://private.example/cover',
    }),
    work(2, '无文字线索', { cover: 'https://private.example/cover2' }),
  ], plan)
  const payload = reviewRequest(plan, '海边', batch, new Set([2]), true)
  assert.doesNotMatch(payload, /private|https?:|7654321|counts|files|author/)
  assert.equal(JSON.parse(payload).works[0].cover, undefined)
  assert.equal(JSON.parse(payload).works[1].cover, true)
  const answer = JSON.stringify([verdict(2), verdict(1, 74)])
  assert.deepEqual(readReview(answer, batch, new Set()), [])
  const [accepted] = readReview(answer, batch, new Set([2])) ?? []
  assert.equal(accepted.title, '无文字线索')
  assert.equal(accepted.review?.method, 'vision')
  assert.deepEqual(readReview(JSON.stringify([verdict(1, 99, '证据不足'), verdict(2, 0)]), batch, new Set()), [])
  for (const invalid of [
    [verdict(1)], [verdict(1), verdict(1)], [verdict(1), verdict(3)], [verdict(1, 101), verdict(2)],
    [verdict(1, 90, 'https://invalid.example'), verdict(2)], [verdict(1), { id: 2, score: 90 }],
  ]) assert.equal(readReview(JSON.stringify(invalid), batch, new Set()), undefined)
})

test('relevance outranks likes even when popularity is preferred', () => {
  const plan = localPlan('咖啡，高赞优先')
  const ranked = (id: number, score: number, likes: number) =>
    work(id, '咖啡', { review: { method: 'text', score, reason: '咖啡' }, counts: { likes } })
  const items = [ranked(1, 91, 10), ranked(2, 92, 1), ranked(3, 91, 100000)]
  assert.deepEqual(resultsFor(items, plan, 'all', false), [items[1], items[0], items[2]])
  assert.deepEqual(resultsFor(items, plan, 'all', true), [items[1], items[2], items[0]])
})

test('end-to-end review keeps a single requested scope, rejects popular distractors and never flashes raw hits', async () => {
  const current = turn('抖音和小红书的海边转场短视频，不要教程')
  const searched: string[] = []
  const items = [
    work(1, '海边转场实拍', { duration: '00:46', counts: { likes: 1 } }),
    work(2, '海边转场综艺剪辑', { duration: '00:25', counts: { likes: 2000000 } }),
    work(3, '海边转场教程', { duration: '00:36' }),
    work(4, '海边转场微电影', { duration: '28:02' }),
    work(5, '海边转场', { platform: 'channels', duration: '00:39' }),
  ]
  await discover(current, {
    zh: true, signal,
    send: async input => {
      if (input.type !== 'search') return assert.fail('unexpected lookup')
      searched.push(input.platform!)
      if (input.platform === 'xiaohongshu') return { type: 'error', reason: 'login' }
      return { type: 'results', items }
    },
    ask: async (_brief, input) => {
      assert.equal(current.stage, 'reviewing')
      assert.deepEqual(current.hits, [])
      assert.equal(JSON.parse(input).works.length, 2)
      assert.doesNotMatch(input, /2000000|https:|微电影/)
      return JSON.stringify(JSON.parse(input).works.map((item: { id: number; title: string }) =>
        verdict(item.id, item.title.includes('综艺') ? 2 : 98)))
    },
  })
  assert.deepEqual(searched, ['douyin', 'xiaohongshu', 'douyin'])
  assert.equal(current.sources[1].status, 'login')
  assert.equal(current.inspected, 4)
  assert.equal(current.reviewed, 2)
  assert.equal(current.stage, 'done')
  assert.deepEqual(current.hits.map(hit => hit.url), [items[0].url])
})

test('manual collection must pass the same review and duplicate page captures do not inflate candidate counts', async () => {
  const current = turn('只看抖音的手冲咖啡教程')
  current.sources = [{ platform: 'douyin', count: 0, status: 'login' }]
  const captured = [work(1, '手冲咖啡教学'), work(2, '咖啡机安装教程'), work(3, '手冲咖啡教程', { platform: 'channels' })]
  const options = { signal, send: noNetwork, zh: true, captured }
  await discover(current, { ...options, ask: async () => JSON.stringify([verdict(1, 0)]) })
  assert.equal(current.hits.length, 0, 'explicit rejections are not replaced with keyword matches')
  assert.equal(current.sources[0].status, 'ok')
  await discover(current, { ...options, ask: async () => JSON.stringify([verdict(1, 91)]) })
  assert.deepEqual(current.hits.map(hit => hit.url), [captured[0].url])
  assert.equal(current.inspected, 3)
  assert.equal(current.reviewed, 2)
})

test('model outage is labelled, and missing metadata cannot invent popularity or shorten a work', async () => {
  const current = turn('热门露营短视频')
  const captured = [work(1, '露营'), work(2, '高赞热门美食', { counts: { likes: 111111 } })]
  await discover(current, { captured, signal, zh: true, send: async () => ({ type: 'error', reason: 'restricted' }),
    ask: async () => { throw new Error('offline') } })
  assert.equal(current.reviewFailed, true)
  assert.equal(current.reviewed, 0)
  assert.equal(current.hits.length, 1)
  assert.equal(current.hits[0].review?.method, 'rules')
  assert.deepEqual(resultsFor(current.hits, current.plan, 'threshold', true), [])
})

test('the model sees at most three batches of eight and cancellation suppresses late verdicts', async () => {
  const current = turn('露营')
  const captured = Array.from({ length: 40 }, (_, index) => work(index, '户外露营'))
  let calls = 0
  await discover(current, { captured, signal, zh: true, send: noNetwork, ask: async (_brief, input) => {
    calls++
    const works = JSON.parse(input).works as { id: number }[]
    assert.equal(works.length, 8)
    return JSON.stringify(works.map(({ id }) => verdict(id)))
  } })
  assert.equal(calls, 3)
  assert.equal(current.hits.length, 24)
  const aborted = turn('露营')
  const controller = new AbortController()
  await discover(aborted, { captured, signal: controller.signal, zh: true, send: noNetwork, ask: async () => {
    controller.abort()
    return JSON.stringify([verdict(1)])
  } })
  assert.equal(aborted.reviewed, 0)
  assert.deepEqual(aborted.hits, [])
  assert.equal(await askWithin(async () => new Promise(() => {}), 'brief', 'input', signal, 10), '')
})

test('refresh after sign-in only repeats the selected site and retains other reviewed works', async () => {
  const current = turn('只看抖音和小红书的咖啡店日常')
  const previous = work(1, '咖啡店日常', { platform: 'xiaohongshu', url: 'https://www.xiaohongshu.com/explore/661234567890' })
  const other = { platform: previous.platform, count: 1, status: 'ok' as const }
  current.inspectedKeys = new Set([previous.url])
  current.sources = [other, { platform: 'douyin', count: 0, status: 'login' }]
  current.hits = [previous]
  let calls = 0
  const send: Send = async input => {
    assert.equal(input.type, 'search')
    assert.equal(input.platform, 'douyin')
    assert.ok(input.query === current.plan.query || input.query === focusedQuery(current.plan))
    return { type: 'results', items: [work(2, '咖啡店日常', { counts: { likes: ++calls } }), work(3, '咖啡店日常展示')] }
  }
  let reviews = 0
  const ask = async () => {
    reviews++
    return JSON.stringify([verdict(1), verdict(2, 0)])
  }
  for (let i = 0; i < 2; i++) {
    await discover(current, { send, signal, zh: true, refresh: ['douyin'], ask })
    assert.equal(current.stage, 'done')
    assert.equal(current.sources[0], other)
    assert.deepEqual(current.sources[1], { platform: 'douyin', count: 2, status: 'ok' })
    assert.equal(current.inspected, 3)
    assert.equal(current.reviewed, 2)
    assert.equal(current.hits[0], previous)
    assert.equal(current.hits.length, 2)
    assert.equal(current.hits[1].counts?.likes, calls)
  }
  assert.equal(reviews, 1)
  await discover(current, { send: async () => ({ type: 'error', reason: 'verify' }), signal, zh: true, refresh: ['douyin'], ask })
  assert.equal(current.sources[1].status, 'verify')
  assert.equal(current.hits.length, 2)
  assert.equal(current.sources[0], other)
})
