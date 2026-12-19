/// <reference lib="dom" />
import {
  canBrowseSource, isSocialPost, materialKey, metricValue, platformFor, postKind, type MaterialHit, type MaterialKind,
} from '@worldbase/creative-canvas/contracts/material-collection'

interface VisiblePost {
  url: string
  title: string
  author?: string
  likes?: string
  views?: string
  saves?: string
  comments?: string
  cover?: string
  duration?: string
  published?: string
  movie?: string
  images?: string[]
  video?: boolean
  note?: boolean
}

export interface SiteSnapshot {
  state: 'results' | 'login' | 'verify' | 'empty' | 'waiting'
  items: VisiblePost[]
}

// Executed in an isolated world, without page scripts, private APIs, storage
// or credentials. Only read visible works and the sign-in / empty states.
export function visibleWorks (): SiteSnapshot {
  const visible = (el: Element) => {
    const rect = el.getBoundingClientRect()
    return rect.width > 0 && rect.height > 0 && getComputedStyle(el).visibility !== 'hidden'
  }
  const read = (root: Element, selector: string, length = 60) =>
    root.querySelector<HTMLElement>(selector)?.innerText?.trim().slice(0, length)
  const items: VisiblePost[] = []
  const page = document.body?.innerText?.slice(0, 4000) ?? ''
  const modal = Array.from(document.querySelectorAll('[role="dialog"], [aria-modal="true"], .login-container, .login-mask, [data-e2e="login-modal"]'))
    .find(el => visible(el) && /登录|验证|sign in|log in/i.test(el.textContent || ''))
  if (/安全验证|访问验证|请完成.{0,6}验证|拖动滑块|请通过验证|captcha|verify you are human/i.test(document.title + '\n' + page.slice(0, 260))) {
    return { state: 'verify', items }
  }
  // Comment panels and recommendation footers can still invite sign-in
  // when the actual search page is visible. A blocking dialog always wins.
  const gate = page.replace(/(?:请先登录|登录后)(?:才可|可以|可)?(?:查看|发表|发布|浏览)?(?:更多|全部)?(?:评论|弹幕|回复)|log in to view comments/gi, '')
  if (modal || /登录后.{0,9}(搜索|查看|浏览)|请先登录|扫码登录后|log in to (search|view)/i.test(gate)) {
    return { state: 'login', items }
  }
  if (/没有找到相关|没有搜到|未找到相关|暂无搜索结果|没有相关结果|no results found/i.test(page)) return { state: 'empty', items }
  const main = document.querySelector<HTMLElement>('.note-detail-mask .note-container, .note-detail-mask, [data-e2e="feed-active-video"], .video-detail, main') || document.body
  if (!main) return { state: 'waiting', items }
  const path = location.pathname
  if (/^\/(?:video|note|explore|discovery\/item|search_result|sph|finder|share\/(?:video|note))\/[^/]+/i.test(path) ||
    (location.hostname !== 'search.bilibili.com' && /\/(?:feed|video|post)(\/|$)/i.test(path)) || new URL(location.href).searchParams.has('modal_id')) {
    const video = Array.from(main.querySelectorAll('video')).find(visible)
    const slides = Array.from(main.querySelectorAll<HTMLImageElement>('.swiper-slide img, [data-e2e="note-image"] img, .note-slider img, .note-content picture img, .img-container img'))
      .filter(el => visible(el) && el.naturalWidth >= 160)
    const images = slides.slice(0, 12).map(el => el.currentSrc || el.src)
    items.push({
      url: location.href, title: read(main, '#detail-title, .note-content .title, [data-e2e="video-desc"], h1', 160) || document.title.slice(0, 160),
      author: read(main, '.author-container .username, [data-e2e="video-author"], .author .name'),
      likes: read(main, '.interact-container .like-wrapper .count, [data-e2e="video-like-count"]'),
      saves: read(main, '.collect-wrapper .count, [data-e2e="video-collect-count"]'),
      comments: read(main, '.chat-wrapper .count, [data-e2e="video-comment-count"]'),
      published: read(main, '.note-content .date, [data-e2e="video-publish-time"], time'),
      duration: read(main, '.time-duration, [data-e2e="video-duration"], .duration'),
      cover: video?.poster || images[0], movie: video?.currentSrc || video?.src, images, video: !!video,
    })
    return { state: 'results', items }
  }
  // Channels can show a results panel over a still-visible home feed.
  // Limit extraction to the panel when present, never the recommendations behind it.
  const area = location.hostname === 'channels.weixin.qq.com'
    ? document.querySelector('[role=search] ~ [role=list], .search-result, .search-list, [class*="search-result"]') ?? document
    : document
  const links = area.querySelectorAll<HTMLAnchorElement>('a[href*="/video/"], a[href*="/note/"], a[href*="modal_id="], a[href*="/explore/"], a[href*="/search_result/"], a[href*="/discovery/item/"], a[href*="/sph/"], a[href*="/finder/"], a[href*="/feed/"], a[href*="pages/feed?"]')
  for (const anchor of links) {
    if (items.length === 80) break
    if (anchor.closest('nav, aside, [aria-hidden=true], .recommend-list, .related-videos')) continue
    const card = anchor.closest('section.note-item, [data-e2e="search-result-video"], [data-e2e="search-result-card"], .video-card, .bili-video-card, .feed-card, article, li') || anchor
    if (!visible(card)) continue
    const image = card.querySelector<HTMLImageElement>('img:not(.avatar)')
    const title = read(card, '.footer .title, .title, .bili-video-card__info--tit, [data-e2e="video-desc"], [data-e2e="search-card-desc"], .feed-desc, h2, h3', 160)
      || anchor.title || image?.alt || anchor.innerText.trim().split('\n')[0]
    if (!title) continue
    const duration = read(card, '.bili-video-card__stats__duration, .video-duration, [data-e2e="video-duration"], .duration, .time-duration')
      || (card as HTMLElement).innerText?.match(/(?:^|\s)(\d{1,3}:[0-5]\d(?::[0-5]\d)?)(?=\s|$)/)?.[1]
    items.push({
      title: title.slice(0, 160), url: anchor.href, cover: image?.currentSrc || image?.src,
      author: read(card, '.author .name, .author-wrapper .name, .bili-video-card__info--author, [data-e2e="video-author"], [data-e2e="search-card-user-name"], .feed-author'),
      likes: read(card, '.like-wrapper .count, [data-e2e="video-like-count"], [data-e2e="search-card-like-count"], .like-count'),
      views: read(card, '.bili-video-card__stats--item, [data-e2e="video-play-count"], .view-count'),
      saves: read(card, '.collect-wrapper .count, [data-e2e="video-collect-count"]'),
      published: read(card, 'time, .bili-video-card__info--date, .author-wrapper .time, [data-e2e="video-publish-time"], .publish-time'),
      duration, note: card.matches('section.note-item'),
      video: !!duration || !!card.querySelector('video, .play-icon, .video-duration, [data-e2e="video-duration"]'),
    })
  }
  return { state: items.length ? 'results' : 'waiting', items }
}

