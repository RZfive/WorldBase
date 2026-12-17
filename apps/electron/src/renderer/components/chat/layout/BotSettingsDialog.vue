<script setup lang="ts">
import UiPageTeleport from '../../ui/PageTeleport.vue'
import { computed, onMounted, ref } from 'vue'
import { useI18n } from 'vue-i18n'
import { computerUsePermissions } from '../../../utils/computer-use-permissions'
import ComputerUsePermissionDialog from '../../ComputerUsePermissionDialog.vue'
import UiButton from '../../ui/button/Button.vue'
import UiCheckbox from '../../ui/checkbox/Checkbox.vue'
import UiDialogFrame from '../../ui/dialog/DialogFrame.vue'
import UiDialogSurface from '../../ui/dialog/DialogSurface.vue'
import UiIcon from '../../ui/icon/UiIcon.vue'
import UiInput from '../../ui/input/Input.vue'
import UiRadio from '../../ui/radio/Radio.vue'
import UiSwitch from '../../ui/switch/Switch.vue'
import UiTextarea from '../../ui/textarea/Textarea.vue'
import { botSettings, type BotSettings } from '../panel/bot-settings'

const props = defineProps<{
  value: Partial<LongTermGoalDefinition>
  running?: boolean
  save: (changes: BotSettings) => Promise<void>
}>()
const emit = defineEmits<{ (event: 'close'): void }>()
const { t } = useI18n()
const draft = ref(botSettings(props.value))
const saving = ref(false)
const error = ref('')
const { status, granted } = computerUsePermissions
const computerPermissionDialogOpen = ref(false)

const pages = ['mode', 'access', 'local', 'integrations'] as const
type Page = typeof pages[number]
const page = ref<Page>('mode')
const search = ref('')
const selectedOnly = ref(false)
const isResourcePage = computed(() => page.value === 'local' || page.value === 'integrations')
const preferences = 'chatUi.bot.preferences.'
const approvalModes = [
  { value: 'strict', label: 'chatUi.authModeStrict', hint: 'chatUi.strictAuthTooltip' },
  { value: 'review', label: preferences + 'authModeReview', hint: preferences + 'reviewAuthHint' },
  { value: 'auto', label: preferences + 'authModeAuto', hint: preferences + 'autoAuthHint' }
] as const
const groups = [
  { page: 'local', key: 'selectedLocalAgentIds', label: 'chatUi.bot.localAgents', hint: 'chatUi.bot.localHint', empty: 'chatUi.bot.noAgents' },
  { page: 'local', key: 'targetProjectIds', label: 'chatUi.bindProjects', hint: 'chatUi.bindProjectsHint', empty: 'chatUi.noProjectsToBind' },
  { page: 'integrations', key: 'selectedMcpServerIds', label: 'chatUi.bot.mcp', hint: 'chatUi.bot.mcpHint', empty: 'chatUi.bot.noMcp' },
  { page: 'integrations', key: 'selectedSkillIds', label: 'chatUi.bindSkills', hint: 'chatUi.bindSkillsHint', empty: 'chatUi.noSkillsToBind' }
] as const
type ListKey = typeof groups[number]['key']
interface Entry {
  id: string
  name: string
  description?: string
  unavailable?: boolean
  state?: 'disabled' | 'enabled' | 'removed' | 'uninstalled' | 'readOnly'
}

const entries = ref<Partial<Record<ListKey, Entry[]>>>({})
const loading = ref<Partial<Record<ListKey, boolean>>>({})
const failed = ref<Partial<Record<ListKey, boolean>>>({})
const counts = computed(() => ({
  access: Number(draft.value.browserUseEnabled) + Number(draft.value.computerUseEnabled),
  local: draft.value.selectedLocalAgentIds.length + draft.value.targetProjectIds.length,
  integrations: draft.value.selectedMcpServerIds.length + draft.value.selectedSkillIds.length
}))
const lists = computed(() => groups.map(group => {
  const selected = new Set(draft.value[group.key])
  const items = entries.value[group.key]
  const knownIds = new Set(items?.map(item => item.id))
  // A temporarily missing installation must never silently widen or clear a
  // saved scope. Keep its selected row visible so it can be removed explicitly.
  const missing: Entry[] = [...selected].filter(id => !knownIds.has(id)).map(id => ({
    id, name: id, unavailable: true, state: 'removed'
  }))
  return {
    ...group,
    selected,
    items: items ? [...missing, ...items] : undefined
  }
}))

