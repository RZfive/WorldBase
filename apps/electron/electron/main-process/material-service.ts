import { createHash } from 'node:crypto'
import sharp from 'sharp'
import {
  detectMedia, isSocialPost, MATERIAL_MAX_BYTES, MATERIAL_PLATFORMS, type MaterialFile, type SiteDownloadRequest, platformFor, type MaterialFeed, type MaterialRequest, type MaterialResponse, type MaterialSite, type MaterialHit, type VideoSearchFilters,
} from '@worldbase/creative-canvas/contracts/material-collection'
import { CollectionError, fetchMaterial, publicMaterialUrl, type MaterialResource } from './material-network.js'
import { parseMaterialPage } from './material-pages.js'
import { searchAddress, parseMaterialResults } from './material-search.js'

const feeds: MaterialFeed[] = ['site', 'openImages', 'openAudio']
type SearchSite = (site: MaterialSite, query: string, signal: AbortSignal, filters?: VideoSearchFilters) => Promise<MaterialHit[]>

type ReceiveDownload = (request: SiteDownloadRequest, signal: AbortSignal) => Promise<MaterialResource>

export class MaterialCollectorService {
  private readonly active = new Map<string, AbortController>()
  private readonly fetchResource: typeof fetchMaterial
  private readonly searchSite?: SearchSite
  private readonly receiveDownload?: ReceiveDownload

  constructor (fetchResource = fetchMaterial, searchSite?: SearchSite, receiveDownload?: ReceiveDownload) {
    this.fetchResource = fetchResource
    this.searchSite = searchSite
    this.receiveDownload = receiveDownload
  }

  abortAll () {
    for (const abort of this.active.values()) abort.abort()
    this.active.clear()
  }

  async run (input: MaterialRequest): Promise<MaterialResponse> {
    if (typeof input?.id !== 'string' || !/^[\w-]{1,72}$/.test(input.id)) return { type: 'error', reason: 'invalid' }
    if (input.type === 'cancel') {
      this.active.get(input.id)?.abort()
      return { type: 'error', reason: 'cancelled' }
    }
    if (this.active.has(input.id) || this.active.size >= 12) return { type: 'error', reason: 'busy' }
    const controller = new AbortController()
    this.active.set(input.id, controller)
    const includeFile = input.type === 'resolve' && input.includeFile === true
    const timeout = AbortSignal.timeout(input.type === 'siteDownload' ? 600_000 :
      input.type === 'download' || includeFile ? 90_000 : input.type === 'thumbnail' ? 9_000 : 16_000)
    const signal = AbortSignal.any([controller.signal, timeout])
    try {
      if (input.type === 'search') {
        if (typeof input.query !== 'string' || input.query.length > 160 || !feeds.includes(input.feed) ||
          (input.platform !== undefined && !MATERIAL_PLATFORMS.includes(input.platform))) throw new CollectionError('invalid')
        const url = searchAddress(input.query, input.feed, input.platform)
        const { platform: site, filters } = input
        if (filters !== undefined && (site !== 'bilibili' || !filters || typeof filters !== 'object' || Array.isArray(filters) ||
          (filters.short !== undefined && typeof filters.short !== 'boolean') ||
          (filters.days !== undefined && (!Number.isSafeInteger(filters.days) || filters.days < 1 || filters.days > 36500)) ||
          (filters.page !== undefined && filters.page !== 2))) throw new CollectionError('invalid')
        if (input.feed === 'site' && site && site !== 'web' && (site !== 'bilibili' || filters)) {
          if (!this.searchSite) throw new CollectionError('unavailable')
          const items = await this.searchSite(site, input.query.trim().slice(0, 100), signal, filters)
          signal.throwIfAborted()
          return { type: 'results', items: items.filter(hit =>
            hit.platform === site && platformFor(hit.url) === site && isSocialPost(hit.url)) }
        }
        const page = await this.fetchResource(url, 'search', signal)
        signal.throwIfAborted()
        const items = parseMaterialResults(page.data.toString('utf8'), input.feed, input.platform)
        return { type: 'results', items }
      }
      let resource: MaterialResource
      if (input.type === 'siteDownload') {
        if (!Number.isSafeInteger(input.guestId) || input.guestId <= 0 || typeof input.source !== 'string' ||
          input.source.length > 8192 || !isSocialPost(input.source)) throw new CollectionError('invalid')
        if (!this.receiveDownload) throw new CollectionError('unavailable')
        resource = await this.receiveDownload(input, signal)
      } else {
        if (input.type !== 'resolve' && input.type !== 'download' && input.type !== 'thumbnail') throw new CollectionError('invalid')
        resource = await this.fetchResource(publicMaterialUrl(input.url).href, includeFile ? 'import' : input.type, signal)
      }
      signal.throwIfAborted()
      if (resource.data.length > MATERIAL_MAX_BYTES) throw new CollectionError('tooLarge')
      const mime = detectMedia(resource.data)
      if (input.type === 'resolve' && (!includeFile || !mime)) return { type: 'page', page: parseMaterialPage(resource) }
      if (!mime || /(?:text\/|html|xml|json)/i.test(resource.type)) throw new CollectionError('unsupported')
      const image = mime.startsWith('image/')
      const preview = input.type === 'thumbnail'
      if (preview && !image) throw new CollectionError('unsupported')
      let bytes = resource.data
      if (image) {
        const decoder = sharp(bytes, { limitInputPixels: 64_000_000 })
        try {
          if (preview) {
            bytes = await decoder.rotate().resize({ width: 540, height: 440, fit: 'inside', withoutEnlargement: true })
              .jpeg({ quality: 82 }).toBuffer()
          } else {
            const { width, height } = await decoder.metadata()
            if (width < 2 || height < 2) throw new CollectionError('unsupported')
          }
        } catch { throw new CollectionError('unsupported') }
      }
      signal.throwIfAborted()
      const digest = preview ? '' : createHash('sha256').update(bytes).digest('hex')
      const file: MaterialFile = { type: 'file', mime: preview ? 'image/jpeg' : mime, digest, bytes }
      if (!includeFile) return file
      // The bytes are already available. Never request the same one-time
      // file as a remote thumbnail or cache its redirected delivery URL.
      const page = parseMaterialPage(resource)
      return { type: 'page', page: { ...page, cover: undefined, files: undefined }, file }
    } catch (error) {
      if (controller.signal.aborted) return { type: 'error', reason: 'cancelled' }
      if (timeout.aborted) return { type: 'error', reason: 'timeout' }
      return { type: 'error', reason: error instanceof CollectionError ? error.reason : 'unavailable' }
    } finally {
      if (this.active.get(input.id) === controller) this.active.delete(input.id)
    }
  }
}
