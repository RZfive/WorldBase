import fs from 'node:fs'
import path from 'node:path'
import crypto from 'node:crypto'
import {
  isKnowledgeSource,
  normalizeDailySuggestionPreferences,
  normalizeSuggestionScene,
  type DailySuggestionBatch,
  type DailySuggestionPreferences,
  type KnowledgeSource,
  type SuggestionType,
  type WorkSuggestion
} from '../../shared/daily-suggestion-types.js'
import {
  GENERATED_SEED_ID_PREFIX,
  isKnowledgeDiscipline,
  titleKey,
  type GeneratedKnowledgeCard,
  type GeneratedKnowledgeSeed,
  type KnowledgeSeedHistoryEntry
} from '../suggestions/knowledge-seeds.js'
import { staticSuggestionForId } from '../suggestions/static-suggestions.js'

export interface KnowledgeReplenishState {
  /** ISO time of the last successful top-up, empty when none. */
  lastSuccessAt: string
  /** Local date of the last attempt (success or failure); an attempt is only repeated the same day when a refresh has driven a pool to 80% consumption. */
  lastAttemptDate: string
  lastError: string
}

interface DailySuggestionStoreSnapshot {
  preferences: DailySuggestionPreferences
  /** Newest first, capped at MAX_BATCH_HISTORY. */
  batches: DailySuggestionBatch[]
  dismissedIds: string[]
  /** Consecutive dismissals per type, reset when the user picks an item of that type. */
  typeDismissStreaks: Partial<Record<SuggestionType, number>>
  /** Same idea for knowledge sources. */
  knowledgeDismissStreaks: Partial<Record<KnowledgeSource, number>>
  /** Seeds and pool cards shown recently, oldest first, so draws avoid repeats. */
  knowledgeSeedHistory: KnowledgeSeedHistoryEntry[]
  /** The random seed resolved for today plus how often it was swapped. */
  knowledgeToday: { date: string; seedId: string; shuffleCount: number }
  /** Per-installation salt so two users do not draw the same seed on the same day. */
  knowledgeSalt: string
  /** Model-written seeds, oldest first, capped at MAX_GENERATED_SEEDS. */
  knowledgeGeneratedSeeds: GeneratedKnowledgeSeed[]
  /** Model-written cards for the LLM knowledge sources, oldest first, capped at MAX_KNOWLEDGE_CARDS. */
  knowledgeCardPool: GeneratedKnowledgeCard[]
  /** Rotated on every knowledge draw so the next draw hands out different cards. */
  knowledgeCardCursor: number
  knowledgeReplenish: KnowledgeReplenishState
}

const MAX_BATCH_HISTORY = 7
const MAX_DISMISSED_IDS = 400
const MAX_SEED_HISTORY = 200
export const MAX_GENERATED_SEEDS = 120
export const MAX_KNOWLEDGE_CARDS = 60
const GENERATED_TITLE_MAX = 80
const GENERATED_DESCRIPTION_MAX = 200
const GENERATED_PROMPT_MAX = 1000

function normalizeString (value: unknown): string {
  return typeof value === 'string' ? value.trim() : ''
}

function normalizeStringArray (value: unknown): string[] {
  if (!Array.isArray(value)) return []
  const seen = new Set<string>()
  for (const item of value) {
    const next = normalizeString(item)
    if (next) seen.add(next)
  }
  return Array.from(seen)
}

