import { computed, reactive, ref, watch, type Ref } from 'vue'
import type { ConversationMemoryMode, ConversationMemoryReview } from '../../../../shared/agent-workspace-types.js'

interface Context {
  id: Readonly<Ref<string | null>>
  navigation: Readonly<Ref<number>>
  eligible: Readonly<Ref<boolean>>
  streaming: Readonly<Ref<boolean>>
  reserve: () => Promise<boolean>
  review?: (id: string) => Promise<ConversationMemoryReview>
  request: (conversationId: string, mode?: ConversationMemoryMode) => Promise<ConversationMemoryMode>
}

/** Bind the choice to a single chat, including the first message of a new
 * draft. Do not inherit a previous tab's state while an IPC read is pending. */
export function createThreadMemory (context: Context) {
  const mode = ref<ConversationMemoryMode>()
  const review = ref<ConversationMemoryReview>()
  const failed = ref(false)
  const loading = ref(false)
  const changing = ref(false)
  const open = ref(false)
  const blocked = computed(() => changing.value || context.streaming.value)
  let revision = 0

  async function refresh () {
    if (!context.eligible.value || changing.value) return
    const id = context.id.value
    const request = ++revision
    failed.value = false
    if (!id) {
      mode.value = 'normal'
      return
    }
    loading.value = true
    try {
      const selected = await context.request(id)
      if (revision === request) mode.value = selected
    } catch {
      if (revision === request) {
        mode.value = undefined
        failed.value = true
      }
    } finally {
      if (revision === request) loading.value = false
    }
  }

  watch([context.eligible, context.id, context.navigation], () => {
    ++revision
    mode.value = undefined
    failed.value = false
    loading.value = false
    if (!changing.value) {
      open.value = false
      void refresh()
    }
  }, { immediate: true, flush: 'sync' })
  watch(open, visible => { if (visible && !loading.value) void refresh() })

  // Fetch summaries only while the owner is looking at this menu. Drop
  // cached text on close, navigation or a stream starting in this chat.
  watch([open, context.id, context.eligible, context.navigation, context.streaming, mode, failed], async (_, __, invalidate) => {
    let expired = false
    invalidate(() => { expired = true })
    review.value = undefined
    const id = context.id.value
    if (!context.review || !open.value || !id || !mode.value || failed.value ||
      !context.eligible.value || context.streaming.value || mode.value !== 'normal') return
    try {
      const current = await context.review(id)
      if (!expired) review.value = current
    } catch {
      // A preview is optional on older hosts. Keep the privacy controls usable.
    }
  }, { flush: 'sync' })

  async function select (next: ConversationMemoryMode) {
    if (!context.eligible.value || blocked.value || loading.value) return
    if (next === mode.value) { open.value = false; return }
    const previous = context.id.value
    const navigation = context.navigation.value
    ++revision
    changing.value = true
    failed.value = false
    let owner = previous
    const active = () => context.eligible.value && context.navigation.value === navigation &&
      owner === context.id.value
    try {
      // Use the normal empty-chat save. It preserves unsent text, selected
      // files and the selected agent. No message is submitted by this action.
      if (!await context.reserve()) throw new Error('Chat unavailable')
      owner ??= context.id.value
      if (!active() || !owner || context.streaming.value) throw new Error('Chat changed')
      const result = await context.request(owner, next)
      if (result !== next) throw new Error('Memory update not acknowledged')
      if (active()) { mode.value = result; open.value = false }
    } catch {
      if (active()) failed.value = true
    } finally {
      changing.value = false
      if (!active()) {
        open.value = false
        void refresh()
      }
    }
  }

  return reactive({ mode, open, loading, changing, failed, blocked, available: context.eligible, review, select })
}

export type ThreadMemory = ReturnType<typeof createThreadMemory>
