import { get } from 'node:https'
import { Readable } from 'node:stream'
import { lookup } from 'node:dns/promises'
import ipaddr from 'ipaddr.js'

// HTTPS GET only. Pin the validated public answer to this connection. Do not
// share the browser cookie jar, HTTP agent, redirects or local credentials.
export function publicEndpoint (value: string) {
  if (typeof value !== 'string' || value.length > 2048) throw new Error('Invalid URL')
  const url = new URL(value)
  if (url.protocol !== 'https:' || url.username || url.password || url.port ||
      !/^[a-z0-9.-]+\.[a-z]{2,}$/i.test(url.hostname) || url.hostname.endsWith('.local')) {
    throw new Error('Only public HTTPS hosts are supported')
  }
  return url
}

export async function publicConnection (value: string) {
  const url = publicEndpoint(value)
  const addresses = await lookup(url.hostname, { all: true, family: 4 })
  if (!addresses.length || addresses.some(x => ipaddr.parse(x.address).range() !== 'unicast')) {
    throw new Error('Address not allowed')
  }
  return {
    hostname: addresses[0].address, servername: url.hostname, path: url.pathname + url.search,
    headers: { Host: url.hostname, Accept: 'text/plain, application/json, text/csv' },
    agent: false as const
  }
}

export async function fetchPublicEndpoint (
  url: string, method: 'GET' | 'HEAD', signal: AbortSignal, adapter?: typeof fetch
): Promise<Response> {
  if (adapter) {
    publicEndpoint(url)
    return await adapter(url, { method, signal, redirect: 'error', credentials: 'omit' })
  }
  const connection = await publicConnection(url)
  signal.throwIfAborted()
  return await new Promise((resolve, reject) => {
    const req = get({ ...connection, method, signal }, response => {
      const status = response.statusCode || 0
      if (status < 200 || status > 599) {
        response.destroy()
        reject(new Error('Invalid HTTP status'))
        return
      }
      if (method === 'HEAD' || [204, 205, 304].includes(status)) {
        response.destroy()
        resolve(new Response(null, { status }))
        return
      }
      resolve(new Response(Readable.toWeb(response) as ReadableStream<Uint8Array>, { status }))
    })
    req.on('error', reject)
  })
}
