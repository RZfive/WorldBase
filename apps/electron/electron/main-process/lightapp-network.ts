import { lookup } from 'node:dns/promises'
import { get } from 'node:https'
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

export async function readLightAppText (value: string): Promise<string> {
  const url = publicEndpoint(value)
  const signal = AbortSignal.timeout(15000)
  const addresses = await lookup(url.hostname, { all: true, family: 4 })
  if (!addresses.length || addresses.some(x => ipaddr.parse(x.address).range() !== 'unicast')) {
    throw new Error('Address not allowed')
  }
  return new Promise((resolve, reject) => {
    const request = get({
      hostname: addresses[0].address, servername: url.hostname, path: url.pathname + url.search,
      headers: { Host: url.hostname, Accept: 'text/plain, application/json, text/csv' },
      agent: false, signal
    }, response => {
      const status = response.statusCode ?? 0
      if (status < 200 || status >= 300) {
        response.destroy()
        reject(new Error('HTTP ' + status))
        return
      }
      const chunks: Buffer[] = []
      let length = 0
      response.on('error', reject)
      response.on('data', (chunk: Buffer) => {
        length += chunk.length
        if (length > 512 * 1024) response.destroy(new Error('Response exceeds 512 KiB'))
        else chunks.push(chunk)
      })
      response.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')))
    })
    request.on('error', reject)
  })
}
