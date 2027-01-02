<script setup lang="ts">
import UiPageTeleport from './ui/PageTeleport.vue'
import { computed, onMounted, onUnmounted, ref } from 'vue'
import { useI18n } from 'vue-i18n'
import { ArrowUpRight, Check, ChevronRight, FolderOpen, GripVertical, Monitor, MousePointer2, RefreshCw, X } from '@lucide/vue'
import { computerUsePermissions } from '../utils/computer-use-permissions'
import type { ComputerUsePermissionTarget } from '../../shared/computer-use-permissions'
import UiButton from './ui/button/Button.vue'
import UiDialogFrame from './ui/dialog/DialogFrame.vue'
import UiDialogSurface from './ui/dialog/DialogSurface.vue'

const props = defineProps<{ allowEnable?: boolean }>()
const emit = defineEmits<{ close: [], enable: [] }>()
const { t } = useI18n()
const { status, granted, grantedCount, checking, requesting, refresh, request } = computerUsePermissions
const error = ref('')
const checkedManually = ref(false)
const appFile = computed(() => status.value?.appPath.split('/').pop() ?? '')
const hasBundle = computed(() => status.value?.platform === 'darwin' && appFile.value.endsWith('.app'))
const appName = computed(() => appFile.value.replace(/\.app$/, '') || 'WorldBase')
const permissions = computed(() => [
  { key: 'accessibility', title: t('settings.general.execution.computerUseAccessibility'), icon: MousePointer2,
    hint: t('computerPermissions.control'), allowed: status.value?.accessibility },
  { key: 'screen', title: t('settings.general.execution.computerUseScreen'), icon: Monitor,
    hint: t('computerPermissions.see'), allowed: status.value?.screen === 'granted' }
] as const)
const instructions = computed(() => {
  if (granted.value) return t(props.allowEnable ? 'computerPermissions.readyForDefault' : 'computerPermissions.ready')
  if (status.value?.inactive?.length) return t('computerPermissions.restartRequired')
  if (grantedCount.value === 1) {
    const remaining = permissions.value.find(item => !item.allowed)
    return t('computerPermissions.remaining', { app: appName.value, name: remaining?.title })
  }
  return t('computerPermissions.instructions', { app: appName.value })
})
const busy = computed(() => requesting.value || checking.value)

function actionLabel (item: typeof permissions.value[number]) {
  if (status.value?.inactive?.includes(item.key)) return t('computerPermissions.inactive')
  return t(item.allowed ? 'settings.general.execution.computerUseGranted' : 'settings.general.execution.computerUseGrant')
}

async function openSettings (target: ComputerUsePermissionTarget) {
  error.value = ''
  checkedManually.value = false
  if (!await request(target)) error.value = 'computerPermissions.openFailed'
}

function startDrag () {
  try {
    const api = window.electronAPI
    if (!api) return
    api.startComputerUseAppDrag()
  } catch {
    error.value = 'computerPermissions.dragFailed'
  }
}

async function revealApp () {
  error.value = ''
  try {
    if (await window.electronAPI?.revealComputerUseApp()) return
  } catch { /* Show the same fallback for unavailable Finder and IPC errors. */ }
  error.value = 'computerPermissions.revealFailed'
}

async function recheck () {
  error.value = ''
  checkedManually.value = false
  await refresh()
  checkedManually.value = true
}

function enable () {
  if (!props.allowEnable || !granted.value || busy.value) return
  emit('enable')
  emit('close')
}

// Only listen while this dialog is mounted. Never probe on ordinary app focus.
onMounted(() => {
  void refresh()
  window.addEventListener('focus', refresh)
})
onUnmounted(() => window.removeEventListener('focus', refresh))
</script>

