import { createHash } from 'node:crypto'
import type { MemoryEmbeddingRuntimeConfig } from '../../shared/agent-workspace-types.js'
import { getEmbeddingsUrl } from '../settings/embedding-probe.js'

const MAX_INPUT_CHARS = 8000
const BATCH_SIZE = 32
const REQUEST_TIMEOUT_MS = 20000

export type PrepareBotMemoryEmbedding = (texts: string[], inspectOnly: boolean) => Promise<unknown>
export class EmbeddingProtectionError extends Error {}
interface EmbeddingBatch {
  texts: string[]
  protected: boolean[]
  identityGroups?: number[][]
}

/** The desktop host must have a working local privacy RPC before it can send anything. */
export async function prepareBotMemoryInputs (
  prepare: PrepareBotMemoryEmbedding,
  inputs: string[],
  inspectOnly: boolean
): Promise<EmbeddingBatch> {
  let result: Partial<EmbeddingBatch> | null
  try {
    result = await prepare(inputs, inspectOnly) as Partial<EmbeddingBatch> | null
  } catch {
    throw new EmbeddingProtectionError('embedding protection unavailable')
  }
  const { texts, protected: flags, identityGroups } = result ?? {}
  if (!Array.isArray(texts) || !Array.isArray(flags) ||
    inputs.length !== texts.length || inputs.length !== flags.length ||
    (inspectOnly && (!Array.isArray(identityGroups) || identityGroups.length !== inputs.length)) ||
    inputs.some((input, index) => {
      if (typeof texts[index] !== 'string' || typeof flags[index] !== 'boolean') return true
      if (flags[index] !== (texts[index] !== input) && !(flags[index] && texts[index] === '[REDACTED]')) return true
      const ids = identityGroups?.[index]
      return inspectOnly && (!Array.isArray(ids) ||
        ids.some(id => !flags[index] || !Number.isSafeInteger(id) || id < 1))
    })) {
    throw new EmbeddingProtectionError('invalid embedding protection response')
  }
  return { texts, protected: flags, identityGroups }
}

/**
 * Stable fingerprint of the embedding model space. Credentials and baseUrl
 * are intentionally excluded: rotating keys or URL formatting must not
 * invalidate stored vectors.
 */
export function botMemoryEmbeddingFingerprint (config: MemoryEmbeddingRuntimeConfig): string {
  const stable = JSON.stringify({
    preprocessing: 'rust-masked-v1',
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

type CachedVector = { hash: string; vector: number[] }
type BotEmbeddingInput =
  | { kind: 'query'; text: string }
  | { kind: 'document'; text: string; cached?: CachedVector }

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
  inputs: BotEmbeddingInput[],
  prepare: PrepareBotMemoryEmbedding,
  fetchImpl: typeof fetch = fetch,
  signal?: AbortSignal
): Promise<CachedVector[]> {
  if (inputs.length === 0) return []
  const url = getEmbeddingsUrl(config.baseUrl)
  if (!url) throw new Error('embedding provider base url is empty')
  signal?.throwIfAborted()
  // Scan the entire goal together, including cached notes. A labeled secret
  // in one note can recur unlabeled in the query or another HTTP batch.
  const raw = inputs.map(({ kind, text }) =>
    ((kind === 'query' ? config.queryPrefix : config.documentPrefix) || '') + (text.trim() || ' '))
  const safe = await prepareBotMemoryInputs(prepare, raw, false)
  signal?.throwIfAborted()
  if (inputs.some((item, i) => item.kind === 'query' && safe.protected[i])) return []
  const pending: { index: number; text: string }[] = []
  const results = safe.texts.map((text, index): CachedVector => {
    // Cache by the exact outbound copy: changes in masking must invalidate it.
    const clipped = Array.from(text).slice(0, MAX_INPUT_CHARS).join('')
    const hash = createHash('sha256').update(clipped).digest('hex')
    const input = inputs[index]
    if (input.kind === 'document' && input.cached?.hash === hash && validVector(input.cached.vector)) return input.cached
    pending.push({ index, text: clipped })
    return { hash, vector: [] }
  })
  let dimension: number | null = null
  for (let start = 0; start < pending.length; start += BATCH_SIZE) {
    signal?.throwIfAborted()
    const batch = pending.slice(start, start + BATCH_SIZE).map(item => item.text)
    const timeout = AbortSignal.timeout(REQUEST_TIMEOUT_MS)
    const headers: Record<string, string> = { 'Content-Type': 'application/json' }
    if (config.apiKey) headers.Authorization = `Bearer ${config.apiKey}`
    const response = await fetchImpl(url, {
      method: 'POST',
      headers,
      body: JSON.stringify({ model: config.modelId, input: batch }),
      signal: signal ? AbortSignal.any([timeout, signal]) : timeout
    }).catch(() => {
      signal?.throwIfAborted()
      throw new Error('embedding request failed')
    })
    const ok = typeof response.ok === 'boolean'
      ? response.ok
      : typeof response.status === 'number' && response.status >= 200 && response.status < 300
    if (!ok) {
      throw new Error(`embedding request failed: HTTP ${response.status}`)
    }
    const payload = await response.json().catch(() => {
      throw new Error('invalid embedding response')
    }) as { data?: unknown }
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
    for (const [offset, item] of ordered.entries()) {
      const embedding = item?.embedding
      if (!validVector(embedding)) {
        throw new Error('embedding response contains an invalid vector')
      }
      if (dimension === null) dimension = embedding.length
      else if (embedding.length !== dimension) {
        throw new Error('embedding response has inconsistent dimensions')
      }
      results[pending[start + offset].index].vector = [...embedding]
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
