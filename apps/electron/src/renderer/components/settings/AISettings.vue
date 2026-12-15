<script setup lang="ts">
import UiButton from '../ui/button/Button.vue'
import { ref, watch } from 'vue'
import AboutUpdatesPanel from './AboutUpdatesPanel.vue'
import { appUpdateState } from '../../utils/app-update-state'
import SkillManager from './SkillManager.vue'
import AgentWorkspacePanel from './AgentWorkspacePanel.vue'
import ApplicationsPanel from './ApplicationsPanel.vue'
import MemorySettingsPanel from './MemorySettingsPanel.vue'
import ProviderPanel from './ProviderPanel.vue'
import DatabaseViewer from './DatabaseViewer.vue'
import DailySuggestionsPanel from './DailySuggestionsPanel.vue'
import GeneralSettingsPanel from './GeneralSettingsPanel.vue'
import LogCenterPanel from './LogCenterPanel.vue'
import MCPSettingsPanel from './MCPSettingsPanel.vue'
import ProcessManagerPanel from './ProcessManagerPanel.vue'
import StoragePanel from './StoragePanel.vue'
import UsagePanel from './UsagePanel.vue'

type CategoryId = 'general' | 'about' | 'providers' | 'mcp' | 'skills' | 'memory' | 'agent-workspace' | 'applications' | 'daily-suggestions' | 'logs' | 'database' | 'processes' | 'usage' | 'storage'

const props = defineProps<{
  /** Category to open on mount / when it changes; unknown ids are ignored. */
  initialCategory?: string | null
  /** Provider template id to open straight into "use this template". */
  providerTemplate?: string | null
}>()

const emit = defineEmits<{
  (e: 'providerTemplateConsumed'): void
}>()

interface Category {
  id: CategoryId
  labelKey: string
}

const categories: Category[] = [
  { id: 'providers', labelKey: 'settings.nav.providers' },
  { id: 'memory', labelKey: 'settings.nav.memory' },
  { id: 'general', labelKey: 'settings.nav.general' },
  { id: 'usage', labelKey: 'settings.nav.usage' },
  { id: 'storage', labelKey: 'settings.nav.storage' },
  { id: 'mcp', labelKey: 'settings.nav.mcp' },
  { id: 'skills', labelKey: 'settings.nav.skills' },
  { id: 'agent-workspace', labelKey: 'settings.nav.agentWorkspace' },
  { id: 'applications', labelKey: 'settings.nav.applications' },
  { id: 'daily-suggestions', labelKey: 'settings.nav.dailySuggestions' },
  { id: 'logs', labelKey: 'settings.nav.logs' },
  { id: 'database', labelKey: 'settings.nav.database' },
  { id: 'processes', labelKey: 'settings.nav.processes' },
  { id: 'about', labelKey: 'settings.nav.about' }
]

// Lucide-style stroke icons (currentColor) so the nav reads as one line-icon
// system — emoji render differently per platform and clash with the shell UI.
function navIcon (body: string): string {
  return `<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${body}</svg>`
}