const currentLists = computed(() => lists.value.filter(group => group.page === page.value))
const refreshing = computed(() => currentLists.value.some(group => loading.value[group.key]))
const filteredLists = computed(() => {
  const query = search.value.trim().toLowerCase()
  return currentLists.value.map(group => {
    const rows = group.items?.filter(item =>
      (!selectedOnly.value || group.selected.has(item.id)) &&
      (!query || [item.name, item.description, item.id].some(value => value?.toLowerCase().includes(query)))
    )
    return { ...group, rows }
  }).filter(group => group.rows?.length || loading.value[group.key] || failed.value[group.key] || (!query && !selectedOnly.value))
})

function clearFilters (): void {
  search.value = ''
  selectedOnly.value = false
}

function navigate (next: Page): void {
  if (next === page.value) return
  clearFilters()
  page.value = next
}

async function readList (key: ListKey): Promise<Entry[]> {
  const api = window.electronAPI
  if (!api) throw new Error('Desktop API unavailable')
  switch (key) {
    case 'selectedLocalAgentIds':
      return (await api.discoverLocalAgents()).map(item => ({
        id: item.agentId, name: item.name, description: item.version,
        unavailable: !item.available, state: item.available ? 'readOnly' : 'uninstalled'
      }))
    case 'targetProjectIds':
      return (await api.listProjects()).filter(item => item.id).map(item => ({
        id: String(item.id), name: String(item.name || item.id),
        description: item.name && item.name !== item.id ? String(item.id) : undefined
      }))
    case 'selectedSkillIds':
      return (await api.listSkills()).map(({ id, name, description }) => ({ id, name, description }))
    case 'selectedMcpServerIds':
      return (await api.getMcpServers()).map(({ id, name, enabled, transport }) => ({
        id, name, description: transport, unavailable: !enabled, state: enabled ? 'enabled' : 'disabled'
      }))
  }
}

async function load (key: ListKey): Promise<void> {
  if (loading.value[key]) return
  loading.value[key] = true
  failed.value[key] = false
  try {
    const items = await readList(key)
    const selected = new Set(draft.value[key])
    // Sort once on load. Users can check adjacent rows without them moving.
    entries.value[key] = items.sort((a, b) => Number(selected.has(b.id)) - Number(selected.has(a.id)) ||
      Number(!!a.unavailable) - Number(!!b.unavailable) || a.name.localeCompare(b.name))
  } catch {
    failed.value[key] = true
    entries.value[key] ??= []
  } finally {
    loading.value[key] = false
  }
}

function refreshPage (): void {
  for (const group of currentLists.value) void load(group.key)
}

onMounted(() => {
  void computerUsePermissions.initialize()
  for (const group of groups) void load(group.key)
})

function toggle (key: ListKey, item: Entry): void {
  if (saving.value) return
  const ids = draft.value[key]
  if (ids.includes(item.id)) draft.value[key] = ids.filter(id => id !== item.id)
  else if (!item.unavailable && !failed.value[key]) ids.push(item.id)
}

async function commit (): Promise<void> {
  if (saving.value) return
  saving.value = true
  error.value = ''
  try {
    await props.save(botSettings(draft.value))
    emit('close')
  } catch (cause) {
    error.value = cause instanceof Error ? cause.message : String(cause)
  } finally {
    saving.value = false
  }
}
</script>

