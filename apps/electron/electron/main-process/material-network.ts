import type { LookupAddress } from 'node:dns'
import { lookup } from 'node:dns/promises'
import { get as getHttp, type IncomingMessage } from 'node:http'
import { get as getHttps } from 'node:https'
import { isIP } from 'node:net'
import { createBrotliDecompress, createGunzip, createInflate } from 'node:zlib'
import ipaddr from 'ipaddr.js'
import { MATERIAL_MAX_BYTES, type MaterialFailure } from '@worldbase/creative-canvas/contracts/material-collection'

const MiB = 1024 * 1024
export const MATERIAL_LIMITS = { search: 4 * MiB, resolve: 3 * MiB, import: MATERIAL_MAX_BYTES, thumbnail: 5 * MiB, download: MATERIAL_MAX_BYTES }
type FetchPurpose = keyof typeof MATERIAL_LIMITS

export class CollectionError extends Error {
  reason: MaterialFailure
  constructor (reason: MaterialFailure) { super(reason); this.reason = reason }
}

export function publicMaterialUrl (raw: unknown, base?: string): URL {
  if (typeof raw !== 'string' || raw.length > 8192 || !raw.trim()) throw new CollectionError('invalid')
  let url: URL
  try { url = new URL(raw, base) } catch { throw new CollectionError('invalid') }
  const host = url.hostname.replace(/^\[|\]$|\.$/g, '')
  if (!['https:', 'http:'].includes(url.protocol) || url.username || url.password || url.port ||
    (!host.includes('.') && !isIP(host)) || /(?:^|\.)(?:localhost|local|internal|home|lan|arpa|onion)$/i.test(host) ||
    (isIP(host) && !publicAddress(host))) throw new CollectionError('invalid')
  url.hash = ''
  return url
}

function publicAddress (address: string): boolean {
  if (!ipaddr.isValid(address)) return false
  const ip = ipaddr.process(address)
  if (ip.range() !== 'unicast') return false
  if (ip.kind() === 'ipv4') return !/^198\.(?:18|19)\./.test(ip.toString())
  const bytes = ip.toByteArray()
  return (bytes[0] & 0xe0) === 0x20 && !address.includes('%')
}

export function allowedDestination (url: URL, address: string): boolean {
  // Some system DNS proxies map HTTPS names into the benchmark range.
  // Require a DNS name, TLS and normal certificate validation for that case.
  if (/^198\.(?:18|19)\./.test(address)) return url.protocol === 'https:' && !isIP(url.hostname)
  return publicAddress(address)
}

async function request (url: URL, signal: AbortSignal): Promise<IncomingMessage> {
  const host = url.hostname.replace(/^\[|\]$/g, '')
  const addresses = await new Promise<LookupAddress[]>((resolve, reject) => {
    const stop = () => reject(signal.reason)
    signal.addEventListener('abort', stop, { once: true })
    lookup(host, { all: true }).then(resolve, reject).finally(() => signal.removeEventListener('abort', stop))
  })
  signal.throwIfAborted()
  if (!addresses.length || addresses.some(item => !allowedDestination(url, item.address))) throw new CollectionError('invalid')
  const target = addresses.find(item => item.family === 4) ?? addresses[0]
  const get = url.protocol === 'https:' ? getHttps : getHttp
  // Pin the checked address. No ambient cookies, authentication or agent
  // socket reuse, including across redirects.
  return new Promise((resolve, reject) => {
    get(url, {
      signal, agent: false, family: target.family,
      lookup: (_host, _opts, done) => done(null, target.address, target.family),
      headers: {
        'User-Agent': 'WorldBase-MaterialCollector/1.0',
        'Accept': '*/*', 'Accept-Language': 'zh-CN,zh;q=0.9,en;q=0.7',
        'Accept-Encoding': 'identity'
      }
    }, resolve).on('error', reject)
  })
}

export interface MaterialResource { url: string; data: Buffer; type: string }

export async function fetchMaterial (
  input: string, purpose: FetchPurpose, signal: AbortSignal, get = request
): Promise<MaterialResource> {
  let url = publicMaterialUrl(input)
  for (let attempt = 0; attempt <= 5; attempt++) {
    signal.throwIfAborted()
    const response = await get(url, signal)
    const status = response.statusCode ?? 0
    try {
      if ([301, 302, 303, 307, 308].includes(status)) {
        const next = publicMaterialUrl(response.headers.location, url.href)
        if (url.protocol === 'https:' && next.protocol !== 'https:') throw new CollectionError('restricted')
        url = next
        continue
      }
      if ([401, 403, 429, 451].includes(status)) throw new CollectionError('restricted')
      if (status !== 200) throw new CollectionError('unavailable')
      const type = (response.headers['content-type'] ?? '').split(';')[0].trim().toLowerCase()
      const size = Number(response.headers['content-length'])
      const media = /^(image|video|audio)\//.test(type) || type === 'application/octet-stream'
      const probe = purpose === 'resolve' && media
      // A user-submitted file link can be good for only one request. Consume
      // that response in full, while keeping the lower cap for HTML pages.
      const limit = purpose === 'import' && !media ? MATERIAL_LIMITS.resolve : MATERIAL_LIMITS[purpose]
      if (!probe && size > limit) throw new CollectionError('tooLarge')
      if (type === 'image/svg+xml' || type.includes('mpegurl') || type.includes('dash+xml')) throw new CollectionError('unsupported')
      const encoding = response.headers['content-encoding']
      const decoder = encoding === 'br' ? createBrotliDecompress() : encoding === 'gzip' ? createGunzip() :
        encoding === 'deflate' ? createInflate() : undefined
      if (decoder) response.on('error', err => decoder.destroy(err))
      const stream = decoder ? response.pipe(decoder) : response
      const chunks: Buffer[] = []
      let length = 0
      for await (const chunk of stream) {
        length += chunk.length
        if (length > limit) throw new CollectionError('tooLarge')
        chunks.push(chunk)
        if (probe && length >= 1024) break
      }
      if (!length) throw new CollectionError('unavailable')
      return { url: url.href, data: Buffer.concat(chunks, length), type }
    } finally {
      response.destroy()
    }
  }
  throw new CollectionError('unavailable')
}
