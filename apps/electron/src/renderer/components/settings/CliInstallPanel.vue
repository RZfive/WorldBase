<script setup lang="ts">
import { useId } from 'vue'
import { useI18n } from 'vue-i18n'
import type { useCliInstall } from './use-cli-install'
import UiBadge from '../ui/badge/Badge.vue'
import UiButton from '../ui/button/Button.vue'
import UiCheckbox from '../ui/checkbox/Checkbox.vue'
import UiIcon from '../ui/icon/UiIcon.vue'
import CopyButton from './DatabaseCopy.vue'

const { t } = useI18n()
const id = useId()
const props = defineProps<{ installer: ReturnType<typeof useCliInstall> }>()
const { status, progress, failure, external, canToggle, state, directory, update, refresh } = props.installer
const commands = [
  { command: 'worldbase', label: 'start' },
  { command: 'worldbase status', label: 'status' }
]
</script>

<template>
  <section class="cli-panel" :aria-busy="!!progress">
    <p>{{ t('settings.general.cli.description') }}</p>
    <div class="cli-card">
      <div class="cli-row">
        <div class="cli-heading">
          <UiCheckbox :id="id" :model-value="status?.managed ?? false" :disabled="!canToggle"
            :aria-describedby="id + '-hint'" @update:model-value="typeof $event === 'boolean' && update($event)" />
          <label :for="id">{{ t('settings.general.cli.title') }}</label>
          <UiBadge variant="secondary" role="status" :data-cli-status="state">
            <UiIcon v-if="state === 'installed'" name="success" />
            {{ t('settings.general.cli.' + state) }}
          </UiBadge>
        </div>
        <UiButton variant="ghost" size="icon-sm" class="cli-refresh" :disabled="!!progress"
          :aria-label="t('settings.general.cli.refresh')" :title="t('settings.general.cli.refresh')" @click="refresh">
          <UiIcon name="refresh" />
        </UiButton>
      </div>
      <div :id="id + '-hint'" class="cli-hint">
        <p v-if="failure || status?.error" role="alert">{{ failure ? t('settings.general.cli.' + failure) : status?.error }}</p>
        <template v-if="status">
          <p v-if="external">{{ t('settings.general.cli.protected') }}</p>
          <template v-else-if="status.managed">
            <p v-if="status.conflict">{{ t('settings.general.cli.shadowed') }}</p>
            <p v-else-if="!status.pathReady">{{ t('settings.general.cli.pathHint', { directory }) }}</p>
            <p v-else>{{ t('settings.general.cli.ready') }}</p>
            <p>{{ t('settings.general.cli.removeHint') }}</p>
          </template>
          <p v-else>{{ t(status.available ? 'settings.general.cli.installHint' : 'settings.general.cli.missing') }}</p>
        </template>
      </div>
      <div v-if="status?.path && !external" class="cli-row cli-path">
        <span>{{ t('settings.general.cli.location') }}</span>
        <code>{{ status.path }}</code>
      </div>
      <div v-if="status && (external || status.conflict)" class="cli-row cli-path">
        <span>{{ t('settings.general.cli.found') }}</span>
        <code>{{ status.conflict || status.path }}</code>
      </div>
    </div>
    <p>{{ t('settings.general.cli.shared') }}</p>
    <div v-if="status?.managed && status.pathReady && !status.conflict" class="cli-commands">
      <div v-for="item in commands" :key="item.command" class="cli-row">
        <code>{{ item.command }}</code>
        <span>{{ t('settings.general.cli.' + item.label) }}</span>
        <CopyButton :text="item.command" />
      </div>
    </div>
  </section>
</template>

<style scoped>
@reference '../../../tailwind.css';

.cli-panel {
  @apply grid max-w-[980px] grid-cols-1 gap-3.5 text-ui-body text-ui-muted;
  overflow-wrap: anywhere;
}
.cli-panel p { margin: 0; }
.cli-card {
  @apply rounded-[var(--ui-radius-panel)] border border-ui-stroke bg-ui-surface px-4 py-3;
}
.cli-row, .cli-heading { @apply flex items-center gap-2.5; }
.cli-heading { @apply flex-wrap text-ui-ink font-medium; }
.cli-heading label { cursor: pointer; }
.cli-refresh { margin-left: auto; }
.cli-hint { @apply grid gap-1 pb-1 pt-1 text-ui-caption; }
.cli-hint [role="alert"] { color: var(--app-danger); }
.cli-path { @apply mt-2 flex-wrap gap-y-1 border-t border-ui-stroke pt-3 text-ui-caption; }
.cli-row code { @apply min-w-0 select-text font-mono text-ui-ink; }
.cli-commands { @apply grid grid-cols-1 rounded-[var(--ui-radius-panel)] bg-ui-field px-4 py-1 text-ui-caption; }
.cli-commands .cli-row { @apply flex-wrap gap-y-1 py-1.5; }
.cli-commands .cli-row + .cli-row { @apply border-t border-ui-stroke; }
.cli-commands code { min-width: 17ch; }
.cli-commands span { flex: 1 1 10rem; }
</style>