<template>
  <UiPageTeleport>
    <UiDialogFrame open @close="!saving && emit('close')">
      <template #title>{{ t(preferences + 'pageTitle') }}</template>
      <div class="bot-scrim" @click.self="!saving && emit('close')">
        <UiDialogSurface>
          <section class="bot-settings" :aria-busy="saving">
            <header class="dialog-header">
              <h2>{{ t('chatUi.bot.settings') }}</h2>
              <span v-if="value.title" :title="value.title">{{ value.title }}</span>
              <UiButton type="button" variant="ghost" size="icon-sm" :disabled="saving" :aria-label="t('common.close')" @click="emit('close')"><UiIcon name="x" /></UiButton>
            </header>
            <div class="workspace" :inert="saving">
              <nav :aria-label="t(preferences + 'pageTitle')">
                <UiButton
                  v-for="item in pages" :key="item"
                  variant="ghost" size="row" type="button" class="nav-item"
                  :data-bot-page="item" :aria-current="page === item ? 'page' : undefined"
                  @click="navigate(item)"
                >
                  <span>{{ t(preferences + item) }}</span>
                  <small v-if="item !== 'mode'" :aria-label="item === 'access' ? t(preferences + 'accessSummary', { count: counts.access }) : t(preferences + 'selection', { count: counts[item] })">
                    {{ counts[item] }}{{ item === 'access' ? '/2' : '' }}
                  </small>
                </UiButton>
              </nav>

              <div :key="page" class="page" :aria-label="t(preferences + page)" role="region">
                <div v-if="isResourcePage" class="filters">
                  <UiInput
                    v-model="search" variant="search"
                    :placeholder="t(preferences + (page === 'local' ? 'searchLocal' : 'searchIntegrations'))"
                    :aria-label="t(preferences + (page === 'local' ? 'searchLocal' : 'searchIntegrations'))"
                  >
                    <template #trailing>
                      <UiButton v-if="search" type="button" size="icon-xs" variant="ghost" :aria-label="t('common.clear')" @click="search = ''"><UiIcon name="x" /></UiButton>
                    </template>
                  </UiInput>
                  <UiButton class="selected-filter" type="button" variant="ghost" size="sm" :aria-pressed="selectedOnly" @click="selectedOnly = !selectedOnly">
                    {{ t(preferences + 'showSelected') }}
                  </UiButton>
                  <UiButton type="button" size="icon-sm" variant="ghost" :disabled="refreshing" :title="t(preferences + 'reload')" :aria-label="t(preferences + 'reload')" @click="refreshPage">
                    <UiIcon name="refresh" />
                  </UiButton>
                </div>
                <div class="page-scroll">
                  <template v-if="page === 'mode'">
                    <fieldset class="policy-group">
                      <legend>{{ t(preferences + 'completion') }}</legend>
                      <label v-for="policy in (['continuous', 'until_verified'] as const)" :key="policy" class="policy">
                        <UiRadio as-child><input v-model="draft.completionPolicy" type="radio" name="bot-completion" :value="policy"></UiRadio>
                        <span class="copy">
                          <strong>{{ t('chatUi.bot.' + policy) }}</strong>
                          <small>{{ t('chatUi.bot.' + policy + 'Hint') }}</small>
                        </span>
                      </label>
                    </fieldset>
                    <label class="criteria">
                      <strong>{{ t('chatUi.bot.criteria') }}</strong>
                      <UiTextarea v-model="draft.successCriteria" rows="3" :placeholder="t('chatUi.bot.criteriaHint')" />
                    </label>
                    <label class="tool">
                      <span class="copy">
                        <strong>{{ t('chatUi.bot.keepAppOpen') }}</strong>
                        <small>{{ t('chatUi.bot.keepAppOpenHint') }}</small>
                      </span>
                      <UiSwitch v-model="draft.keepAppOpen" :aria-label="t('chatUi.bot.keepAppOpen')" />
                    </label>
                  </template>

                  <template v-else-if="page === 'access'">
                    <fieldset class="policy-group approval-modes">
                      <legend>{{ t(preferences + 'authModeTitle') }}</legend>
                      <label v-for="mode in approvalModes" :key="mode.value" class="policy">
                        <UiRadio as-child><input v-model="draft.authMode" type="radio" name="bot-auth-mode" :value="mode.value"></UiRadio>
                        <span class="copy">
                          <strong>{{ t(mode.label) }}</strong>
                          <small>{{ t(mode.hint) }}</small>
                        </span>
                      </label>
                    </fieldset>
                    <label class="tool">
                      <span class="copy">
                        <strong>{{ t('chatUi.bot.browser') }}</strong>
                        <small>{{ t('chatUi.bot.browserHint') }}</small>
                      </span>
                      <UiSwitch v-model="draft.browserUseEnabled" :aria-label="t('chatUi.bot.browser')" />
                    </label>
                    <label class="tool">
                      <span class="copy">
                        <strong>{{ t('chatUi.computerUseLabel') }}</strong>
                        <small>{{ t('chatUi.bot.computerHint') }}</small>
                      </span>
                      <UiSwitch v-model="draft.computerUseEnabled" :aria-label="t('chatUi.computerUseLabel')" />
                    </label>
                    <div v-if="draft.computerUseEnabled" class="permission">
                      <div class="row">
                        <strong>{{ t(preferences + 'availability') }}</strong>
                        <small :class="{ warning: granted === false }" role="status">
                          {{ status?.inactive?.length ? t('computerPermissions.inactive') : granted === null ? t('common.unknown')
                            : granted ? t('settings.general.execution.computerUseGranted') : t(preferences + 'accessNeeded') }}
                        </small>
                      </div>
                      <UiButton v-if="!status || status.platform === 'darwin'" type="button" size="sm"
                        variant="outline" aria-haspopup="dialog" @click="computerPermissionDialogOpen = true">
                        {{ t(granted === false && !status?.inactive?.length ? 'settings.general.execution.computerUseGrant' : 'computerPermissions.manage') }}
                      </UiButton>
                      <ComputerUsePermissionDialog v-if="computerPermissionDialogOpen" @close="computerPermissionDialogOpen = false" />
                    </div>
                    <p class="access-note">{{ t(preferences + 'accessNote') }}</p>
                  </template>

                  <template v-else>
                    <div v-if="!filteredLists.length" class="no-results" role="status">
                      <strong>{{ t(preferences + (search.trim() ? 'noMatches' : 'noSelected')) }}</strong>
                      <UiButton type="button" size="sm" variant="ghost" @click="clearFilters">{{ t(preferences + 'reset') }}</UiButton>
                    </div>
                    <section v-for="group in filteredLists" :key="group.key" class="resource" :data-scope="group.key">
                      <div class="row">
                        <h3>{{ t(group.label) }}</h3>
                        <small v-if="group.items && !failed[group.key] && !loading[group.key]">
                          {{ t(preferences + 'resourceCount', { count: group.selected.size, total: group.items.length }) }}
                        </small>
                      </div>
                      <small>{{ t(group.hint) }}</small>
                      <small v-if="loading[group.key]" class="empty" role="status">{{ t('common.loading') }}</small>
                      <div v-else-if="failed[group.key]" class="row empty" role="alert">
                        <small>{{ t(preferences + 'retry') }}</small>
                        <UiButton type="button" size="xs" variant="outline" @click="load(group.key)">{{ t('common.retry') }}</UiButton>
                      </div>
                      <small v-else-if="!group.items?.length" class="empty">{{ t(group.empty) }}</small>
                      <div v-if="group.rows?.length" class="choices">
                        <label v-for="item in group.rows" :key="item.id" class="choice" :title="item.description || item.name">
                          <UiCheckbox as-child><input
                            type="checkbox" :checked="group.selected.has(item.id)"
                            :disabled="(item.unavailable || failed[group.key]) && !group.selected.has(item.id)"
                            @change="toggle(group.key, item)"
                          ></UiCheckbox>
                          <span class="copy">
                            <strong>{{ item.name }}</strong>
                            <small v-if="item.description">{{ item.description }}</small>
                          </span>
                          <small v-if="item.state && !failed[group.key]" :class="{ warning: item.unavailable && group.selected.has(item.id) }">{{ t(preferences + item.state) }}</small>
                        </label>
                      </div>
                    </section>
                  </template>
                </div>
              </div>
            </div>
            <footer>
              <small v-if="error" role="alert">{{ error }}</small>
              <small v-else :class="{ warning: running }">{{ t(running ? 'chatUi.bot.interruptRun' : 'chatUi.bot.nextRunHint') }}</small>
              <UiButton type="button" size="sm" variant="ghost" :disabled="saving" @click="emit('close')">{{ t('common.cancel') }}</UiButton>
              <UiButton type="button" size="sm" :disabled="saving" @click="commit">{{ t(saving ? 'common.saving' : 'common.save') }}</UiButton>
            </footer>
          </section>
        </UiDialogSurface>
      </div>
    </UiDialogFrame>
  </UiPageTeleport>
