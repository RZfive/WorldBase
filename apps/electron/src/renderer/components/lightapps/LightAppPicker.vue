<script setup lang="ts">
import { computed, onBeforeUnmount, ref, watch } from 'vue'
import { useI18n } from 'vue-i18n'
import type { LightAppSummary } from '../../../shared/lightapps'
import UiButton from '../ui/button/Button.vue'
import UiInput from '../ui/input/Input.vue'
import ApplicationMark from '../ui/icon/ApplicationMark.vue'
import UiIcon from '../ui/icon/UiIcon.vue'
import Popover from '../ui/popover/Popover.vue'
import PopoverContent from '../ui/popover/PopoverContent.vue'
import PopoverTrigger from '../ui/popover/PopoverTrigger.vue'
import Dialog from '../ui/dialog/Dialog.vue'
import DialogContent from '../ui/dialog/DialogContent.vue'
import DialogTitle from '../ui/dialog/DialogTitle.vue'
import DialogDescription from '../ui/dialog/DialogDescription.vue'
import { usePageInteraction } from '../ui/page-interaction'
import LightAppSurface from './LightAppSurface.vue'
import { botApplicationInstruction } from '../../../shared/bot-application-actions'
import { actionTag, catalogActions, presentAction, type AppActionSelection, type PickerAction, type PickerApp } from './action-ref'
import { lightAppIcon as icon } from './links'
import { authorLightApp } from './links'

const props = defineProps<{ surface: 'canvas' | 'bot' | 'bot-settings' | 'automation' | 'chat'; context?: unknown }>()
const emit = defineEmits<{ insert: [text: string, selection?: AppActionSelection]; 'update:open': [value: boolean] }>()
const { locale, t } = useI18n()
const zh = computed(() => locale.value.startsWith('zh'))
const opened = ref(false)
const busy = ref(false)
const failed = ref(false)
const apps = ref<PickerApp[]>([])
const active = ref<PickerApp>()
const canvas = computed(() => props.surface === 'canvas')
const compact = computed(() => props.surface === 'bot' || props.surface === 'chat')
const catalog = computed(() => props.surface === 'bot' || props.surface === 'bot-settings' || props.surface === 'automation')
const appsLabel = computed(() => t(catalog.value ? 'lightAppUi.actionPicker.allApps' : 'lightAppUi.actionPicker.apps'))
const label = computed(() => canvas.value ? t('lightAppUi.title') : t('lightAppUi.actionPicker.pick'))

const query = ref('')
const selectedId = ref('')
const search = ref<HTMLInputElement>()
const panel = ref<HTMLDivElement>()
// Size for the unfiltered catalog so typing won't move the search field.
const listHeight = computed(() => {
  const maxRows = apps.value.reduce((n, app) => Math.max(n, app.actions?.length ?? 0), 0)
  return Math.min(332, Math.max(120, apps.value.length * 40, maxRows * 68) + 48) + 'px'
})
const groups = computed(() => {
  const words = query.value.trim().toLowerCase().split(/\s+/)
  return apps.value.map(app => {
    const rows = (app.actions ?? []).map(action => presentAction(action, t, zh.value)).filter(row => {
      const text = [app.name, app.id, row.title, row.description, row.action.title, row.action.name,
        row.action.toolName, row.action.description].join(' ').toLowerCase()
      return words.every(word => text.includes(word))
    })
    return { app, rows }
  }).filter(group => group.rows.length)
})
const current = computed(() => groups.value.find(group => group.app.id === selectedId.value) ?? groups.value[0])
const hasCreate = computed(() => props.surface === 'chat' || canvas.value)

