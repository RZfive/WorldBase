/** The guest browser owns sign-in. This contract never transports credentials. */
export const COLLECTION_PARTITION = 'worldbase-collection'
export const MATERIAL_MAX_BYTES = 96 * 1024 * 1024
export const MATERIAL_CHANNEL = 'creative-canvas:collect'
export const MATERIAL_TRANSFER_CHANNEL = 'creative-canvas:transfer'
export interface MaterialTransfer { id: string; received: number; total: number }
export const MATERIAL_PLATFORMS = ['douyin', 'xiaohongshu', 'channels', 'bilibili', 'web'] as const
export type MaterialPlatform = typeof MATERIAL_PLATFORMS[number]
export type MaterialSite = Exclude<MaterialPlatform, 'web'>
export type MaterialKind = 'video' | 'image' | 'audio'
export type MaterialCounts = Partial<Record<'likes' | 'views' | 'saves' | 'comments' | 'shares', number>>
export interface MaterialSource {
  url: string
  platform: MaterialPlatform
  author?: string
  published?: string
  license?: string
  rendition?: 'sample' | 'cover' | 'local' | 'platform' | 'linked'
  counts?: MaterialCounts
}

export interface MaterialFileLink {
  url: string
  kind?: MaterialKind
}

export interface MaterialHit extends MaterialSource {
  title: string
  kind?: MaterialKind
  cover?: string
  duration?: string
  description?: string
  /** Transient evidence only. The library persists the source, not model opinions. */
  review?: { method: 'rules' | 'text' | 'vision'; score: number; reason: string }
  /** Populated only for a real media URL, never from a search preview. */
  files?: MaterialFileLink[]
}

export type MaterialCredit = Pick<MaterialHit, 'url' | 'title' | 'author' | 'published'>

export interface CollectedSource extends MaterialSource {
  collectedAt: number
  digest: string
}

export type MaterialFeed = 'site' | 'openImages' | 'openAudio'
/** Public controls on Bilibili's video results page. Exact limits are
 * rechecked against the individual post after the coarse site filters. */
export interface VideoSearchFilters {
  short?: boolean
  days?: number
  page?: 2
}
export type MaterialRequest = { id: string } & (
  | { type: 'search'; query: string; feed: MaterialFeed; platform?: MaterialPlatform; filters?: VideoSearchFilters }
  | { type: 'resolve'; url: string; includeFile?: boolean }
  | { type: 'download' | 'thumbnail'; url: string }
  | { type: 'siteDownload'; guestId: number; source: string }
  | { type: 'openChannels' }
  | { type: 'cancel' }
)
export type SiteDownloadRequest = Extract<MaterialRequest, { type: 'siteDownload' }>
export type MaterialFailure = 'login' | 'verify' | 'clientRequired' | 'invalid' | 'restricted' | 'unavailable' | 'tooLarge' | 'unsupported' | 'cancelled' | 'timeout' | 'busy'
export interface MaterialFile { type: 'file'; mime: string; bytes: Uint8Array; digest: string }
export type MaterialResponse =
  | { type: 'opened' }
  | { type: 'results'; items: MaterialHit[] }
  | { type: 'page'; page: MaterialHit; file?: MaterialFile }
  | MaterialFile
  | { type: 'error'; reason: MaterialFailure }

export type SaveMaterial = (hit: MaterialHit, file: MaterialFile) => Promise<{ id: string; added: boolean }>

// Use the file signature for both downloaded and user-selected originals.
export function detectMedia (data: Uint8Array): string | undefined {
  if (data.length < 12) return
  const magic = String.fromCharCode(...data.subarray(0, 12))
  if (magic.startsWith('\x89PNG\r\n\x1a\n')) return 'image/png'
  if (magic.startsWith('\xff\xd8\xff')) return 'image/jpeg'
  if (magic.startsWith('GIF87a') || magic.startsWith('GIF89a')) return 'image/gif'
  if (magic.slice(4, 8) === 'ftyp') {
    if (/^avi[fs]$/.test(magic.slice(8))) return 'image/avif'
    if (/^(?:M4A |M4B |F4A )/.test(magic.slice(8))) return 'audio/mp4'
    if (/^(?:iso.|mp4.|M4V |avc1|dash|qt  |MSNV)/.test(magic.slice(8))) return 'video/mp4'
  }
  if (magic.startsWith('RIFF') && magic.endsWith('WEBP')) return 'image/webp'
  if (magic.startsWith('RIFF') && magic.endsWith('WAVE')) return 'audio/wav'
  if (magic.startsWith('\x1a\x45\xdf\xa3') && String.fromCharCode(...data.subarray(0, 1024)).includes('webm')) return 'video/webm'
  if (magic.startsWith('ID3') || data[0] === 255 && (data[1] & 0xe6) === 0xe2) return 'audio/mpeg'
  if (magic.startsWith('OggS')) return 'audio/ogg'
  if (magic.startsWith('fLaC')) return 'audio/flac'
}

