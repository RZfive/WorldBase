import type { BotMetricReading, BotMetricTarget } from '../../shared/long-term-goal-types.js'

// A write, delegation, plan or old transcript cannot establish the current reading.
const sources = new Set([
  'read_current_page', 'computer_observe', 'web_fetch', 'fetch_webpage', 'web_search',
  'read_workspace_file', 'read_project_file', 'read_bound_file', 'local_read_file', 'read_file',
  'list_workspace_files', 'list_project_files', 'list_bound_folder', 'view_image', 'grep_workspace', 'grep_search'
])

/** Application candidates additionally require an attested value in this run. */
export function isMetricSource (name: string): boolean {
  return sources.has(name) || name.startsWith('app__') ||
    /^mcp__.+?__(?:read|get|fetch|query|list|count|search|inspect|snapshot|observe)(?:_|$|[A-Z])/.test(name)
}

function numbersIn (text: string): number[] {
  // Do not use URL IDs, dates, clock times, element refs or parts of larger numbers as proof.
  const data = text.normalize('NFKC').replaceAll('−', '-')
    .replace(/(?:https?|file):\/\/\S+|data:image\/\S+/gi, ' ')
    .replace(/\d{4}[-/.年]\d{1,2}[-/.月]\d{1,2}日?|\d{1,2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:?\d{2})?/g, ' ')
  const matches = data.match(/(?<![\w.+-])[+-]?\d+(?:,\d{3})*(?:\.\d+)?(?:[eE][+-]?\d+)?/g)
  return matches?.map(item => Number(item.replaceAll(',', ''))).filter(Number.isFinite) || []
}

/** A bare number or repetition of the metric label does not identify a source. */
export function normalizeBotMetricReading (input: unknown, target: BotMetricTarget): BotMetricReading | undefined {
  if (!input || typeof input !== 'object' || Array.isArray(input)) return
  const { value, evidence, verificationTool } = input as Record<string, unknown>
  if (typeof value !== 'number' || !Number.isFinite(value) || typeof verificationTool !== 'string' || !verificationTool.trim()) return
  if (typeof evidence !== 'string' || evidence.length > 500 || !numbersIn(evidence).includes(value)) return
  let source = evidence.replaceAll(target.name, '')
  if (target.unit) source = source.replaceAll(target.unit, '')
  if (!/\p{L}/u.test(source)) return
  return { value, evidence: evidence.trim(), verificationTool: verificationTool.trim() }
}

const metadata = new Set([
  'id', 'ref', 'url', 'uri', 'href', 'path', 'filePath', 'file_path', 'selector', 'query', 'rank', 'status',
  'status_code', 'code', 'width', 'height', 'viewport', 'bounds', 'size', 'length', 'offset', 'guidance',
  'image_url', 'dataUrl', 'timestamp', 'date', 'time', 'token', 'password', 'secret', 'authorization'
])

function parseResult (content: unknown): unknown {
  if (typeof content === 'string' && /^\s*[[{]/.test(content)) {
    try { return JSON.parse(content) } catch { /* plain text */ }
  }
  return content
}

function collectValues (raw: unknown, values: Set<number>, label: string, depth = 0): void {
  if (depth > 10 || values.size >= 4096) return
  const content = parseResult(raw)
  if (typeof content === 'number' && Number.isFinite(content)) values.add(content)
  if (typeof content === 'string') {
    for (const value of numbersIn(content.slice(0, 256_000))) {
      values.add(value)
      if (values.size >= 4096) break
    }
  } else if (Array.isArray(content)) {
    for (const item of content) collectValues(item, values, label, depth + 1)
  } else if (content && typeof content === 'object') {
    const data = content as Record<string, unknown>
    if (data.ok === false || data.success === false || data.isError === true || data.error) return
    // A matching structured field takes precedence over adjacent metrics in the same record.
    if (Object.hasOwn(data, label)) return collectValues(data[label], values, label, depth + 1)
    for (const [key, value] of Object.entries(data)) {
      if (metadata.has(key) || /(?:_at|At|_id|Id|_url|Length|Timestamp)$/.test(key)) continue
      collectValues(value, values, label, depth + 1)
    }
  }
}

/** Scoped to a single execution. Retain only numbers, never source bodies, screenshots or credentials. */
export function botMetricObservations (target: BotMetricTarget) {
  const observations = new Map<string, Set<number>>()
  return {
    observe (tool: string, content: unknown, failed: boolean, applicationRead = false): void {
      if (tool.startsWith('app__')) {
        // Only the harness can attest to a side-effect-free capability. A
        // matching name, search result or flag inside app output cannot.
        const values = new Set<number>()
        const result = parseResult(content)
        if (applicationRead && !failed && result && typeof result === 'object' &&
          'status' in result && result.status === 'ok' && 'data' in result) {
          collectValues(result.data, values, target.name)
        }
        observations.set(tool, values)
        return
      }
      if (!isMetricSource(tool) || tool === 'computer_observe' || tool === 'view_image') return
      const data = parseResult(content)
      // Screenshot-only tools supply no textual values. They still require a source quote
      // and a successful tool_end in the same execution, as do engines without result frames.
      if (tool === 'read_current_page' && data && typeof data === 'object' && 'mode' in data && data.mode === 'screenshot') return
      const values = failed ? new Set<number>() : observations.get(tool) || new Set<number>()
      if (!failed) collectValues(data, values, target.name)
      observations.set(tool, values)
    },
    reading (input: unknown, verificationTool: string): BotMetricReading | undefined {
      if (!input || typeof input !== 'object') return
      if (!isMetricSource(verificationTool)) return
      const reading = normalizeBotMetricReading({ ...input, verificationTool }, target)
      if (!reading) return
      const observed = observations.get(verificationTool)
      if (observed ? observed.has(reading.value) : !verificationTool.startsWith('app__')) return reading
    }
  }
}
