<script setup lang="ts">
import UiButton from '../ui/button/Button.vue'
import UiIcon from '../ui/icon/UiIcon.vue'
import Popover from '../ui/popover/Popover.vue'
import PopoverContent from '../ui/popover/PopoverContent.vue'
import PopoverTrigger from '../ui/popover/PopoverTrigger.vue'
import { providePageInteraction } from '../ui/page-interaction'
import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import { useLocalStorage, useResizeObserver } from '@vueuse/core'
import SettingsNavigation from './SettingsNavigation.vue'
import ConnectPanel from '../chat/layout/ConnectPanel.vue'
import { settingsDestination, settingsPages, type CategoryId, type GeneralSectionId, type SettingsDestination } from './settings-navigation'
import { appUpdateState } from '../../utils/app-update-state'
import SkillManager from './SkillManager.vue'
import PluginManager from './PluginManager.vue'
import AgentWorkspacePanel from './AgentWorkspacePanel.vue'
import ApplicationsPanel from './ApplicationsPanel.vue'
import MemorySettingsPanel from './MemorySettingsPanel.vue'
import ProviderPanel from './ProviderPanel.vue'
import DatabaseViewer from './DatabaseViewer.vue'
import DailySuggestionsPanel from './DailySuggestionsPanel.vue'
import TaskSettingsPanel from './TaskSettingsPanel.vue'
import ComputerUseSettingsPanel from './ComputerUseSettingsPanel.vue'
import GeneralSettingsPanel from './GeneralSettingsPanel.vue'
import LogCenterPanel from './LogCenterPanel.vue'
import MCPSettingsPanel from './MCPSettingsPanel.vue'
import ProcessManagerPanel from './ProcessManagerPanel.vue'
import StoragePanel from './StoragePanel.vue'
import UsagePanel from './UsagePanel.vue'

const props = withDefaults(defineProps<{
  /** Category to open on mount / when it changes; unknown ids are ignored. */
  initialCategory?: string | null
  visit?: number
  /** Provider template id to open straight into "use this template". */
  providerTemplate?: string | null
  reviewProviderId?: string
  createAgent?: boolean
  createGroup?: boolean
  interactive?: boolean
}>(), { interactive: true })

const emit = defineEmits<{
  (e: 'providerTemplateConsumed'): void
  (e: 'createAgentConsumed'): void
  (e: 'createGroupConsumed'): void
  (e: 'startChat', agentId: string): void
  (e: 'openWebLink', url: string): void
  (e: 'authorPlugin', request: { id: string | null; name: string | null }): void
}>()

const root = ref<HTMLElement>()
const content = ref<HTMLElement>()
const nav = ref<InstanceType<typeof SettingsNavigation>>()
const editor = ref<InstanceType<typeof AgentWorkspacePanel>>()
const providers = ref<InstanceType<typeof ProviderPanel>>()
const memory = ref<InstanceType<typeof MemorySettingsPanel>>()
const mcp = ref<InstanceType<typeof MCPSettingsPanel>>()
const initialServerId = ref('')
const initialSkillId = ref('')
// Only deliberate expansion choices are remembered. Searching and following
// deep links must never change how the user left the rest of the sidebar.
const expanded = useLocalStorage('worldbase.settings.expandedGroups', [] as string[], { writeDefaults: false })
const compact = ref(false)
const menuOpen = ref(false)
const pageInteractive = providePageInteraction(() => props.interactive !== false)
watch(pageInteractive, interactive => { if (!interactive) menuOpen.value = false })
const activeCategoryId = ref<CategoryId>('general')
const accountTab = ref<'devices' | 'models' | 'groups' | 'preferences' | 'vault'>('devices')
const generalSection = ref<GeneralSectionId>()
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

function navigate ({ id, section, accountTab: tab }: SettingsDestination, fromSearch = false) {
  if (id !== activeCategoryId.value && (editor.value?.canLeave() === false || providers.value?.canLeave() === false || mcp.value?.canLeave() === false || memory.value?.canLeave() === false)) return
  if (id !== 'skills') initialSkillId.value = ''
  if (id !== 'mcp') initialServerId.value = ''
  activeCategoryId.value = id
  if (id === 'connect') accountTab.value = tab || 'devices'
  generalSection.value = id === 'general' ? section : undefined
  menuOpen.value = false
  nav.value?.revealCurrent()
  if (fromSearch && !compact.value) void nextTick(() => content.value?.focus({ preventScroll: true }))
}

watch([() => props.initialCategory, () => props.visit], ([category]) => {
  const target = category && settingsDestination(category)
  if (target) navigate(target)
}, { immediate: true })

useResizeObserver(root, ([entry]) => {
  compact.value = entry.contentRect.width < 880
  if (!compact.value) menuOpen.value = false
})

function onSearchShortcut (event: KeyboardEvent) {
  if (!pageInteractive.value || event.defaultPrevented || event.isComposing || event.altKey || event.shiftKey) return
  if (!(event.metaKey || event.ctrlKey) || event.key.toLowerCase() !== 'k') return
  if (document.querySelector('[aria-modal="true"], [role="alertdialog"]')) return
  event.preventDefault()
  if (compact.value) menuOpen.value = true
  void nextTick(() => nav.value?.focusSearch())
}

