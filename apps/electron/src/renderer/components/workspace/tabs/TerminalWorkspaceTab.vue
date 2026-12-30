<script setup lang="ts">
import { nextTick, onActivated, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import { Terminal } from '@xterm/xterm'
import type { ITheme } from '@xterm/xterm'
import { FitAddon } from '@xterm/addon-fit'
import '@xterm/xterm/css/xterm.css'
import { PromptEolMarkFilter } from '../../../../../electron/main-process/terminal/terminal-ansi'
import { workspaceStore, workspaceTerminalSurfaces } from '../workspace-store'
import type { WorkspaceTabInstance } from '../tab-registry'

const props = defineProps<{
  /** The owning workspace tab; state carries { cwd, sessionId, conversationId }. */
  tab: WorkspaceTabInstance
  /** Displayed conversation id at mount time; frozen onto this tab instance once known. */
  conversationId?: string | null
  trackChatContext?: boolean
}>()

const emit = defineEmits<{
  (e: 'updateWorkspace', state: Record<string, unknown> | null): void
}>()

const state = props.tab.state as { automated?: boolean; cwd?: string; sessionId?: string; conversationId?: string } | undefined
const initialCwd = (state?.cwd || '').trim() || (props.trackChatContext !== false ? workspaceStore.folderRootPath.value : null) || ''
const persistedSessionId = (state?.sessionId || '').trim()
// Freeze ownership to the conversation that created/opened this tab so Vue
// KeepAlive switching to another conversation can never rebind this PTY.
let ownerConversationId: string | undefined =
  ((state?.conversationId || props.conversationId || '').trim()) || undefined

const hostRef = ref<HTMLDivElement | null>(null)
let term: Terminal | null = null
let fitAddon: FitAddon | null = null
let resizeObserver: ResizeObserver | null = null
let themeObserver: MutationObserver | null = null
let dataCleanup: (() => void) | null = null
let exitCleanup: (() => void) | null = null
let sessionId = ''
let exited = false
let unmounted = false
/** Streams PTY data through the zsh partial-line-mark filter before display. */
const eolMarkFilter = new PromptEolMarkFilter()

/** Reactive so the container background and xterm palette switch in lockstep. */
const colorScheme = ref<'dark' | 'light'>(currentColorScheme())

/** Canvas palettes; colors mirror the app surfaces of each theme. */
const DARK_PALETTE: ITheme = {
  background: '#1b1f27',
  foreground: '#d7dce5',
  cursor: '#d7dce5',
  selectionBackground: 'rgba(136, 183, 255, 0.26)'
}
const LIGHT_PALETTE: ITheme = {
  background: '#f4f5f9',
  foreground: '#1d2133',
  cursor: '#1d2133',
  selectionBackground: 'rgba(49, 104, 204, 0.22)'
}

/** Resolved theme lands on <html data-theme> (App.vue, async at startup);
 * before it does, follow the same system hint utils/theme.ts uses. */
function currentColorScheme (): 'dark' | 'light' {
  const applied = document.documentElement.dataset.theme
  if (applied === 'light' || applied === 'dark') return applied
  return window.matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light'
}

function paletteFor (scheme: 'dark' | 'light'): ITheme {
  const root = document.documentElement
  if (!root.dataset.palette || root.dataset.palette === 'classic') {
    return scheme === 'light' ? LIGHT_PALETTE : DARK_PALETTE
  }
  const tokens = getComputedStyle(root)
  const foreground = tokens.getPropertyValue('--ui-ink').trim()
  return {
    foreground,
    cursor: foreground,
    background: tokens.getPropertyValue('--ui-canvas').trim(),
    selectionBackground: tokens.getPropertyValue('--ui-accent-ink').trim() + '40'
  }
}

function persistState (): void {
  emit('updateWorkspace', {
    cwd: initialCwd || undefined,
    ...(state?.automated ? { automated: true } : {}),
    sessionId,
    ...(ownerConversationId ? { conversationId: ownerConversationId } : {}),
    title: props.tab.title
  })
}

// If a terminal tab was manually opened in an unsaved draft conversation
// (conversationId === null) and the user then sends the first message, adopt
// the newly assigned conversation id once.
watch(() => props.conversationId, (nextId) => {
  const normalized = typeof nextId === 'string' ? nextId.trim() : ''
  if (!ownerConversationId && normalized) {
    ownerConversationId = normalized
    if (sessionId) {
      persistState()
      if (!exited && window.electronAPI?.setActiveTerminalSession) {
        void window.electronAPI.setActiveTerminalSession(sessionId, ownerConversationId)
      }
    }
  }
})

function registerSurface (): void {
  if (!sessionId) return
  workspaceTerminalSurfaces.set(props.tab.id, {
    sessionId,
    cwd: initialCwd || ''
  })
}

async function createSession (): Promise<void> {
  if (!window.electronAPI?.createTerminalSession) return
  // Reuse an already-live PTY (e.g. opened by a background AI run or kept alive
  // while the workspace panel was hidden); fall back to spawning a fresh PTY
  // when none exists (such as after an app restart).
  let attachedRawScrollback = ''
  let spawnedFresh = false
  if (persistedSessionId && window.electronAPI.attachTerminalSession) {
    const attached = await window.electronAPI.attachTerminalSession(persistedSessionId)
    if (attached) {
      sessionId = attached.info.id
      exited = attached.info.exited
      attachedRawScrollback = attached.rawScrollback
      if (!ownerConversationId && attached.info.conversationId) {
        ownerConversationId = attached.info.conversationId
      }
      if (!exited && term && window.electronAPI.resizeTerminalSession) {
        void window.electronAPI.resizeTerminalSession(sessionId, term.cols, term.rows)
      }
    }
  }
  if (!sessionId && state?.automated) {
    // An expired sandbox PTY must never silently become a login shell.
    exited = true
    term?.write('\r\n\x1b[90m[exited]\x1b[0m\r\n')
    return
  }
  if (!sessionId) {
    // Columns MUST match the fitted xterm or the shell wraps/misaligns output.
    const info = await window.electronAPI.createTerminalSession({
      cwd: initialCwd || undefined,
      cols: term?.cols || 80,
      rows: term?.rows || 24,
      colorScheme: colorScheme.value,
      ...(ownerConversationId ? { conversationId: ownerConversationId } : {})
    })
    sessionId = info.id
    exited = info.exited
    spawnedFresh = true
  }
  if (unmounted) {
    // Only kill a freshly spawned session if its tab was already closed before
    // the IPC returned; a merely hidden panel keeps the PTY alive.
    if (spawnedFresh && (props.trackChatContext === false || !workspaceStore.tabs.value.some(tab => tab.id === props.tab.id))) {
      void window.electronAPI.killTerminalSession?.(sessionId)
    }
    return
  }

  if (!props.tab.title) {
    const label = initialCwd ? initialCwd.split(/[\\/]/).filter(Boolean).pop() || initialCwd : 'terminal'
    props.tab.title = (state?.automated ? 'AI · ' : 'term · ') + label
  }
  registerSurface()
  persistState()
  if (!exited) {
    void window.electronAPI.setActiveTerminalSession(sessionId, ownerConversationId)
  }

  if (attachedRawScrollback) {
    term?.write(eolMarkFilter.push(attachedRawScrollback))
  }
  if (exited) {
    term?.write('\r\n\x1b[90m[exited]\x1b[0m\r\n')
  }

  dataCleanup = window.electronAPI.onTerminalData(sessionId, event => {
    term?.write(eolMarkFilter.push(event.data))
  })
  exitCleanup = window.electronAPI.onTerminalExit(sessionId, event => {
    if (event.sessionId !== sessionId) return
    exited = true
    term?.write(`\r\n\x1b[90m[${event.exitCode ?? 'exited'}]\x1b[0m\r\n`)
    workspaceTerminalSurfaces.delete(props.tab.id)
  })
}

onMounted(async () => {
  await nextTick()
  const host = hostRef.value
  if (!host) return

  term = new Terminal({
    fontSize: 12.5,
    fontFamily: 'var(--app-font-mono, ui-monospace, SFMono-Regular, Menlo, monospace)',
    cursorBlink: true,
    scrollback: 5000,
    allowProposedApi: true,
    // Shell/prompt themes tuned for the opposite brightness emit near-invisible
    // text; the renderer lifts any color below WCAG AA contrast so echoes stay
    // readable on either canvas.
    minimumContrastRatio: 4.5,
    theme: paletteFor(colorScheme.value)
  })
  fitAddon = new FitAddon()
  term.loadAddon(fitAddon)
  term.open(host)
  try {
    fitAddon.fit()
  } catch {
    // Fit before layout settles can throw; the ResizeObserver retries.
  }

  term.onData(data => {
    if (sessionId && !exited && window.electronAPI?.writeTerminalSession) {
      void window.electronAPI.writeTerminalSession(sessionId, data)
    }
  })

  resizeObserver = new ResizeObserver(() => {
    try {
      fitAddon?.fit()
      if (sessionId && term && !exited && window.electronAPI?.resizeTerminalSession) {
        void window.electronAPI.resizeTerminalSession(sessionId, term.cols, term.rows)
      }
    } catch {
      // Hidden containers cannot fit; retried on activation.
    }
  })
  resizeObserver.observe(host)

  // Theme is applied imperatively to <html data-theme> (utils/theme.ts); live
  // xterm colors must follow it the same way CSS consumers do.
  themeObserver = new MutationObserver(() => {
    colorScheme.value = currentColorScheme()
    if (term) term.options.theme = paletteFor(colorScheme.value)
  })
  themeObserver.observe(document.documentElement, { attributes: true, attributeFilter: ['data-theme', 'data-palette'] })

  await createSession()
})

onActivated(() => {
  try {
    fitAddon?.fit()
  } catch { /* retried by ResizeObserver */ }
  if (sessionId && !exited && window.electronAPI?.setActiveTerminalSession) {
    void window.electronAPI.setActiveTerminalSession(sessionId, ownerConversationId)
  }
  registerSurface()
  term?.focus()
})

onBeforeUnmount(() => {
  unmounted = true
  themeObserver?.disconnect()
  themeObserver = null
  resizeObserver?.disconnect()
  resizeObserver = null
  dataCleanup?.()
  dataCleanup = null
  exitCleanup?.()
  exitCleanup = null
  // Do not kill the PTY here: hiding the workspace panel or switching to a
  // conversation without tabs unmounts KeepAlive while background runs may
  // still use this terminal. Explicit tab close (removeWorkspaceTab /
  // background close), conversation deletion, and app quit own PTY disposal.
  workspaceTerminalSurfaces.delete(props.tab.id)
  term?.dispose()
  term = null
})

async function clear (): Promise<void> {
  term?.clear()
  term?.focus()
}

async function copyOutput (): Promise<void> {
  if (!sessionId || !window.electronAPI?.snapshotTerminalSession) return
  const snapshot = await window.electronAPI.snapshotTerminalSession(sessionId, { maxChars: 100000 })
  try {
    await navigator.clipboard.writeText(snapshot.text)
  } catch {
    // Clipboard writes can fail without permissions; the action is best-effort.
  }
}

/** Focuses the chat composer; the AI terminal tools operate from there. */
async function aiOperate (): Promise<void> {
  window.dispatchEvent(new CustomEvent('world:focus-composer'))
}

defineExpose({
  clear,
  copyOutput,
  aiOperate
})
</script>

<template>
  <div class="terminal-workspace-tab" :class="{ 'scheme-light': colorScheme === 'light' }">
    <div ref="hostRef" class="terminal-host"></div>
  </div>
</template>

<style scoped>
@reference '../../../../tailwind.css';

.terminal-workspace-tab {
  height: 100%;
  min-width: 0;
  min-height: 0;
  display: flex;
  flex-direction: column;
  /* Must match the active xterm canvas palette exactly — a seam would show
     around the terminal grid. */
  background: #1b1f27;
  overflow: hidden;
  padding: 6px 4px 6px 8px;
}

.terminal-workspace-tab.scheme-light {
  background: #f4f5f9;
}

:root[data-palette]:not([data-palette='classic']) .terminal-workspace-tab {
  background: var(--ui-canvas);
}

.terminal-host {
  flex: 1;
  min-height: 0;
  min-width: 0;
}

.terminal-host :deep(.xterm) {
  height: 100%;
  padding: 4px 0;
}

/* xterm.css paints the viewport #000 (so macOS scrollbars read as opaque) and
   only syncs the theme color onto its inner scrollable node — the grid rounds
   down to whole rows, leaving #000 slivers above/below the screen. Transparent
   lets the theme-following container show through instead. */
.terminal-host :deep(.xterm .xterm-viewport) {
  @apply bg-transparent;
}
</style>
