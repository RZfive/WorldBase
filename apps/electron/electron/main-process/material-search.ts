import { parse, type HTMLElement } from 'node-html-parser'
import {
  collectionSite, isSocialPost, materialKey, metricValue, platformFor,
  type MaterialCounts, type MaterialFeed, type MaterialHit, type MaterialKind, type MaterialPlatform
} from '@worldbase/creative-canvas/contracts/material-collection'
import { CollectionError, publicMaterialUrl } from './material-network.js'

export function cleanText (input: unknown, limit = 160): string {
  return typeof input === 'string' ? input.replace(/[\u0000-\u001F\u007F]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, limit) : ''
}

export function link (raw: unknown, base?: string): string | undefined {
  if (typeof raw !== 'string' || raw.startsWith('#')) return
  try { return publicMaterialUrl(raw, base).href } catch { return }
}

export function parseJson (raw: unknown): unknown {
  if (typeof raw !== 'string') return
  try { return JSON.parse(raw) } catch { return }
}

export function record (input: unknown): Record<string, unknown> {
  return input && typeof input === 'object' && !Array.isArray(input) ? input as Record<string, unknown> : {}
}

export function resultCounts (text: string): MaterialCounts {
  const counts: MaterialCounts = {}
  const labels: [keyof MaterialCounts, string][] = [
    ['likes', '点赞(?:数|量)?|获赞(?:数|量)?|赞|likes?'], ['views', '观看(?:次数)?|播放(?:量)?|浏览(?:量)?|views?'],
    ['comments', '评论(?:人数|数|量)?|comments?'], ['saves', '收藏(?:人数|数|量)?|saves?'], ['shares', '(?:转发|分享)(?:人数|数|量)?|shares?']
  ]
  for (const [key, label] of labels) {
    const number = '([\\d,.]+\\s*[万亿千wkmb]?\\+?)'
    const match = new RegExp(number + '\\s*(?:次|个)?(?:' + label + ')|(?:' + label + ')\\s*[:：]?\\s*' + number, 'i').exec(text)
    const n = metricValue(match?.[1] || match?.[2])
    if (n != null) counts[key] = n
  }
  return counts
}

export function searchAddress (input: string, feed: MaterialFeed, platform?: MaterialPlatform): string {
  const topic = cleanText(input, 100)
  if (!topic) throw new CollectionError('invalid')
  if (feed === 'site') {
    if (!platform || platform === 'web') throw new CollectionError('invalid')
    return collectionSite(platform, topic)
  }
  if (platform || (feed !== 'openImages' && feed !== 'openAudio')) throw new CollectionError('invalid')
  const url = new URL('https://api.openverse.org/v1/' + (feed === 'openAudio' ? 'audio' : 'images') + '/')
  url.search = new URLSearchParams({ q: topic, page_size: '12', mature: 'false' }).toString()
  return url.href
}

function bilibiliResult (row: HTMLElement): MaterialHit | undefined {
  const href = link(row.querySelector('a[href*="/video/"]')?.getAttribute('href'), 'https://search.bilibili.com/')
  const heading = row.querySelector('.bili-video-card__info--tit')
  const title = cleanText(heading?.getAttribute('title') || heading?.text).replace(/&amp;/g, '&')
  if (!href || platformFor(href) !== 'bilibili' || !isSocialPost(href) || !title) return
  const stats = row.querySelectorAll('.bili-video-card__stats--item')
  // The two public fields are plays and bullet comments, in that order.
  const views = stats.length === 2 ? metricValue(stats[0].text) : undefined
  const url = new URL(href)
  url.search = ''
  return {
    url: url.href, platform: 'bilibili', kind: 'video', title,
    counts: views == null ? {} : { views },
    cover: link(row.querySelector('img')?.getAttribute('src'), href),
    author: cleanText(row.querySelector('.bili-video-card__info--author')?.text, 70),
    duration: cleanText(row.querySelector('.bili-video-card__stats__duration')?.text, 18),
    published: cleanText(row.querySelector('.bili-video-card__info--date')?.text, 45).replace(/^·\s*/, ''),
  }
}

function openResults (raw: string, kind: MaterialKind): MaterialHit[] {
  const rows = record(parseJson(raw)).results
  if (!Array.isArray(rows)) throw new CollectionError('unavailable')
  return rows.slice(0, 12).flatMap(item => {
    const asset = record(item)
    const file = link(asset.url)
    const url = link(asset.foreign_landing_url) ?? (typeof asset.id === 'string' && /^[a-f0-9-]{36}$/i.test(asset.id)
      ? 'https://openverse.org/' + kind + '/' + asset.id : undefined)
    if (!url || !file || asset.mature) return []
    return [{
      url, platform: 'web' as const, title: cleanText(asset.title) || new URL(url).hostname,
      author: cleanText(asset.creator, 70), kind, cover: kind === 'image' ? link(asset.thumbnail) ?? file : undefined,
      license: [cleanText(asset.license, 25).toUpperCase(), cleanText(asset.license_version, 12)].filter(Boolean).join(' '),
      rendition: kind === 'audio' && /\/previews?\//i.test(new URL(file).pathname) ? 'sample' as const : undefined,
      files: [{ url: file, kind }]
    }]
  })
}

/** Read the public first-party results. Topic checks are shared with the
 * interactive site reader, after combining the requested sources. */
export function parseMaterialResults (raw: string, feed: MaterialFeed, platform?: MaterialPlatform): MaterialHit[] {
  if (feed === 'openImages' || feed === 'openAudio') return openResults(raw, feed === 'openImages' ? 'image' : 'audio')
  if (platform !== 'bilibili') throw new CollectionError('invalid')
  const hits = new Map<string, MaterialHit>()
  for (const row of parse(raw).querySelectorAll('.bili-video-card').slice(0, 42)) {
    const hit = bilibiliResult(row)
    if (!hit) continue
    const key = materialKey(hit.url)
    if (key && !hits.has(key)) hits.set(key, hit)
    if (hits.size >= 30) break
  }
  if (!hits.size && /访问验证|安全验证|验证你是人类/i.test(raw)) throw new CollectionError('verify')
  return [...hits.values()]
}