function onMenuEscape (event: KeyboardEvent) {
  // The popover handles Escape before its input. Clear the filter first.
  if (event.isComposing || event.keyCode === 229) return event.preventDefault()
  if (!nav.value?.searching) return
  event.preventDefault()
  nav.value.resetSearch()
}

onMounted(() => {
  if (props.createAgent) emit('createAgentConsumed')
  if (props.createGroup) emit('createGroupConsumed')
  window.addEventListener('keydown', onSearchShortcut, true)
})
onBeforeUnmount(() => window.removeEventListener('keydown', onSearchShortcut, true))
</script>

<template>
  <div ref="root" class="settings-root" :class="{ compact }" :inert="!pageInteractive">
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
        <PopoverContent align="start" class="settings-popover w-72 p-0" :collision-padding="10" @escape-key-down="onMenuEscape">
          <SettingsNavigation ref="nav" v-model:expanded="expanded" compact :current="current" :has-update="updateAvailable" @navigate="navigate" />
        </PopoverContent>
      </Popover>
    </div>
    <SettingsNavigation v-else ref="nav" v-model:expanded="expanded" :compact="false" :current="current" :has-update="updateAvailable" @navigate="navigate" />

    <div ref="content" class="cat-content" role="region" tabindex="-1" :aria-label="$t(activePage.label)" :data-page="activeCategoryId">
      <GeneralSettingsPanel v-if="activeCategoryId === 'general'" class="settings-page" :section="generalSection"
        @section-change="generalSection = $event" @open-web-link="emit('openWebLink', $event)" />
      <TaskSettingsPanel v-else-if="activeCategoryId === 'tasks'" class="settings-page" />
      <ComputerUseSettingsPanel v-else-if="activeCategoryId === 'computer-use'" class="settings-page" />
      <ConnectPanel v-else-if="activeCategoryId === 'connect' && pageInteractive" standalone v-model:tab="accountTab" />
      <ProviderPanel
        v-else-if="activeCategoryId === 'providers'"
        ref="providers"
        :use-template="props.providerTemplate"
        :review-provider-id="props.reviewProviderId"
        @template-consumed="emit('providerTemplateConsumed')"
      />
      <UsagePanel v-else-if="activeCategoryId === 'usage'" />
      <StoragePanel v-else-if="activeCategoryId === 'storage'" />
      <MCPSettingsPanel v-else-if="activeCategoryId === 'mcp'" ref="mcp" :initial-server-id="initialServerId"
        @open-skill="id => { initialSkillId = id; navigate({ id: 'skills' }) }" />
      <SkillManager v-else-if="activeCategoryId === 'skills'" :initial-skill-id="initialSkillId"
        @open-mcp="id => { initialServerId = id; navigate({ id: 'mcp' }) }" />
      <PluginManager v-else-if="activeCategoryId === 'plugins'" @author-plugin="emit('authorPlugin', $event)" />
      <MemorySettingsPanel v-else-if="activeCategoryId === 'memory'" class="settings-page" ref="memory" @navigate="id => navigate({ id })" />
      <AgentWorkspacePanel
        v-else-if="editorSection"
        class="settings-workspace"
        :key="editorSection"
        ref="editor"
        :section="editorSection"
        :create-agent="editorSection === 'agents' && props.createAgent"
        :create-group="editorSection === 'groups' && props.createGroup"
        @start-chat="emit('startChat', $event)"
      />
      <ApplicationsPanel v-else-if="activeCategoryId === 'applications'" class="settings-page" />
      <DailySuggestionsPanel v-else-if="activeCategoryId === 'daily-suggestions'" class="settings-page" @providers="navigate({ id: 'providers' })" />
      <LogCenterPanel v-else-if="activeCategoryId === 'logs'" />
      <DatabaseViewer v-else-if="activeCategoryId === 'database'" :active="activeCategoryId === 'database'" />
      <ProcessManagerPanel v-else-if="activeCategoryId === 'processes'" class="settings-workspace" :active="activeCategoryId === 'processes'" />
    </div>
  </div>
</template>

<style scoped>
@reference '../../../tailwind.css';

.settings-root {
  display: flex;
  height: 100%;
  min-width: 0;
  @apply text-ui-ink;
  background: var(--settings-canvas, var(--ui-canvas));
}

.settings-root.compact { flex-direction: column; }
.settings-root.compact :deep(.gs-header) { display: none; }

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
  /* Reserve the 6px app scrollbar and 4px of breathing room beyond the cards. */
  --settings-scroll-offset: -10px;
  container: settings-content / inline-size;
  flex: 1;
  min-width: 0;
  min-height: 0;
  overflow: hidden;
}

/* Measure from the edge of the navigation. Keep each page's background,
   scrolling and compact insets intact while centering its heading and body. */
@container settings-content (min-width: 1028px) {
  .cat-content > .settings-page { padding-inline: calc((100% - 980px) / 2); }
}

.cat-content > .settings-workspace {
  max-width: 1240px;
  margin-inline: auto;
}
</style>
