<script setup lang="ts">
import ApplicationMark from '../../ui/icon/ApplicationMark.vue'
import UiIcon from '../../ui/icon/UiIcon.vue'
import UiButton from '../../ui/button/Button.vue'
import { computed, inject, nextTick, onActivated, onBeforeUnmount, onDeactivated, onMounted, ref, watch } from 'vue'
import { usePageInteraction } from '../../ui/page-interaction'
import BrowserWebView, { type BrowserContextAddPayload } from '../../app/BrowserWebView.vue'
import { workspaceBrowserSurfaces, workspaceBrowserSurfacesKey } from '../workspace-store'
import { addWebQuote } from '../../chat/panel/web-quote-state'
import type { WorkspaceTabInstance } from '../tab-registry'

interface BrowserAppStatePayload {
  appId: string
  url: string
  title: string
  icon?: string
}

interface ProjectRuntimeStatus {
  status?: string
  port?: number
}

const props = defineProps<{
  /** The owning workspace tab; state carries { projectId, name? }. */
  tab: WorkspaceTabInstance
  trackChatContext?: boolean
}>()

const emit = defineEmits<{
  (e: 'insertSelectionTag', tag: string): void
}>()

const state = props.tab.state as { projectId?: string; name?: string } | undefined
const projectId = (state?.projectId || '').trim()

const browserRef = ref<InstanceType<typeof BrowserWebView> | null>(null)
const browserSurfaces = inject(workspaceBrowserSurfacesKey, workspaceBrowserSurfaces)
const phase = ref<'starting' | 'running' | 'error' | 'missing'>('starting')
const resolvedPort = ref<number | null>(null)
const errorMessage = ref('')
const tabActive = ref(false)
const interactive = usePageInteraction()
let timer: ReturnType<typeof setTimeout> | undefined
let polling: { deadline?: number } | null = null
let checking = false
let allowStart = true

const appId = computed(() => `wsb-${props.tab.id}`)
const appUrl = computed(() => (resolvedPort.value ? `http://127.0.0.1:${resolvedPort.value}` : ''))
const projectName = computed(() => (state?.name || '').trim() || props.tab.title || projectId)

if (projectId && !props.tab.title) {
  props.tab.title = projectName.value || 'app'
}

async function fetchStatus (): Promise<ProjectRuntimeStatus | null> {
  if (!projectId || !window.electronAPI?.getProjectStatus) return null
  return await window.electronAPI.getProjectStatus(projectId) as unknown as ProjectRuntimeStatus
}

function stopPolling (): void {
  clearTimeout(timer)
  timer = undefined
  polling = null
}

function startPolling (): void {
  if (!projectId) {
    phase.value = 'missing'
    return
  }
  stopPolling()
  polling = {}
  registerSurface()
  void checkRuntime()
}

function reportError (message: string): void {
  phase.value = 'error'
  errorMessage.value = message
  browserSurfaces.delete(props.tab.id)
}

// IPC cannot be cancelled. Only the current activation may apply results, and
// a quick reactivation waits for the outstanding check instead of overlapping it.
async function checkRuntime (): Promise<void> {
  const run = polling
  if (!run || checking) return
  checking = true
  try {
    let status = await fetchStatus()
    if (polling !== run) return
    if (allowStart) {
      allowStart = false
      if (status?.status !== 'running' && status?.status !== 'starting' && window.electronAPI?.startProject) {
        await window.electronAPI.startProject(projectId)
        if (polling !== run) return
        status = await fetchStatus()
        if (polling !== run) return
      }
    }

    if (status?.status === 'running' && status.port) {
      if (phase.value === 'running' && resolvedPort.value === status.port) return
      resolvedPort.value = status.port
      phase.value = 'running'
      await nextTick()
      if (polling === run) registerSurface()
    } else if (phase.value === 'starting') {
      run.deadline ??= Date.now() + 15_000
      if (Date.now() >= run.deadline) reportError(status?.status || 'timeout')
    } else if (status?.status && status.status !== 'running' && status.status !== 'starting') {
      reportError(status.status)
    }
  } catch (error) {
    // A transient status failure should not tear down a running webview.
    if (polling === run && phase.value !== 'running') {
      reportError(error instanceof Error ? error.message : String(error))
    }
  } finally {
    checking = false
    if (polling && polling !== run) {
      void checkRuntime()
    } else if (polling && (phase.value === 'starting' || phase.value === 'running')) {
      timer = setTimeout(checkRuntime, phase.value === 'starting' ? 1_000 : 5_000)
    }
  }
}

function registerSurface (): void {
  if (!polling || phase.value === 'error' || phase.value === 'missing') return
  browserSurfaces.set(props.tab.id, {
    kind: 'project',
    url: appUrl.value || '',
    title: projectName.value,
    handle: phase.value === 'running' ? browserRef.value : null
  })
}

