<script setup lang="ts">
import { onBeforeUnmount, ref } from 'vue'
import { useI18n } from 'vue-i18n'
import UiButton from '../../ui/button/Button.vue'
import UiIcon from '../../ui/icon/UiIcon.vue'
import { copyTextToClipboard } from '../export-utils'
import type { BotProject } from '../panel/bot-workspace'

defineProps<{ projects: BotProject[] }>()
const emit = defineEmits<{ openLink: [url: string] }>()
const { t } = useI18n()
const busy = ref('')
const error = ref('')
const copied = ref('')
let timer: ReturnType<typeof setTimeout>
onBeforeUnmount(() => clearTimeout(timer))

async function act (project: BotProject, action: 'copy' | 'folder' | 'launch') {
  if (busy.value) return
  busy.value = project.id
  error.value = ''
  try {
    const api = window.electronAPI
    if (action === 'copy') {
      await copyTextToClipboard(project.rootPath || project.url || '')
      copied.value = project.id
      clearTimeout(timer)
      timer = setTimeout(() => { copied.value = '' }, 1600)
    } else if (project.url) {
      emit('openLink', project.url)
    } else if (action === 'folder' && project.rootPath) {
      if (!api?.openProjectDirectory) throw new Error()
      await api.openProjectDirectory(project.rootPath, 'file-manager')
    } else {
      if (!api?.openProjectWindow) throw new Error()
      const status = await api.getProjectStatus(project.id)
      if (status.status !== 'running') await api.startProject(project.id)
      const result = await api.openProjectWindow(project.id)
      if (!result.success) throw new Error(result.error)
    }
  } catch {
    error.value = t(action === 'copy' ? 'chatUi.docCopyFailed' : 'chatUi.botHistory.projectError')
  } finally {
    busy.value = ''
  }
}
</script>

<template>
  <section v-if="projects.length" class="bot-projects">
    <h3>{{ t('chatUi.bindProjects') }}</h3>
    <div v-for="project in projects" :key="project.id" class="bound-project">
      <UiButton variant="ghost" size="row" type="button" class="launch" :data-bot-project="project.id"
        :disabled="!!busy || (!project.rootPath && !project.url)" :title="t('chatUi.openProject') + ' · ' + project.name"
        @click="act(project, 'launch')">
        <UiIcon :name="busy === project.id ? 'hourglass' : project.url ? 'globe' : 'layers'" />
        <span>{{ project.name }}</span><UiIcon name="arrow-up-right" />
      </UiButton>
      <UiButton v-if="project.rootPath" type="button" size="icon-xs" variant="ghost" :disabled="!!busy"
        :title="t('chatUi.bot.preferences.workspaceOpen')" :aria-label="t('chatUi.bot.preferences.workspaceOpen')"
        @click="act(project, 'folder')"><UiIcon name="folder-open" /></UiButton>
      <UiButton v-if="project.rootPath || project.url" type="button" size="icon-xs" variant="ghost" :disabled="!!busy"
        :title="t('chatUi.docCopyPath')" :aria-label="t('chatUi.docCopyPath')"
        @click="act(project, 'copy')"><UiIcon :name="copied === project.id ? 'check' : 'copy'" /></UiButton>
      <UiButton v-if="project.rootPath || project.url" class="path" variant="ghost" size="inline" type="button"
        :title="project.rootPath || project.url" :disabled="!!busy" @click="act(project, 'folder')">
        {{ project.rootPath || project.url }}
      </UiButton>
      <small v-else>{{ t('chatUi.botHistory.projectMissing') }}</small>
    </div>
    <small v-if="error" role="alert">{{ error }}</small>
  </section>
</template>

<style scoped>
.bot-projects { min-width: 0; }
h3 { margin: 0 0 6px; font-size: 14px; font-weight: 600; color: var(--app-text-strong); }
.bound-project { display: flex; flex-wrap: wrap; align-items: center; gap: 2px; margin: 0 -4px; }
.bound-project + .bound-project { margin-top: 9px; }
.launch { flex: 1; min-width: 0; padding: 4px; justify-content: flex-start; gap: 6px; }
.launch span { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; font-weight: 500; }
.launch svg:first-child { color: var(--app-accent-strong); }
.path, small { flex: 0 0 100%; min-width: 0; justify-content: flex-start; text-align: left; padding: 2px 4px; font-size: 12px; line-height: 1.5; color: var(--app-text-muted); white-space: normal; overflow-wrap: anywhere; }
.path:hover { color: var(--app-accent-strong); }
small[role=alert] { color: var(--app-danger); }
</style>
