<script setup lang="ts">
import UiIconText from '../ui/icon/UiIconText.vue'
import UiDialogFrame from '../ui/dialog/DialogFrame.vue'
import UiDialogSurface from '../ui/dialog/DialogSurface.vue'
import UiButton from '../ui/button/Button.vue'
import UiInput from '../ui/input/Input.vue'
import { computed, ref, watch } from 'vue'
import UiIcon from '../ui/icon/UiIcon.vue'
import { UI_ICON_CHOICES, normalizeUiIcon } from '../../lib/ui-icons'
import { resolveProjectIcon, isImageIconSource } from '../../utils/project-icon'
import type { Project } from './types'

const props = defineProps<{
  visible: boolean
  project: Project | null
}>()

const emit = defineEmits<{
  (e: 'save', payload: { projectId: string; name: string; icon: string }): void
  (e: 'cancel'): void
}>()

const draftName = ref('')
const draftIcon = ref('')
watch(
  () => [props.visible, props.project?.id],
  () => {
    if (!props.visible || !props.project) return
    draftName.value = props.project.name || props.project.id
    draftIcon.value = normalizeUiIcon(typeof props.project.icon === 'string' ? props.project.icon : '')
  },
  { immediate: true }
)

const previewIcon = computed(() => {
  return resolveProjectIcon(props.project?.type, draftIcon.value)
})

function save () {
  if (!props.project) return
  emit('save', {
    projectId: props.project.id,
    name: draftName.value.trim() || props.project.id,
    icon: draftIcon.value.trim()
  })
}
</script>

<template>
  <Teleport to="body">
    <UiDialogFrame :escape-dismiss="false" :open="Boolean(visible && project)" @close="emit('cancel')"><template #title v-if="visible && project">{{ $t('launchpad.editNameIcon') }}</template><Transition name="appearance-pop">
      <div v-if="visible && project" class="appearance-overlay" @click.self="emit('cancel')">
        <UiDialogSurface><div class="appearance-dialog">
          <div class="appearance-header">
            <div class="appearance-copy">
              <div class="appearance-kicker">{{ $t('launchpad.appAppearance') }}</div>
              <h3>{{ $t('launchpad.editNameIcon') }}</h3>
            </div>
            <UiButton variant="ghost" size="icon-sm" class="appearance-close" @click="emit('cancel')" :title="$t('common.close')">✕</UiButton>
          </div>

          <div class="appearance-preview">
            <div class="appearance-preview-icon">
              <img v-if="previewIcon.kind === 'image'" :src="previewIcon.value" alt="" class="appearance-preview-image" />
              <span v-else><UiIconText :text="previewIcon.value" /></span>
            </div>
            <div class="appearance-preview-meta">
              <div class="appearance-preview-name">{{ draftName || project.id }}</div>
              <div class="appearance-preview-type">{{ project.type || $t('launchpad.app') }}</div>
            </div>
          </div>

          <label class="appearance-field">
            <span>{{ $t('launchpad.appName') }}</span>
            <UiInput as-child><input
              v-model="draftName"
              type="text"
              class="appearance-input"
              :placeholder="$t('launchpad.appNamePlaceholder')"
              maxlength="60"
            /></UiInput>
          </label>

          <label class="appearance-field">
            <span>{{ $t('launchpad.icon') }}</span>
            <div class="appearance-icon-row">
              <UiInput as-child><input
                :model-value="isImageIconSource(draftIcon) ? draftIcon : ''" @update:model-value="(value: string | number) => draftIcon = String(value)"
                type="text"
                class="appearance-input appearance-input-icon"
                :placeholder="$t('launchpad.iconPlaceholder')"
              /></UiInput>
              <UiButton variant="secondary" size="sm" class="appearance-reset" type="button" @click="draftIcon = ''">{{ $t('launchpad.restoreDefault') }}</UiButton>
            </div>
            <div class="appearance-hint">{{ $t('launchpad.iconHint') }}</div>
          </label>

          <div class="appearance-picker-shell">
            <div class="appearance-icon-grid">
              <UiButton v-for="name in UI_ICON_CHOICES" :key="name" variant="ghost" size="icon-sm" type="button" :aria-label="name" :aria-pressed="draftIcon === `svg:${name}`" :class="{ selected: draftIcon === `svg:${name}` }" @click="draftIcon = `svg:${name}`"><UiIcon :name="name" /></UiButton>
            </div>
          </div>

          <div class="appearance-actions">
            <UiButton variant="secondary" size="sm" class="appearance-btn appearance-btn-secondary" type="button" @click="emit('cancel')">{{ $t('common.cancel') }}</UiButton>
            <UiButton variant="default" size="sm" class="appearance-btn appearance-btn-primary" type="button" @click="save">{{ $t('launchpad.save') }}</UiButton>
          </div>
        </div></UiDialogSurface>
      </div>
    </Transition></UiDialogFrame>
  </Teleport>
