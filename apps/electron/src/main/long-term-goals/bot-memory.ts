import { createHash } from 'node:crypto'
import type {
  BotMemoryStats, LongTermGoalDefinition as Goal, LongTermGoalMemoryEntry as Memory
} from '../../shared/long-term-goal-types.js'
import { cosineSimilarity, prepareBotMemoryInputs, type PrepareBotMemoryEmbedding } from './bot-memory-embedding.js'

export const MEMORY_LIMITS = {
  entries: 256,
  storage: 192 * 1024,
  context: 6 * 1024,
  organization: 24 * 1024
} as const

export interface MemorySearchOptions {
  queryVector?: number[] | null
  vectorFor?: (entry: Memory) => number[] | null
}

/** Count the encoded data, including punctuation, rather than estimating tokens from JS length. */
export function clipBytes (text: string, limit: number): string {
  if (Buffer.byteLength(text) <= limit) return text
  if (limit < 3) return ''
  const bytes = Buffer.from(text)
  // Preserve a suffix too. File names, version numbers and negations often come last.
  let tail = bytes.length - Math.floor((limit - 3) / 4)
  let head = limit - 3 - (bytes.length - tail)
  while ((bytes[head] & 0xc0) === 0x80) head--
  while ((bytes[tail] & 0xc0) === 0x80) tail++
  return bytes.toString('utf8', 0, head) + '…' + bytes.toString('utf8', tail)
}

const transientDays = { plan: 3, progress_summary: 7, daily_review: 14, blocker: 7 }
const transientCaps = { plan: 3, progress_summary: 6, daily_review: 3, blocker: 4 }
export function isTransient (kind: Memory['kind']): kind is keyof typeof transientDays {
  return Object.hasOwn(transientDays, kind)
}

const weight: Record<Memory['kind'], number> = {
  decision: 48, skill: 45, artifact: 45, achievement: 40, blocker: 36,
  plan: 20, progress_summary: 16, daily_review: 14, execution_brief: 0, goal_profile: 0
}
const labels: Record<Memory['kind'], string> = {
  decision: '历史决定', skill: '方法', artifact: '产物', achievement: '成果', blocker: '曾遇阻',
  plan: '计划', progress_summary: '进展', daily_review: '复盘', execution_brief: '', goal_profile: ''
}

// Synchronous fallback for offline reads. Keep this grammar aligned with
// worldbase_privacy::has_unresolved_mask. Never revive an old chat alias.
const unresolvedMask = /\[(?:WB_(?:[a-z]+(?:_|\])|\.|…)|REDACTED(?:\]|_))|\bWB_[a-z]+_[0-9a-f]{16}_\d+/i
function hasBrokenReference (entry: Memory): boolean {
  return unresolvedMask.test(entry.title) || unresolvedMask.test(entry.content)
}

function compact (text: string): string {
  return text.trim().replace(/\s+/gu, ' ')
}

function terms (text: string): Set<string> {
  const words = new Set<string>()
  for (const [word] of text.toLowerCase().matchAll(/\p{Script=Han}+|[\p{Script=Latin}\p{N}._-]+|\p{L}+/gu)) {
    if (/^\p{Script=Han}/u.test(word)) {
      const chars = [...word]
      for (let i = 1; i < chars.length; i++) words.add(chars[i - 1] + chars[i])
    } else if (word.length >= 2) words.add(word)
  }
  return words
}

function matches (entry: Memory, query: Set<string>): number {
  const tokens = terms(entry.title + ' ' + entry.content)
  let hits = 0
  for (const token of tokens) if (query.has(token)) hits++
  return Math.min(8, hits)
}

function canonical (entry: Memory): Memory {
  return {
    ...entry,
    title: clipBytes(compact(entry.title), 180),
    content: clipBytes(entry.content.trim(), entry.kind === 'decision' ? 3072 : 1536),
    sourceRunId: entry.sourceRunId || null
  }
}

function confirmed (entry: Memory): boolean {
  return entry.kind === 'decision' && !entry.sourceRunId
}

// Newest observation wins for rolling data. Two decisions or two techniques can
// have the same generic title, and identifiers / URLs can be case sensitive.
function sameSlot (entry: Memory): string {
  return isTransient(entry.kind) ? entry.kind + ':' + entry.title : ''
}

function protectedEntry (entry: Memory): boolean {
  return entry.kind === 'decision'
}

function validVector (value: unknown): value is number[] {
  return Array.isArray(value) && value.length > 0 &&
    value.every(item => typeof item === 'number' && Number.isFinite(item))
}

