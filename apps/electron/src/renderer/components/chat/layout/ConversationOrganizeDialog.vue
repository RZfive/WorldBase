<script setup lang="ts">
import UiButton from '../../ui/button/Button.vue'
import { computed, ref, watch } from 'vue'
import { useI18n } from 'vue-i18n'

export interface OrganizeConversationRow {
  id: string
  title: string
}

export interface OrganizeGroup {
  name: string
  isNew: boolean
  conversations: OrganizeConversationRow[]
}

const props = defineProps<{
  open: boolean
  loading: boolean
  stage: string
  /** 0..1 when the shell knows the batch position; null = indeterminate. */
  progress: number | null
  error: string
  groups: OrganizeGroup[]
}>()

const emit = defineEmits<{
  (e: 'close'): void
  (e: 'confirm', groups: OrganizeGroup[]): void
}>()

const { t } = useI18n()

// Local copy so ✕ exclusions never mutate the shell's proposal in place.
const localGroups = ref<OrganizeGroup[]>([])
watch(() => props.groups, (groups) => {
  localGroups.value = groups.map(group => ({ ...group, conversations: [...group.conversations] }))
}, { immediate: true })

function removeConversation (groupName: string, conversationId: string): void {
  localGroups.value = localGroups.value
    .map(group => group.name === groupName
      ? { ...group, conversations: group.conversations.filter(row => row.id !== conversationId) }
      : group)
    .filter(group => group.conversations.length > 0)
}

const totalCount = computed(() => localGroups.value.reduce((sum, group) => sum + group.conversations.length, 0))

function confirm (): void {
  if (props.loading || totalCount.value === 0) return
  emit('confirm', localGroups.value)
}
</script>

<template>
  <teleport to="body">
    <div v-if="open" class="org-overlay" @click.self="emit('close')">
      <div class="org-dialog" role="dialog" aria-modal="true" :aria-label="$t('chatUi.organizeDialogTitle')">
        <div class="org-head">
          <span class="org-title">{{ $t('chatUi.organizeDialogTitle') }}</span>
          <UiButton variant="ghost" size="icon-sm" class="org-close" type="button" :aria-label="$t('common.close')" @click="emit('close')">
            <svg viewBox="0 0 16 16" fill="none" aria-hidden="true">
              <path d="M4.2 4.2l7.6 7.6M11.8 4.2l-7.6 7.6" stroke="currentColor" stroke-width="1.3" stroke-linecap="round" />
            </svg>
          </UiButton>
        </div>

        <div v-if="loading" class="org-progress-block">
          <div class="org-progress" role="progressbar" :aria-label="$t('chatUi.organizeProgress')">
            <div
              class="org-progress-bar"
              :class="{ indeterminate: progress == null }"
              :style="progress != null ? { width: `${Math.round(progress * 100)}%` } : {}"
            ></div>
          </div>
          <p class="org-stage">{{ stage || $t('chatUi.organizeStageModel') }}</p>
        </div>

        <template v-else>
          <div v-if="error" class="org-error" role="alert">{{ error }}</div>

          <div v-if="localGroups.length === 0 && !error" class="org-empty">{{ $t('chatUi.organizeNothingToSort') }}</div>

          <div v-if="localGroups.length > 0" class="org-body">
            <p class="org-hint">
              {{ $t('chatUi.organizeGroupsTitle', { groups: localGroups.length, count: totalCount }) }}
              · {{ $t('chatUi.organizeRemoveHint') }}
            </p>
            <section v-for="group in localGroups" :key="group.name" class="org-group">
              <div class="org-group-head">
                <span class="org-group-name" :title="group.name">{{ group.name }}</span>
                <span v-if="group.isNew" class="org-group-new">{{ $t('chatUi.organizeNewFolder') }}</span>
                <span class="org-group-count">{{ group.conversations.length }}</span>
              </div>
              <div class="org-group-rows">
                <div v-for="row in group.conversations" :key="row.id" class="org-row">
                  <span class="org-row-title" :title="row.title">{{ row.title }}</span>
                  <UiButton variant="ghost" size="row"
                    class="org-row-remove"
                    type="button"
                    :aria-label="$t('chatUi.organizeExclude')"
                    @click="removeConversation(group.name, row.id)"
                  >
                    <svg viewBox="0 0 16 16" fill="none" aria-hidden="true">
                      <path d="M4.2 4.2l7.6 7.6M11.8 4.2l-7.6 7.6" stroke="currentColor" stroke-width="1.2" stroke-linecap="round" />
                    </svg>
                  </UiButton>
                </div>
              </div>
            </section>
          </div>
        </template>

        <div class="org-foot">
          <span class="org-foot-hint">{{ $t('chatUi.organizeDefaultProviderHint') }}</span>
          <div class="org-foot-actions">
            <UiButton variant="secondary" size="sm" class="org-btn" type="button" @click="emit('close')">{{ $t('common.cancel') }}</UiButton>
            <UiButton variant="default" size="sm"
              v-if="!loading && localGroups.length > 0"
              class="org-btn org-btn-primary"
              type="button"
              :disabled="totalCount === 0"
              @click="confirm"
            >
              {{ $t('chatUi.organizeApply') }}
            </UiButton>
          </div>
        </div>
      </div>
    </div>
  </teleport>
