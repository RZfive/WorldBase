import type {
  BotMemoryStats, LongTermGoalDefinition as Goal, LongTermGoalMemoryEntry as Memory
} from '../../shared/long-term-goal-types.js'

export const MEMORY_LIMITS = {
  entries: 64,
  storage: 48 * 1024,
  context: 6 * 1024,
  organization: 12 * 1024
} as const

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

export function remember (entries: Memory[], input: Memory): void {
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

export function curateMemory (goal: Goal, entries: Memory[], now = Date.now()): {
  memories: Memory[]; context: string; stats: BotMemoryStats
} {
  const focus = [
    goal.todayFocus, goal.gapSummary, goal.nextTasks.find(task => task.status === 'todo')?.title,
    goal.successCriteria, goal.objective
  ].map(value => clipBytes(value || '', 768)).join(' ')
  const query = terms(focus)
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
      const score = (confirmed(item) ? 150 : weight[item.kind]) + 32 * item.importance +
        20 / (1 + age / 7) + 4 * matches(item, query)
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
  for (const item of diversify(memories.filter(entry => !live.has(compact(entry.content))))) {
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

export function searchMemory (entries: Memory[], goalId: string, selected: string[], text: string): string[] {
  const query = terms(clipBytes(text, 256))
  if (!query.size) return []
  return entries.filter(entry => entry.goalId === goalId && !selected.includes(entry.id))
    .map(entry => ({ entry, hits: matches(entry, query) }))
    .filter(item => item.hits > 0)
    .sort((a, b) => b.hits - a.hits)
    .slice(0, 3)
    .map(({ entry }) => clipBytes(line(entry), 512))
}

export function organizationBatch (entries: Memory[]): Memory[] {
  return fitEntries(entries.filter(item => item.kind !== 'decision')
    .sort((a, b) => a.updatedAt.localeCompare(b.updatedAt)), MEMORY_LIMITS.organization)
}