interface SemanticContext {
  queryVector: number[]
  vectorFor: (entry: Memory) => number[] | null
}

function semanticContext (options?: MemorySearchOptions): SemanticContext | null {
  if (!options || typeof options.vectorFor !== 'function') return null
  if (!validVector(options.queryVector)) return null
  return { queryVector: options.queryVector, vectorFor: options.vectorFor }
}

function entryCosine (entry: Memory, context: SemanticContext): number {
  try {
    return cosineSimilarity(context.vectorFor(entry), context.queryVector)
  } catch {
    return 0
  }
}

const SEMANTIC_SEARCH_WEIGHT = 0.7
const SEMANTIC_CURATE_WEIGHT = 40
const SUMMARY_TITLE = '自动整理的历史摘要'
const SUMMARY_CONTENT_LIMIT = 6 * 1024
const MERGE_MIN_AGE_MS = 7 * 86400000
const MERGE_EXCLUDED_KINDS = new Set<Memory['kind']>(['decision', 'skill', 'achievement', 'artifact'])

export function remember (entries: Memory[], input: Memory): void {
  if (hasBrokenReference(input)) return
  const next = canonical(input)
  const slot = sameSlot(next)
  const index = entries.findIndex(item => item.goalId === next.goalId && item.kind === next.kind &&
    ((slot && sameSlot(item) === slot) || compact(item.content) === compact(next.content)))
  if (index >= 0) {
    const prior = entries[index]
    if (confirmed(prior) && !confirmed(next)) return
    next.id = prior.id
    next.createdAt = prior.createdAt
    if (compact(next.content) === compact(prior.content)) next.importance = Math.max(prior.importance, next.importance)
    entries.splice(index, 1)
  }
  entries.unshift(next)
}

/** Keep complete JSON entries, allowing for both brackets and every comma. */
function fitEntries (entries: Memory[], limit: number): Memory[] {
  const kept: Memory[] = []
  let size = 2
  for (const item of entries) {
    const bytes = Buffer.byteLength(JSON.stringify(item)) + (kept.length ? 1 : 0)
    if (size + bytes > limit) continue
    kept.push(item)
    size += bytes
    if (kept.length === MEMORY_LIMITS.entries) break
  }
  return kept
}

function line (entry: Memory): string {
  const label = confirmed(entry) ? '已确认决定' : labels[entry.kind]
  return clipBytes(`- [${label}] ${entry.title} · ${compact(entry.content)}`, confirmed(entry) ? 1400 : 680)
}

function diversify (entries: Memory[]): Memory[] {
  const first: Memory[] = []
  const rest: Memory[] = []
  const categories = new Set<string>()
  for (const entry of entries) {
    const category = confirmed(entry) ? 'confirmed' : entry.kind
    if (categories.has(category)) rest.push(entry)
    else first.push(entry)
    categories.add(category)
  }
  return [...first, ...rest]
}