function normalizeSuggestion (value: unknown): WorkSuggestion | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null
  const raw = value as Record<string, unknown>
  const id = normalizeString(raw.id)
  const title = normalizeString(raw.title)
  const prompt = normalizeString(raw.prompt)
  const layer = raw.layer === 'daily' || raw.layer === 'explore' || raw.layer === 'knowledge' ? raw.layer : null
  const source = raw.source === 'llm' || raw.source === 'static' ? raw.source : null
  const type = normalizeString(raw.type)
  if (!id || !title || !prompt || !layer || !source || !type) return null
  // Never replay an old preview-only prompt as an executable instruction.
  if (raw.scene && typeof raw.scene === 'object' && 'planMode' in raw.scene && raw.scene.planMode === true) return null
  const definition = source === 'static' && layer !== 'knowledge' ? staticSuggestionForId(id) : undefined
  if (source === 'static' && layer !== 'knowledge' && !definition) return null
  const rawKnowledge = raw.knowledge && typeof raw.knowledge === 'object' && !Array.isArray(raw.knowledge)
    ? raw.knowledge as Record<string, unknown>
    : null
  const knowledge = rawKnowledge && isKnowledgeSource(rawKnowledge.source)
    ? {
        source: rawKnowledge.source,
        discipline: normalizeString(rawKnowledge.discipline) || undefined,
        seedId: normalizeString(rawKnowledge.seedId) || undefined
      }
    : undefined
  if (layer === 'knowledge' && !knowledge) return null
  return {
    id,
    layer,
    type: type as WorkSuggestion['type'],
    title,
    description: normalizeString(raw.description) || undefined,
    prompt,
    scene: layer === 'knowledge' ? undefined : definition ? definition.scene : normalizeSuggestionScene(raw.scene),
    sendMode: definition?.sendMode ?? (raw.sendMode === 'send' ? 'send' : 'fill'),
    source,
    featureTag: definition?.featureTag,
    knowledge,
    generatedAt: normalizeString(raw.generatedAt) || new Date(0).toISOString(),
    validUntil: normalizeString(raw.validUntil) || new Date(0).toISOString(),
    fresh: raw.fresh === true
  }
}

function normalizeBatch (value: unknown): DailySuggestionBatch | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null
  const raw = value as Record<string, unknown>
  const date = normalizeString(raw.date)
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) return null
  const status = raw.status === 'ok' || raw.status === 'partial' || raw.status === 'failed' ? raw.status : null
  if (!status) return null
  // A previous swap could store the same pool card twice, sometimes with
  // different date prefixes. Keep one slot and let the service refill gaps.
  const items: WorkSuggestion[] = []
  const seen = new Set<string>()
  for (const entry of Array.isArray(raw.items) ? raw.items : []) {
    const item = normalizeSuggestion(entry)
    if (!item) continue
    if (item.layer === 'knowledge') {
      const key = item.knowledge?.seedId ?? item.id
      if (seen.has(key)) continue
      seen.add(key)
    }
    items.push(item)
  }
  const manualRefreshCount = typeof raw.manualRefreshCount === 'number' && Number.isFinite(raw.manualRefreshCount)
    ? Math.max(0, Math.floor(raw.manualRefreshCount))
    : 0
  return {
    date,
    status,
    items,
    generatedAt: normalizeString(raw.generatedAt) || new Date(0).toISOString(),
    error: normalizeString(raw.error) || undefined,
    manualRefreshCount,
    providerId: normalizeString(raw.providerId) || null,
    modelId: normalizeString(raw.modelId) || null
  }
}

function normalizeStreaks<K extends string> (value: unknown, accept: (key: string) => boolean): Partial<Record<K, number>> {
  const streaks: Partial<Record<K, number>> = {}
  const raw = value && typeof value === 'object' ? value as Record<string, unknown> : {}
  for (const [key, count] of Object.entries(raw)) {
    if (!accept(key)) continue
    if (typeof count === 'number' && Number.isFinite(count) && count > 0) {
      streaks[key as K] = Math.floor(count)
    }
  }
  return streaks
}

function normalizeSeedHistory (value: unknown): KnowledgeSeedHistoryEntry[] {
  if (!Array.isArray(value)) return []
  const entries: KnowledgeSeedHistoryEntry[] = []
  for (const item of value) {
    if (!item || typeof item !== 'object') continue
    const raw = item as Record<string, unknown>
    const seedId = normalizeString(raw.seedId)
    const date = normalizeString(raw.date)
    if (!seedId || !/^\d{4}-\d{2}-\d{2}$/.test(date)) continue
    entries.push({ seedId, date })
  }
  return entries.slice(-MAX_SEED_HISTORY)
}

function clipStored (value: unknown, max: number): string {
  const text = normalizeString(value).replace(/\s+/g, ' ')
  return text.length <= max ? text : text.slice(0, max)
}