</template>

<style scoped>
@reference '../../../../tailwind.css';

.org-overlay {
  position: fixed;
  inset: 0;
  z-index: 120;
  display: flex;
  align-items: center;
  justify-content: center;
  background: color-mix(in srgb, #000 42%, transparent);
}

.org-dialog {
  width: min(460px, calc(100vw - 48px));
  max-height: min(560px, calc(100vh - 80px));
  display: flex;
  flex-direction: column;
  @apply rounded-md;
  border: 1px solid var(--app-border-strong);
  @apply [background:var(--app-panel-strong)];
  overflow: hidden;
}

.org-head {
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 12px 14px 10px;
  border-bottom: 1px solid var(--app-border);
}

.org-title {
  flex: 1;
  @apply text-ui-caption;
  font-weight: 650;
  @apply text-(--app-text-strong);
}

.org-close {
  width: 24px;
  @apply cursor-pointer;
  display: inline-flex;
}

.org-close:hover {
  @apply text-foreground;
}

.org-close svg {
  width: 12px;
  height: 12px;
}

.org-progress-block {
  padding: 22px 16px 26px;
  display: flex;
  flex-direction: column;
  gap: 12px;
  align-items: center;
}

.org-progress {
  width: 200px;
  height: 6px;
  @apply rounded-[999px] [background:var(--app-panel-muted)]; corner-shape: round;
  overflow: hidden;
}

.org-progress-bar {
  height: 100%;
  @apply rounded-[999px] [background:var(--app-sig)]; corner-shape: round;
  transition: width 0.25s ease;
}

.org-progress-bar.indeterminate {
  width: 40%;
  animation: org-slide 1.15s ease-in-out infinite;
}

@keyframes org-slide {
  0% { transform: translateX(-110%); }
  100% { transform: translateX(300%); }
}

@media (prefers-reduced-motion: reduce) {
  .org-progress-bar { animation: none; width: 100%; opacity: 0.6; }
}

.org-stage {
  margin: 0;
  @apply text-ui-caption text-muted-foreground text-center;
}

.org-error {
  margin: 14px;
  padding: 10px 12px;
  @apply rounded-sm [background:var(--app-danger-soft)] text-(--app-danger) text-ui-caption;
}

.org-empty {
  padding: 26px 16px;
  @apply text-center text-(--app-text-faint) text-ui-caption;
}

.org-body {
  flex: 1;
  min-height: 0;
  overflow-y: auto;
  padding: 12px 14px;
  display: flex;
  flex-direction: column;
  gap: 12px;
}

.org-hint {
  margin: 0;
  @apply text-ui-caption text-(--app-text-faint);
}

.org-group {
  display: flex;
  flex-direction: column;
  gap: 4px;
}

.org-group-head {
  display: flex;
  align-items: center;
  gap: 6px;
  min-width: 0;
}

.org-group-name {
  min-width: 0;
  overflow: hidden;
  @apply text-ellipsis whitespace-nowrap text-ui-caption;
  font-weight: 650;
  @apply text-foreground;
}

.org-group-new {
  flex-shrink: 0;
  @apply text-ui-caption font-semibold;
  padding: 1px 6px;
  @apply rounded-[999px] [background:var(--app-accent-soft)] text-(--app-accent-strong); corner-shape: round;
}

.org-group-count {
  margin-left: auto;
  flex-shrink: 0;
  @apply text-ui-caption text-(--app-text-faint);
  font-variant-numeric: tabular-nums;
}

.org-group-rows {
  display: flex;
  flex-direction: column;
  gap: 2px;
  padding-left: 10px;
  border-left: 1px solid var(--app-border);
}

.org-row {
  display: flex;
  align-items: center;
  gap: 6px;
  min-height: 26px;
  padding: 2px 6px;
  @apply rounded-[var(--ui-radius-sm)];
}

.org-row:hover {
  @apply [background:var(--app-panel-muted)];
}

.org-row-title {
  flex: 1;
  min-width: 0;
  overflow: hidden;
  @apply text-ellipsis whitespace-nowrap text-ui-caption text-(--app-text-soft);
}

.org-row-remove {
  flex-shrink: 0;
  width: 18px;
  height: 18px;
  padding: 0;
  @apply cursor-pointer;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  opacity: 0;
}

.org-row:hover .org-row-remove,
.org-row-remove:focus-visible {
  opacity: 1;
}

.org-row-remove:hover {
  @apply text-(--app-danger);
}

.org-row-remove svg {
  width: 9px;
  height: 9px;
}

.org-foot {
  display: flex;
  align-items: center;
  gap: 10px;
  padding: 10px 14px;
  border-top: 1px solid var(--app-border);
}

.org-foot-hint {
  flex: 1;
  min-width: 0;
  @apply text-ui-caption text-(--app-text-faint);
}

.org-foot-actions {
  display: flex;
  align-items: center;
  gap: 8px;
  flex-shrink: 0;
}

.org-btn {
  @apply cursor-pointer;
}

.org-btn-primary:disabled {
  opacity: 0.5;
  @apply cursor-default;
}
</style>