</template>

<style scoped>
@reference '../../../../tailwind.css';
.bot-scrim {
  position: fixed;
  inset: 0;
  z-index: 2100;
  display: grid;
  place-items: center;
  background: rgb(0 0 0 / 34%);
}
.bot-settings {
  --inset: 24px;
  width: min(820px, calc(100vw - 32px));
  height: min(592px, calc(100dvh - 32px));
  display: grid;
  grid-template-rows: auto minmax(0, 1fr) auto;
  overflow: hidden;
}
.dialog-header, footer, .filters, .row, .tool, .choice {
  display: flex;
  align-items: center;
  gap: 8px;
}
.dialog-header, footer { padding: 12px 18px 12px var(--inset); }
.dialog-header { border-bottom: 1px solid var(--app-border); gap: 14px; }
h2, h3, legend, strong, p { margin: 0; }
h2, h3, legend { font-weight: 600; }
h2 { flex-shrink: 0; @apply text-ui-section; }
h3, legend { @apply text-ui-body; }
.dialog-header > span { overflow: hidden; white-space: nowrap; text-overflow: ellipsis; color: var(--app-text-muted); }
.dialog-header > button { margin-left: auto; }
small, .access-note { @apply text-ui-caption text-muted-foreground; line-height: 1.5; overflow-wrap: anywhere; }
.workspace { display: grid; grid-template-columns: 188px minmax(0, 1fr); min-height: 0; }
nav {
  display: flex;
  flex-direction: column;
  gap: 3px;
  background: var(--ui-content-surface);
  padding: 14px 10px;
  overflow: auto;
}
.nav-item { width: 100%; gap: 8px; justify-content: space-between; padding: 9px 12px; color: var(--app-text-soft); }
.nav-item small, .row small { font-variant-numeric: tabular-nums; }
.nav-item[aria-current], .selected-filter[aria-pressed="true"] { background: var(--app-accent-wash); color: var(--app-accent-strong); font-weight: 600; }
.nav-item[aria-current] small { color: inherit; }
.page { min-height: 0; display: flex; flex-direction: column; background: var(--app-panel); }
.page-scroll { min-height: 0; flex: 1; overflow-y: auto; overscroll-behavior: contain; padding: 18px var(--inset) 22px; }
.policy-group { min-width: 0; padding: 0; margin: 0; border: 0; }
.policy-group legend { padding: 0; margin-bottom: 3px; }
.approval-modes { margin-bottom: 12px; }
.approval-modes .policy { display: flex; align-items: center; gap: 8px; cursor: pointer; }
.policy, .choice { margin: 0 -8px; padding: 9px 8px; border-radius: var(--ui-radius-control); }
.policy:hover, .choice:hover { background: var(--app-panel-subtle); }
.policy:has(:checked) strong, .choice:has(:checked) strong { color: var(--app-accent-strong); }
.choice:has(:disabled) { cursor: default; color: var(--app-text-muted); }
.copy { display: grid; gap: 2px; min-width: 0; flex: 1; overflow-wrap: anywhere; }
strong { font-weight: 500; }
.criteria { display: grid; gap: 8px; margin-top: 12px; padding-bottom: 19px; }
.criteria strong { font-weight: 600; }
.criteria :deep(textarea) { min-height: 88px; resize: vertical; }
.tool, .permission { display: flex; gap: 18px; padding: 17px 0; border-top: 1px solid var(--app-border); }
.tool:first-child { border-top: 0; padding-top: 0; }
.tool { cursor: pointer; }
.tool > .copy { gap: 5px; }
.permission { flex-direction: column; align-items: flex-start; gap: 6px; }
.permission .row { width: 100%; }
.access-note { padding-top: 14px; border-top: 1px solid var(--app-border); }
.filters { padding: 14px var(--inset) 10px; border-bottom: 1px solid var(--app-border); }
.filters :deep([data-slot="search-field"]) { flex: 1 1 0; }
.row { justify-content: space-between; flex-wrap: wrap; gap: 4px 8px; }
.resource > small { display: block; margin-top: 5px; }
.resource + .resource { margin-top: 16px; padding-top: 18px; border-top: 1px solid var(--app-border); }
.resource .empty { margin-top: 12px; }
.choices { margin-top: 6px; }
.choice > small { flex-shrink: 0; }
.choice .copy small { display: -webkit-box; -webkit-line-clamp: 2; -webkit-box-orient: vertical; overflow: hidden; }
.no-results { display: grid; place-content: center; justify-items: center; gap: 8px; min-height: 60%; }
footer { border-top: 1px solid var(--app-border); }
footer > small { flex: 1; max-height: 64px; overflow: auto; }
small[role="alert"] { color: var(--app-danger); }
.warning { color: var(--app-warning); }
@media (max-width: 680px) {
  .bot-settings { --inset: 16px; width: calc(100vw - 16px); height: calc(100dvh - 16px); max-height: 680px; }
  .workspace { grid-template-columns: minmax(0, 1fr); grid-template-rows: auto minmax(0, 1fr); }
  nav { display: grid; grid-template-columns: 1fr 1fr; gap: 2px; padding: 6px 8px; }
  .nav-item { padding: 6px 8px; line-height: 1.25; }
  .dialog-header, footer { padding: 8px var(--inset); }
  .filters { gap: 4px; padding: 8px var(--inset); }
  .selected-filter { padding-inline: 6px; }
  .tool { gap: 12px; }
}
@media (max-width: 385px) {
  .nav-item { font-size: var(--text-ui-caption); }
  .nav-item small { display: none; }
  .filters { flex-wrap: wrap; }
  .filters :deep([data-slot="search-field"]) { flex-basis: 100%; }
}
</style>