/** One persisted generated seed; anything malformed is dropped rather than repaired. */
function normalizeGeneratedSeedRecord (value: unknown): GeneratedKnowledgeSeed | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null
  const raw = value as Record<string, unknown>
  const id = normalizeString(raw.id)
  if (!id.startsWith(GENERATED_SEED_ID_PREFIX) || !/^[a-z0-9-]+$/.test(id)) return null
  if (!isKnowledgeDiscipline(raw.discipline)) return null
  const rawCopy = raw.copy && typeof raw.copy === 'object' && !Array.isArray(raw.copy) ? raw.copy as Record<string, unknown> : null
  if (!rawCopy) return null
  const locale = normalizeString(rawCopy.locale)
  const title = clipStored(rawCopy.title, GENERATED_TITLE_MAX)
  const description = clipStored(rawCopy.description, GENERATED_DESCRIPTION_MAX)
  const prompt = clipStored(rawCopy.prompt, GENERATED_PROMPT_MAX)
  if (!locale || !title || !prompt) return null
  return {
    id,
    discipline: raw.discipline,
    copy: {
      locale,
      title,
      description,
      prompt,
      createdAt: normalizeString(rawCopy.createdAt) || new Date(0).toISOString()
    }
  }
}

function normalizeGeneratedSeeds (value: unknown): GeneratedKnowledgeSeed[] {
  if (!Array.isArray(value)) return []
  const seen = new Set<string>()
  const seeds: GeneratedKnowledgeSeed[] = []
  for (const item of value) {
    const seed = normalizeGeneratedSeedRecord(item)
    if (!seed || seen.has(seed.id)) continue
    seen.add(seed.id)
    seeds.push(seed)
  }
  return seeds.slice(-MAX_GENERATED_SEEDS)
}

const KNOWLEDGE_CARD_SOURCES = new Set(['cross-discipline', 'work-domain', 'interest'])
const KNOWLEDGE_CARD_ID_PREFIX = 'kc-'

/** One persisted pool card; anything malformed is dropped rather than repaired. */
function normalizeKnowledgeCard (value: unknown): GeneratedKnowledgeCard | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null
  const raw = value as Record<string, unknown>
  const id = normalizeString(raw.id)
  if (!id.startsWith(KNOWLEDGE_CARD_ID_PREFIX) || /[:\s]/.test(id)) return null
  if (typeof raw.source !== 'string' || !KNOWLEDGE_CARD_SOURCES.has(raw.source)) return null
  const rawCopy = raw.copy && typeof raw.copy === 'object' && !Array.isArray(raw.copy) ? raw.copy as Record<string, unknown> : null
  if (!rawCopy) return null
  const locale = normalizeString(rawCopy.locale)
  const title = clipStored(rawCopy.title, GENERATED_TITLE_MAX)
  const description = clipStored(rawCopy.description, GENERATED_DESCRIPTION_MAX)
  const prompt = clipStored(rawCopy.prompt, GENERATED_PROMPT_MAX)
  if (!locale || !title || !prompt) return null
  return {
    id,
    source: raw.source as GeneratedKnowledgeCard['source'],
    discipline: normalizeString(raw.discipline) || undefined,
    copy: {
      locale,
      title,
      description,
      prompt,
      createdAt: normalizeString(rawCopy.createdAt) || new Date(0).toISOString()
    }
  }
}

function normalizeKnowledgeCards (value: unknown): GeneratedKnowledgeCard[] {
  if (!Array.isArray(value)) return []
  const seen = new Set<string>()
  const cards: GeneratedKnowledgeCard[] = []
  for (const item of value) {
    const card = normalizeKnowledgeCard(item)
    if (!card || seen.has(card.id)) continue
    seen.add(card.id)
    cards.push(card)
  }
  return cards.slice(-MAX_KNOWLEDGE_CARDS)
}

function normalizeReplenish (value: unknown): KnowledgeReplenishState {
  const raw = value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {}
  const lastAttemptDate = normalizeString(raw.lastAttemptDate)
  return {
    lastSuccessAt: normalizeString(raw.lastSuccessAt),
    lastAttemptDate: /^\d{4}-\d{2}-\d{2}$/.test(lastAttemptDate) ? lastAttemptDate : '',
    lastError: normalizeString(raw.lastError)
  }
}