function showSelection () {
  panel.value?.querySelector('.app-choice[aria-pressed="true"]')?.scrollIntoView({ block: 'nearest', inline: 'nearest' })
}
watch([current, busy], showSelection, { flush: 'post' })
watch(panel, (element, _, cleanup) => {
  if (!element || canvas.value) return
  const observer = new ResizeObserver(showSelection)
  observer.observe(element)
  cleanup(() => observer.disconnect())
})
function focusRow (selector: string) {
  panel.value?.querySelector<HTMLButtonElement>(selector)?.focus()
}
function navigate (event: KeyboardEvent) {
  if (event.isComposing || !current.value || !panel.value) return
  const target = event.target as HTMLElement
  const key = event.key
  if (target === search.value) {
    if (key === 'ArrowDown') focusRow('.app-choice[aria-pressed="true"]')
    else if (key === 'Enter' && query.value.trim()) {
      if (current.value.rows.length === 1 && groups.value.length === 1) insert(current.value.app, current.value.rows[0].action.name)
      else focusRow('.action-choice')
    } else return
  } else if (target.matches('.app-choice, .action-choice')) {
    const left = target.matches('.app-choice')
    if (key === 'ArrowRight' && left) focusRow('.action-choice')
    else if (key === 'ArrowLeft' && !left) focusRow('.app-choice[aria-pressed="true"]')
    else if (key === 'ArrowUp' || key === 'ArrowDown') {
      const entries = Array.from(panel.value.querySelectorAll<HTMLButtonElement>(left ? '.app-choice' : '.action-choice'))
      const i = entries.indexOf(target as HTMLButtonElement) + (key === 'ArrowDown' ? 1 : -1)
      if (i < 0) search.value?.focus()
      else entries[i]?.focus()
    } else return
  } else return
  event.preventDefault()
  event.stopPropagation()
}

function available (app: LightAppSummary) {
  const surface = props.surface === 'bot-settings' ? 'bot' : props.surface
  const headless = surface === 'chat' && app.format === 'headless' && !app.surfaces?.length
  return app.enabled !== false && (headless || app.surfaces?.includes(surface)) &&
    (canvas.value || Boolean(app.actions?.length))
}

function riskLabel (action: PickerAction) {
  if (action.risk === 'external_effect') return t('settings.applications.riskExternalEffect')
  if (action.risk === 'write_destructive') return t('settings.applications.riskWriteDestructive')
  return t(action.mutates ? 'lightAppUi.actionPicker.write' : 'lightAppUi.actionPicker.read')
}

let generation = 0
onBeforeUnmount(() => { opened.value = false })
watch(opened, value => emit('update:open', value), { flush: 'sync' })
watch(opened, async value => {
  const token = ++generation
  if (!value) return
  query.value = ''
  apps.value = []
  busy.value = true
  failed.value = false
  try {
    const api = window.electronAPI!
    // Bot runs use the same catalog as search_tools, including headless actions.
    // Visual surfaces and older hosts still read light-app entry points.
    const entries = catalog.value && api.applications?.list
      ? catalogActions((await api.applications.list({ availableOnly: true })).apps, t)
      : (await api.lightapps.list()).apps.filter(available)
    if (generation !== token) return
    apps.value = entries
  } catch {
    if (generation === token) failed.value = true
  } finally { if (generation === token) busy.value = false }
})
watch(usePageInteraction(), visible => {
  if (!visible) { opened.value = false; active.value = undefined }
})

function insert (app: PickerApp, name: string) {
  const action = app.actions?.find(item => item.name === name)
  if (!action) return
  selectedId.value = app.id
  if (props.surface === 'chat') {
    emit('insert', actionTag(app, name))
  } else {
    const appId = app.sourceId ? app.id : 'worldbase.lightapp.' + app.id
    const label = app.name + ' · ' + presentAction(action, t, zh.value).title
    emit('insert', botApplicationInstruction(appId, name, zh.value), { appId, capabilityId: name, label })
  }
  opened.value = false
}

function create () {
  opened.value = false
  if (!canvas.value) return emit('insert', t('lightAppUi.actionPicker.newPrompt'))
  authorLightApp(zh.value
    ? '请用 create_lightweight_app 为创意画布做一个轻应用，声明 canvas 入口与 context.read 权限，通过 wb.context.read() 读取用户选中的 nodes，每项含 title、kind、text、prompt 和 seconds。我的需求是'
    : 'Use create_lightweight_app with a canvas surface and context.read permission. wb.context.read() returns the selected nodes with title, kind, text, prompt and seconds. Build ')
}
</script>