function handleStateChange (payload: BrowserAppStatePayload): void {
  if (!polling || phase.value !== 'running') return
  if (!props.tab.state) props.tab.state = {}
  props.tab.state.port = resolvedPort.value
  if (props.trackChatContext === false) props.tab.state.url = payload.url || appUrl.value
  browserSurfaces.set(props.tab.id, {
    kind: 'project',
    url: payload.url || appUrl.value,
    title: projectName.value,
    handle: browserRef.value
  })
}

onMounted(() => { tabActive.value = true })
onActivated(() => { tabActive.value = true })
onDeactivated(() => { tabActive.value = false })

watch(() => tabActive.value && interactive.value, (active) => {
  if (active) startPolling()
  else stopPolling()
}, { flush: 'sync' })

watch(browserRef, (handle) => {
  if (handle) registerSurface()
})

watch(appUrl, () => {
  registerSurface()
})

onBeforeUnmount(() => {
  stopPolling()
  browserSurfaces.delete(props.tab.id)
})

/** Parks captured app page content and appends a `[[web:]]` tag to the composer. */
function handleContextAdd (payload: BrowserContextAddPayload): void {
  const tag = addWebQuote({
    url: payload.url,
    title: payload.title,
    kind: payload.kind,
    text: payload.text,
    selector: payload.selector,
    tag: payload.tag
  })
  emit('insertSelectionTag', tag)
}

/** Focuses the chat composer; the page tools operate on this tab from there. */
async function aiOperate (): Promise<void> {
  window.dispatchEvent(new CustomEvent('world:focus-composer'))
}

function reload (): void {
  if (!polling || phase.value === 'starting') return
  // Leaving the running phase remounts the webview once the port is ready.
  phase.value = 'starting'
  errorMessage.value = ''
  allowStart = true
  startPolling()
}

async function copyUrl (): Promise<void> {
  if (!appUrl.value) return
  try {
    await navigator.clipboard.writeText(appUrl.value)
  } catch {
    // Clipboard writes can fail without permissions; the action is best-effort.
  }
}

function toggleAppBar () {
  props.tab.showAppBar = !props.tab.showAppBar
}

defineExpose({
  toggleAppBar,
  reload,
  copyUrl,
  aiOperate
})
</script>

<template>
  <div class="project-app-workspace-tab">
    <template v-if="phase === 'running' && appUrl">
      <BrowserWebView
        ref="browserRef"
        :app-id="appId"
        :url="appUrl"
        :title="projectName"
        :icon="tab.appIcon"
        :compact-app-bar="!tab.showAppBar"
        @show-app-bar="tab.showAppBar = true"
        :chat-context-actions="trackChatContext !== false"
        @state-change="handleStateChange"
        @context-add="handleContextAdd"
        @ai-operate-request="aiOperate"
      />
    </template>

    <div v-else-if="phase === 'starting'" class="project-app-state" role="status">
      <ApplicationMark :app-id="projectId" :icon="tab.appIcon" :size="52" />
      <span class="launch-progress" aria-hidden="true" />
      <p>{{ $t('chatUi.projectAppStarting', { name: projectName }) }}</p>
    </div>

    <div v-else class="project-app-state" role="alert">
      <UiIcon name="alert" class="text-2xl text-(--app-danger)" />
      <p>
        {{ phase === 'missing'
          ? $t('chatUi.projectAppMissing')
          : $t('chatUi.projectAppStartFailed', { name: projectName }) }}
      </p>
      <p v-if="errorMessage" class="project-app-error">{{ errorMessage }}</p>
      <UiButton variant="secondary" size="sm" class="project-app-retry-btn" type="button" @click="reload"> <UiIcon name="refresh" /> {{ $t('common.retry') }}
      </UiButton>
    </div>
  </div>
</template>

<style scoped>
@reference '../../../../tailwind.css';

.project-app-workspace-tab {
  height: 100%;
  min-width: 0;
  min-height: 0;
  display: flex;
  flex-direction: column;
  @apply [background:var(--app-panel)];
  overflow: hidden;
}

.project-app-state {
  flex: 1;
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  gap: 10px;
  padding: 24px;
  @apply overflow-y-auto text-center text-ui-body text-ui-ink;
}

.project-app-state p { @apply m-0; }
.launch-progress { @apply mt-2 h-1 w-32 overflow-hidden rounded-full bg-ui-field; }
.launch-progress::before {
  content: '';
  @apply block h-full w-1/2 rounded-full bg-ui-primary;
  animation: project-load 1.15s ease-in-out infinite alternate;
}
@keyframes project-load { to { transform: translateX(100%); } }
@media (prefers-reduced-motion: reduce) { .launch-progress::before { animation: none; } }

.project-app-error {
  max-width: 80%;
  overflow-wrap: anywhere;
  @apply text-ui-caption;
  opacity: 0.75;
}

.project-app-retry-btn {
  @apply cursor-pointer;
}
</style>
