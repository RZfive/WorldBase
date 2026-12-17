<script setup lang="ts">
import UiPageTeleport from '../../ui/PageTeleport.vue'
import UiDialogFrame from '../../ui/dialog/DialogFrame.vue'
import UiDialogSurface from '../../ui/dialog/DialogSurface.vue'
import UiButton from '../../ui/button/Button.vue'

const props = defineProps<{
  open: boolean
  title: string
  subtitle?: string
  busy?: boolean
}>()

const emit = defineEmits<{ close: []; submit: [] }>()

function close (): void {
  if (!props.busy) emit('close')
}
</script>

<template>
  <UiPageTeleport>
    <UiDialogFrame :open="open" @close="close">
      <template #title>{{ title }}</template>
      <div v-if="open" class="cli-invite-backdrop" @click.self="close">
        <UiDialogSurface>
          <form class="cli-invite-dialog" @keydown.esc="($event.isComposing || busy) && $event.stopPropagation()" @submit.prevent="emit('submit')">
            <header class="cli-invite-header">
              <div>
                <h2>{{ title }}</h2>
                <p v-if="subtitle">{{ subtitle }}</p>
              </div>
              <UiButton variant="ghost" size="icon-xs" type="button" :disabled="busy" :aria-label="$t('common.close')" @click="close">×</UiButton>
            </header>
            <div class="cli-invite-body"><slot /></div>
            <footer class="cli-invite-actions"><slot name="actions" /></footer>
          </form>
        </UiDialogSurface>
      </div>
    </UiDialogFrame>
  </UiPageTeleport>
</template>

<style scoped>
@reference '../../../../tailwind.css';

.cli-invite-backdrop {
  position: fixed;
  inset: 0;
  z-index: 12000;
  display: grid;
  place-items: center;
  padding: 16px;
  background: rgb(11 18 28 / 46%);
}
.cli-invite-dialog {
  display: flex;
  flex-direction: column;
  width: min(100%, 480px);
  max-height: min(680px, calc(100dvh - 32px));
  overflow: hidden;
}
.cli-invite-header {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: 12px;
  padding: 15px 18px;
  border-bottom: 1px solid var(--app-border);
}
.cli-invite-header h2 {
  @apply text-ui-section font-semibold;
}
.cli-invite-header p {
  margin-top: 3px;
  @apply text-ui-caption text-muted-foreground;
}
.cli-invite-body {
  display: flex;
  flex-direction: column;
  gap: 14px;
  min-height: 0;
  overflow-y: auto;
  padding: 16px 18px;
}
.cli-invite-actions {
  display: flex;
  flex: 0 0 auto;
  align-items: center;
  justify-content: flex-end;
  gap: 8px;
  padding: 12px 18px 16px;
  border-top: 1px solid var(--app-border);
}
</style>
