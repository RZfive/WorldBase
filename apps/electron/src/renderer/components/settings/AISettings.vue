<script setup lang="ts">
import UiButton from '../ui/button/Button.vue'
import UiIcon from '../ui/icon/UiIcon.vue'
import Popover from '../ui/popover/Popover.vue'
import PopoverContent from '../ui/popover/PopoverContent.vue'
import PopoverTrigger from '../ui/popover/PopoverTrigger.vue'
import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import { useResizeObserver } from '@vueuse/core'
import SettingsNavigation from './SettingsNavigation.vue'
import { isSettingsCategory, settingsPages, type CategoryId, type GeneralSectionId, type SettingsDestination } from './settings-navigation'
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

const props = defineProps<{
  /** Category to open on mount / when it changes; unknown ids are ignored. */
  initialCategory?: string | null
  /** Provider template id to open straight into "use this template". */
  providerTemplate?: string | null
  createAgent?: boolean
}>()

const emit = defineEmits<{
  (e: 'providerTemplateConsumed'): void
  (e: 'createAgentConsumed'): void
  (e: 'startChat', agentId: string): void
  (e: 'openWebLink', url: string): void
}>()

const root = ref<HTMLElement>()
const nav = ref<InstanceType<typeof SettingsNavigation>>()
const editor = ref<InstanceType<typeof AgentWorkspacePanel>>()
const compact = ref(false)
const menuOpen = ref(false)
const activeCategoryId = ref<CategoryId>('general')
const generalSection = ref<GeneralSectionId>('appearance')
const current = computed(() => ({ id: activeCategoryId.value, section: generalSection.value }))
const activePage = computed(() => settingsPages.find(page => page.id === activeCategoryId.value)!)
const { updateAvailable } = appUpdateState
const editorSection = computed(() => {
  switch (activeCategoryId.value) {
    case 'agent-workspace': return 'agents'
    case 'group-chats': return 'groups'
    case 'im-bindings': return 'bindings'
    default: return undefined
  }
})

function navigate ({ id, section }: SettingsDestination) {
  if (id !== activeCategoryId.value && editor.value && !editor.value.canLeave()) return
  activeCategoryId.value = id
  if (section) generalSection.value = section
  menuOpen.value = false
  nav.value?.revealCurrent()
}

watch(() => props.initialCategory, category => {
  if (category && isSettingsCategory(category)) navigate({ id: category })
}, { immediate: true })

useResizeObserver(root, ([entry]) => {
  compact.value = entry.contentRect.width < 880
  if (!compact.value) menuOpen.value = false
})

function onSearchShortcut (event: KeyboardEvent) {
  if (event.defaultPrevented || event.isComposing || event.altKey || event.shiftKey) return
  if (!(event.metaKey || event.ctrlKey) || event.key.toLowerCase() !== 'k') return
  if (document.querySelector('[aria-modal="true"], [role="alertdialog"]')) return
  event.preventDefault()
  if (compact.value) menuOpen.value = true
  void nextTick(() => nav.value?.focusSearch())
}

onMounted(() => {
  if (props.createAgent) emit('createAgentConsumed')
  window.addEventListener('keydown', onSearchShortcut, true)
})
onBeforeUnmount(() => window.removeEventListener('keydown', onSearchShortcut, true))
</script>

<template>
  <div ref="root" class="settings-root" :class="{ compact }">
    <div v-if="compact" class="compact-bar ui-window-drag">
      <Popover v-model:open="menuOpen">
        <PopoverTrigger as-child>
          <UiButton variant="ghost" size="sm" class="settings-menu-trigger"
            :aria-label="$t('settings.navigation.switchPage')">
            <UiIcon name="list-tree" />
            {{ $t('appShell.settings') }}
            <UiIcon name="chevron-right" />
            <strong>{{ $t(activePage.label) }}</strong>
            <span v-if="updateAvailable" class="update-dot" :title="$t('appShell.updateAvailable')" />
          </UiButton>
        </PopoverTrigger>
        <PopoverContent align="start" class="settings-popover w-72 p-0" :collision-padding="10">
          <SettingsNavigation ref="nav" compact :current="current" :has-update="updateAvailable" @navigate="navigate" />
        </PopoverContent>
      </Popover>
    </div>
    <SettingsNavigation v-else ref="nav" :compact="false" :current="current" :has-update="updateAvailable" @navigate="navigate" />

    <div class="cat-content" role="region" :aria-label="$t(activePage.label)" :data-page="activeCategoryId">
      <GeneralSettingsPanel v-if="activeCategoryId === 'general'" :section="generalSection" @section-change="generalSection = $event" />
      <AboutUpdatesPanel v-else-if="activeCategoryId === 'about'" :active="activeCategoryId === 'about'" @open-web-link="emit('openWebLink', $event)" />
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
      <AgentWorkspacePanel
        v-else-if="editorSection"
        :key="editorSection"
        ref="editor"
        :section="editorSection"
        :create-agent="editorSection === 'agents' && props.createAgent"
        @start-chat="emit('startChat', $event)"
      />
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
  min-width: 0;
  @apply bg-ui-canvas text-ui-ink;
}

.settings-root.compact { flex-direction: column; }

.compact-bar {
  flex: none;
  padding: 6px 12px;
  border-bottom: 1px solid var(--ui-stroke);
  background: var(--ui-surface);
}

.settings-menu-trigger strong {
  @apply text-ui-ink font-medium;
}

.update-dot {
  @apply size-2 rounded-full;
  background: var(--app-success);
}

.cat-content {
  container: settings-content / inline-size;
  flex: 1;
  min-width: 0;
  min-height: 0;
  overflow: hidden;
}
</style>