export function curateMemory (goal: Goal, entries: Memory[], now = Date.now(), options?: MemorySearchOptions): {
  memories: Memory[]; context: string; stats: BotMemoryStats
} {
  const focus = [
    goal.todayFocus, goal.gapSummary, goal.nextTasks.find(task => task.status === 'todo')?.title,
    goal.successCriteria, goal.objective
  ].map(value => clipBytes(value || '', 768)).join(' ')
  const query = terms(focus)
  const semantic = semanticContext(options)
  const seen = new Set<string>()
  const slots = new Set<string>()
  const ids = new Set<string>()
  const counts = new Map<string, number>()
  const ranked = entries.filter(item => item.goalId === goal.id && item.kind !== 'goal_profile' &&
    item.kind !== 'execution_brief' && item.title !== '自动压缩的长期记忆摘要')
    .sort((a, b) => Number(confirmed(b)) - Number(confirmed(a)) ||
      Number(isTransient(a.kind)) - Number(isTransient(b.kind)) || b.updatedAt.localeCompare(a.updatedAt))
    .map(canonical)
    .filter(item => {
      const key = compact(item.content)
      const slot = sameSlot(item)
      if (!key || ids.has(item.id) || seen.has(key) || (slot && slots.has(slot))) return false
      if (isTransient(item.kind)) {
        if (now - Date.parse(item.updatedAt) > transientDays[item.kind] * 86400000) return false
        const count = counts.get(item.kind) || 0
        if (count >= transientCaps[item.kind]) return false
        counts.set(item.kind, count + 1)
        slots.add(slot)
      }
      ids.add(item.id)
      seen.add(key)
      return true
    })
    .map(item => {
      const age = Math.max(0, now - Date.parse(item.updatedAt)) / 86400000
      const boost = semantic ? entryCosine(item, semantic) * SEMANTIC_CURATE_WEIGHT : 0
      const score = (confirmed(item) ? 150 : weight[item.kind]) + 32 * item.importance +
        20 / (1 + age / 7) + 4 * matches(item, query) + boost
      return { item, score }
    })
    .sort((a, b) => b.score - a.score || b.item.updatedAt.localeCompare(a.item.updatedAt))
    .map(({ item }) => item)
  // An endless stream of one high-scoring category must not crowd out all
  // others. Protect user decisions first, then reserve a place per category.
  // The replan immediately after an intervention must see the newest answer,
  // even when earlier decisions happen to match more keywords.
  const decisions = ranked.filter(confirmed).sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))
  const memories = fitEntries([
    ...decisions, ...diversify(ranked.filter(item => !confirmed(item)))
  ], MEMORY_LIMITS.storage)
  const live = new Set([goal.objective, goal.successCriteria, goal.progressSummary, goal.gapSummary, goal.todayFocus,
    ...(goal.lastEvidence || []), ...goal.nextTasks.map(task => task.title)].map(value => compact(value || '')))
  const selectedIds: string[] = []
  let context = ''
  for (const item of diversify(memories.filter(entry => !hasBrokenReference(entry) && !live.has(compact(entry.content))))) {
    const candidate = context ? context + '\n' + line(item) : line(item)
    if (Buffer.byteLength(candidate) > MEMORY_LIMITS.context) continue
    selectedIds.push(item.id)
    context = candidate
  }
  return {
    memories, context,
    stats: {
      entryCount: memories.length, entryLimit: MEMORY_LIMITS.entries,
      storedBytes: Buffer.byteLength(JSON.stringify(memories)), storageLimitBytes: MEMORY_LIMITS.storage,
      contextBytes: Buffer.byteLength(context), contextLimitBytes: MEMORY_LIMITS.context, selectedIds
    }
  }
}

/** A masked contact has no unique vector. Match original values locally, never a shared domain or token. */
export async function searchExactBotMemory (
  entries: Memory[], goalId: string, selected: string[], query: string,
  prepare?: PrepareBotMemoryEmbedding
): Promise<string[] | undefined> {
  if (unresolvedMask.test(query)) return []
  const candidates = entries.filter(entry => !hasBrokenReference(entry) && entry.goalId === goalId && !selected.includes(entry.id) &&
    entry.kind !== 'goal_profile' && entry.kind !== 'execution_brief')
  // Group numbers are local to this single Rust inspection. The original
  // query has no model prefix, so the prefix can never be a lookup target.
  const texts = [query, ...candidates.map(entry => entry.title + '\n' + entry.content)]
  const checked = prepare ? await prepareBotMemoryInputs(prepare, texts, true) : undefined
  if (checked && !checked.protected[0]) return undefined
  const groups = checked?.identityGroups
  const wanted = new Set(groups?.[0])
  if (wanted.size > 32 || !query.trim()) return []
  const matches: string[] = []
  for (const [index, entry] of candidates.entries()) {
    const found = groups?.[index + 1] ?? []
    if (!wanted.size) {
      // No confirmed identifiers (including credentials or legacy aliases).
      // If the privacy engine is unavailable, require an exact field match.
      if (found.length || !(prepare ? texts[index + 1].includes(query) : entry.title === query || entry.content === query)) continue
    } else if (!found.length || found.some(id => !wanted.has(id))) continue
    matches.push(clipBytes(line(entry), 512))
    if (matches.length === 3) break
  }
  return matches
}

export function searchMemory (
  entries: Memory[], goalId: string, selected: string[], text: string, options?: MemorySearchOptions
): string[] {
  if (unresolvedMask.test(text)) return []
  entries = entries.filter(entry => !hasBrokenReference(entry))
  const semantic = semanticContext(options)
  const query = terms(clipBytes(text, 256))
  if (!semantic) {
    if (!query.size) return []
    return entries.filter(entry => entry.goalId === goalId && !selected.includes(entry.id))
      .map(entry => ({ entry, hits: matches(entry, query) }))
      .filter(item => item.hits > 0)
      .sort((a, b) => b.hits - a.hits)
      .slice(0, 3)
      .map(({ entry }) => clipBytes(line(entry), 512))
  }
  return entries.filter(entry => entry.goalId === goalId && entry.kind !== 'goal_profile' &&
    entry.kind !== 'execution_brief' && !selected.includes(entry.id))
    .map(entry => {
      const hits = matches(entry, query)
      const cosine = entryCosine(entry, semantic)
      const score = hits / 8 + cosine * SEMANTIC_SEARCH_WEIGHT
      return { entry, hits, cosine, score }
    })
    .filter(item => item.cosine >= 0.25 || item.hits > 0)
    .sort((a, b) => b.score - a.score)
    .slice(0, 3)
    .map(({ entry }) => clipBytes(line(entry), 512))
}

