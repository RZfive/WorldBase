<script setup lang="ts">
import { onBeforeUnmount, ref } from 'vue'
import { useI18n } from 'vue-i18n'
import type { CommandSnapshot } from '../../../../shared/tool-run-details.js'
import UiButton from '../../ui/button/Button.vue'
import UiIcon from '../../ui/icon/UiIcon.vue'
import { copyTextToClipboard } from '../export-utils'

const props = defineProps<{ command: CommandSnapshot }>()
const { t } = useI18n()
const fields = ['cwd', 'id', 'stdoutFile', 'stderrFile', 'resultFile'] as const
const streams = ['stderr', 'stdout'] as const
const copyStatus = ref<'copied' | 'failed'>()
let timer: ReturnType<typeof setTimeout> | undefined
onBeforeUnmount(() => clearTimeout(timer))

async function copyCommand () {
  if (!props.command.text) return
  try {
    await copyTextToClipboard(props.command.text)
    copyStatus.value = 'copied'
  } catch {
    copyStatus.value = 'failed'
  }
  clearTimeout(timer)
  timer = setTimeout(() => { copyStatus.value = undefined }, 2000)
}
</script>

<template>
  <div class="command-details">
    <div v-if="command.text" class="command-input">
      <div class="command-caption">
        <span>{{ t('chatUi.commandDetails.command') }}</span>
        <span v-if="command.textTruncated">{{ t('chatUi.commandDetails.partialCommand') }}</span>
        <UiButton v-else type="button" variant="ghost" size="xs" class="command-copy" @click="copyCommand">
          <UiIcon :name="copyStatus === 'copied' ? 'check' : 'copy'" />
          <span aria-live="polite">{{ t(copyStatus === 'copied' ? 'chatUi.copied' : 'chatUi.commandDetails.copy') }}</span>
        </UiButton>
      </div>
      <pre dir="ltr">{{ command.text }}</pre>
      <span v-if="copyStatus === 'failed'" role="status">{{ t('chatUi.commandDetails.copyFailed') }}</span>
    </div>
    <dl class="command-meta">
      <template v-for="key in fields" :key="key">
        <template v-if="command[key]">
          <dt>{{ t('chatUi.commandDetails.' + key) }}</dt>
          <dd dir="ltr">{{ command[key] }}</dd>
        </template>
      </template>
      <template v-if="command.exitCode != null">
        <dt class="command-exit">{{ t('chatUi.progressDetailExitCode', { code: command.exitCode }) }}</dt>
      </template>
    </dl>
    <div v-if="command.outputTruncated">{{ t('chatUi.commandDetails.partial') }}</div>
    <div v-else-if="command.exitCodeOnly">{{ t('chatUi.commandDetails.exitCodeOnly') }}</div>
    <div v-else-if="!command.stdout && !command.stderr && command.state === 'completed'">{{ t('chatUi.commandDetails.noOutput') }}</div>
    <template v-for="stream in streams" :key="stream">
      <div v-if="command[stream]" :class="'command-' + stream">
        <div class="command-caption">{{ t('chatUi.commandDetails.' + stream) }}</div>
        <pre dir="ltr">{{ command[stream] }}</pre>
      </div>
    </template>
  </div>
</template>

<style scoped>
.command-details {
  display: grid;
  grid-template-columns: minmax(0, 1fr);
  gap: 9px;
  color: var(--app-text-muted);
}
.command-caption {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  font-weight: 500;
  color: var(--app-text-soft);
}
.command-input {
  padding: 4px 10px 9px;
  background: var(--app-panel-muted);
  border-radius: var(--ui-radius-control);
}
.command-copy { margin-right: -6px; }
.command-details pre, .command-meta dd {
  margin: 0;
  font: inherit;
  font-family: var(--font-mono, monospace);
  color: var(--app-text-strong);
  white-space: pre-wrap;
  overflow-wrap: anywhere;
  tab-size: 2;
}
.command-details pre { margin-top: 3px; }
.command-meta {
  display: grid;
  margin: 0;
  gap: 4px 12px;
  grid-template-columns: fit-content(35%) minmax(0, 1fr);
}
.command-meta:empty { display: none; }
.command-exit { grid-column: 1 / -1; }
</style>
