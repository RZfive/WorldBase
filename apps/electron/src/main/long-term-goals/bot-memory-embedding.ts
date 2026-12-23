import { createHash } from 'node:crypto'
import type { MemoryEmbeddingRuntimeConfig } from '../../shared/agent-workspace-types.js'
import { getEmbeddingsUrl } from '../settings/embedding-probe.js'

const MAX_INPUT_CHARS = 8000
const BATCH_SIZE = 32
const REQUEST_TIMEOUT_MS = 20000
const ERROR_BODY_LIMIT = 200

/**
 * Stable fingerprint of the embedding model space. Credentials and baseUrl
 * are intentionally excluded: rotating keys or URL formatting must not
 * invalidate stored vectors.
 */
export function botMemoryEmbeddingFingerprint (config: MemoryEmbeddingRuntimeConfig): string {
  const stable = JSON.stringify({
    providerId: config.providerId ?? '',
    modelId: config.modelId ?? '',
    dimensions: config.dimensions ?? null,
    queryPrefix: config.queryPrefix ?? '',
    documentPrefix: config.documentPrefix ?? '',
    distance: config.distance ?? '',
    normalized: config.normalized ?? null
  })
  return createHash('sha256').update(stable).digest('hex')
}

export function botMemoryContentHash (entry: { title: string; content: string }): string {
  return createHash('sha256').update(entry.title + '\n' + entry.content).digest('hex')
}

function hasIntegerIndex (item: unknown): boolean {
  if (!item || typeof item !== 'object') return false
  const index = (item as { index?: unknown }).index
  return typeof index === 'number' && Number.isInteger(index)
}

function hasNoIndex (item: unknown): boolean {
  if (!item || typeof item !== 'object') return false
  return (item as { index?: unknown }).index === undefined
}

function validVector (value: unknown): value is number[] {
  return Array.isArray(value) && value.length > 0 &&
    value.every(item => typeof item === 'number' && Number.isFinite(item))
}

export async function embedBotMemoryTexts (
  config: MemoryEmbeddingRuntimeConfig,
  texts: string[],
  kind: 'query' | 'document',
  fetchImpl: typeof fetch = fetch,
  signal?: AbortSignal
): Promise<number[][]> {
  if (texts.length === 0) return []
  const url = getEmbeddingsUrl(config.baseUrl)
  if (!url) throw new Error('embedding provider base url is empty')
  const prefix = (kind === 'query' ? config.queryPrefix : config.documentPrefix) || ''
  const inputs = texts.map(text => {
    let value = typeof text === 'string' ? text.trim() : ''
    if (value.length > MAX_INPUT_CHARS) value = value.slice(0, MAX_INPUT_CHARS)
    if (!value) value = ' '
    return prefix + value
  })
  const results: number[][] = []
  let dimension: number | null = null
  for (let start = 0; start < inputs.length; start += BATCH_SIZE) {
    signal?.throwIfAborted()
    const timeout = AbortSignal.timeout(REQUEST_TIMEOUT_MS)
    const batch = inputs.slice(start, start + BATCH_SIZE)
    const headers: Record<string, string> = { 'Content-Type': 'application/json' }
    if (config.apiKey) headers.Authorization = `Bearer ${config.apiKey}`
    const response = await fetchImpl(url, {
      method: 'POST',
      headers,
      body: JSON.stringify({ model: config.modelId, input: batch }),
      signal: signal ? AbortSignal.any([timeout, signal]) : timeout
    })
    const ok = typeof response.ok === 'boolean'
      ? response.ok
      : typeof response.status === 'number' && response.status >= 200 && response.status < 300
    if (!ok) {
      let body = ''
      try {
        body = typeof response.text === 'function' ? await response.text() : ''
      } catch {
        body = ''
      }
      const snippet = body.slice(0, ERROR_BODY_LIMIT)
      throw new Error(`embedding request failed: HTTP ${response.status}${snippet ? `: ${snippet}` : ''}`)
    }
    const payload = await response.json() as { data?: unknown }
    if (!payload || typeof payload !== 'object' || !Array.isArray(payload.data)) {
      throw new Error('embedding response missing data array')
    }
    const data = payload.data as Array<{ index?: unknown; embedding?: unknown }>
    if (data.length !== batch.length) {
      throw new Error(`embedding response count mismatch: expected ${batch.length}, got ${data.length}`)
    }
    const indexed = data.every(hasIntegerIndex)
    const unindexed = data.every(hasNoIndex)
    if (!indexed && !unindexed) throw new Error('embedding response has inconsistent indices')
    const ordered = indexed
      ? [...data].sort((a, b) => (a.index as number) - (b.index as number))
      : data
    if (indexed) {
      const seen = new Set<number>()
      for (const item of ordered) {
        const index = item.index as number
        if (index < 0 || index >= data.length || seen.has(index)) {
          throw new Error('embedding response has invalid indices')
        }
        seen.add(index)
      }
    }
    for (const item of ordered) {
      const embedding = item?.embedding
      if (!validVector(embedding)) {
        throw new Error('embedding response contains an invalid vector')
      }
      if (dimension === null) dimension = embedding.length
      else if (embedding.length !== dimension) {
        throw new Error('embedding response has inconsistent dimensions')
      }
      results.push([...embedding])
    }
  }
  return results
}

export function cosineSimilarity (a: number[] | null | undefined, b: number[] | null | undefined): number {
  if (!Array.isArray(a) || !Array.isArray(b) || a.length === 0 || a.length !== b.length) return 0
  let dot = 0
  let normA = 0
  let normB = 0
  for (let index = 0; index < a.length; index++) {
    const x = a[index]
    const y = b[index]
    if (typeof x !== 'number' || typeof y !== 'number' || !Number.isFinite(x) || !Number.isFinite(y)) return 0
    dot += x * y
    normA += x * x
    normB += y * y
  }
  if (normA === 0 || normB === 0) return 0
  const value = dot / (Math.sqrt(normA) * Math.sqrt(normB))
  if (!Number.isFinite(value)) return 0
  return Math.max(-1, Math.min(1, value))
}