<template>
  <UiPageTeleport>
    <UiDialogFrame open @close="emit('close')">
      <template #title>{{ t('settings.general.execution.computerUseTitle') }}</template>
      <div class="permissions-scrim" @click.self="emit('close')">
        <UiDialogSurface>
          <section class="computer-permissions-dialog">
            <header>
              <h2>{{ t('settings.general.execution.computerUseTitle') }}</h2>
              <span v-if="status" class="progress" :class="{ complete: granted }" role="status">
                {{ t('computerPermissions.progress', { count: grantedCount }) }}
              </span>
              <UiButton type="button" variant="ghost" size="icon-sm" :aria-label="t('common.close')" @click="emit('close')">
                <X aria-hidden="true" />
              </UiButton>
            </header>
            <template v-if="status">
              <p class="intro" aria-live="polite">{{ instructions }}</p>
              <div class="permission-list">
                <div v-for="item in permissions" :key="item.key" class="permission-row">
                  <div class="permission-icon"><component :is="item.icon" aria-hidden="true" /></div>
                  <div class="copy">
                    <strong>{{ item.title }}</strong>
                    <p>{{ item.hint }}</p>
                  </div>
                  <UiButton
                    type="button" size="sm" :variant="item.allowed ? 'ghost' : 'default'"
                    :data-permission="item.key" :data-granted="!!item.allowed" :class="{ inactive: status.inactive?.includes(item.key) }" :disabled="busy"
                    :aria-label="item.title + ' · ' + actionLabel(item)"
                    :title="t('computerPermissions.manageItem', { name: item.title })"
                    @click="openSettings(item.key)"
                  >
                    <Check v-if="item.allowed && !status.inactive?.includes(item.key)" aria-hidden="true" />
                    {{ actionLabel(item) }}
                    <ArrowUpRight v-if="!item.allowed" aria-hidden="true" />
                  </UiButton>
                </div>
              </div>
              <template v-if="!granted">
                <div v-if="hasBundle && grantedCount < 2" class="app-tile">
                  <div class="computer-app-drag" draggable="true" :title="status.appPath" @dragstart.prevent="startDrag">
                    <GripVertical aria-hidden="true" />
                    <img v-if="status.isPackaged" src="/icon-mac.png" alt="" draggable="false" />
                    <Monitor v-else class="dev-icon" aria-hidden="true" />
                    <div class="copy">
                      <strong>{{ appFile }}</strong>
                      <p>{{ t('computerPermissions.drag') }}</p>
                    </div>
                  </div>
                  <UiButton type="button" size="xs" variant="ghost" class="computer-app-reveal" @click="revealApp">
                    <FolderOpen aria-hidden="true" />{{ t('computerPermissions.finder') }}
                  </UiButton>
                </div>
                <p v-if="status.screen === 'restricted'" class="notice">{{ t('computerPermissions.restricted') }}</p>
                <p v-else-if="status.screen === 'unknown'" class="notice">{{ t('computerPermissions.unknownScreen') }}</p>
                <details :open="checkedManually">
                  <summary><ChevronRight aria-hidden="true" />{{ t('computerPermissions.help') }}</summary>
                  <p>{{ t('computerPermissions.restart') }}</p>
                  <p>{{ t(status.isPackaged ? 'settings.general.execution.computerUsePackagedHint' : 'computerPermissions.devHint') }}</p>
                  <code>{{ status.appPath }}</code>
                </details>
              </template>
            </template>
            <p v-else role="status" class="intro">{{ t(checking ? 'computerPermissions.checking' : 'computerPermissions.checkFailed') }}</p>
            <p v-if="error" role="alert" class="error">{{ t(error) }}</p>
            <footer>
              <UiButton type="button" variant="ghost" size="sm" class="computer-permissions-refresh" :disabled="busy" @click="recheck">
                <RefreshCw aria-hidden="true" :class="{ 'motion-safe:animate-spin': checking }" />
                {{ t(checking ? 'computerPermissions.checking' : 'computerPermissions.refresh') }}
              </UiButton>
              <UiButton v-if="allowEnable && granted" type="button" size="sm" class="computer-permissions-enable" :disabled="busy" @click="enable">
                {{ t('computerPermissions.enable') }}
              </UiButton>
              <UiButton v-else type="button" :variant="granted ? 'default' : 'secondary'" size="sm" @click="emit('close')">
                {{ t(granted ? 'computerPermissions.done' : 'computerPermissions.later') }}
              </UiButton>
            </footer>
          </section>
        </UiDialogSurface>
      </div>
    </UiDialogFrame>
  </UiPageTeleport>
