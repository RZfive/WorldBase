<script setup lang="ts">
import UiDialogFrame from '../../ui/dialog/DialogFrame.vue'
import UiDialogSurface from '../../ui/dialog/DialogSurface.vue'
import UiButton from '../../ui/button/Button.vue'
import UiTextarea from '../../ui/textarea/Textarea.vue'
import { computed, nextTick, onBeforeUnmount, ref, watch } from 'vue'
import { useI18n } from 'vue-i18n'
import type { LocalAgentProfile } from '../../../../shared/local-agent-types'
import { ONLINE_GROUP_AGENT_DESCRIPTION_MAX } from '../../../../shared/online-group-types'
import type { OnlineGroup, OnlineGroupIdentity } from '../../../../shared/online-group-types'

/**
 * What picking a command-line platform in the "add agent" dialog opens. The
 * platform joins once this is settled, and what is written here is what its
 * owner wants it to be in the group. Who it belongs to is not left to the
 * text: the platform is told its owner, the group and the roster on every run.
 */
const props = defineProps<{
  open: boolean
  profile: LocalAgentProfile | null
  group: OnlineGroup | null
  identity: OnlineGroupIdentity | null
}>()

const emit = defineEmits<{
  (e: 'close'): void
  /** The platform is in the group; the group needs to be read again. */
  (e: 'added'): void
}>()

const { t } = useI18n()
const api = window.electronAPI!

const description = ref('')
const saving = ref(false)
const error = ref('')
const descriptionEl = ref<HTMLTextAreaElement | null>(null)

const humans = computed(() => props.group?.members.filter(member => member.kind === 'human').length || 0)
const agents = computed(() => props.group?.members.filter(member => member.kind === 'agent').length || 0)
const platformNote = computed(() => (
  [t('onlineGroups.cliAgentHint'), props.profile?.version?.trim()].filter(Boolean).join(' · ')
))
const knowsHint = computed(() => t('onlineGroups.cliAgentKnowsHint', { humans: humans.value, agents: agents.value }))
const descriptionLength = computed(() => description.value.trim().length)

/** Blank every time it opens, and empty-handed: adding again is not editing what went before. */
function reset (): void {
  description.value = ''
  error.value = ''
}

watch([() => props.open, () => props.profile?.agentId], ([open]) => {
  if (!open) return
  reset()
  void nextTick(() => descriptionEl.value?.focus())
}, { immediate: true })

async function submit (): Promise<void> {
  const group = props.group
  const profile = props.profile
  if (saving.value || !props.open || !group || !profile) return
  saving.value = true
  error.value = ''
  try {
    // Electron's bridge structured-clones its arguments and rejects the Proxy
    // a Vue reactive value is, so only plain data goes across.
    await api.addOnlineGroupAgent(group.id, profile.agentId, undefined, description.value.trim() || undefined)
    emit('added')
    emit('close')
  } catch (caught) {
    error.value = caught instanceof Error ? caught.message : String(caught)
  } finally {
    saving.value = false
  }
}

/**
 * Enter adds, Shift+Enter breaks the line. The Enter that confirms a Chinese
 * input method's candidate is not this key press (it is still composing), so it
 * is left alone.
 */
function onDescriptionKeydown (event: KeyboardEvent): void {
  if (event.key !== 'Enter' || event.shiftKey || event.isComposing) return
  event.preventDefault()
  void submit()
}

/**
 * Escape closes. The Escape that calls off an input method's composition is
 * not that press: what was written so far is still being composed.
 */
function onKeydown (event: KeyboardEvent): void {
  if (event.key === 'Escape' && !event.isComposing && props.open && !saving.value) emit('close')
}

if (typeof window !== 'undefined') {
  window.addEventListener('keydown', onKeydown)
  onBeforeUnmount(() => window.removeEventListener('keydown', onKeydown))
}
</script>