const NAV_ICONS: Record<CategoryId, string> = {
  general: navIcon('<path d="M12.22 2h-.44a2 2 0 0 0-2 2v.18a2 2 0 0 1-1 1.73l-.43.25a2 2 0 0 1-2 0l-.15-.08a2 2 0 0 0-2.73.73l-.22.38a2 2 0 0 0 .73 2.73l.15.1a2 2 0 0 1 1 1.72v.51a2 2 0 0 1-1 1.74l-.15.09a2 2 0 0 0-.73 2.73l.22.38a2 2 0 0 0 2.73.73l.15-.08a2 2 0 0 1 2 0l.43.25a2 2 0 0 1 1 1.73V20a2 2 0 0 0 2 2h.44a2 2 0 0 0 2-2v-.18a2 2 0 0 1 1-1.73l.43-.25a2 2 0 0 1 2 0l.15.08a2 2 0 0 0 2.73-.73l.22-.39a2 2 0 0 0-.73-2.73l-.15-.08a2 2 0 0 1-1-1.74v-.5a2 2 0 0 1 1-1.74l.15-.09a2 2 0 0 0 .73-2.73l-.22-.38a2 2 0 0 0-2.73-.73l-.15.08a2 2 0 0 1-2 0l-.43-.25a2 2 0 0 1-1-1.73V4a2 2 0 0 0-2-2z"/><circle cx="12" cy="12" r="3"/>'),
  providers: navIcon('<path d="M12 8V4H8"/><path  d="M6.0000 8.0000L18.0000 8.0000L18.0000 8.0000L18.4740 8.0121L18.7691 8.0484L19.0140 8.1089L19.2251 8.1934L19.4080 8.3020L19.5653 8.4347L19.6980 8.5920L19.8066 8.7749L19.8911 8.9860L19.9516 9.2309L19.9879 9.5260L20.0000 10.0000L20.0000 18.0000L19.9879 18.4740L19.9516 18.7691L19.8911 19.0140L19.8066 19.2251L19.6980 19.4080L19.5653 19.5653L19.4080 19.6980L19.2251 19.8066L19.0140 19.8911L18.7691 19.9516L18.4740 19.9879L18.0000 20.0000L6.0000 20.0000L5.5260 19.9879L5.2309 19.9516L4.9860 19.8911L4.7749 19.8066L4.5920 19.6980L4.4347 19.5653L4.3020 19.4080L4.1934 19.2251L4.1089 19.0140L4.0484 18.7691L4.0121 18.4740L4.0000 18.0000L4.0000 10.0000L4.0121 9.5260L4.0484 9.2309L4.1089 8.9860L4.1934 8.7749L4.3020 8.5920L4.4347 8.4347L4.5920 8.3020L4.7749 8.1934L4.9860 8.1089L5.2309 8.0484L5.5260 8.0121L6.0000 8.0000Z" /><path d="M2 14h2"/><path d="M20 14h2"/><path d="M15 13v2"/><path d="M9 13v2"/>'),
  usage: navIcon('<path d="M3 3v16a2 2 0 0 0 2 2h16"/><path d="m19 9-5 5-4-4-3 3"/>'),
  storage: navIcon('<path d="m3 13 3-8h12l3 8"/><rect x="3" y="12" width="18" height="7" rx="2"/><path d="M7 15.5h.01M11 15.5h.01"/>'),
  mcp: navIcon('<path d="M12 22v-5"/><path d="M9 8V2"/><path d="M15 8V2"/><path d="M18 8v5a4 4 0 0 1-4 4h-4a4 4 0 0 1-4-4V8Z"/>'),
  skills: navIcon('<path d="M9.937 15.5A2 2 0 0 0 8.5 14.063l-6.135-1.582a.5.5 0 0 1 0-.962L8.5 9.936A2 2 0 0 0 9.937 8.5l1.582-6.135a.5.5 0 0 1 .963 0L14.063 8.5A2 2 0 0 0 15.5 9.937l6.135 1.581a.5.5 0 0 1 0 .964L15.5 14.063a2 2 0 0 0-1.437 1.437l-1.582 6.135a.5.5 0 0 1-.963 0z"/><path d="M20 3v4"/><path d="M22 5h-4"/><path d="M4 17v2"/><path d="M5 18H3"/>'),
  'agent-workspace': navIcon('<path d="M12 5a3 3 0 1 0-5.997.125 4 4 0 0 0-2.526 5.77 4 4 0 0 0 .556 6.588A4 4 0 1 0 12 18Z"/><path d="M12 5a3 3 0 1 1 5.997.125 4 4 0 0 1 2.526 5.77 4 4 0 0 1-.556 6.588A4 4 0 1 1 12 18Z"/><path d="M15 13a4.5 4.5 0 0 1-3-4 4.5 4.5 0 0 1-3 4"/>'),
  memory: navIcon('<path d="M12 5a3 3 0 1 0-5.997.125 4 4 0 0 0-2.526 5.77 4 4 0 0 0 .556 6.588A4 4 0 1 0 12 18Z"/><path d="M12 5a3 3 0 1 1 5.997.125 4 4 0 0 1 2.526 5.77 4 4 0 0 1-.556 6.588A4 4 0 1 1 12 18Z"/><path d="M12 5v13"/><path d="M9 18h6"/>'),
  applications: navIcon('<path  d="M4.0000 3.0000L9.0000 3.0000L9.0000 3.0000L9.2370 3.0061L9.3845 3.0242L9.5070 3.0544L9.6125 3.0967L9.7040 3.1510L9.7827 3.2173L9.8490 3.2960L9.9033 3.3875L9.9456 3.4930L9.9758 3.6155L9.9939 3.7630L10.0000 4.0000L10.0000 9.0000L9.9939 9.2370L9.9758 9.3845L9.9456 9.5070L9.9033 9.6125L9.8490 9.7040L9.7827 9.7827L9.7040 9.8490L9.6125 9.9033L9.5070 9.9456L9.3845 9.9758L9.2370 9.9939L9.0000 10.0000L4.0000 10.0000L3.7630 9.9939L3.6155 9.9758L3.4930 9.9456L3.3875 9.9033L3.2960 9.8490L3.2173 9.7827L3.1510 9.7040L3.0967 9.6125L3.0544 9.5070L3.0242 9.3845L3.0061 9.2370L3.0000 9.0000L3.0000 4.0000L3.0061 3.7630L3.0242 3.6155L3.0544 3.4930L3.0967 3.3875L3.1510 3.2960L3.2173 3.2173L3.2960 3.1510L3.3875 3.0967L3.4930 3.0544L3.6155 3.0242L3.7630 3.0061L4.0000 3.0000Z" /><path  d="M15.0000 3.0000L20.0000 3.0000L20.0000 3.0000L20.2370 3.0061L20.3845 3.0242L20.5070 3.0544L20.6125 3.0967L20.7040 3.1510L20.7827 3.2173L20.8490 3.2960L20.9033 3.3875L20.9456 3.4930L20.9758 3.6155L20.9939 3.7630L21.0000 4.0000L21.0000 9.0000L20.9939 9.2370L20.9758 9.3845L20.9456 9.5070L20.9033 9.6125L20.8490 9.7040L20.7827 9.7827L20.7040 9.8490L20.6125 9.9033L20.5070 9.9456L20.3845 9.9758L20.2370 9.9939L20.0000 10.0000L15.0000 10.0000L14.7630 9.9939L14.6155 9.9758L14.4930 9.9456L14.3875 9.9033L14.2960 9.8490L14.2173 9.7827L14.1510 9.7040L14.0967 9.6125L14.0544 9.5070L14.0242 9.3845L14.0061 9.2370L14.0000 9.0000L14.0000 4.0000L14.0061 3.7630L14.0242 3.6155L14.0544 3.4930L14.0967 3.3875L14.1510 3.2960L14.2173 3.2173L14.2960 3.1510L14.3875 3.0967L14.4930 3.0544L14.6155 3.0242L14.7630 3.0061L15.0000 3.0000Z" /><path  d="M15.0000 14.0000L20.0000 14.0000L20.0000 14.0000L20.2370 14.0061L20.3845 14.0242L20.5070 14.0544L20.6125 14.0967L20.7040 14.1510L20.7827 14.2173L20.8490 14.2960L20.9033 14.3875L20.9456 14.4930L20.9758 14.6155L20.9939 14.7630L21.0000 15.0000L21.0000 20.0000L20.9939 20.2370L20.9758 20.3845L20.9456 20.5070L20.9033 20.6125L20.8490 20.7040L20.7827 20.7827L20.7040 20.8490L20.6125 20.9033L20.5070 20.9456L20.3845 20.9758L20.2370 20.9939L20.0000 21.0000L15.0000 21.0000L14.7630 20.9939L14.6155 20.9758L14.4930 20.9456L14.3875 20.9033L14.2960 20.8490L14.2173 20.7827L14.1510 20.7040L14.0967 20.6125L14.0544 20.5070L14.0242 20.3845L14.0061 20.2370L14.0000 20.0000L14.0000 15.0000L14.0061 14.7630L14.0242 14.6155L14.0544 14.4930L14.0967 14.3875L14.1510 14.2960L14.2173 14.2173L14.2960 14.1510L14.3875 14.0967L14.4930 14.0544L14.6155 14.0242L14.7630 14.0061L15.0000 14.0000Z" /><path  d="M4.0000 14.0000L9.0000 14.0000L9.0000 14.0000L9.2370 14.0061L9.3845 14.0242L9.5070 14.0544L9.6125 14.0967L9.7040 14.1510L9.7827 14.2173L9.8490 14.2960L9.9033 14.3875L9.9456 14.4930L9.9758 14.6155L9.9939 14.7630L10.0000 15.0000L10.0000 20.0000L9.9939 20.2370L9.9758 20.3845L9.9456 20.5070L9.9033 20.6125L9.8490 20.7040L9.7827 20.7827L9.7040 20.8490L9.6125 20.9033L9.5070 20.9456L9.3845 20.9758L9.2370 20.9939L9.0000 21.0000L4.0000 21.0000L3.7630 20.9939L3.6155 20.9758L3.4930 20.9456L3.3875 20.9033L3.2960 20.8490L3.2173 20.7827L3.1510 20.7040L3.0967 20.6125L3.0544 20.5070L3.0242 20.3845L3.0061 20.2370L3.0000 20.0000L3.0000 15.0000L3.0061 14.7630L3.0242 14.6155L3.0544 14.4930L3.0967 14.3875L3.1510 14.2960L3.2173 14.2173L3.2960 14.1510L3.3875 14.0967L3.4930 14.0544L3.6155 14.0242L3.7630 14.0061L4.0000 14.0000Z" />'),
  'daily-suggestions': navIcon('<path d="M15 14c.2-1 .7-1.7 1.5-2.5 1-.9 1.5-2.2 1.5-3.5A6 6 0 0 0 6 8c0 1.3.5 2.6 1.5 3.5.7.7 1.3 1.5 1.5 2.5"/><path d="M9 18h6"/><path d="M10 22h4"/>'),
  logs: navIcon('<path d="M15 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V7Z"/><path d="M14 2v4a2 2 0 0 0 2 2h4"/><path d="M10 9H8"/><path d="M16 13H8"/><path d="M16 17H8"/>'),
  database: navIcon('<ellipse cx="12" cy="5" rx="9" ry="3"/><path d="M3 5v14a9 3 0 0 0 18 0V5"/><path d="M3 12a9 3 0 0 0 18 0"/>'),
  processes: navIcon('<path  d="M6.0000 4.0000L18.0000 4.0000L18.0000 4.0000L18.4740 4.0121L18.7691 4.0484L19.0140 4.1089L19.2251 4.1934L19.4080 4.3020L19.5653 4.4347L19.6980 4.5920L19.8066 4.7749L19.8911 4.9860L19.9516 5.2309L19.9879 5.5260L20.0000 6.0000L20.0000 18.0000L19.9879 18.4740L19.9516 18.7691L19.8911 19.0140L19.8066 19.2251L19.6980 19.4080L19.5653 19.5653L19.4080 19.6980L19.2251 19.8066L19.0140 19.8911L18.7691 19.9516L18.4740 19.9879L18.0000 20.0000L6.0000 20.0000L5.5260 19.9879L5.2309 19.9516L4.9860 19.8911L4.7749 19.8066L4.5920 19.6980L4.4347 19.5653L4.3020 19.4080L4.1934 19.2251L4.1089 19.0140L4.0484 18.7691L4.0121 18.4740L4.0000 18.0000L4.0000 6.0000L4.0121 5.5260L4.0484 5.2309L4.1089 4.9860L4.1934 4.7749L4.3020 4.5920L4.4347 4.4347L4.5920 4.3020L4.7749 4.1934L4.9860 4.1089L5.2309 4.0484L5.5260 4.0121L6.0000 4.0000Z" /><path  d="M10.0000 9.0000L14.0000 9.0000L14.0000 9.0000L14.2370 9.0061L14.3845 9.0242L14.5070 9.0544L14.6125 9.0967L14.7040 9.1510L14.7827 9.2173L14.8490 9.2960L14.9033 9.3875L14.9456 9.4930L14.9758 9.6155L14.9939 9.7630L15.0000 10.0000L15.0000 14.0000L14.9939 14.2370L14.9758 14.3845L14.9456 14.5070L14.9033 14.6125L14.8490 14.7040L14.7827 14.7827L14.7040 14.8490L14.6125 14.9033L14.5070 14.9456L14.3845 14.9758L14.2370 14.9939L14.0000 15.0000L10.0000 15.0000L9.7630 14.9939L9.6155 14.9758L9.4930 14.9456L9.3875 14.9033L9.2960 14.8490L9.2173 14.7827L9.1510 14.7040L9.0967 14.6125L9.0544 14.5070L9.0242 14.3845L9.0061 14.2370L9.0000 14.0000L9.0000 10.0000L9.0061 9.7630L9.0242 9.6155L9.0544 9.4930L9.0967 9.3875L9.1510 9.2960L9.2173 9.2173L9.2960 9.1510L9.3875 9.0967L9.4930 9.0544L9.6155 9.0242L9.7630 9.0061L10.0000 9.0000Z" /><path d="M15 2v2"/><path d="M15 20v2"/><path d="M2 15h2"/><path d="M2 9h2"/><path d="M20 15h2"/><path d="M20 9h2"/><path d="M9 2v2"/><path d="M9 20v2"/>'),
  about: navIcon('<circle cx="12" cy="12" r="10"/><path d="M12 16v-4"/><path d="M12 8h.01"/>')
}

