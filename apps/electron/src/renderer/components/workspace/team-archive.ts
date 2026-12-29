import { computed, effectScope, onScopeDispose, ref, shallowRef, watch, type Ref } from 'vue'
import { createTeamProjection } from '../../../shared/team.js'
import type { TeamActive, TeamInboxItem, TeamArtifact, TeamPage, TeamRecord, TeamRun } from '../../../shared/team.js'

/** The header only needs a cheap index. Do not load historical events until
 * the user opens the workspace. Invalidate in-flight reads when switching. */
export function useTeamArchive (source: () => string | undefined) {
  const conversation = computed(source)
  const runs = shallowRef<TeamRun[]>([])
  const active = shallowRef<TeamActive[]>([])
  const inbox = shallowRef<TeamInboxItem[]>([])
  const inboxError = ref(false)
  const api = typeof window === 'undefined' ? undefined : window.electronAPI?.teams
  const revision = ref(0)
  const failed = ref(false)
  const loading = ref(false)
  const observing = ref(new Set<string>())
  let index = 0
  let live = 0
  let overview = 0
  let queued: ReturnType<typeof setTimeout> | undefined
  let liveTimer: ReturnType<typeof setTimeout> | undefined
  let staleTimer: ReturnType<typeof setTimeout> | undefined
  async function refreshInbox () {
    clearTimeout(queued)
    queued = undefined
    clearTimeout(staleTimer)
    if (!api?.inbox) return
    const ticket = ++overview
    try {
      const list = await api.inbox()
      if (ticket !== overview) return
      // Quiet time passes even when all providers stop sending frames.
      if (list.some(entry => entry.status === 'live' && entry.running)) staleTimer = setTimeout(refreshInbox, 15_000)
      inbox.value = list
      inboxError.value = false
    } catch {
      if (ticket === overview) inboxError.value = true
    }
  }
  async function refresh (replace = false) {
    const id = conversation.value
    const ticket = ++index
    if (replace) {
      loading.value = !!(api && id)
      runs.value = []
    }
    failed.value = false
    if (!id || !api) return
    try {
      const list = await api.list(id)
      if (ticket === index && id === conversation.value) runs.value = list
    } catch { if (ticket === index) failed.value = true }
    finally { if (ticket === index) loading.value = false }
  }
  async function liveRuns () {
    if (!api) return
    const ticket = ++live
    try {
      const results = await api.active()
      if (ticket === live) active.value = results
    } catch {
      // A transient read failure is not a completion receipt. Preserve
      // attached sessions and wait for the next host invalidation.
      if (ticket === live) failed.value = true
    }
  }
  const detach = api?.onChanged(change => {
    if (change.conversationId === conversation.value) {
      revision.value++
      void refresh()
    }
    // Several roots can invalidate in the same IPC turn. Fetch the shared
    // active index once for the burst. Never rebind Bot runs to chat writers.
    if (!change.conversationId.startsWith('bot:')) liveTimer ??= setTimeout(() => {
      liveTimer = undefined
      void liveRuns()
    }, 50)
    queued ??= setTimeout(refreshInbox, 500)
  })
  watch(conversation, () => void refresh(true), { immediate: true, flush: 'sync' })
  void liveRuns()
  void refreshInbox()
  onScopeDispose(() => { index++; live++; overview++; clearTimeout(queued); clearTimeout(liveTimer); clearTimeout(staleTimer); detach?.() })
  return { conversation, runs, active, failed, loading, observing, refresh, revision, api, inbox, inboxError, refreshInbox }
}

export type TeamArchive = ReturnType<typeof useTeamArchive>

/** Reconnect only to a live host-owned session, never to an id from disk.
 * Keep the transcript writer independent of an attached, read-only observer. */
