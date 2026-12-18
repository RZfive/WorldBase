<script setup lang="ts">
import UiPageTeleport from '../../ui/PageTeleport.vue'
import { X } from '@lucide/vue'
import UiButton from '../../ui/button/Button.vue'
import UiDialogFrame from '../../ui/dialog/DialogFrame.vue'
import UiDialogSurface from '../../ui/dialog/DialogSurface.vue'
import HtmlPreviewCard from './HtmlPreviewCard.vue'

const props = defineProps<{ code: string | null }>()
const emit = defineEmits<{ (e: 'close'): void }>()
</script>

<template>
  <UiDialogFrame :open="Boolean(props.code)" @close="emit('close')">
    <template #title>{{ $t('chatUi.htmlPreview') }}</template>
    <UiPageTeleport>
      <div v-if="props.code" class="html-preview-overlay" @click.self="emit('close')">
        <UiDialogSurface>
          <div class="html-preview-dialog">
            <div class="html-preview-dialog-bar">
              <span class="html-preview-dialog-title">{{ $t('chatUi.htmlPreview') }}</span>
              <UiButton variant="ghost" size="icon-sm" class="html-preview-dialog-close" type="button"
                :aria-label="$t('common.close')" :title="$t('common.close')" @click="emit('close')">
                <X :size="17" />
              </UiButton>
            </div>
            <div class="html-preview-dialog-body">
              <HtmlPreviewCard :code="props.code" mode="preview" />
            </div>
          </div>
        </UiDialogSurface>
      </div>
    </UiPageTeleport>
  </UiDialogFrame>
</template>

<style scoped>
@reference '../../../../tailwind.css';
.html-preview-overlay { @apply fixed inset-0 grid place-items-center; -webkit-app-region: no-drag; z-index: 1250; padding: 24px; background: rgb(0 0 0 / 36%); }
.html-preview-overlay .html-preview-dialog.ui-dialog-surface[data-slot][data-state] {
  position: relative;
  width: min(1200px, calc(100vw - 48px));
  height: min(860px, calc(100vh - 48px));
  overflow: hidden;
  border: 1px solid var(--app-border);
  border-radius: var(--ui-radius-dialog);
  corner-shape: var(--ui-corner-shape);
  background: var(--app-panel);
  box-shadow: none;
}
.html-preview-dialog { display: flex; flex-direction: column; width: 100%; height: 100%; min-height: 0; }
.html-preview-dialog-bar {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  padding: 10px 12px 6px 18px;
  flex: 0 0 auto;
}
.html-preview-dialog-title { color: var(--app-text-strong); font-family: var(--font-ui); font-size: 13px; font-weight: 650; }
.html-preview-dialog-body { flex: 1 1 auto; min-height: 0; padding: 0 12px 12px; display: flex; }
.html-preview-dialog-body :deep(.html-preview-embedded) { flex: 1 1 auto; min-height: 0; width: 100%; }
@media (max-width: 600px) {
  .html-preview-overlay { padding: 12px; }
  .html-preview-overlay .html-preview-dialog.ui-dialog-surface[data-slot][data-state] { width: calc(100vw - 24px); height: calc(100vh - 24px); }
}
</style>