const activeCategoryId = ref<CategoryId>('general')

const { updateAvailable } = appUpdateState

const CATEGORY_IDS = new Set<string>(categories.map(category => category.id))

watch(() => props.initialCategory, (category) => {
  if (category && CATEGORY_IDS.has(category)) activeCategoryId.value = category as CategoryId
}, { immediate: true })
</script>

<template>
  <div class="settings-root">
    <!-- Left category nav -->
    <nav class="cat-nav ui-window-drag">
      <UiButton variant="ghost" size="row"
        v-for="cat in categories"
        :key="cat.id"
        :class="['cat-item', { active: activeCategoryId === cat.id }]"
        @click="activeCategoryId = cat.id"
      >
        <span class="cat-icon" v-html="NAV_ICONS[cat.id]" />
        <span class="cat-label">{{ $t(cat.labelKey) }}</span>
        <span
          v-if="cat.id === 'about' && updateAvailable"
          class="cat-update-dot"
          :title="$t('appShell.updateAvailable')"
        />
      </UiButton>
    </nav>

    <!-- Right content -->
    <div class="cat-content">
      <GeneralSettingsPanel v-if="activeCategoryId === 'general'" />
      <AboutUpdatesPanel v-else-if="activeCategoryId === 'about'" :active="activeCategoryId === 'about'" />
      <ProviderPanel
        v-else-if="activeCategoryId === 'providers'"
        :use-template="props.providerTemplate"
        @template-consumed="emit('providerTemplateConsumed')"
      />
      <UsagePanel v-else-if="activeCategoryId === 'usage'" />
      <StoragePanel v-else-if="activeCategoryId === 'storage'" />
      <MCPSettingsPanel v-else-if="activeCategoryId === 'mcp'" />
      <SkillManager v-else-if="activeCategoryId === 'skills'" />
      <MemorySettingsPanel v-else-if="activeCategoryId === 'memory'" />
      <AgentWorkspacePanel v-else-if="activeCategoryId === 'agent-workspace'" />
      <ApplicationsPanel v-else-if="activeCategoryId === 'applications'" />
      <DailySuggestionsPanel v-else-if="activeCategoryId === 'daily-suggestions'" />
      <LogCenterPanel v-else-if="activeCategoryId === 'logs'" />
      <DatabaseViewer v-else-if="activeCategoryId === 'database'" :active="activeCategoryId === 'database'" />
      <ProcessManagerPanel v-else-if="activeCategoryId === 'processes'" :active="activeCategoryId === 'processes'" />
    </div>
  </div>
