import { materialKey, type MaterialFailure, type MaterialHit, type MaterialPlatform, type MaterialRequest, type MaterialResponse } from './contracts/material-collection.ts'
import {
  candidatesFor, combineHits, feedsFor, focusedQuery, matchesLimits, mergeHit, minimums, readReview, REVIEW_BRIEF, reviewRequest,
  ruleMatches, videoFilters, type MaterialInsight, type ReviewCandidate, type SearchFeed, type SearchPlan,
} from './material-collection.ts'

export interface SiteResult {
  platform: MaterialPlatform
  count: number
  status: 'pending' | 'ok' | MaterialFailure
}

export interface CollectionTurn {
  id: string
  message: string
  plan: SearchPlan
  method: 'ai' | 'keywords' | 'links' | 'fallback'
  stage: 'planning' | 'searching' | 'checking' | 'reviewing' | 'done' | 'stopped'
  hits: MaterialHit[]
  sources: SiteResult[]
  inspected: number
  inspectedKeys?: Set<string>
  reviewed: number
  reviewedKeys?: Set<string>
  visual: number
  reviewTotal: number
  reviewFailed?: boolean
  refiltered?: boolean
  insight?: { question: string; size: number; result?: MaterialInsight; pending: boolean }
}

// A threshold-only follow-up applies to the reviewed works the user
// just saw. Do not replace them with a new, potentially different page.
export function refilterTurn (previous: CollectionTurn, turn: CollectionTurn): boolean {
  if (previous.stage !== 'done' || previous.method === 'links' || !previous.hits.length) return false
  const before = previous.plan
  const next = turn.plan
  if (before.query !== next.query || before.platform !== next.platform || before.kind !== next.kind ||
    before.sites?.join() !== next.sites?.join() || before.exclude?.join() !== next.exclude?.join()) return false
  if ((before.maxDays && (!next.maxDays || before.maxDays < next.maxDays)) ||
      (before.maxSeconds && (!next.maxSeconds || before.maxSeconds < next.maxSeconds))) return false
  const limits = (p: SearchPlan) => JSON.stringify([p.maxDays, p.maxSeconds, minimums(p), p.heat, p.heatMetric])
  if (limits(before) === limits(next)) return false
  // If a needed metric has never been loaded, let discovery look it up.
  if (minimums(next).some(limit => previous.hits.every(hit => hit.counts?.[limit.metric] == null))) return false
  if (next.maxDays && previous.hits.every(hit => !hit.published)) return false
  if (next.maxSeconds && previous.hits.every(hit => !hit.duration)) return false
  turn.refiltered = true
  turn.method = previous.method
  turn.stage = 'done'
  turn.hits = previous.hits.map(hit => ({ ...hit }))
  turn.sources = previous.sources.map(site => ({ ...site }))
  turn.inspected = previous.inspected
  turn.inspectedKeys = new Set(previous.inspectedKeys)
  turn.reviewed = previous.reviewed
  turn.reviewedKeys = new Set(previous.reviewedKeys)
  turn.reviewTotal = previous.reviewTotal
  turn.visual = previous.visual
  turn.reviewFailed = previous.reviewFailed
  return true
}

type WithoutId<T> = T extends unknown ? Omit<T, 'id'> : never
export type Payload = WithoutId<MaterialRequest>
export type Send = (input: Payload, signal: AbortSignal) => Promise<MaterialResponse>
export type Ask = (instruction: string, input: string, frame?: string) => Promise<string>
export type CoverSheet = (batch: ReviewCandidate[], send: Send, signal: AbortSignal) => Promise<{ frame?: string; ids: Set<number> }>

export async function pool<T> (items: T[], width: number, signal: AbortSignal, work: (item: T) => Promise<void>) {
  let index = 0
  const worker = async () => {
    while (!signal.aborted && index < items.length) await work(items[index++])
  }
  await Promise.all(Array.from({ length: Math.min(width, items.length) }, worker))
}