<template>
  <Popover v-model:open="opened">
    <PopoverTrigger as-child>
      <UiButton class="lightapp-picker-trigger" type="button" :variant="canvas ? 'secondary' : 'ghost'" :size="compact ? 'icon-sm' : 'sm'" :aria-label="label" :title="label">
        <UiIcon name="puzzle" /><span v-if="!compact">{{ label }}</span>
      </UiButton>
    </PopoverTrigger>
    <PopoverContent :align="compact ? 'start' : 'end'" :side="compact ? 'top' : 'bottom'" :side-offset="10"
      class="lightapp-action-list z-[6000] overflow-hidden p-0" :class="canvas ? 'w-72' : 'w-[510px]'"
      :collision-padding="12" :aria-label="label" @close-auto-focus.prevent>
      <div ref="panel" class="action-browser" :style="{ '--list-height': listHeight }" @keydown="navigate">
        <div v-if="!canvas" class="picker-toolbar">
          <UiInput variant="search" as-child class="min-w-0 flex-1">
            <input ref="search" v-model="query" type="text" autocomplete="off" spellcheck="false"
              :placeholder="t('lightAppUi.actionPicker.search')" :aria-label="t('lightAppUi.actionPicker.search')" />
            <template #trailing>
              <UiButton v-if="query" type="button" variant="ghost" size="icon-xs" :aria-label="t('common.clear')" @click="query = ''; search?.focus()">
                <UiIcon name="x" />
              </UiButton>
            </template>
          </UiInput>
          <UiButton v-if="hasCreate" variant="ghost" size="sm" class="create-action" @click="create">
            <UiIcon name="sparkles" />{{ t('lightAppUi.actionPicker.create') }}
          </UiButton>
        </div>
        <div v-if="busy" role="status" class="picker-message">{{ t('common.loading') }}</div>
        <div v-else-if="failed" role="alert" class="picker-message">{{ t(catalog ? 'settings.applications.errorTitle' : 'lightAppUi.loadError') }}</div>
        <div v-else-if="!apps.length" role="status" class="picker-message">{{ t(catalog ? 'lightAppUi.actionPicker.noActions' : 'lightAppUi.actionPicker.noApps') }}</div>
        <div v-else-if="canvas" class="picker-scroll p-1.5">
          <UiButton v-for="item in apps" :key="item.id" variant="ghost" size="row" class="w-full" @click="opened = false; active = item">
            <ApplicationMark :app-id="item.id" :icon="icon(item)" :size="24" /><span class="truncate">{{ item.name }}</span>
          </UiButton>
        </div>
        <div v-else-if="!current" role="status" class="picker-message no-match">{{ t('lightAppUi.actionPicker.noResults') }}</div>
        <div v-else class="action-columns">
          <div class="app-column">
            <div class="column-label">{{ appsLabel }}<span>{{ groups.length }}</span></div>
            <div class="picker-scroll app-choices" role="group" :aria-label="appsLabel">
              <UiButton v-for="group in groups" :key="group.app.id" type="button" variant="ghost" size="row"
                class="app-choice" :title="catalog ? group.app.name + ' · ' + group.app.id : group.app.name" :aria-pressed="current.app.id === group.app.id"
                @focus="selectedId = group.app.id" @click="selectedId = group.app.id">
                <ApplicationMark :app-id="group.app.id" :type="group.app.runtimeKind"
                  :icon="group.app.sourceId && group.app.sourceId !== 'lightapp' ? undefined : icon(group.app)" :size="23" />
                <span class="min-w-0 flex-1 truncate">{{ group.app.name }}</span>
                <UiIcon v-if="current.app.id === group.app.id" name="chevron-right" />
              </UiButton>
            </div>
          </div>
          <div class="operation-column">
            <div class="column-label">{{ t('lightAppUi.actionPicker.actions') }}<span>{{ current.rows.length }}</span></div>
            <div :key="current.app.id + query" class="picker-scroll action-rows" role="group" :aria-label="current.app.name">
              <UiButton v-for="row in current.rows" :key="row.action.name" variant="ghost" size="row" type="button"
                class="action-choice" :data-action="row.action.name" :title="row.action.name + ' · ' + row.action.description"
                @click="insert(current.app, row.action.name)">
                <span class="action-heading">
                  <strong>{{ row.title }}</strong>
                  <span class="access" :class="{ write: row.action.mutates }">
                    <UiIcon v-if="row.action.mutates" name="pencil" />
                    {{ riskLabel(row.action) }}
                  </span>
                </span>
                <span v-if="row.description" class="action-description">{{ row.description }}</span>
              </UiButton>
            </div>
          </div>
        </div>
        <UiButton v-if="canvas" variant="secondary" size="sm" class="m-2" @click="create">
          <UiIcon name="sparkles" />{{ t('lightAppUi.create') }}
        </UiButton>
        <div v-if="compact && apps.length && !busy && !failed" class="picker-hint">
          <UiIcon name="message-plus" />{{ t('lightAppUi.actionPicker.hint') }}
        </div>
      </div>
    </PopoverContent>
  </Popover>
  <Dialog v-if="canvas" :open="!!active" @update:open="v => { if (!v) active = undefined }">
    <DialogContent v-if="active" class="grid h-[min(82vh,780px)] grid-rows-[auto_1fr] gap-2 overflow-hidden p-3 sm:max-w-[min(92vw,880px)]">
      <DialogTitle class="px-2 pt-1">{{ active.name }}</DialogTitle>
      <DialogDescription class="sr-only">{{ active.description || label }}</DialogDescription>
      <LightAppSurface :app-id="active.id" :context="context" />
    </DialogContent>
  </Dialog>