<template>
  <Teleport to="body">
    <UiDialogFrame :escape-dismiss="false" :open="Boolean(props.open && props.profile && props.group)" @close="emit('close')"><template #title v-if="props.open && props.profile && props.group">{{ $t('onlineGroups.cliAgentTitle') }}</template><div v-if="props.open && props.profile && props.group" class="cli-agent-backdrop" @click.self="emit('close')">
      <UiDialogSurface><section
        class="cli-agent-dialog"
        role="dialog"
        aria-modal="true"
        :aria-label="$t('onlineGroups.cliAgentTitle')"
      >
        <header class="cli-agent-head">
          <div>
            <strong>{{ $t('onlineGroups.cliAgentTitle') }}</strong>
            <small>{{ $t('onlineGroups.cliAgentScope', { group: props.group.name }) }}</small>
          </div>
          <UiButton variant="secondary" size="sm" type="button" :aria-label="$t('common.close')" @click="emit('close')">✕</UiButton>
        </header>

        <div class="cli-agent-body">
          <div class="cli-agent-platform">
            <!-- The same glyph the Agent's row carries once it is in the group. -->
            <span class="cli-agent-glyph" aria-hidden="true">⌘</span>
            <div class="cli-agent-platform-copy">
              <strong>{{ props.profile.name }}</strong>
              <small>{{ platformNote }}</small>
            </div>
            <span class="cli-agent-kind">CLI</span>
          </div>

          <!-- Stated, not implied: this is what the platform is told about itself. -->
          <section class="cli-agent-section">
            <h3>{{ $t('onlineGroups.cliAgentKnows') }}</h3>
            <dl class="cli-agent-facts">
              <div>
                <dt>{{ $t('onlineGroups.cliAgentFactOwner') }}</dt>
                <dd>{{ props.identity?.displayName }}</dd>
              </div>
              <div>
                <dt>{{ $t('onlineGroups.cliAgentFactGroup') }}</dt>
                <dd>{{ props.group.name }}</dd>
              </div>
            </dl>
            <p class="cli-agent-hint">{{ knowsHint }}</p>
          </section>

          <p v-if="error" class="cli-agent-banner error">{{ error }}</p>

          <section class="cli-agent-section">
            <label class="cli-agent-label" for="online-group-cli-agent-description">
              <span>{{ $t('onlineGroups.cliAgentRoleLabel') }}</span>
              <span class="cli-agent-count">{{ descriptionLength }} / {{ ONLINE_GROUP_AGENT_DESCRIPTION_MAX }}</span>
            </label>
            <UiTextarea as-child><textarea
              id="online-group-cli-agent-description"
              ref="descriptionEl"
              v-model="description"
              class="cli-agent-description"
              rows="5"
              :maxlength="ONLINE_GROUP_AGENT_DESCRIPTION_MAX"
              :placeholder="$t('onlineGroups.cliAgentRolePlaceholder')"
              :disabled="saving"
              @keydown="onDescriptionKeydown"
            ></textarea></UiTextarea>
            <p class="cli-agent-hint">{{ $t('onlineGroups.cliAgentRoleHint') }}</p>
          </section>
        </div>

        <footer class="cli-agent-actions">
          <span class="cli-agent-enter-hint">{{ $t('onlineGroups.cliAgentEnterHint') }}</span>
          <UiButton variant="secondary" size="sm" type="button" :disabled="saving" @click="emit('close')">{{ $t('common.cancel') }}</UiButton>
          <UiButton variant="default" size="sm" class="primary" type="button" :disabled="saving" @click="submit">
            {{ saving ? $t('onlineGroups.cliAgentAdding') : $t('onlineGroups.cliAgentJoin') }}
          </UiButton>
        </footer>
      </section></UiDialogSurface>
    </div></UiDialogFrame>
  </Teleport>
</template>

<style scoped>
@reference '../../../../tailwind.css';