function normalizeSnapshot (value: unknown): DailySuggestionStoreSnapshot {
  const raw = value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {}
  const batches = Array.isArray(raw.batches)
    ? raw.batches.map(normalizeBatch).filter((batch): batch is DailySuggestionBatch => batch !== null)
    : []
  batches.sort((a, b) => (a.date < b.date ? 1 : a.date > b.date ? -1 : 0))
  const rawToday = raw.knowledgeToday && typeof raw.knowledgeToday === 'object' ? raw.knowledgeToday as Record<string, unknown> : {}
  const todayDate = normalizeString(rawToday.date)
  const todaySeedId = normalizeString(rawToday.seedId)
  const shuffleCount = typeof rawToday.shuffleCount === 'number' && Number.isFinite(rawToday.shuffleCount) ? Math.max(0, Math.floor(rawToday.shuffleCount)) : 0
  const cursor = typeof raw.knowledgeCardCursor === 'number' && Number.isFinite(raw.knowledgeCardCursor) ? Math.max(0, Math.floor(raw.knowledgeCardCursor)) : 0
  return {
    preferences: normalizeDailySuggestionPreferences(raw.preferences),
    batches: batches.slice(0, MAX_BATCH_HISTORY),
    dismissedIds: normalizeStringArray(raw.dismissedIds).slice(-MAX_DISMISSED_IDS),
    typeDismissStreaks: normalizeStreaks<SuggestionType>(raw.typeDismissStreaks, () => true),
    knowledgeDismissStreaks: normalizeStreaks<KnowledgeSource>(raw.knowledgeDismissStreaks, isKnowledgeSource),
    knowledgeSeedHistory: normalizeSeedHistory(raw.knowledgeSeedHistory),
    knowledgeToday: /^\d{4}-\d{2}-\d{2}$/.test(todayDate) && todaySeedId
      ? { date: todayDate, seedId: todaySeedId, shuffleCount }
      : { date: '', seedId: '', shuffleCount: 0 },
    knowledgeSalt: normalizeString(raw.knowledgeSalt) || crypto.randomUUID(),
    knowledgeGeneratedSeeds: normalizeGeneratedSeeds(raw.knowledgeGeneratedSeeds),
    knowledgeCardPool: normalizeKnowledgeCards(raw.knowledgeCardPool),
    knowledgeCardCursor: cursor,
    knowledgeReplenish: normalizeReplenish(raw.knowledgeReplenish)
  }
}

/**
 * JSON-file persistence for daily suggestions, mirroring ScheduledTaskStore.
 * Everything is read through a normalizer so a hand-edited or partially
 * written file degrades to defaults instead of crashing startup.
 */
export class DailySuggestionStore {
  private readonly filePath: string
  private cache: DailySuggestionStoreSnapshot | null = null

  constructor (userDataPath: string) {
    this.filePath = path.join(userDataPath, 'daily-suggestions.json')
  }

  private read (): DailySuggestionStoreSnapshot {
    if (this.cache) return this.cache
    try {
      if (fs.existsSync(this.filePath)) {
        const raw = fs.readFileSync(this.filePath, 'utf-8')
        this.cache = normalizeSnapshot(JSON.parse(raw))
        return this.cache
      }
    } catch (error) {
      console.error('[daily-suggestions] Failed to read store:', (error as Error).message)
    }
    this.cache = normalizeSnapshot({})
    return this.cache
  }

  private write (snapshot: DailySuggestionStoreSnapshot): void {
    const normalized = normalizeSnapshot(snapshot)
    try {
      fs.mkdirSync(path.dirname(this.filePath), { recursive: true })
      fs.writeFileSync(this.filePath, JSON.stringify(normalized, null, 2), 'utf-8')
      this.cache = normalized
    } catch (error) {
      console.error('[daily-suggestions] Failed to write store:', (error as Error).message)
      throw error
    }
  }

  getPreferences (): DailySuggestionPreferences {
    return JSON.parse(JSON.stringify(this.read().preferences)) as DailySuggestionPreferences
  }

  savePreferences (preferences: DailySuggestionPreferences): DailySuggestionPreferences {
    const snapshot = this.read()
    this.write({ ...snapshot, preferences: normalizeDailySuggestionPreferences(preferences) })
    return this.getPreferences()
  }

  getBatches (): DailySuggestionBatch[] {
    return JSON.parse(JSON.stringify(this.read().batches)) as DailySuggestionBatch[]
  }