</template>

<style scoped>
@reference '../../../tailwind.css';

.appearance-overlay {
  position: fixed;
  inset: 0;
  z-index: 11000;
  display: flex;
  align-items: center;
  justify-content: center;
  background: rgba(15, 23, 42, 0.3);
  backdrop-filter: none;
}

.appearance-dialog {
  width: min(680px, calc(100vw - 32px));
  max-height: calc(100vh - 32px);
  background:
    var(--ui-surface);
  border: 1px solid var(--app-border-strong);
  @apply rounded-[var(--ui-radius-large)];
  padding: 24px;
  @apply text-foreground;
  overflow-y: auto;
}

.appearance-header {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: 16px;
}

.appearance-kicker {
  @apply text-ui-caption;
  letter-spacing: normal;
  @apply uppercase text-ui-accent;
  margin-bottom: 6px;
}

.appearance-header h3 {
  margin: 0;
  @apply text-ui-dialog;
}

.appearance-close {
  width: 34px;
  @apply cursor-pointer;
}

.appearance-close:hover {
  @apply text-(--app-text-strong);
}

.appearance-preview {
  display: flex;
  align-items: center;
  gap: 16px;
  margin-top: 22px;
  padding: 18px;
  @apply rounded-xl [background:var(--app-panel-muted)];
  border: 1px solid var(--app-border);
}

.appearance-preview-icon {
  width: 76px;
  height: 76px;
  display: flex;
  align-items: center;
  justify-content: center;
  @apply rounded-[var(--ui-radius-large)] text-[length:2.3em];
  background: linear-gradient(135deg, var(--app-accent-soft), var(--app-panel-subtle));
  box-shadow: none;
}

.appearance-preview-image {
  width: 58px;
  height: 58px;
  object-fit: contain;
  @apply rounded-lg;
}

.appearance-preview-name {
  @apply text-ui-section font-semibold;
}

.appearance-preview-type {
  margin-top: 4px;
  @apply text-ui-caption text-muted-foreground;
  text-transform: capitalize;
}

.appearance-field {
  display: flex;
  flex-direction: column;
  gap: 8px;
  margin-top: 18px;
}

.appearance-field span {
  @apply text-ui-caption text-(--app-text-soft);
}

.appearance-input {
  width: 100%;
  box-sizing: border-box;
}

.appearance-icon-row {
  display: flex;
  gap: 10px;
}

.appearance-input-icon {
  flex: 1;
}

.appearance-reset {
  flex-shrink: 0;
  @apply cursor-pointer;
}

.appearance-reset:hover {
  @apply text-(--app-text-strong);
}

.appearance-hint {
  margin-top: 16px;
  @apply text-ui-caption text-muted-foreground;
}

.appearance-picker-shell {
  margin-top: 18px;
  @apply rounded-[var(--ui-radius-dialog)];
  border: 1px solid var(--app-border);
  background: var(--ui-surface);
  padding: 10px;
}

.appearance-picker-host {
  min-height: 380px;
}

.appearance-icon-grid {display:grid;grid-template-columns:repeat(7,minmax(0,1fr));gap:8px;}
.appearance-icon-grid > button {width:100%;height:40px;font-size:20px;}
.appearance-icon-grid > button.selected {background:var(--ui-field);color:var(--ui-accent-ink);}

.appearance-actions {
  display: flex;
  justify-content: flex-end;
  gap: 10px;
  margin-top: 22px;
}

.appearance-btn {
  @apply cursor-pointer;
}

.appearance-pop-enter-active,
.appearance-pop-leave-active {
  transition: opacity 0.18s ease, transform 0.18s ease;
}

.appearance-pop-enter-from,
.appearance-pop-leave-to {
  opacity: 0;
}

.appearance-pop-enter-from .appearance-dialog,
.appearance-pop-leave-to .appearance-dialog {
  transform: translateY(8px) scale(0.98);
}
</style>