.cli-agent-backdrop {
  position: fixed;
  inset: 0;
  z-index: 12000;
  display: flex;
  align-items: center;
  justify-content: center;
  padding: 24px;
  background: rgba(11, 18, 28, 0.46);
  backdrop-filter: none;
}
.cli-agent-dialog {
  display: flex;
  flex-direction: column;
  width: min(480px, 100%);
  max-height: min(680px, 92vh);
  overflow: hidden;
  border: 1px solid color-mix(in srgb, var(--app-border-strong) 78%, transparent);
  @apply rounded-[18px] [background:var(--app-panel)];
  box-shadow: none;
  @apply text-foreground;
}
.cli-agent-head {
  display: flex;
  flex: 0 0 auto;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  padding: 13px 15px 13px 18px;
  border-bottom: 1px solid var(--app-border);
}
.cli-agent-head > div {
  display: flex;
  flex-direction: column;
  gap: 2px;
  min-width: 0;
}
.cli-agent-head strong {
  @apply text-ui-caption;
}
.cli-agent-head small {
  overflow: hidden;
  @apply text-(--app-text-faint) text-ui-caption text-ellipsis whitespace-nowrap;
}
.cli-agent-head button {
  display: inline-flex;
  flex: 0 0 auto;
  width: 28px;
  @apply cursor-pointer;
}
/* Only the body scrolls; the head and the buttons stay put. */
.cli-agent-body {
  display: flex;
  flex: 1;
  flex-direction: column;
  gap: 14px;
  min-height: 0;
  overflow-y: auto;
  padding: 15px 18px 4px;
}
.cli-agent-platform {
  display: flex;
  align-items: center;
  gap: 10px;
  min-width: 0;
  padding: 9px 11px;
  border: 1px solid var(--app-border);
  @apply rounded-md;
  background: color-mix(in srgb, var(--app-panel-muted) 54%, var(--app-panel));
}
.cli-agent-glyph {
  display: inline-flex;
  flex: 0 0 30px;
  align-items: center;
  justify-content: center;
  width: 30px;
  height: 30px;
  @apply rounded-[9px] [background:var(--app-panel-muted)] text-[length:0.95rem];
}
.cli-agent-platform-copy {
  display: flex;
  flex: 1;
  flex-direction: column;
  gap: 1px;
  min-width: 0;
}
.cli-agent-platform-copy strong {
  overflow: hidden;
  @apply text-ui-caption text-ellipsis whitespace-nowrap;
}
.cli-agent-platform-copy small {
  overflow: hidden;
  @apply text-(--app-text-faint) text-ui-caption text-ellipsis whitespace-nowrap;
}
.cli-agent-kind {
  flex: 0 0 auto;
  padding: 1px 6px;
  @apply rounded-[999px];
  background: color-mix(in srgb, var(--app-panel-muted) 80%, transparent);
  @apply text-(--app-text-faint);
  font-family: ui-monospace, 'SF Mono', Menlo, monospace;
  @apply text-ui-caption;
}
.cli-agent-section {
  display: flex;
  flex-direction: column;
  gap: 8px;
}
.cli-agent-section + .cli-agent-section {
  padding-top: 14px;
  border-top: 1px solid var(--app-border);
}
.cli-agent-section h3 {
  margin: 0;
  @apply text-muted-foreground text-ui-caption;
}
.cli-agent-facts {
  display: flex;
  flex-direction: column;
  gap: 5px;
  margin: 0;
}
.cli-agent-facts > div {
  display: flex;
  align-items: baseline;
  gap: 10px;
  min-width: 0;
}
.cli-agent-facts dt {
  flex: 0 0 4.5em;
  @apply text-(--app-text-faint) text-ui-caption;
}
.cli-agent-facts dd {
  min-width: 0;
  margin: 0;
  overflow: hidden;
  @apply text-(--app-text-strong) text-ui-caption font-semibold text-ellipsis whitespace-nowrap;
}
.cli-agent-hint {
  margin: 0;
  @apply text-(--app-text-faint) text-ui-caption;
  line-height: 1.5;
}
.cli-agent-banner {
  flex: 0 0 auto;
  margin: 0;
  padding: 8px 11px;
  @apply rounded-[9px] text-ui-caption;
}
.cli-agent-banner.error {
  background: color-mix(in srgb, var(--app-danger) 12%, transparent);
  @apply text-(--app-danger);
}
.cli-agent-label {
  display: flex;
  align-items: baseline;
  justify-content: space-between;
  gap: 10px;
  @apply text-muted-foreground text-ui-caption;
}
.cli-agent-label > span:first-child {
  @apply font-semibold;
}
.cli-agent-count {
  @apply text-(--app-text-faint) text-ui-caption;
  font-variant-numeric: tabular-nums;
}
.cli-agent-description {
  box-sizing: border-box;
  width: 100%;
  resize: vertical;
}
.cli-agent-description:disabled {
  opacity: 0.6;
}
.cli-agent-actions {
  display: flex;
  flex: 0 0 auto;
  align-items: center;
  justify-content: flex-end;
  gap: 7px;
  padding: 12px 18px 16px;
}
.cli-agent-enter-hint {
  flex: 1;
  min-width: 0;
  @apply text-(--app-text-faint) text-ui-caption;
}
.cli-agent-actions button {
  @apply cursor-pointer;
}
.cli-agent-actions button:disabled {
  opacity: 0.45;
  @apply cursor-not-allowed;
}
</style>
