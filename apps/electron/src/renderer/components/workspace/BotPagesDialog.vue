<script setup lang="ts">
import { ref, watch } from 'vue'
import { useI18n } from 'vue-i18n'
import UiButton from '../ui/button/Button.vue'
import UiIcon from '../ui/icon/UiIcon.vue'
import type { BotPage } from './bot-pages'

const props = defineProps<{
  pages: BotPage[]
  activePage?: BotPage
  loading: boolean
  failed: boolean
}>()
const emit = defineEmits<{ close: []; select: [id: string] }>()
const { t } = useI18n()
const dialog = ref<HTMLDialogElement>()

// The host slot stays mounted even when closed. Moving an Electron webview
// between DOM parents disconnects its guest, losing in-page forms and state.
watch(() => props.activePage?.id, id => {
  if (!dialog.value) return
  if (!id) dialog.value.close()
  else {
    if (!dialog.value.open) dialog.value.showModal()
    dialog.value.querySelector('[aria-pressed=true]')?.scrollIntoView({ block: 'nearest', inline: 'nearest' })
  }
}, { flush: 'post' })
</script>

<template>
  <dialog ref="dialog" class="background-page-hosts" data-slot="native-dialog"
    :aria-label="t('chatUi.botPages.title')" :inert="!activePage" :aria-hidden="!activePage"
    @cancel.prevent="emit('close')" @click.self="emit('close')">
    <header v-if="activePage" class="bot-page-heading">
      <strong>{{ t('chatUi.botPages.title') }}</strong>
      <div class="bot-page-tabs" role="group" :aria-label="t('chatUi.botPages.tabs')">
        <UiButton v-for="page in pages" :key="page.id" type="button" variant="ghost" size="sm"
          :title="page.url || page.title" :aria-pressed="page.id === activePage.id"
          @click="emit('select', page.id)">
          <UiIcon :name="page.kind === 'project' ? 'folder' : 'globe'" />
          <span>{{ page.title || t('chatUi.botPages.untitled') }}</span>
        </UiButton>
      </div>
      <UiButton type="button" variant="ghost" size="icon-sm" :aria-label="t('chatUi.botPages.close')" @click="emit('close')">
        <UiIcon name="x" />
      </UiButton>
    </header>
    <div class="bot-page-content">
      <div v-if="activePage" class="bot-page-placeholder" role="status">
        <span v-if="failed">{{ t('chatUi.botPages.failed') }}</span>
        <span v-else-if="loading">{{ t('chatUi.botPages.loading') }}</span>
      </div>
      <slot />
    </div>
  </dialog>
</template>

<style scoped>
@reference '../../../tailwind.css';

.background-page-hosts {
  position: fixed;
  display: flex;
  flex-direction: column;
  inset: 0;
  margin: 0;
  max-width: none;
  max-height: none;
  padding: 0;
  border: 0;
  overflow: hidden;
  color: var(--ui-ink);
  background: var(--ui-floating);
}

.background-page-hosts:not([open]) {
  /* Keep Chromium compositing every live guest behind the opaque app.
     Offscreen guests cannot reliably capture screenshots. */
  z-index: -1;
  clip-path: inset(0 0 0 calc(var(--dock-width) + var(--app-frame-corner-radius)));
  width: 100%;
  height: 100%;
  pointer-events: none;
}

.background-page-hosts[open] {
  width: min(1360px, 94vw);
  height: min(940px, 90vh);
  margin: auto;
  border-radius: var(--ui-radius-dialog);
  box-shadow: var(--ui-shadow-floating);
  -webkit-app-region: no-drag;
}

.background-page-hosts::backdrop { background: rgb(0 0 0 / 32%); }
.bot-page-heading, .bot-page-tabs, .bot-page-tabs button {
  display: flex;
  align-items: center;
  gap: 8px;
}
.bot-page-heading {
  padding: 8px 12px 8px 16px;
  border-bottom: 1px solid var(--app-border);
}
.bot-page-heading strong { @apply shrink-0 text-ui-body font-medium; }
.bot-page-tabs {
  flex: 1;
  min-width: 0;
  overflow-x: auto;
  scrollbar-width: thin;
}
.bot-page-tabs button {
  @apply text-ui-caption text-muted-foreground;
  max-width: 240px;
  min-width: min(100%, 104px);
  flex: none;
  height: 30px;
  border-radius: 8px;
  padding: 0 10px;
}
.bot-page-tabs button:hover { background: var(--ui-hover); }
.bot-page-tabs button[aria-pressed=true] { color: var(--app-accent-strong); background: var(--app-accent-soft); }
.bot-page-tabs button span { @apply truncate; }
.bot-page-content {
  position: relative;
  min-height: 0;
  flex: 1;
}
.bot-page-placeholder {
  @apply absolute inset-0 flex items-center justify-center text-ui-body text-muted-foreground;
  z-index: 1;
  background: var(--app-main-surface);
}
</style>