  getBatch (date: string): DailySuggestionBatch | null {
    return this.getBatches().find(batch => batch.date === date) || null
  }

  /** Insert or replace the batch for `batch.date`, keeping the newest MAX_BATCH_HISTORY. */
  saveBatch (batch: DailySuggestionBatch): void {
    const snapshot = this.read()
    const others = snapshot.batches.filter(existing => existing.date !== batch.date)
    this.write({ ...snapshot, batches: [batch, ...others] })
  }

  getDismissedIds (): Set<string> {
    return new Set(this.read().dismissedIds)
  }

  dismiss (suggestionId: string, type?: SuggestionType, knowledgeSource?: KnowledgeSource): void {
    const snapshot = this.read()
    if (snapshot.dismissedIds.includes(suggestionId)) return
    const streaks = { ...snapshot.typeDismissStreaks }
    if (type) streaks[type] = (streaks[type] || 0) + 1
    const knowledgeStreaks = { ...snapshot.knowledgeDismissStreaks }
    if (knowledgeSource) knowledgeStreaks[knowledgeSource] = (knowledgeStreaks[knowledgeSource] || 0) + 1
    this.write({
      ...snapshot,
      dismissedIds: [...snapshot.dismissedIds, suggestionId],
      typeDismissStreaks: streaks,
      knowledgeDismissStreaks: knowledgeStreaks
    })
  }

  /** Picking an item ends that type's / source's dismissal streak. */
  recordPick (type?: SuggestionType, knowledgeSource?: KnowledgeSource): void {
    const snapshot = this.read()
    const hasType = type && snapshot.typeDismissStreaks[type]
    const hasSource = knowledgeSource && snapshot.knowledgeDismissStreaks[knowledgeSource]
    if (!hasType && !hasSource) return
    const streaks = { ...snapshot.typeDismissStreaks }
    if (type) delete streaks[type]
    const knowledgeStreaks = { ...snapshot.knowledgeDismissStreaks }
    if (knowledgeSource) delete knowledgeStreaks[knowledgeSource]
    this.write({ ...snapshot, typeDismissStreaks: streaks, knowledgeDismissStreaks: knowledgeStreaks })
  }

  getTypeDismissStreaks (): Partial<Record<SuggestionType, number>> {
    return { ...this.read().typeDismissStreaks }
  }

  getKnowledgeDismissStreaks (): Partial<Record<KnowledgeSource, number>> {
    return { ...this.read().knowledgeDismissStreaks }
  }

  getKnowledgeSalt (): string {
    return this.read().knowledgeSalt
  }

  getKnowledgeSeedHistory (): KnowledgeSeedHistoryEntry[] {
    return this.read().knowledgeSeedHistory.map(entry => ({ ...entry }))
  }

  /** The seed already resolved for `date`, if any. */
  getKnowledgeToday (date: string): { seedId: string; shuffleCount: number } | null {
    const today = this.read().knowledgeToday
    return today.date === date && today.seedId ? { seedId: today.seedId, shuffleCount: today.shuffleCount } : null
  }

  /** Pin today's seed and record it in history. `shuffle` bumps the swap counter. */
  setKnowledgeToday (date: string, seedId: string, shuffle: boolean): void {
    const snapshot = this.read()
    const current = this.getKnowledgeToday(date)
    const shuffleCount = shuffle ? (current?.shuffleCount || 0) + 1 : (current?.shuffleCount || 0)
    const history = snapshot.knowledgeSeedHistory.some(entry => entry.seedId === seedId && entry.date === date)
      ? snapshot.knowledgeSeedHistory
      : [...snapshot.knowledgeSeedHistory, { seedId, date }].slice(-MAX_SEED_HISTORY)
    this.write({ ...snapshot, knowledgeToday: { date, seedId, shuffleCount }, knowledgeSeedHistory: history })
  }

  getGeneratedSeeds (): GeneratedKnowledgeSeed[] {
    return JSON.parse(JSON.stringify(this.read().knowledgeGeneratedSeeds)) as GeneratedKnowledgeSeed[]
  }