</template>

<style scoped>
@reference '../../../tailwind.css';
.action-browser {
  @apply flex min-h-0 flex-col text-ui-ink;
  max-height: min(440px, var(--reka-popover-content-available-height, 75vh));
  container-type: inline-size;
}
.picker-toolbar { @apply flex shrink-0 items-center gap-2 p-2.5; border-bottom: 1px solid var(--ui-stroke); }
.picker-toolbar :deep(.ui-search-field) { background: color-mix(in srgb, var(--ui-surface) 85%, var(--ui-floating)); }
.picker-toolbar :deep(.ui-search-field:focus-within) { box-shadow: inset 0 0 0 1px color-mix(in srgb, var(--ui-focus) 42%, transparent); }
.create-action { color: var(--ui-accent-ink); }
.picker-message { @apply px-5 py-7 text-center text-ui-body text-ui-muted; }
.action-columns, .no-match { height: var(--list-height); min-height: 0; }
.no-match { display: grid; place-items: center; }
.action-columns { display: grid; grid-template-columns: 42% 1fr; }
.app-column, .operation-column { @apply flex min-h-0 min-w-0 flex-col gap-1 px-2 pt-2 pb-2.5; }
.app-column { background: color-mix(in srgb, var(--ui-surface) 52%, var(--ui-floating)); border-right: 1px solid var(--ui-stroke); }
.column-label { @apply flex shrink-0 items-center gap-1.5 px-2 py-1 text-ui-caption font-medium text-ui-muted; }
.column-label span { @apply tabular-nums; opacity: .8; }
.picker-scroll { @apply min-h-0 overflow-x-hidden overflow-y-auto overscroll-contain; scrollbar-width: thin; }
.app-choice, .action-choice { @apply w-full min-w-0 text-ui-ink; outline-offset: -2px; }
.app-choice { @apply h-10 gap-2 px-2 py-1 text-ui-body; }
.app-choice[aria-pressed=true] { background: color-mix(in srgb, var(--ui-primary) 24%, var(--ui-surface)); font-weight: 600; }
.app-choice > .ui-icon { color: var(--ui-accent-ink); }
.app-choice:hover, .action-choice:hover, .action-choice:focus-visible { background: var(--ui-field-hover); }
.action-choice { @apply flex-col items-stretch gap-1 px-2.5 py-2.5; overflow-wrap: anywhere; }
.action-heading { @apply flex items-center justify-between gap-2; }
.action-heading strong { @apply text-ui-section font-semibold; }
.action-description { @apply line-clamp-2 text-ui-caption text-ui-muted; line-height: 1.55; }
.access { @apply inline-flex shrink-0 items-center gap-1 rounded-md px-1.5 py-0.5 text-ui-caption text-ui-muted; background: color-mix(in srgb, var(--ui-muted) 10%, transparent); }
.access.write { color: var(--app-warning, #b86713); background: color-mix(in srgb, currentColor 11%, transparent); }
.access.write .ui-icon { font-size: 11px; }
.picker-hint { @apply flex shrink-0 items-center gap-2 px-4 py-2.5 text-ui-caption text-ui-muted; border-top: 1px solid var(--ui-stroke); }
.picker-hint .ui-icon { font-size: 14px; }
@container (max-width: 420px) {
  .action-columns, .no-match { height: clamp(190px, var(--list-height), 264px); }
  .action-columns { grid-template-columns: minmax(0, 1fr); grid-template-rows: auto minmax(0, 1fr); }
  .app-column { @apply p-1.5; border-right: 0; }
  .app-column .column-label, .app-choice > .ui-icon { display: none; }
  .app-choices { @apply flex gap-1 overflow-x-auto; }
  .app-choice { @apply h-9 w-auto max-w-44; }
  .picker-hint { display: none; }
}
</style>
