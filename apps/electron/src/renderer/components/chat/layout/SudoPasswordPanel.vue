<script setup lang="ts">
import { ChevronUp, KeyRound } from '@lucide/vue'
import { computed, ref, useId, watch } from 'vue'
import { useI18n } from 'vue-i18n'
import UiButton from '../../ui/button/Button.vue'
import UiInput from '../../ui/input/Input.vue'
import type { SudoPasswordRequestPayload } from '../panel/types'

const props = withDefaults(defineProps<{
  request: SudoPasswordRequestPayload
  pendingCount: number
  expanded?: boolean
}>(), { expanded: undefined })

const emit = defineEmits<{
  (e: 'respond', requestId: string, password: string | null): void
  (e: 'toggle'): void
}>()

const { t } = useI18n()
const detailId = useId()
const localExpanded = ref(true)
const collapsed = computed(() => !(props.expanded ?? localExpanded.value))
const passwordInput = ref('')
const stripLabel = computed(() => [
  t('chatUi.sudoPendingAria'),
  props.pendingCount > 1 && t('chatUi.sudoPendingQueue', { count: props.pendingCount })
].filter(Boolean).join(' · '))

// Credentials only belong to the currently visible request.
watch(() => props.request.requestId, () => {
  passwordInput.value = ''
  localExpanded.value = true
})
watch(collapsed, hidden => {
  if (hidden) passwordInput.value = ''
})

function confirm () {
  if (!passwordInput.value) return
  emit('respond', props.request.requestId, passwordInput.value)
  passwordInput.value = ''
}

function cancel () {
  emit('respond', props.request.requestId, null)
  passwordInput.value = ''
}

function toggleCollapsed (): void {
  if (props.expanded === undefined) localExpanded.value = collapsed.value
  emit('toggle')
}
</script>

<template>
  <section class="sudo-shell" :aria-label="$t('chatUi.sudoPendingAria')">
    <UiButton
      variant="ghost"
      size="row"
      class="task-strip sudo-strip"
      type="button"
      :aria-label="stripLabel"
      :title="stripLabel"
      :aria-expanded="!collapsed"
      :aria-controls="collapsed ? undefined : detailId"
      @click="toggleCollapsed"
    >
      <KeyRound class="strip-icon size-4" aria-hidden="true" />
      <span class="strip-title sudo-strip-title">{{ $t('chatUi.sudoPassword') }}</span>
      <span v-if="props.pendingCount > 1" class="strip-count sudo-strip-count">{{ props.pendingCount }}</span>
      <ChevronUp class="strip-chevron size-4" aria-hidden="true" />
    </UiButton>

    <Transition name="task-expand" @before-leave="element => element.setAttribute('inert', '')">
      <div v-if="!collapsed" :id="detailId" class="task-detail sudo-detail">
        <div class="sudo-detail-title">{{ $t('chatUi.sudoCommandRequiresPermission') }}</div>
        <pre :key="'command-' + props.request.requestId" class="sudo-detail-body" tabindex="0">{{ props.request.command }}</pre>
        <div :key="props.request.requestId" class="sudo-actions">
          <UiInput as-child>
            <input
              v-model="passwordInput"
              class="sudo-password-input"
              type="password"
              :aria-label="$t('chatUi.sudoPassword')"
              :placeholder="$t('chatUi.sudoPasswordPlaceholderEllipsis')"
              autocomplete="off"
              autocapitalize="none"
              spellcheck="false"
              @keydown.enter.stop.prevent="!$event.isComposing && confirm()"
              @keydown.esc.stop.prevent="!$event.isComposing && cancel()"
            />
          </UiInput>
          <UiButton variant="secondary" size="sm" class="sudo-btn cancel" type="button" @click="cancel">
            {{ $t('common.cancel') }}
          </UiButton>
          <UiButton variant="default" size="sm" class="sudo-btn confirm" type="button" :disabled="!passwordInput" @click="confirm">
            {{ $t('common.confirm') }}
          </UiButton>
        </div>
      </div>
    </Transition>
  </section>
</template>

<style scoped>
@reference '../../../../tailwind.css';

.sudo-shell { display: contents; }
.sudo-strip .strip-icon { color: var(--app-warning); }

.sudo-detail {
  padding: 14px 16px 12px;
}

.sudo-detail-title {
  @apply text-ui-body font-semibold text-foreground;
}

.sudo-detail-body {
  @apply text-ui-caption text-foreground;
  margin: 8px 0 12px;
  max-height: min(180px, 28vh);
  font-family: var(--font-mono);
  white-space: pre-wrap;
  overflow-wrap: anywhere;
  tab-size: 4;
  overflow-y: auto;
  overscroll-behavior: contain;
  scrollbar-width: thin;
  scrollbar-color: var(--app-scrollbar) transparent;
}

.sudo-actions {
  display: flex;
  align-items: center;
  justify-content: flex-end;
  flex-wrap: wrap;
  gap: 8px;
}

.sudo-password-input {
  flex: 1 1 170px;
  min-width: 0;
}

@container task (max-width: 380px) {
  .sudo-detail { padding-inline: 12px; }
  .sudo-password-input { flex-basis: 100%; }
}
</style>
