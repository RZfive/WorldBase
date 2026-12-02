<script setup lang="ts">
import UiDialogFrame from '../ui/dialog/DialogFrame.vue'
import UiDialogSurface from '../ui/dialog/DialogSurface.vue'
import UiButton from '../ui/button/Button.vue'
const props = defineProps<{
  visible: boolean
  message: string
}>()

const emit = defineEmits<{
  (e: 'confirm'): void
  (e: 'cancel'): void
}>()
</script>

<template>
  <Teleport to="body">
    <UiDialogFrame :escape-dismiss="false" :open="Boolean(props.visible)" @close="emit('cancel')"><template #title v-if="props.visible">WorldBase</template><div v-if="props.visible" class="confirm-overlay" @click.self="emit('cancel')">
      <UiDialogSurface><div class="confirm-box">
        <p>{{ props.message }}</p>
        <div class="confirm-actions">
          <UiButton variant="destructive" size="sm" class="confirm-btn danger" @click="emit('confirm')">{{ $t('launchpad.confirmDelete') }}</UiButton>
          <UiButton variant="secondary" size="sm" class="confirm-btn" @click="emit('cancel')">{{ $t('common.cancel') }}</UiButton>
        </div>
      </div></UiDialogSurface>
    </div></UiDialogFrame>
  </Teleport>
</template>

<style scoped>
@reference '../../../tailwind.css';

.confirm-overlay {
  position: fixed;
  top: 0; left: 0; right: 0; bottom: 0;
  background: rgba(15, 23, 42, 0.34);
  display: flex;
  align-items: center;
  justify-content: center;
  z-index: 10001;
  backdrop-filter: none;
}

.confirm-box {
  @apply [background:var(--app-panel-strong)];
  border: 1px solid var(--app-border-strong);
  @apply rounded-lg;
  padding: 28px;
  width: 380px;
}

.confirm-box p {
  margin: 0 0 20px;
  @apply text-ui-caption text-foreground;
  line-height: 1.5;
}

.confirm-actions {
  display: flex;
  gap: 10px;
  justify-content: flex-end;
}

.confirm-btn {
  @apply cursor-pointer;
  transition: background 0.12s ease, border-color 0.12s ease, color 0.12s ease;
}

.confirm-btn:hover {
  @apply text-(--app-text-strong);
}

.confirm-btn.danger:hover {
  filter: brightness(0.92);
}
</style>