export async function askWithin (ask: Ask, brief: string, value: string, signal: AbortSignal, timeout: number, frame?: string) {
  if (signal.aborted) return ''
  let resolve!: (value: string) => void
  const stopped = new Promise<string>(done => { resolve = done })
  const finish = () => resolve('')
  const timer = setTimeout(finish, timeout)
  signal.addEventListener('abort', finish, { once: true })
  try {
    return await Promise.race([ask(brief, value, frame), stopped])
  } catch { return '' } finally {
    clearTimeout(timer)
    signal.removeEventListener('abort', finish)
  }
}

async function collect (turn: CollectionTurn, send: Send, signal: AbortSignal, refresh?: MaterialPlatform[]): Promise<MaterialHit[]> {
  const plan = turn.plan
  const feeds = feedsFor(plan).filter(feed => !refresh || refresh.includes(feed.platform ?? 'web'))
  turn.stage = 'searching'
  turn.refiltered = false
  if (!refresh) turn.sources = []
  const sources = feeds.map(feed => {
    const platform = feed.platform ?? 'web'
    let source = turn.sources.find(entry => entry.platform === platform)
    if (!source) {
      turn.sources.push({ platform, count: 0, status: 'pending' })
      source = turn.sources[turn.sources.length - 1]
    }
    source.status = 'pending'
    return source
  })
  const lists = feeds.map(() => [] as MaterialHit[])
  const nativeFilters = videoFilters(plan)
  const search = async (feed: SearchFeed, query: string, nextPage = false) => {
    const i = feeds.indexOf(feed)
    const source = sources[i]
    const filters = feed.platform === 'bilibili' && nativeFilters
      ? { ...nativeFilters, ...(nextPage ? { page: 2 as const } : {}) } : undefined
    const response = await send({ type: 'search', query, ...feed, ...(filters ? { filters } : {}) }, signal)
    if (signal.aborted) return
    if (response.type === 'results') {
      const items = response.items.filter(hit => hit.platform === source.platform)
      lists[i] = combineHits([...lists[i], ...items])
      source.status = 'ok'
      source.count = lists[i].length
    } else if (source.status === 'pending') source.status = response.type === 'error' ? response.reason : 'unavailable'
  }
  await pool(feeds, 3, signal, feed => search(feed, plan.query))
  const other = focusedQuery(plan)
  if ((other || nativeFilters) && !signal.aborted) {
    // One more focused query only on responsive sites. Never retry an
    // authentication challenge or expand to an unrequested platform.
    const sparse = feeds.filter((feed, i) => (other || feed.platform === 'bilibili') && sources[i].status === 'ok' &&
      candidatesFor(lists[i], plan).filter(c => c.strict && matchesLimits(c.hit, plan, false)).length < 6)
    await pool(sparse, 2, signal, feed => feed.platform === 'bilibili' && nativeFilters
      ? search(feed, plan.query, true) : search(feed, other!))
  }
  const mixed = Array.from({ length: Math.max(0, ...lists.map(list => list.length)) },
    (_, i) => lists.flatMap(list => list[i] ? [list[i]] : [])).flat()
  return combineHits(mixed)
}

async function enrich (candidates: ReviewCandidate[], plan: SearchPlan, send: Send, signal: AbortSignal) {
  const blocked = new Set<string>()
  const needsData = (hit: MaterialHit) => (plan.maxSeconds && !hit.duration) || (plan.maxDays && !hit.published) ||
    (plan.kind !== 'all' && !hit.kind) || minimums(plan).some(limit => hit.counts?.[limit.metric] == null) ||
    (plan.heat && (plan.heatMetric ? hit.counts?.[plan.heatMetric] == null : !Object.keys(hit.counts ?? {}).length))
  const pages = candidates.filter(c => !c.hit.files?.length && !c.needsCover && (needsData(c.hit) || !c.hit.description))
    .slice(0, plan.heat || plan.minimum || plan.maxSeconds || plan.maxDays ? 10 : 6)
  await pool(pages, 3, signal, async item => {
    const host = new URL(item.hit.url).hostname
    if (blocked.has(host)) return
    const response = await send({ type: 'resolve', url: item.hit.url }, signal)
    if (response.type === 'page' && response.page.platform === item.hit.platform && materialKey(response.page.url) === materialKey(item.hit.url)) item.hit = mergeHit(item.hit, response.page)
    else if (response.type === 'error' && ['restricted', 'timeout', 'verify', 'login'].includes(response.reason)) blocked.add(host)
  })
}

