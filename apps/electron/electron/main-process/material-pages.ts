import { parse } from 'node-html-parser'
import {
  detectMedia, metricValue, platformFor,
  type MaterialCounts, type MaterialFileLink, type MaterialHit, type MaterialKind,
} from '@worldbase/creative-canvas/contracts/material-collection'
import { CollectionError, type MaterialResource } from './material-network.js'
import { cleanText, link, parseJson, record, resultCounts } from './material-search.js'

const interactions: Record<string, keyof MaterialCounts> = {
  LikeAction: 'likes', WatchAction: 'views', ViewAction: 'views', ListenAction: 'views',
  CommentAction: 'comments', BookmarkAction: 'saves', ShareAction: 'shares',
}

function entries (value: unknown): unknown[] {
  return (Array.isArray(value) ? value : [value]).slice(0, 32)
}

function schemaType (value: unknown): string {
  return cleanText(entries(value)[0]).replace(/^https?:\/\/schema.org\//, '')
}

function assetTitle (url: string): string {
  const { pathname, hostname } = new URL(url)
  try { return cleanText(decodeURIComponent(pathname.split('/').pop() ?? '')) || hostname } catch { return hostname }
}

function licenseLabel (raw: unknown): string | undefined {
  const first = entries(raw)[0]
  const text = cleanText(record(first).name || record(first).url || first, 256)
  if (!text) return
  if (!/^https?:\/\//i.test(text)) return text.replace(/https?:\/\/\S+/gi, '').trim().slice(0, 90) || undefined
  const href = link(text)
  if (!href) return
  const { hostname, pathname } = new URL(href)
  const license = pathname.match(/^\/licenses\/(by(?:-(?:nc|nd|sa))*)\/(\d\.\d)\/?$/i)
  if (hostname === 'creativecommons.org' && license) return 'CC ' + license[1].toUpperCase() + ' ' + license[2]
  return (hostname + pathname).slice(0, 100)
}

function downloadKind (name: string, mime?: string): MaterialKind | undefined {
  if (/^video\//i.test(mime ?? '') || /\.(?:mp4|m4v|mov|webm)$/i.test(name)) return 'video'
  if (/^audio\//i.test(mime ?? '') || /\.(?:m4a|mp3|flac|wav|ogg)$/i.test(name)) return 'audio'
  if (/^image\//i.test(mime ?? '') || /\.(?:png|jpe?g|webp|gif|avif)$/i.test(name)) return 'image'
}

function timeLabel (value: unknown): string | undefined {
  const match = cleanText(value).match(/^PT(?:(\d+)H)?(?:(\d+)M)?(?:(\d+)(?:\.\d+)?S)?$/i)
  if (!match) return
  return [match[1], match[2] || '0', match[3] || '0'].filter(Boolean).map(part => part.padStart(2, '0')).join(':')
}

// Read public, declarative metadata only. An embed URL is not a file, and a
// video thumbnail is never a fallback for a missing video stream.
export function parseMaterialPage ({ data, url, type }: MaterialResource): MaterialHit {
  const platform = platformFor(url)
  const mime = detectMedia(data)
  if (mime) {
    const kind = mime.split('/')[0] as MaterialKind
    return { url, platform, kind, title: assetTitle(url), cover: kind === 'image' ? url : undefined, files: [{ url, kind }] }
  }
  if (type && !['text/html', 'application/xhtml+xml'].includes(type)) throw new CollectionError('unsupported')
  const root = parse(data.toString('utf8'))
  const meta = new Map<string, string[]>()
  for (const tag of root.querySelectorAll('meta')) {
    const key = (tag.getAttribute('property') || tag.getAttribute('name') || tag.getAttribute('itemprop'))?.toLowerCase()
    const value = tag.getAttribute('content')?.trim()
    if (key && value) {
      const values = meta.get(key) ?? []
      if (values.length < 32) values.push(value)
      meta.set(key, values)
    }
  }
  const first = (...keys: string[]) => keys.map(key => meta.get(key)?.[0]).find(Boolean)
  const title = cleanText(first('og:title', 'twitter:title', 'headline') || root.querySelector('title')?.text)
  if (/安全验证|验证你是人类|登录后(?:查看|访问)|请先登录|访问受限|captcha|access denied|^sign in\b/i.test(title)) {
    throw new CollectionError('restricted')
  }
  const hit: MaterialHit = {
    url, platform, title,
    license: licenseLabel(first('license', 'dcterms.license', 'dc.rights', 'copyright') ||
      root.querySelector('link[rel="license"], a[rel="license"]')?.getAttribute('href')),
    description: cleanText(first('og:description', 'description', 'twitter:description'), 360),
    author: cleanText(first('author', 'og:author', 'article:author', 'twitter:creator'), 70),
    published: cleanText(first('article:published_time', 'datepublished', 'uploaddate'), 45),
    cover: link(first('og:image:secure_url', 'og:image', 'og:image:url', 'twitter:image', 'thumbnailurl') ||
      root.querySelector('video[poster]')?.getAttribute('poster'), url),
  }
  if (new URL(url).hostname === 'commons.wikimedia.org') {
    hit.author ||= cleanText(root.querySelector('#fileinfotpl_aut + td')?.text, 70)
    const labels = root.querySelectorAll('.licensetpl_short').slice(0, 4).map(el => licenseLabel(el.text)).filter(Boolean)
    if (labels.length) hit.license = [...new Set(labels)].join(' / ')
  }
  const ogType = first('og:type') ?? ''
  const isVideo = /video/i.test(ogType) || !!first('og:video', 'og:video:url', 'og:video:type') || !!root.querySelector('video') || platform === 'channels' ||
    (platform === 'douyin' && /\/video\//.test(new URL(url).pathname))
  hit.kind = isVideo ? 'video' : /music|audio/i.test(ogType) || root.querySelector('audio') ? 'audio' : undefined
  const counts: MaterialCounts = resultCounts(cleanText(first('description', 'og:description'), 700))
  for (const [key, names] of Object.entries({
    likes: ['og:xhs:note_like', 'likecount', 'og:likes'],
    views: ['viewcount', 'video:view_count', 'og:video:views'],
    saves: ['og:xhs:note_collect', 'collectcount'],
    comments: ['og:xhs:note_comment', 'commentcount'],
    shares: ['sharecount'],
  })) {
    const value = metricValue(first(...names))
    if (value != null) counts[key as keyof MaterialCounts] = value
  }
  const files: Record<MaterialKind, MaterialFileLink[]> = { video: [], audio: [], image: [] }
  const add = (kind: MaterialKind, raw: unknown) => {
    const src = link(raw, url)
    if (!src || src === url || /\.(?:m3u8|mpd|html?|svg)(?:$|\?)/i.test(src) ||
        files[kind].some(f => f.url === src) || files[kind].length >= 12) return
    files[kind].push({ url: src, kind })
  }

  // A publisher may offer a full file separately from a preview player.
  // Prefer explicit media downloads over that player's alternate encodings.
  for (const anchor of root.querySelectorAll('a[download][href]').slice(0, 24)) {
    if (anchor.closest('nav, footer, aside, [hidden], [aria-hidden="true"]')) continue
    const href = link(anchor.getAttribute('href'), url)
    if (!href) continue
    const kind = downloadKind(anchor.getAttribute('download') || '', anchor.getAttribute('type')) ||
      downloadKind(new URL(href).pathname)
    if (!kind || (hit.kind && hit.kind !== kind)) continue
    add(kind, href)
  }
  const imageDownloads = files.image.length

  // Bound traversal even for cyclic-looking, deeply nested or unrelated structured data.
  let visited = 0
  function visit (raw: unknown, depth = 0) {
    if (!raw || depth > 6 || visited++ > 90) return
    if (Array.isArray(raw)) { entries(raw).forEach(obj => visit(obj, depth + 1)); return }
    const node = record(raw)
    const name = schemaType(node['@type'])
    if (name && !/^(?:VideoObject|AudioObject|ImageObject|MediaObject|SocialMediaPosting|Article|NewsArticle|BlogPosting|WebPage|CreativeWork|DiscussionForumPosting|Photograph)$/.test(name)) return
    const kind = name === 'VideoObject' ? 'video' : name === 'AudioObject' ? 'audio' : name === 'ImageObject' ? 'image' : undefined
    if (kind) {
      if (kind !== 'image' || !hit.kind) hit.kind = kind
      add(kind, node.contentUrl || (kind === 'image' ? node.url : undefined))
    }
    hit.title ||= cleanText(node.headline || node.name)
    const person = entries(node.author || node.creator)[0]
    hit.author ||= cleanText(record(person).name ?? person, 70)
    hit.published ||= cleanText(node.datePublished || node.uploadDate, 45)
    hit.license ||= licenseLabel(node.license)
    hit.cover ||= link(entries(node.thumbnailUrl)[0], url)
    hit.duration ||= timeLabel(node.duration)
    for (const el of entries(node.interactionStatistic)) {
      const stat = record(el)
      const action = schemaType(record(stat.interactionType)['@type'] || stat.interactionType)
      const value = metricValue(stat.userInteractionCount)
      if (Object.hasOwn(interactions, action) && value != null) counts[interactions[action]] = value
    }
    for (const key of ['@graph', 'mainEntity', 'video', 'audio', 'associatedMedia']) visit(node[key], depth + 1)
    if (kind !== 'video' && kind !== 'audio') {
      for (const item of entries(node.image)) add('image', record(item).contentUrl || record(item).url || item)
    }
  }
  for (const tag of root.querySelectorAll('script[type="application/ld+json"]').slice(0, 14)) visit(parseJson(tag.rawText))

  for (const kind of ['video', 'audio'] as const) {
    for (const tag of root.querySelectorAll(kind + '[src], ' + kind + ' source[src]')) add(kind, tag.getAttribute('src'))
    if (/html|flash/i.test(first('og:' + kind + ':type') ?? '')) continue
    for (const suffix of [':secure_url', ':url', '']) {
      for (const src of meta.get('og:' + kind + suffix) ?? []) add(kind, src)
    }
  }
  add(hit.kind === 'audio' ? 'audio' : 'video', first('twitter:player:stream'))
  if (hit.kind) add(hit.kind, first('contenturl'))
  if (files.video.length) hit.kind = 'video'
  else if (!hit.kind && files.audio.length) hit.kind = 'audio'
  if (!hit.title && !hit.kind && !hit.cover) throw new CollectionError('restricted')
  hit.title ||= assetTitle(url)
  hit.counts = counts
  if (hit.kind === 'video' || hit.kind === 'audio') {
    // Multiple source elements normally represent encodings of one work.
    hit.files = files[hit.kind].slice(0, 1)
  } else {
    if (!files.image.length) {
      for (const tag of root.querySelectorAll('article figure img[src], main picture img[src]')) {
        const src = tag.getAttribute('src')
        if (!/avatar|logo|pixel|icon|banner/i.test(src ?? '')) add('image', src)
      }
    }
    const isAlbum = hit.kind === 'image' || /image|photo|gallery/i.test(ogType) ||
      (platform === 'douyin' && /\/note\//.test(new URL(url).pathname)) ||
      (platform === 'xiaohongshu' && !!first('og:xhs:note_like', 'og:xhs:note_collect')) ||
      (meta.get('og:image')?.length ?? 0) > 1
    if (!files.image.length && isAlbum) {
      for (const src of meta.get('og:image') ?? [hit.cover]) add('image', src)
    }
    if (files.image.length) {
      hit.files = imageDownloads ? files.image.slice(0, imageDownloads) : files.image
      hit.kind = 'image'
      hit.cover ||= files.image[0].url
    }
  }
  if (!hit.files?.length && !title && !hit.cover && !Object.keys(counts).length) throw new CollectionError('restricted')
  return hit
}
