<script setup lang="ts">
import { computed } from 'vue'
import { useI18n } from 'vue-i18n'
import UiButton from '../ui/button/Button.vue'
import UiIcon from '../ui/icon/UiIcon.vue'
import UiSwitch from '../ui/switch/Switch.vue'
import type { MemoryPreferences, MemoryPreferencesUpdate, MemorySearchMode } from '../../../shared/agent-workspace-types.js'

const props = defineProps<{ settings?: MemoryPreferences; error: string; busy: boolean }>()
const emit = defineEmits<{ change: [patch: MemoryPreferencesUpdate]; reload: [] }>()
const { t } = useI18n()
const flags = ['useMemory', 'cliHistory', 'updateMemory', 'learnWorkflows', 'portableStyle'] as const
const modes: MemorySearchMode[] = ['lexical', 'device', 'configured']
const model = computed(() => props.settings?.device)
const downloading = computed(() => model.value?.phase === 'downloading')
const installed = computed(() => ['ready', 'installed'].includes(model.value?.phase || ''))
const size = computed(() => Math.ceil((model.value?.totalBytes || 0) / 1000000))
const percent = computed(() => Math.floor((model.value?.downloadedBytes || 0) * 100 / Math.max(1, model.value?.totalBytes || 1)))

function choose (mode: MemorySearchMode) {
  if (!props.settings || props.busy || downloading.value || model.value?.phase === 'verifying') return
  if (mode === 'device' && !installed.value) {
    if (window.confirm(t('settings.memory.control.confirmInstall', { size: size.value }))) {
      emit('change', { deviceAction: 'install' })
    }
    return
  }
  if (props.settings.searchMode === mode) return
  if (mode === 'configured' && !window.confirm(t('settings.memory.control.resumeProvider'))) return
  emit('change', { searchMode: mode })
}
function remove () {
  if (window.confirm(t('settings.memory.control.confirmRemove'))) emit('change', { deviceAction: 'remove' })
}
</script>

<template>
  <div class="memory-preferences">
    <div v-if="error" class="setting-line error" role="alert">
      <span>{{ error }}</span>
      <UiButton type="button" variant="outline" size="xs" :disabled="busy" @click="emit('reload')">{{ t('common.retry') }}</UiButton>
    </div>
    <p v-else-if="!settings" role="status">{{ t('common.loading') }}</p>
    <template v-if="settings && model">
      <section>
        <h3><UiIcon name="brain" />{{ t('settings.memory.control.title') }}</h3>
        <div v-for="flag in flags" :key="flag" class="setting-line" :class="{ subordinate: flag === 'learnWorkflows' || flag === 'cliHistory' || flag === 'portableStyle' }">
          <div>
            <strong :id="'memory-' + flag">{{ t('settings.memory.control.' + flag) }}</strong>
            <p :id="'hint-' + flag">{{ t('settings.memory.control.' + flag + 'Hint') }}</p>
          </div>
          <UiSwitch :model-value="!!settings[flag]" :disabled="busy || (flag === 'learnWorkflows' && !settings.updateMemory) || (flag === 'cliHistory' && !settings.cliHistory && !settings.useMemory) || (flag === 'portableStyle' && !settings.portableStyle && (!settings.learnWorkflows || !settings.useMemory || !settings.updateMemory))"
            :aria-labelledby="'memory-' + flag" :aria-describedby="'hint-' + flag"
            @update:model-value="emit('change', { [flag]: !!$event })" />
        </div>
        <p v-if="!settings.useMemory && settings.updateMemory" class="subtle" role="status">{{ t('settings.memory.control.learnOnly') }}</p>
      </section>
      <section>
        <h3><UiIcon name="search" />{{ t('settings.memory.control.search') }}</h3>
        <div class="search-methods" role="group" :aria-label="t('settings.memory.control.search')">
          <button v-for="mode in modes" :key="mode" type="button" :aria-pressed="settings.searchMode === mode"
            :disabled="busy || downloading || model.phase === 'verifying'"
            @click="choose(mode)">
            <strong>{{ t('settings.memory.control.mode.' + mode) }}</strong>
            <span v-if="mode === 'device' && !installed && !downloading && model.phase !== 'verifying'">{{ t('settings.memory.control.requiresDownload', { size }) }}</span>
            <span v-else>{{ t('settings.memory.control.mode.' + mode + 'Hint') }}</span>
          </button>
        </div>
        <div v-if="model.phase !== 'missing' || settings.searchMode === 'device'" class="device-info">
          <div class="setting-line">
            <div>
              <strong>{{ t('settings.memory.control.encoder') }}</strong>
              <p>{{ (model.repository || '').split('/').at(-1) }}<template v-if="model.rerankerRepository"> + {{ model.rerankerRepository.split('/').at(-1) }}</template> · {{ size }} MB</p>
            </div>
            <span class="phase" role="status" :class="{ error: model.phase === 'failed' }">{{ t('settings.memory.control.status.' + model.phase) }}</span>
          </div>
          <p>{{ t('settings.memory.control.deviceHint') }}</p>
          <div v-if="downloading" class="setting-line">
            <progress :value="model.downloadedBytes" :max="model.totalBytes" :aria-label="t('settings.memory.control.encoder')" />
            <span>{{ percent }}%</span>
            <UiButton type="button" size="xs" variant="ghost" :disabled="busy" @click="emit('change', { deviceAction: 'cancel' })">{{ t('common.cancel') }}</UiButton>
          </div>
          <div v-else-if="model.phase !== 'verifying'" class="button-row">
            <UiButton v-if="!installed" type="button" size="sm" variant="outline" :disabled="busy" @click="choose('device')">
              {{ t('settings.memory.control.install', { size }) }}
            </UiButton>
            <UiButton v-if="installed && settings.searchMode !== 'device'" type="button" size="sm" variant="outline"
              :disabled="busy" @click="choose('device')">{{ t('settings.memory.control.enable') }}</UiButton>
            <UiButton v-if="installed || model.phase === 'failed'" type="button" size="sm" variant="ghost" :disabled="busy" @click="remove">
              {{ t('settings.memory.control.remove') }}
            </UiButton>
          </div>
        </div>
        <p>{{ t('settings.memory.control.boundary') }}</p>
      </section>
    </template>
  </div>