  /**
   * Append model-written seeds, skipping ids already present. When the pool
   * overflows, the oldest seeds go first, except any listed in `keepIds`
   * (today's pinned seed must survive so the card does not change mid-day).
   */
  appendGeneratedSeeds (seeds: GeneratedKnowledgeSeed[], keepIds: readonly string[] = []): number {
    const snapshot = this.read()
    const existing = new Set(snapshot.knowledgeGeneratedSeeds.map(seed => seed.id))
    const fresh = seeds.filter(seed => {
      if (existing.has(seed.id)) return false
      existing.add(seed.id)
      return true
    })
    if (fresh.length === 0) return 0
    let merged = [...snapshot.knowledgeGeneratedSeeds, ...fresh]
    if (merged.length > MAX_GENERATED_SEEDS) {
      const keep = new Set(keepIds)
      const evictable = merged.filter(seed => !keep.has(seed.id))
      const excess = merged.length - MAX_GENERATED_SEEDS
      const evicted = new Set(evictable.slice(0, excess).map(seed => seed.id))
      merged = merged.filter(seed => !evicted.has(seed.id))
    }
    this.write({ ...snapshot, knowledgeGeneratedSeeds: merged })
    return fresh.length
  }

  getKnowledgeCards (): GeneratedKnowledgeCard[] {
    return JSON.parse(JSON.stringify(this.read().knowledgeCardPool)) as GeneratedKnowledgeCard[]
  }

  getKnowledgeCardCursor (): number {
    return this.read().knowledgeCardCursor
  }

  /** Advance the draw cursor so the next draw starts past what was shown. */
  bumpKnowledgeCardCursor (): number {
    const snapshot = this.read()
    const next = snapshot.knowledgeCardCursor + 1
    this.write({ ...snapshot, knowledgeCardCursor: next })
    return next
  }

  /**
   * Append pool cards, skipping ids and same-source same-locale titles already
   * present. Overflow evicts the oldest entries first, except `keepIds` — ids
   * shown today must survive so refreshes keep working within the day.
   */
  appendKnowledgeCards (cards: GeneratedKnowledgeCard[], keepIds: readonly string[] = []): number {
    const snapshot = this.read()
    const existingIds = new Set(snapshot.knowledgeCardPool.map(card => card.id))
    const existingTitles = new Set(
      snapshot.knowledgeCardPool.map(card => `${card.source}|${card.copy.locale}|${titleKey(card.copy.title)}`)
    )
    const fresh = cards.filter(card => {
      if (existingIds.has(card.id)) return false
      const title = `${card.source}|${card.copy.locale}|${titleKey(card.copy.title)}`
      if (existingTitles.has(title)) return false
      existingIds.add(card.id)
      existingTitles.add(title)
      return true
    })
    if (fresh.length === 0) return 0
    let merged = [...snapshot.knowledgeCardPool, ...fresh]
    if (merged.length > MAX_KNOWLEDGE_CARDS) {
      const keep = new Set(keepIds)
      const evictable = merged.filter(card => !keep.has(card.id))
      const excess = merged.length - MAX_KNOWLEDGE_CARDS
      const evicted = new Set(evictable.slice(0, excess).map(card => card.id))
      merged = merged.filter(card => !evicted.has(card.id))
    }
    this.write({ ...snapshot, knowledgeCardPool: merged })
    return fresh.length
  }

  /** Record drawn card ids in the shown-history so the reuse window skips them. */
  recordKnowledgeShown (date: string, ids: readonly string[]): void {
    if (ids.length === 0) return
    const snapshot = this.read()
    const known = new Set(snapshot.knowledgeSeedHistory.map(entry => `${entry.seedId}|${entry.date}`))
    const entries = snapshot.knowledgeSeedHistory.slice()
    for (const id of ids) {
      const key = `${id}|${date}`
      if (known.has(key)) continue
      known.add(key)
      entries.push({ seedId: id, date })
    }
    this.write({ ...snapshot, knowledgeSeedHistory: entries.slice(-MAX_SEED_HISTORY) })
  }

  getKnowledgeReplenish (): KnowledgeReplenishState {
    return { ...this.read().knowledgeReplenish }
  }

  setKnowledgeReplenish (state: Partial<KnowledgeReplenishState>): void {
    const snapshot = this.read()
    this.write({ ...snapshot, knowledgeReplenish: { ...snapshot.knowledgeReplenish, ...state } })
  }
}