export function platformFor (url: string): MaterialPlatform {
  let host = ''
  try { host = new URL(url).hostname.toLowerCase().replace(/\.$/, '') } catch { return 'web' }
  const is = (domain: string) => host === domain || host.endsWith('.' + domain)
  if (is('douyin.com') || is('iesdouyin.com')) return 'douyin'
  if (is('xiaohongshu.com') || is('xhslink.com')) return 'xiaohongshu'
  if (is('bilibili.com') || is('b23.tv')) return 'bilibili'
  if (is('channels.weixin.qq.com') || is('finder.video.qq.com') || is('weixin.qq.com') && /^\/(?:sph|finder)\//i.test(new URL(url).pathname)) return 'channels'
  return 'web'
}

/** Keep a stable source link. Signed CDN parameters and share tracking do
 * not belong in the project file or in long-lived library records. */
export function materialSourceUrl (raw: string): string {
  try {
    const url = new URL(raw)
    if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) return ''
    const post = url.pathname.match(/^\/(?:explore|discovery\/item|search_result)\/([a-f\d]{12,32})(?:\/|$)/i)
    const douyin = url.searchParams.get('modal_id')
    if (platformFor(raw) === 'xiaohongshu' && post) return 'https://www.xiaohongshu.com/explore/' + post[1]
    if (platformFor(raw) === 'douyin' && douyin && /^\d+$/.test(douyin)) return 'https://www.douyin.com/video/' + douyin
    if (platformFor(raw) === 'douyin') {
      const work = url.pathname.match(/^\/(?:share\/)?(video|note)\/(\d+)(?:\/|$)/)
      if (work) return 'https://www.douyin.com/' + work[1] + '/' + work[2]
    }
    if (platformFor(raw) === 'bilibili' && /^\/video\//.test(url.pathname)) {
      url.pathname = url.pathname.replace(/\/$/, '')
    }
    url.hash = ''
    for (const name of [...url.searchParams.keys()]) {
      if (!/^(?:id|vid|v|item_id|objectid|feedid|feed_id|finderusername|post_id|p|aid|bvid|video_id|object_id|article_id)$/i.test(name)) url.searchParams.delete(name)
    }
    return url.href
  } catch { return '' }
}

// Non-platform links can identify different works solely by their query.
// This key is for the current search only and is never persisted.
export function materialKey (raw: string): string {
  try {
    if (platformFor(raw) !== 'web') return materialSourceUrl(raw)
    const url = new URL(raw)
    url.hash = ''
    for (const key of [...url.searchParams.keys()]) {
      if (/^(utm_|fbclid|gclid)/i.test(key)) url.searchParams.delete(key)
    }
    return url.href
  } catch { return '' }
}

export function metricValue (value: unknown): number | undefined {
  if (typeof value !== 'string' && typeof value !== 'number') return
  const match = String(value).trim().replace(/[,，\s]/g, '').match(/^(\d+(?:\.\d+)?)(亿|万|千|[kwmb])?\+?$/i)
  if (!match) return
  const multipliers: Record<string, number> = { 千: 1e3, 万: 1e4, 亿: 1e8, k: 1e3, w: 1e4, m: 1e6, b: 1e9 }
  const n = Math.round(Number(match[1]) * (multipliers[match[2]?.toLowerCase()] ?? 1))
  return Number.isSafeInteger(n) && n >= 0 ? n : undefined
}