function publicLink (value: unknown): string | undefined {
  if (typeof value !== 'string' || value.length > 8192) return
  try {
    const url = new URL(value)
    if (url.protocol === 'https:' && !url.port && !url.username && !url.password) return url.href
  } catch { /* Invalid or non-network source */ }
}

const text = (value: unknown, max: number) => typeof value === 'string' ? value.replace(/\s+/g, ' ').trim().slice(0, max) : ''

export function checkedWorks (input: unknown, location: string): MaterialHit[] {
  if (!Array.isArray(input) || !canBrowseSource(location)) return []
  const from = platformFor(location)
  const result: MaterialHit[] = []
  const seen = new Set<string>()
  for (const item of input.slice(0, 80) as VisiblePost[]) {
    const url = publicLink(item?.url)
    const title = text(item?.title, 160)
    if (!url || !title || !isSocialPost(url)) continue
    const platform = platformFor(url)
    if (from !== platform || seen.has(materialKey(url))) continue
    seen.add(materialKey(url))
    const detail = location === url
    const movie = detail ? publicLink(item.movie) : undefined
    const images = detail && Array.isArray(item.images)
      ? [...new Set(item.images.slice(0, 12).map(publicLink).filter((s): s is string => !!s))] : []
    const video = !!movie || item.video === true || postKind(url) === 'video'
    const kind: MaterialKind | undefined = video ? 'video' : images.length || item.note === true ? 'image' : postKind(url)
    const counts: MaterialHit['counts'] = {}
    for (const key of ['likes', 'views', 'comments', 'saves'] as const) {
      const value = metricValue(text(item[key], 25))
      if (value != null) counts[key] = value
    }
    result.push({
      url, platform, title, kind, author: text(item.author, 70), counts, cover: publicLink(item.cover),
      duration: text(item.duration, 18).match(/^(?:\d{1,3}:)?\d{1,3}:[0-5]\d$/)?.[0],
      published: text(item.published, 45).replace(/^·\s*/, ''),
      files: movie ? [{ url: movie, kind: 'video' }] : !video && images.length ? images.map(url => ({ url, kind: 'image' })) : undefined,
    })
  }
  return result
}
