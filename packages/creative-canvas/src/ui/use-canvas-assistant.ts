import { computed, inject, nextTick, onBeforeUnmount, onMounted, provide, ref, shallowRef, watch } from 'vue'
import type { InjectionKey, Ref } from 'vue'

export interface CanvasAssistantTask {
  title: () => string
  prompt: Ref<string>
  placeholder: () => string
  sendLabel: () => string
  maxLength: number
  disabled: () => boolean
  canSend: () => boolean
  pending: () => boolean
  mode?: 'board' | 'cut' | 'director' | 'check'
  /** Confirmations use project chat for follow-up questions. */
  controlsOnly?: () => boolean
  submit: () => void
  close: () => void
}

type RecordTurn = (prompt: string, reply: string, scope: string, error?: string) => void

function createAssistant (record: RecordTurn) {
  const task = shallowRef<CanvasAssistantTask | null>(null)
  const target = shallowRef<HTMLElement | null>(null)
  // The director has a modal focus trap. Move the mounted assistant inside it.
  const portal = shallowRef<HTMLElement | null>(null)
  const dock = shallowRef<HTMLElement | null>(null)
  const collapsed = ref(false)
  const recorded = ref(0)
  const editor = shallowRef<(() => void) | null>(null)
  function focus () {
    collapsed.value = false
    void nextTick(() => editor.value?.())
  }
  function append (...args: Parameters<RecordTurn>) {
    record(...args)
    recorded.value++
  }
  return { task, target, portal, dock, collapsed, editor, focus, record: append, recorded }
}

const assistantKey: InjectionKey<ReturnType<typeof createAssistant>> = Symbol('canvas-assistant')

export function provideCanvasAssistant (record: RecordTurn) {
  const assistant = createAssistant(record)
  provide(assistantKey, assistant)
  return assistant
}

export function useCanvasAssistant () {
  return inject(assistantKey, () => createAssistant(() => {}), true)
}

// Tools own their structured data and previews. Only the active tool may
// project controls into the shared editor or finish a turn in this project.
export function useCanvasAssistantTask (task: CanvasAssistantTask, enabled = () => true) {
  const assistant = useCanvasAssistant()
  const current = assistant.task
  const target = computed(() => current.value === task ? assistant.target.value : null)
  const release = () => {
    if (current.value === task) current.value = null
  }
  onMounted(() => {
    watch(enabled, active => {
      if (!active) return release()
      if (current.value === task) return
      current.value?.close()
      current.value = task
      assistant.focus()
    }, { immediate: true })
  })
  onBeforeUnmount(release)
  const record: RecordTurn = (...args) => {
    if (current.value === task) assistant.record(...args)
  }
  return { target, focus: assistant.focus, record }
}
