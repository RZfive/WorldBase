<script setup lang="ts">
import { computed } from 'vue'
import { useI18n } from 'vue-i18n'
import ApplicationMark from '../ui/icon/ApplicationMark.vue'
import UiIcon from '../ui/icon/UiIcon.vue'
import { libraryDetail, libraryIcons, libraryKind } from './library'
import type { Project } from './types'

const props = withDefaults(defineProps<{ app: Project; size?: number }>(), { size: 46 })
const { t } = useI18n()
const kind = computed(() => libraryKind(props.app))
const detail = computed(() => {
  const light = props.app.lightApp
  if (light?.enabled === false) return t('appLibrary.disabled')
  if (light?.format === 'headless') return t('lightAppUi.actionsOnly')
  if (light?.actions?.length) return t('appLibrary.actionCount', { count: light.actions.length }, light.actions.length)
  if (light?.permissions?.includes('agent.run')) return t('appLibrary.agent')
  return libraryDetail(props.app)
})
</script>

<template>
  <ApplicationMark :app-id="app.id" :type="app.type" :icon="app.icon || 'svg:' + libraryIcons[kind]" :size="size" />
  <span class="library-copy" :title="app.description || app.url || app.name || app.id">
    <span class="library-title">
      <strong class="truncate" :title="app.name || app.id">{{ app.name || app.id }}</strong>
      <span v-if="app.aiReady" class="ai-ready" role="img" :aria-label="t('launchpad.aiReadyHint')" :title="t('launchpad.aiReadyHint')"><UiIcon name="sparkles" /></span>
      <span v-else-if="app.aiUpgradeAvailable" class="ai-upgrade" :title="t('launchpad.aiUpgradeHint')" :aria-label="t('launchpad.aiUpgradeHint')">AI↑</span>
    </span>
    <span class="library-meta">
      <span class="kind" :data-kind="kind">{{ t('appLibrary.label.' + kind) }}</span>
      <span v-if="app.runtime?.status === 'running'" class="status"><i />{{ t('appLibrary.running') }}</span>
      <span v-else-if="app.runtime?.status === 'starting'" class="truncate">{{ t('appLibrary.starting') }}</span>
      <span v-else-if="detail" class="detail truncate">{{ detail }}</span>
    </span>
  </span>
</template>

<style scoped>
@reference '../../../tailwind.css';
.library-copy { @apply flex min-w-0 flex-1 flex-col gap-1 text-left; }
.library-title { @apply flex min-w-0 items-center gap-1.5 text-ui-body text-ui-ink; }
.library-title strong { @apply min-w-0 font-semibold; }
.library-title .ai-ready { @apply size-3.5 shrink-0 text-ui-accent; }
.ai-upgrade { @apply shrink-0 text-ui-caption font-medium text-ui-muted opacity-0; }
:global(button:is(:hover, :focus-visible) .library-title .ai-upgrade) { opacity: 1; }
.library-meta { @apply flex min-w-0 items-center gap-1.5 whitespace-nowrap text-ui-caption text-ui-muted; }
.kind { @apply shrink-0; color: color-mix(in srgb, var(--tone) 62%, var(--ui-ink)); }
.kind[data-kind=light] { --tone: #9475e6; }
.kind[data-kind=service] { --tone: #11a38b; }
.kind[data-kind=fullstack] { --tone: #538cea; }
.kind[data-kind=web] { --tone: var(--ui-muted); }
.detail::before { content: '·'; margin-right: 6px; }
.status { @apply flex min-w-0 items-center gap-1; }
.status i { @apply size-1.5 shrink-0 rounded-full bg-(--app-success); }
</style>
