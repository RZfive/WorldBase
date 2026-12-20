import { toRaw } from 'vue'

/**
 * Snapshot JSON-shaped chat data for Electron. A shallow toRaw still leaves
 * nested Vue proxies in slices and workspace tabs. Copy their containers,
 * sharing immutable strings (especially image URLs) until the IPC boundary.
 */
export function chatSnapshot<T> (value: T): T {
  const copies = new WeakMap<object, unknown>()
  function copy (value: unknown): unknown {
    if (typeof value === 'number' && !Number.isFinite(value)) return null
    if (value === null || typeof value !== 'object') return value
    const raw = toRaw(value)
    if (raw instanceof Date) return raw.toJSON()
    if (copies.has(raw)) return copies.get(raw)
    if (Array.isArray(raw)) {
      const result: unknown[] = []
      copies.set(raw, result)
      for (const item of raw) result.push(copy(item) ?? null)
      return result
    }
    const result: Record<string, unknown> = {}
    copies.set(raw, result)
    for (const key of Object.keys(raw)) {
      const item = (raw as Record<string, unknown>)[key]
      if (item === undefined || typeof item === 'function' || typeof item === 'symbol') continue
      if (key === '__proto__') {
        Object.defineProperty(result, key, { value: copy(item), enumerable: true, writable: true, configurable: true })
      } else result[key] = copy(item)
    }
    return result
  }
  return copy(value) as T
}