export function organizationBatch (entries: Memory[]): Memory[] {
  return fitEntries(entries.filter(item => item.kind !== 'decision' && !hasBrokenReference(item))
    .sort((a, b) => a.updatedAt.localeCompare(b.updatedAt)), MEMORY_LIMITS.organization)
}

interface TrackedMemory {
  entry: Memory
  index: number
}

function timeValue (value: string | undefined): number {
  const parsed = value ? Date.parse(value) : NaN
  return Number.isFinite(parsed) ? parsed : -Infinity
}

function newerFirst (a: TrackedMemory, b: TrackedMemory): number {
  const aUpdated = timeValue(a.entry.updatedAt)
  const bUpdated = timeValue(b.entry.updatedAt)
  if (aUpdated !== bUpdated) return aUpdated > bUpdated ? -1 : 1
  const aImportance = Number.isFinite(a.entry.importance) ? a.entry.importance : 0
  const bImportance = Number.isFinite(b.entry.importance) ? b.entry.importance : 0
  if (aImportance !== bImportance) return bImportance - aImportance
  const aCreated = timeValue(a.entry.createdAt)
  const bCreated = timeValue(b.entry.createdAt)
  if (aCreated !== bCreated) return aCreated > bCreated ? -1 : 1
  return a.index - b.index
}

function serializedBytes (entries: Memory[]): number {
  return Buffer.byteLength(JSON.stringify(entries))
}

function rawEntriesBytes (entries: Memory[]): number {
  return entries.reduce((total, entry) => total + Buffer.byteLength(JSON.stringify(entry)), 0)
}

function buildSummaryEntry (goalId: string, merged: Memory[], now: number, mergedBytes: number): Memory | null {
  const stamp = new Date(now).toISOString()
  const lines: string[] = []
  let used = 0
  const reserve = 48
  let included = 0
  for (const entry of merged) {
    const title = compact(entry.title) || '未命名'
    const body = compact(entry.content)
    const lineText = clipBytes(`- [${entry.kind}] ${title}${body ? '：' + body : ''}`, 180)
    const lineBytes = Buffer.byteLength(lineText) + (lines.length ? 1 : 0)
    if (used + lineBytes + reserve > SUMMARY_CONTENT_LIMIT && lines.length > 0) break
    lines.push(lineText)
    used += lineBytes
    included++
  }
  const remaining = merged.length - included
  let content = lines.join('\n')
  if (remaining > 0) content += `\n…另 ${remaining} 条`
  content = clipBytes(content, SUMMARY_CONTENT_LIMIT)
  if (!content) return null
  const id = 'auto_summary_' + createHash('sha256')
    .update(goalId + '\0' + now + '\0' + merged.map(item => item.id).join('\0'))
    .digest('hex').slice(0, 12)
  const build = (text: string): Memory => ({
    id, goalId, kind: 'progress_summary', title: SUMMARY_TITLE, content: text,
    importance: 0.35, sourceRunId: null, createdAt: stamp, updatedAt: stamp
  })
  let summary = build(content)
  let guard = 0
  while (Buffer.byteLength(JSON.stringify(summary)) >= mergedBytes && guard < 24) {
    const bytes = Buffer.byteLength(summary.content)
    if (bytes <= 0) break
    const next = clipBytes(summary.content, Math.floor(bytes * 0.7))
    if (next === summary.content) break
    summary = build(next)
    guard++
  }
  if (!summary.content || Buffer.byteLength(JSON.stringify(summary)) >= mergedBytes) return null
  return summary
}

/**
 * Deterministic (non-AI) memory maintenance for one goal: expires stale
 * transient notes, removes duplicates, folds old low-value history into a
 * bounded progress_summary when over budget, and evicts further unprotected
 * entries until the entry/size limits are met. Input objects are not mutated.
 */
