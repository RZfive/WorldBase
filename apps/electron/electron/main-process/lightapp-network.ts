import { get } from 'node:https'
import { publicConnection } from '../../src/main/system-capabilities/public-endpoint.js'
export { publicEndpoint } from '../../src/main/system-capabilities/public-endpoint.js'

export async function readLightAppText (value: string): Promise<string> {
  const signal = AbortSignal.timeout(15000)
  const connection = await publicConnection(value)
  return new Promise((resolve, reject) => {
    const request = get({ ...connection, signal }, response => {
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