</template>

<style scoped>
@reference '../../../tailwind.css';

.settings-root {
  display: flex;
  height: 100%;
  @apply [background:var(--app-main-surface)] text-foreground;
}

/* ── Left category nav ── */
.cat-nav {
  width: 180px;
  flex-shrink: 0;
  display: flex;
  flex-direction: column;
  gap: 2px;
  padding: 16px 10px;
  border-right: 1px solid var(--app-border);
  overflow-y: auto;
}

.cat-item {
  display: flex;
  align-items: center;
  gap: 10px;
  width: 100%;
  padding: 10px 14px;
  @apply cursor-pointer;
  transition: background 0.12s, color 0.12s;
}

.cat-item:hover {
  @apply text-foreground;
}

.cat-item.active {
  @apply text-ui-accent;
}

.cat-icon {
  width: 22px;
  display: flex;
  align-items: center;
  justify-content: center;
  flex-shrink: 0;
}

.cat-icon :deep(svg) {
  display: block;
}

.cat-label {
  @apply whitespace-nowrap;
  overflow: hidden;
  @apply text-ellipsis;
}

/* "update available" badge on the About nav entry */
.cat-update-dot {
  width: 8px;
  height: 8px;
  margin-left: auto;
  flex-shrink: 0;
  @apply rounded-[999px] [background:var(--app-success)]; corner-shape: round;
  box-shadow: none;
}

/* ── Right content area ── */
.cat-content {
  flex: 1;
  min-width: 0;
  min-height: 0;
  overflow: hidden;
}
</style>