export function autoCompactMemory (
  entries: Memory[],
  goalId: string,
  options: { now?: number; maxEntries?: number; maxBytes?: number } = {}
): { memories: Memory[]; removed: number; merged: number; summary?: string } {
  const now = typeof options.now === 'number' && Number.isFinite(options.now) ? options.now : Date.now()
  const maxEntries = typeof options.maxEntries === 'number' && Number.isFinite(options.maxEntries)
    ? Math.max(0, Math.floor(options.maxEntries))
    : Math.floor(MEMORY_LIMITS.entries * 0.75)
  const maxBytes = typeof options.maxBytes === 'number' && Number.isFinite(options.maxBytes)
    ? Math.max(0, Math.floor(options.maxBytes))
    : Math.floor(MEMORY_LIMITS.storage * 0.8)
  const original = entries.filter(item => item.goalId === goalId)
  if (original.length === 0) return { memories: entries.map(item => ({ ...item })), removed: 0, merged: 0 }
  const others = entries.filter(item => item.goalId !== goalId)
  let pool: TrackedMemory[] = original.map((entry, index) => ({ entry, index }))
  const beforeCount = pool.length
  let expired = 0
  let deduped = 0
  let mergedCount = 0
  let evicted = 0

  pool = pool.filter(item => {
    if (!isTransient(item.entry.kind) || protectedEntry(item.entry)) return true
    const updated = timeValue(item.entry.updatedAt)
    if (updated === -Infinity) return true
    if (now - updated > transientDays[item.entry.kind] * 2 * 86400000) {
      expired++
      return false
    }
    return true
  })

  const grouped = new Map<string, TrackedMemory[]>()
  for (const item of pool) {
    if (protectedEntry(item.entry)) continue
    const canon = canonical(item.entry)
    const slot = sameSlot(canon)
    const key = slot ? 'slot:' + slot : 'exact:' + canon.kind + '\0' + canon.title + '\0' + canon.content
    const list = grouped.get(key)
    if (list) list.push(item)
    else grouped.set(key, [item])
  }
  const dropped = new Set<number>()
  for (const list of grouped.values()) {
    if (list.length < 2) continue
    const ordered = [...list].sort(newerFirst)
    for (const item of ordered.slice(1)) dropped.add(item.index)
  }
  deduped = dropped.size
  if (deduped > 0) pool = pool.filter(item => !dropped.has(item.index))

  const overLimit = (items: TrackedMemory[]): boolean =>
    items.length > maxEntries || serializedBytes(items.map(item => item.entry)) > maxBytes

  if (overLimit(pool)) {
    const mergeable = pool.filter(item => {
      if (protectedEntry(item.entry) || MERGE_EXCLUDED_KINDS.has(item.entry.kind)) return false
      const updated = timeValue(item.entry.updatedAt)
      return updated !== -Infinity && now - updated > MERGE_MIN_AGE_MS
    })
    if (mergeable.length > 0) {
      const ordered = [...mergeable].sort(newerFirst)
      const mergedEntries = ordered.map(item => item.entry)
      const summaryEntry = buildSummaryEntry(goalId, mergedEntries, now, rawEntriesBytes(mergedEntries))
      if (summaryEntry) {
        const mergedIndexes = new Set(ordered.map(item => item.index))
        const survivors = pool.filter(item => !mergedIndexes.has(item.index))
        pool = [{ entry: summaryEntry, index: -1 }, ...survivors]
        mergedCount = mergedEntries.length
      }
    }
  }

  const importanceOf = (entry: Memory): number => Number.isFinite(entry.importance) ? entry.importance : 0
  while (overLimit(pool)) {
    const evictable = pool.filter(item => !protectedEntry(item.entry))
    if (evictable.length === 0) break
    evictable.sort((a, b) => {
      const ai = importanceOf(a.entry)
      const bi = importanceOf(b.entry)
      if (ai !== bi) return ai - bi
      const at = timeValue(a.entry.updatedAt)
      const bt = timeValue(b.entry.updatedAt)
      if (at !== bt) return at < bt ? -1 : 1
      return a.index - b.index
    })
    const victim = evictable[0]
    evicted++
    pool = pool.filter(item => item !== victim)
  }

  const processed = pool.map(item => ({ ...item.entry }))
  const removed = beforeCount - processed.length
  const changed = removed > 0 || mergedCount > 0
  if (!changed) return { memories: entries.map(item => ({ ...item })), removed: 0, merged: 0 }
  const parts: string[] = []
  if (mergedCount > 0) parts.push(`合并 ${mergedCount} 条历史为摘要`)
  if (expired > 0) parts.push(`清理过期 ${expired} 条`)
  if (deduped > 0) parts.push(`去重 ${deduped} 条`)
  if (evicted > 0) parts.push(`淘汰 ${evicted} 条`)
  return {
    memories: [...processed, ...others.map(item => ({ ...item }))],
    removed,
    merged: mergedCount,
    summary: `自动整理记忆：${parts.join('，')}。`
  }
}
