import { computed, onBeforeUnmount, reactive, ref, watch } from 'vue'
import type { StudioMediaAsset } from '../contracts/image-studio-types'
import {
  materialKey, platformFor, postKind, type MaterialFailure, type MaterialFile, type MaterialHit, type MaterialPlatform, type MaterialRequest,
  type MaterialResponse, type SaveMaterial,
} from '../contracts/material-collection'
import {
  ANALYZE_BRIEF, combineHits, insightRequest, interpretPlan, localOriginal, localPlan, mergeHit, readInsight, SEARCH_BRIEF, sharedLinks,
  type SearchPlan, type SearchScope,
} from '../material-collection'
import { useCanvasHost } from '../host-ui'
import { askWithin, discover, pool, refilterTurn, type Ask, type CollectionTurn, type Payload } from '../material-discovery'
import { makeCoverSheet } from './material-cover-sheet'
export type { CollectionTurn } from '../material-discovery'

export type MaterialAttachment =
  | { via: 'local'; file: File }
  | { via: 'platform'; file: MaterialFile; source: string }
  | { via: 'linked'; url: string }

type Job = {
  stage: 'resolving' | 'downloading' | 'saved' | 'failed'
  ids: string[]
  added: number
  total: number
  reason?: MaterialFailure | 'noFile' | 'storage' | 'mismatch'
}
export type CollectionIssue = NonNullable<Job['reason']> | 'tooMany'
export interface CollectionProps {
  assets: StudioMediaAsset[]
  save: SaveMaterial
  askAi?: Ask
  vision?: boolean
}