/** Preserve obvious media types even when a share page requires sign-in. */
export function postKind (url: string): MaterialKind | undefined {
  const platform = platformFor(url)
  if (platform === 'web') return
  const parsed = new URL(url)
  if (platform === 'channels' || /\/video\//.test(parsed.pathname) || parsed.searchParams.has('modal_id')) return 'video'
  if (platform === 'douyin' && /\/note\//.test(parsed.pathname)) return 'image'
}

export function isSocialPost (url: string): boolean {
  if (!canBrowseSource(url)) return false
  const parsed = new URL(url)
  switch (platformFor(url)) {
    case 'douyin': return /^\/(?:video|note|share\/(?:video|note))\/\d+/.test(parsed.pathname) || /^\d+$/.test(parsed.searchParams.get('modal_id') ?? '')
    case 'xiaohongshu': return /^\/(?:explore|discovery\/item|search_result)\/[a-f0-9]{12,}/i.test(parsed.pathname)
    case 'bilibili': return /^\/video\/(?:BV[\da-z]+|av\d+)(?:\/|$)/i.test(parsed.pathname)
    case 'channels': return /^\/(?:sph|finder)\/.+/i.test(parsed.pathname) || /\/(?:feed|video|post)\/[^/]+/i.test(parsed.pathname) ||
      (/\/(?:feed|video|post)\/?$/i.test(parsed.pathname) && [...parsed.searchParams].some(([key, value]) =>
        /^(?:id|vid|feed_?id|object_?id|video_id|post_id)$/i.test(key) && value))
    default: return false
  }
}

export function isShareRedirect (value: string): boolean {
  if (!canBrowseSource(value)) return false
  const { hostname, pathname } = new URL(value)
  return /^(?:v\.douyin\.com|(?:www\.)?xhslink\.com|b23\.tv)$/.test(hostname) && pathname.length > 1 ||
    hostname === 'weixin.qq.com' && pathname.startsWith('/sph/')
}

export function canBrowseSource (value: string): boolean {
  try {
    const url = new URL(value)
    return url.protocol === 'https:' && !url.port && !url.username && !url.password &&
      platformFor(url.href) !== 'web'
  } catch { return false }
}

/** A sign-in can redirect to a home feed or a previously opened search.
 * Accept results only if the current page is for this exact request. */
export function matchesSearchPage (value: string, site: MaterialSite, query: string): boolean {
  if (!canBrowseSource(value) || platformFor(value) !== site || !query.trim()) return false
  const url = new URL(value)
  const tidy = (s: string) => s.normalize('NFKC').trim().replace(/\s+/g, ' ').toLowerCase()
  let actual: string | null = null
  if (site === 'douyin' && url.pathname.startsWith('/search/')) {
    try { actual = decodeURIComponent(url.pathname.slice('/search/'.length).replace(/\/$/, '')) } catch { return false }
  } else if ((site === 'xiaohongshu' && /^\/search_result\/?$/.test(url.pathname)) ||
    (site === 'bilibili' && url.hostname === 'search.bilibili.com' && /^\/(?:video|all)\/?$/.test(url.pathname))) {
    actual = url.searchParams.get('keyword')
  }
  return !!actual && tidy(actual) === tidy(query)
}

export function collectionSite (platform: MaterialSite, query: string, filters?: VideoSearchFilters): string {
  const q = encodeURIComponent(query.trim())
  if (platform === 'douyin') return 'https://www.douyin.com/search/' + q
  if (platform === 'xiaohongshu') return 'https://www.xiaohongshu.com/search_result/?keyword=' + q
  if (platform === 'bilibili') {
    if (!filters) return 'https://search.bilibili.com/all?keyword=' + q
    const url = new URL('https://search.bilibili.com/video?keyword=' + q)
    if (filters.short) url.searchParams.set('duration', '1')
    if (filters.days) {
      const today = new Date()
      const end = today.setHours(23, 59, 59, 0)
      today.setDate(today.getDate() - (filters.days - 1))
      const start = today.setHours(0, 0, 0, 0)
      url.searchParams.set('pubtime_begin_s', String(start / 1000))
      url.searchParams.set('pubtime_end_s', String(end / 1000))
    }
    if (filters.page === 2) url.searchParams.set('page', '2')
    return url.href
  }
  // Channels only exposes search inside supported clients. Never treat
  // recommendations on the landing page as results for the user's query.
  return 'https://channels.weixin.qq.com/web/pages/home'
}