interface ReviewOptions {
  signal: AbortSignal
  send: Send
  ask?: Ask
  covers?: CoverSheet
  zh: boolean
  captured?: MaterialHit[]
  refresh?: MaterialPlatform[]
}

export async function discover (turn: CollectionTurn, { signal, send, ask, covers, zh, captured, refresh }: ReviewOptions) {
  const plan = turn.plan
  const items = captured ? combineHits(captured) : await collect(turn, send, signal, refresh)
  if (signal.aborted) return
  if (captured) {
    turn.refiltered = false
    for (const site of turn.sources) {
      const count = items.filter(hit => hit.platform === site.platform).length
      if (count) {
        site.status = 'ok'
        site.count = Math.max(site.count, count)
      }
    }
  }
  const keys = turn.inspectedKeys ?? new Set<string>()
  for (const hit of items) keys.add(materialKey(hit.url))
  turn.inspectedKeys = keys
  turn.inspected = keys.size
  turn.stage = 'checking'
  // Keep reviewed matches, selection and import status while refreshing.
  // New works still go through the same relevance checks as the first pass.
  const known = new Map(turn.hits.map((hit, i) => [materialKey(hit.url), i]))
  const fresh = refresh ? items.filter(hit => {
    const key = materialKey(hit.url)
    const i = known.get(key)
    if (i === undefined) return !turn.reviewedKeys?.has(key)
    turn.hits[i] = mergeHit(turn.hits[i], hit)
    return false
  }) : items
  const initial = candidatesFor(fresh, plan)
    .sort((a, b) => Number(matchesLimits(b.hit, plan, false)) - Number(matchesLimits(a.hit, plan, false)))
  await enrich(initial, plan, send, signal)
  if (signal.aborted) return
  const shortlist = candidatesFor(initial.map(c => c.hit), plan)
    .filter(({ hit, needsCover, missingTechnique }) => !missingTechnique && (plan.kind === 'all' || hit.kind === plan.kind) && (!needsCover || (covers && ask)))
    .sort((a, b) => Number(matchesLimits(b.hit, plan, false)) - Number(matchesLimits(a.hit, plan, false)))
  const publish = (hits: MaterialHit[]) => {
    if (!hits.length || signal.aborted) return
    const existing = new Map(turn.hits.map(hit => [materialKey(hit.url), hit]))
    for (const hit of hits) {
      const key = materialKey(hit.url)
      const old = existing.get(key)
      existing.set(key, old ? { ...mergeHit(old, hit), review: hit.review } : hit)
    }
    turn.hits = [...existing.values()].slice(0, 120)
  }
  if (!ask) publish(ruleMatches(shortlist))
  else {
    // Cap each turn to three bounded review calls. Unreviewed raw hits
    // never flash onto the screen while the reviewer is running.
    const timely = shortlist.filter(c => matchesLimits(c.hit, plan, false))
    const selected = (timely.length ? timely : shortlist).slice(0, 24)
    turn.stage = 'reviewing'
    turn.reviewTotal = turn.reviewed + selected.length
    for (let i = 0; i < selected.length && !signal.aborted; i += 8) {
      const batch = selected.slice(i, i + 8)
      const sheet = await covers?.(batch, send, signal).catch(() => undefined)
      if (signal.aborted) return
      const ids = sheet?.ids ?? new Set<number>()
      const input = reviewRequest(plan, turn.message, batch, ids, zh)
      const raw = await askWithin(ask, REVIEW_BRIEF + '本轮共有' + batch.length + '件作品。', input, signal, 30000, sheet?.frame)
      if (signal.aborted) return
      const matches = readReview(raw, batch, ids)
      if (!matches) {
        turn.reviewFailed = true
        publish(ruleMatches(selected.slice(i)))
        break
      }
      turn.reviewedKeys ??= new Set<string>()
      for (const item of batch) turn.reviewedKeys.add(materialKey(item.hit.url))
      turn.reviewed += batch.length
      turn.visual += ids.size
      publish(matches)
    }
  }
  if (!signal.aborted) turn.stage = 'done'
}
