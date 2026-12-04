<script setup lang="ts">
import UiIcon from '../ui/icon/UiIcon.vue'
import UiButton from '../ui/button/Button.vue'
import { computed, onMounted, onUnmounted, ref } from 'vue'
import { useI18n } from 'vue-i18n'
import TitleBar from './TitleBar.vue'
import { getProjectIcon } from '../../utils/project-icon'

interface ProjectMeta {
  id: string
  name?: string
  type?: string
  icon?: string
}

interface ProjectStatus {
  status?: string
  port?: number
}

const props = defineProps<{
  projectId: string
}>()

const START_TIMEOUT_SECONDS = 15

const project = ref<ProjectMeta | null>(null)
const iframeUrl = ref('')
const loading = ref(true)
const error = ref('')
const isMaximized = ref(false)
const frameVersion = ref(0)
const PROJECT_IFRAME_ALLOW = 'clipboard-read; clipboard-write; fullscreen'
const { t } = useI18n()

let projectChangedCleanup: (() => void) | null = null

const projectTitle = computed(() => {
  return project.value?.name || props.projectId
})

const projectIcon = computed(() => {
  return getProjectIcon(project.value?.type, project.value?.icon)
})

const projectSubtitle = computed(() => {
  if (typeof project.value?.type === 'string' && project.value.type) {
    return t('appShell.projectWindowSubtitleWithType', { type: project.value.type })
  }
  return t('appShell.independentWindow')
})

async function refreshWindowState () {
  isMaximized.value = await window.electronAPI?.isMaximized?.() ?? false
}

async function loadProjectMeta () {
  if (!window.electronAPI) return
  project.value = await window.electronAPI.getProject(props.projectId) as unknown as ProjectMeta
}

async function getRuntimeStatus () {
  if (!window.electronAPI) return { status: 'unknown' } as ProjectStatus
  return await window.electronAPI.getProjectStatus(props.projectId) as ProjectStatus
}

async function resolveProjectUrl () {
  if (!window.electronAPI) return

  loading.value = true
  error.value = ''

  try {
    await loadProjectMeta()
    let status = await getRuntimeStatus()

    if (status.status !== 'running') {
      const result = await window.electronAPI.startProject(props.projectId)
      const runtimeResult = result as { status?: string; port?: number }
      if (runtimeResult.status === 'running' || runtimeResult.status === 'already_running') {
        status = { status: 'running', port: runtimeResult.port }
      }
    }

    if (!status.port) {
      for (let index = 0; index < START_TIMEOUT_SECONDS; index++) {
        await new Promise(resolve => setTimeout(resolve, 1000))
        status = await getRuntimeStatus()
        if (status.status === 'running' && status.port) break
      }
    }

    if (status.status === 'running' && status.port) {
      iframeUrl.value = `http://127.0.0.1:${status.port}`
      frameVersion.value += 1
    } else {
      iframeUrl.value = ''
      error.value = t('appShell.projectWindowStartTimeout')
    }
  } catch (err) {
    iframeUrl.value = ''
    error.value = (err as Error).message || t('appShell.projectWindowStartFailed')
  } finally {
    loading.value = false
    await refreshWindowState()
  }
}

async function minimizeWindow () {
  await window.electronAPI?.minimizeWindow?.()
}

async function maximizeWindow () {
  await window.electronAPI?.maximizeWindow?.()
  await refreshWindowState()
}

async function closeWindow () {
  await window.electronAPI?.closeWindow?.()
}

onMounted(async () => {
  window.addEventListener('resize', refreshWindowState)
  await resolveProjectUrl()
  projectChangedCleanup = window.electronAPI?.onProjectChanged?.((event) => {
    if (event.projectId !== props.projectId) return

    if (event.action === 'deleted') {
      void closeWindow()
      return
    }

    if (event.action === 'stopped') {
      iframeUrl.value = ''
      error.value = t('appShell.projectStopped')
      loading.value = false
      void loadProjectMeta()
      return
    }

    void resolveProjectUrl()
  }) ?? null
})

onUnmounted(() => {
  window.removeEventListener('resize', refreshWindowState)
  projectChangedCleanup?.()
})
</script>

<template>
  <div class="project-window-shell">
    <TitleBar
      :title="projectTitle"
      :icon="projectIcon"
      :subtitle="projectSubtitle"
      :is-maximized="isMaximized"
      @minimize="minimizeWindow"
      @maximize="maximizeWindow"
      @close="closeWindow"
    />

    <div class="project-window-body">
      <div v-if="loading" class="project-window-loading">
        <div class="project-window-spinner"></div>
        <p>{{ $t('appShell.connectingProject', { title: projectTitle }) }}</p>
      </div>

      <div v-else-if="error" class="project-window-error">
        <div class="project-window-error-icon"><UiIcon name="alert" /></div>
        <h3>{{ $t('appShell.projectWindowConnectFailed') }}</h3>
        <p>{{ error }}</p>
        <UiButton variant="secondary" size="sm" class="project-window-retry" @click="resolveProjectUrl">{{ $t('appShell.reconnect') }}</UiButton>
      </div>

      <iframe
        v-else
        :key="frameVersion"
        :src="iframeUrl"
        class="project-window-frame"
        sandbox="allow-scripts allow-same-origin allow-forms allow-popups allow-modals"
        :allow="PROJECT_IFRAME_ALLOW"
        allowfullscreen
      ></iframe>
    </div>
  </div>
</template>

<style scoped>
@reference '../../../tailwind.css';

.project-window-shell {
  display: flex;
  flex-direction: column;
  height: 100%;
  background:
    radial-gradient(circle at top left, var(--app-shell-tint-1), transparent 22%),
    linear-gradient(180deg, var(--app-panel-strong), var(--app-shell-bg) 55%, var(--app-shell-bg));
}

.project-window-body {
  flex: 1;
  min-height: 0;
  position: relative;
  border-top: 1px solid var(--app-border);
}

.project-window-shell:has(> .titlebar-windows) .project-window-body {
  margin-left: 40px;
  border-left: 1px solid var(--app-border);
}

.project-window-frame {
  width: 100%;
  height: 100%;
  border: none;
  background: #ffffff;
}

.project-window-loading,
.project-window-error {
  height: 100%;
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  gap: 14px;
  @apply text-(--app-text-soft);
}

.project-window-spinner {
  width: 34px;
  height: 34px;
  @apply rounded-[999px]; corner-shape: round;
  border: 3px solid var(--app-border);
  border-top-color: var(--app-accent);
  animation: project-window-spin 0.9s linear infinite;
}

.project-window-loading p,
.project-window-error p,
.project-window-error h3 {
  margin: 0;
}

.project-window-error {
  padding: 24px;
  @apply text-center;
}

.project-window-error-icon {
  @apply text-[length:2.2em];
}

.project-window-retry {
  @apply cursor-pointer;
}

@keyframes project-window-spin {
  to { transform: rotate(360deg); }
}
</style>