export function useMaterialCollection (props: CollectionProps, chinese: () => boolean = () => true) {
  const { services } = useCanvasHost()
  const turns = ref<CollectionTurn[]>([])
  const current = ref<CollectionTurn>()
  const jobs = reactive(new Map<string, Job>())
  const error = ref<CollectionIssue>()
  const batch = ref<{ total: number; finished: number; saved: number; failed: number; duplicate: number }>()
  const searching = ref(false)
  const importing = ref(false)
  const request = services.collectMaterial!
  let insightController: AbortController | undefined
  let searchController: AbortController | undefined
  let importController: AbortController | undefined

  async function send (data: Payload, signal: AbortSignal): Promise<MaterialResponse> {
    if (signal.aborted) return { type: 'error', reason: 'cancelled' }
    const id = crypto.randomUUID()
    const cancel = () => { void request({ id, type: 'cancel' }).catch(() => {}) }
    signal.addEventListener('abort', cancel, { once: true })
    try {
      const result = await request({ ...data, id })
      if (signal.aborted) return { type: 'error', reason: 'cancelled' }
      return result
    } catch { return { type: 'error', reason: 'unavailable' } } finally {
      signal.removeEventListener('abort', cancel)
    }
  }

  const savedIds = computed(() => new Set(props.assets.filter(item => item.webSource).map(asset => asset.id)))
  watch(savedIds, ids => {
    for (const [key, job] of jobs) {
      if (job.stage === 'saved' && job.ids.some(id => !ids.has(id))) jobs.delete(key)
    }
  })
  const jobKey = (item: MaterialHit) => materialKey(item.url) + (item.rendition === 'cover' ? '#cover' : '')
  const jobFor = (hit: MaterialHit) => jobs.get(jobKey(hit))
  const coverJob = (hit: MaterialHit) => jobs.get(materialKey(hit.url) + '#cover')

  function updateHit (turn: CollectionTurn, hit: MaterialHit, page: MaterialHit) {
    const index = turn.hits.findIndex(item => materialKey(item.url) === materialKey(hit.url))
    if (index === -1) return hit
    const updated = mergeHit(turn.hits[index], page)
    if (turn.method === 'links' && page.platform !== 'web') updated.platform = page.platform
    turn.hits[index] = updated
    return updated
  }

  async function importOne (turn: CollectionTurn, item: MaterialHit, signal: AbortSignal, original?: MaterialAttachment) {
    const job = reactive<Job>({ stage: 'resolving', ids: [], added: 0, total: 0 })
    jobs.set(jobKey(item), job)
    let hit = item
    const fail = (reason: CollectionIssue) => {
      job.stage = 'failed'
      if (reason !== 'tooMany') job.reason = reason
      return job
    }
    let resolvedFile: MaterialFile | undefined
    if (!original && !item.files?.length) {
      const result = await send({ type: 'resolve', url: item.url, includeFile: true }, signal)
      if (result.type !== 'page') return fail(result.type === 'error' ? result.reason : 'unavailable')
      hit = updateHit(turn, item, result.page)
      resolvedFile = result.file
    }
    const sources = original ? [original] : resolvedFile ? [{ via: 'resolved' as const, file: resolvedFile }] : hit.files
    if (!sources?.length) return fail('noFile')
    job.stage = 'downloading'
    job.total = sources.length
    for (const [index, file] of sources.entries()) {
      if (signal.aborted) return fail('cancelled')
      let result: MaterialResponse
      if ('via' in file && file.via === 'local') result = await localOriginal(file.file)
      else if ('file' in file) result = file.file
      else result = await send({ type: 'download', url: file.url }, signal)
      if (signal.aborted) return fail('cancelled')
      if (result.type !== 'file') {
        job.reason = result.type === 'error' ? result.reason : 'unavailable'
        continue
      }
      const expected = 'via' in file ? hit.kind : file.kind ?? hit.kind
      if (expected && !result.mime.startsWith(expected + '/')) {
        job.reason = original ? 'mismatch' : 'unsupported'
        continue
      }
      try {
        const name = original?.via === 'local' ? original.file.name : undefined
        const title = (hit.title || name || new URL(hit.url).hostname) + (job.total > 1 ? ' · ' + (index + 1) : '')
        const url = original?.via === 'platform' ? original.source : hit.url
        const saved = await props.save({ ...hit, url, title, rendition: original?.via ?? hit.rendition }, result)
        job.ids.push(saved.id)
        if (saved.added) job.added++
      } catch { return fail('storage') }
    }
    job.stage = job.reason ? 'failed' : 'saved'
    return job
  }

  async function importHits (items: MaterialHit[], original?: MaterialAttachment) {
    const target = current.value
    if (!target || importing.value || !items.length || (original && items.length !== 1)) return
    const controller = new AbortController()
    importController = controller
    importing.value = true
    const progress = reactive({ total: items.length, finished: 0, saved: 0, failed: 0, duplicate: 0 })
    batch.value = progress
    try {
      await pool(items, 2, controller.signal, async item => {
        const job = await importOne(target, item, controller.signal, original)
        progress.saved += job.added
        progress.duplicate += job.ids.length - job.added
        if (job.stage === 'failed' && job.reason !== 'cancelled') progress.failed++
        progress.finished++
      })
    } finally {
      if (controller === importController) {
        importing.value = false
        importController = undefined
        if (controller.signal.aborted) error.value = 'cancelled'
      }
    }
  }

  async function analyze (items: MaterialHit[], question: string, zh: boolean) {
    const target = current.value
    if (!target || !props.askAi || !items.length || target.method === 'links' || target.insight?.pending) return
    const controller = new AbortController()
    insightController = controller
    const insight = reactive<NonNullable<CollectionTurn['insight']>>({ question, size: Math.min(items.length, 6), pending: true })
    target.insight = insight
    const payload = insightRequest(items, question, zh)
    const raw = await askWithin(props.askAi, ANALYZE_BRIEF, payload, controller.signal, 25000)
    if (controller.signal.aborted) return
    insight.result = readInsight(raw)
    insight.pending = false
    insightController = undefined
  }

  function stop () {
    if (insightController) {
      insightController.abort()
      if (current.value) current.value.insight = undefined
      insightController = undefined
    }
    if (searchController) {
      searchController.abort()
      if (current.value) {
        current.value.stage = 'stopped'
        for (const site of current.value.sources) if (site.status === 'pending') site.status = 'cancelled'
      }
      searchController = undefined
      searching.value = false
    }
    importController?.abort()
  }

  function reset () {
    stop()
    turns.value = []
    current.value = undefined
    jobs.clear()
    batch.value = undefined
    error.value = undefined
  }

  function restore (turn: CollectionTurn) {
    if (importing.value || current.value === turn) return
    stop()
    error.value = undefined
    batch.value = undefined
    current.value = turn
  }

  async function submit (input: string, scope?: SearchScope, exactPlan?: SearchPlan) {
    const text = input.trim()
    if (importing.value || !text) return
    const links = sharedLinks(text)
    if (links.length > 12 || (/https?:\/\//i.test(text) && !links.length)) {
      error.value = links.length > 12 ? 'tooMany' : 'invalid'
      return
    }
    stop()
    error.value = undefined
    batch.value = undefined
    const lastSearch = current.value?.method === 'links' ? undefined : current.value
    const previous = lastSearch?.plan
    const plan: SearchPlan = links.length ? { query: '', platform: 'all', kind: 'all' } : exactPlan ?? localPlan(text, previous, scope)
    const turn = reactive<CollectionTurn>({
      id: crypto.randomUUID(), message: links.length ? '' : text, plan, method: links.length ? 'links' : 'keywords',
      hits: [], sources: [], inspected: 0, reviewed: 0, visual: 0, reviewTotal: 0, stage: 'planning',
    })
    turns.value = [...turns.value.slice(-7), turn]
    current.value = turn
    if (links.length) {
      turn.hits = combineHits(links.map(url => ({ url, title: '', platform: platformFor(url), kind: postKind(url) })))
      turn.stage = 'done'
      await importHits(turn.hits)
      return
    }

    if (lastSearch && !exactPlan && refilterTurn(lastSearch, turn)) return
    const controller = new AbortController()
    searchController = controller
    const signal = controller.signal
    searching.value = true
    try {
      if (props.askAi && !exactPlan) {
        const data = JSON.stringify({ previous, request: text.slice(0, 1500), platform: scope })
        const answer = await askWithin(props.askAi, SEARCH_BRIEF, data, signal, 15000)
        if (signal.aborted) return
        const parsed = interpretPlan(answer, plan, text, scope)
        turn.method = parsed ? 'ai' : 'fallback'
        if (parsed) turn.plan = parsed
      }
      await runDiscovery(turn, signal)
    } finally { finishSearch(controller) }
  }

  async function runDiscovery (turn: CollectionTurn, signal: AbortSignal, captured?: MaterialHit[], refresh?: MaterialPlatform[]) {
    try {
      await discover(turn, { signal, send, ask: props.askAi, covers: props.vision ? makeCoverSheet : undefined, zh: chinese(), captured, refresh })
    } catch {
      if (!signal.aborted) {
        turn.stage = 'done'
        error.value = 'unavailable'
      }
    }
  }

  function finishSearch (controller: AbortController) {
    if (searchController === controller) {
      searchController = undefined
      searching.value = false
    }
  }

  async function refresh (site?: MaterialPlatform) {
    const turn = current.value
    if (!turn || turn.method === 'links' || !turn.plan.query || searching.value || importing.value || turn.insight?.pending) return
    const waiting = turn.sources.filter(s => s.status === 'login' || s.status === 'verify')
    const targets = site ? [site] : (waiting.length ? waiting : turn.sources).map(s => s.platform)
    if (!targets.length) return
    const controller = new AbortController()
    searchController = controller
    searching.value = true
    error.value = undefined
    try { await runDiscovery(turn, controller.signal, undefined, targets) } finally { finishSearch(controller) }
  }

  async function addResults (hits: MaterialHit[]) {
    const turn = current.value
    if (!turn || importing.value || !hits.length) return
    stop()
    error.value = undefined
    if (turn.method === 'links') {
      turn.hits = combineHits([...hits, ...turn.hits]).slice(0, 120)
      return
    }
    const controller = new AbortController()
    searchController = controller
    searching.value = true
    try { await runDiscovery(turn, controller.signal, hits) } finally { finishSearch(controller) }
  }

  onBeforeUnmount(stop)
  return { turns, current, jobFor, coverJob, batch, searching, importing, error, submit, refresh, stop, reset, restore, send, importHits, addResults, analyze }
}