</template>

<style scoped>
@reference '../../tailwind.css';

.permissions-scrim {
  @apply fixed inset-0 grid place-items-center;
  z-index: 6500;
  background: rgb(0 0 0 / 32%);
}
.computer-permissions-dialog {
  width: min(484px, calc(100vw - 32px));
  max-height: calc(100dvh - 32px);
  padding: 20px 24px;
  overflow-y: auto;
  overscroll-behavior: contain;
}
header, footer, .permission-row, .app-tile, .computer-app-drag, summary {
  @apply flex items-center;
  gap: 10px;
}
h2 { @apply text-ui-dialog font-semibold; }
header button { margin: 0 -6px 0 auto; }
.progress {
  @apply text-ui-caption text-ui-muted;
  font-variant-numeric: tabular-nums;
}
p, code, summary { @apply text-ui-caption text-ui-muted; }
.intro { margin: 4px 0 8px; font-size: 13px; }
.permission-row { gap: 12px; padding: 15px 0; }
.permission-row + .permission-row { border-top: 1px solid var(--ui-stroke); }
.permission-icon {
  @apply grid size-9 shrink-0 place-items-center;
  border-radius: var(--ui-radius-sm);
  color: var(--ui-accent-ink);
  background: var(--app-accent-soft);
}
.permission-icon svg { width: 19px; height: 19px; }
.copy { flex: 1; min-width: 0; }
.copy strong { display: block; font-weight: 600; overflow-wrap: anywhere; }
.copy p { margin-top: 2px; }
[data-granted=true], .progress.complete { color: var(--ui-online-badge-text); }
.app-tile {
  margin-top: 4px;
  padding-right: 6px;
  background: color-mix(in srgb, var(--ui-muted) 5%, transparent);
  border: 1px dashed color-mix(in srgb, var(--ui-muted) 40%, transparent);
  border-radius: var(--ui-radius-control);
}
.app-tile:has(.computer-app-drag:hover) { border-color: var(--ui-accent-ink); background: var(--app-accent-soft); }
.computer-app-drag { flex: 1; gap: 7px; padding: 12px 0 12px 8px; cursor: grab; user-select: none; }
.computer-app-drag:active { cursor: grabbing; }
.computer-app-drag > svg { color: var(--ui-muted); width: 15px; flex: none; }
.computer-app-drag img, .computer-app-drag .dev-icon { width: 36px; height: 36px; pointer-events: none; }
.computer-app-reveal { color: var(--ui-accent-ink); }
details, .error, .notice { margin-top: 12px; }
.error { color: var(--app-danger); }
.notice, [data-granted].inactive { color: var(--app-warning); }
summary { gap: 4px; width: fit-content; cursor: pointer; list-style: none; }
summary:hover { color: var(--ui-ink); }
summary svg { width: 14px; height: 14px; }
details[open] summary svg { transform: rotate(90deg); }
details p, code { display: block; margin-top: 6px; user-select: text; overflow-wrap: anywhere; }
footer { margin-top: 18px; justify-content: space-between; }
.computer-permissions-refresh { margin-left: -10px; }
@media (max-width: 470px) {
  .computer-permissions-dialog { padding: 16px; }
  .permission-row, .app-tile, header { gap: 6px; }
  .permission-icon { display: none; }
  .app-tile, footer { flex-wrap: wrap; }
  .computer-app-drag { flex-basis: 240px; }
  .computer-app-reveal { margin: -6px 0 6px auto; }
}
</style>
