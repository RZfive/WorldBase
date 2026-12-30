<script setup lang="ts">
import { ref } from 'vue'
import { useI18n } from 'vue-i18n'
import UiButton from '../../ui/button/Button.vue'
import ApplicationMark from '../../ui/icon/ApplicationMark.vue'
import UiIcon from '../../ui/icon/UiIcon.vue'
import type { BotProject } from '../panel/bot-workspace'

defineProps<{ projects: BotProject[] }>()
const emit = defineEmits<{ openLink: [url: string] }>()
const { t } = useI18n()
const busy = ref('')
const error = ref('')

function label (project: BotProject) {
  const action = project.url ? 'launchpad.openWeb' : project.rootPath ? 'launchpad.openApp' : 'chatUi.botHistory.projectMissing'
  return [t(action), project.name].filter(Boolean).join(' · ')
}

async function launch (project: BotProject) {
  if (busy.value || (!project.rootPath && !project.url)) return
  busy.value = project.id
  error.value = ''
  try {
    if (project.url) {
      emit('openLink', project.url)
      return
    }
    const api = window.electronAPI
    if (!api?.openProjectWindow) throw new Error()
    const status = await api.getProjectStatus(project.id)
    if (status.status !== 'running') await api.startProject(project.id)
    const result = await api.openProjectWindow(project.id)
    if (!result.success) throw new Error(result.error)
  } catch {
    error.value = project.id
  } finally {
    busy.value = ''
  }
}
</script>

<template>
  <section v-if="projects.length" class="bot-projects">
    <h3>{{ t('chatUi.botRail.apps') }}</h3>
    <div v-for="project in projects" :key="project.id" class="bound-project">
      <UiButton variant="ghost" size="row" type="button" class="launch" :data-bot-project="project.id"
        :disabled="!!busy || (!project.rootPath && !project.url)" :aria-busy="busy === project.id"
        :title="label(project)" :aria-label="label(project)" @click="launch(project)">
        <ApplicationMark :app-id="project.id" :type="project.type" :icon="project.icon" :size="30" />
        <span class="truncate">{{ project.name || t('launchpad.app') }}</span>
        <UiIcon v-if="busy === project.id" name="hourglass" />
      </UiButton>
      <small v-if="!project.rootPath && !project.url">{{ t('chatUi.botHistory.projectMissing') }}</small>
      <small v-else-if="error === project.id" role="alert">{{ t('chatUi.botHistory.projectError') }}</small>
    </div>
  </section>
</template>

<style scoped>
@reference '../../../../tailwind.css';

.bot-projects { @apply min-w-0; }
h3 { @apply mb-1.5 text-ui-section font-semibold text-ui-ink; }
.bound-project { @apply -mx-1.5; }
.launch { @apply w-full min-w-0 justify-start gap-2.5 px-1.5 py-1 font-medium text-ui-ink; }
small { @apply block px-1.5 text-ui-caption text-ui-muted; }
small[role=alert] { color: var(--app-danger); }
</style>