</template>

<style scoped>
@reference '../../../tailwind.css';
.memory-preferences { display: grid; gap: 12px; min-width: 0; overflow-wrap: anywhere; }
section { display: grid; gap: 12px; min-width: 0; background: var(--ui-surface); padding: 16px 18px; border-radius: var(--ui-radius-panel); }
h3, strong, p { margin: 0; }
h3 { @apply text-ui-section font-semibold; display: flex; gap: 7px; align-items: center; }
strong { font-weight: 550; }
p, button > span, .phase { @apply text-ui-caption text-ui-muted; line-height: 1.6; }
p { margin-top: 3px; }
.setting-line, .button-row { display: flex; align-items: center; gap: 12px; min-width: 0; }
.setting-line > :first-child { min-width: 0; flex: 1; }
.subordinate { padding-inline-start: 14px; border-left: 2px solid var(--ui-stroke); }
.button-row { flex-wrap: wrap; gap: 6px; }
.search-methods { display: grid; gap: 7px; grid-template-columns: repeat(3, minmax(0, 1fr)); }
.search-methods button { display: grid; align-content: start; text-align: left; gap: 3px; border-radius: var(--ui-radius-control); padding: 11px; border: 1px solid var(--ui-stroke); min-width: 0; }
.search-methods button:disabled { opacity: .58; }
.search-methods button:enabled:hover { background: var(--ui-field); }
.search-methods button[aria-pressed=true] { color: var(--ui-accent-ink); border-color: currentColor; background: color-mix(in srgb, var(--ui-accent-ink) 6%, transparent); }
.search-methods button:focus-visible { outline: 2px solid var(--ui-accent-ink); outline-offset: 2px; }
.device-info { display: grid; gap: 8px; min-width: 0; padding-top: 10px; border-top: 1px solid var(--ui-stroke); }
.phase { max-width: 45%; text-align: right; }
.error { color: var(--app-danger-strong); }
progress { height: 6px; accent-color: var(--ui-accent-ink); }
@container memories (max-width: 520px) {
  section { padding: 12px; }
  .search-methods { grid-template-columns: minmax(0,1fr); }
  .search-methods button { gap: 1px; padding: 8px 11px; }
}
</style>