export function bindTeamSessions (
  archive: TeamArchive, sessions: Map<string, string>, streaming: Set<string>,
  finished: (conversation: string, root: string) => void
) {
  const owned = new Map<string, { root: string; session: string }>()
  const waiting = new Set<string>()
  let disposed = false
  const stop = watch(archive.active, async list => {
    const current = new Set(list.map(r => r.rootId))
    for (const [id, bound] of owned) {
      if (current.has(bound.root)) continue
      owned.delete(id)
      archive.observing.value.delete(bound.root)
      if (sessions.get(id) === bound.session && !streaming.has(id)) {
        sessions.delete(id)
        finished(id, bound.root)
      }
    }
    for (const { conversationId: id, rootId } of list) {
      if (sessions.has(id) || streaming.has(id) || waiting.has(rootId) || !archive.api) continue
      waiting.add(rootId)
      const session = await archive.api.attach({ conversationId: id, rootId }).catch(() => null)
      waiting.delete(rootId)
      if (!session || disposed || sessions.has(id) || streaming.has(id) || !archive.active.value.some(r => r.rootId === rootId)) continue
      sessions.set(id, session)
      owned.set(id, { root: rootId, session })
      archive.observing.value.add(rootId)
      if (id === archive.conversation.value) void archive.refresh()
    }
  }, { immediate: true })
  onScopeDispose(() => { disposed = true; stop() })
}

function openPage (archive: TeamArchive, conversationId: string, root: string) {
  const run = shallowRef<TeamRun>()
  const records = shallowRef<TeamRecord[]>([])
  const artifacts = shallowRef<TeamArtifact[]>([])
  const retainedTasks = shallowRef<NonNullable<TeamPage['retainedTasks']>>([])
  const loading = ref(false)
  const error = ref(false)
  const project = createTeamProjection()
  const attempts = computed(() => project(records.value, run.value?.status ?? 'interrupted'))
  const byTask = computed(() => new Map(attempts.value.map(task => [task.taskId, task])))
  let current = true
  let reading = false
  let dirty = false
  async function read () {
    dirty = true
    if (reading) return
    reading = true
    loading.value = !run.value
    try {
      while (current && dirty) {
        dirty = false
        const batch: TeamRecord[] = []
        let after = records.value.at(-1)?.order ?? 0
        while (current) {
          const page = await archive.api!.read({ conversationId, rootId: root, after })
          if (!current) return
          if (!page || page.run.rootId !== root || page.more && !page.records.length) throw new Error('Invalid event page')
          batch.push(...page.records)
          if (page.more) {
            const end = page.records.at(-1)!.order
            if (end <= after) throw new Error('Event page cursor stalled')
            after = end
            continue
          }
          // Publish a coherent snapshot. Never expose a future review or
          // draft alongside the first page of an earlier attempt.
          if (batch.length) records.value = records.value.concat(batch)
          run.value = page.run
          artifacts.value = page.artifacts
          retainedTasks.value = page.retainedTasks ?? []
          error.value = false
          break
        }
      }
    } catch { if (current) error.value = true }
    finally {
      reading = false
      if (current) loading.value = false
    }
  }
  // The first subscriber can disappear before the others. Give this
  // listener its own lifetime, bounded by the last open card or board.
  const scope = effectScope(true)
  scope.run(() => watch(archive.revision, () => { void read() }, { immediate: true }))
  const close = () => { current = false; scope.stop() }
  return { run, records, attempts, byTask, artifacts, retainedTasks, loading, error, refresh: read, close, users: 0 }
}

// One incremental journal cursor per conversation/run. A local worker can
// report progress between native frames, even with the workspace closed.
type PageReader = ReturnType<typeof openPage>
const readers = new WeakMap<TeamArchive, Map<string, PageReader>>()
export function useTeamPage (archive: TeamArchive, rootId: Ref<string>) {
  const active = shallowRef<PageReader>()
  watch([archive.conversation, rootId], ([conversationId, root], _, cleanup) => {
    if (!archive.api || !conversationId || !root) return
    const key = JSON.stringify([conversationId, root])
    const pages = readers.get(archive) ?? new Map<string, PageReader>()
    readers.set(archive, pages)
    const page = pages.get(key) ?? openPage(archive, conversationId, root)
    pages.set(key, page)
    page.users++
    active.value = page
    cleanup(() => {
      active.value = undefined
      if (--page.users) return
      pages.delete(key)
      page.close()
    })
  }, { immediate: true, flush: 'sync' })
  return {
    run: computed(() => active.value?.run.value),
    records: computed(() => active.value?.records.value ?? []),
    attempts: computed(() => active.value?.attempts.value ?? []),
    byTask: computed(() => active.value?.byTask.value),
    artifacts: computed(() => active.value?.artifacts.value ?? []),
    retainedTasks: computed(() => active.value?.retainedTasks.value ?? []),
    loading: computed(() => active.value?.loading.value ?? false),
    error: computed(() => active.value?.error.value ?? false),
    refresh: () => { void active.value?.refresh() }
  }
}
