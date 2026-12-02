<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, ref, watch } from 'vue'
import { useI18n } from 'vue-i18n'
import type { LocalAgentProfile } from '../../../../shared/local-agent-types'
import { normalizeMentionToken } from '../../../../shared/group-mentions'
import { onlineGroupMemberCalled } from '../../../../shared/online-group-mentions'
import { ONLINE_GROUP_AGENT_DESCRIPTION_MAX, ONLINE_GROUP_AGENT_NAME_MAX } from '../../../../shared/online-group-types'
import type { OnlineGroup, OnlineGroupIdentity } from '../../../../shared/online-group-types'

/**
 * What picking a command-line platform in the "add agent" dialog opens. The
 * platform joins once this is settled, and what is written here is what its
 * owner wants it to be in the group. Who it belongs to is not left to the
 * text: the platform is told its owner, the group and the roster on every run.
 *
 * A name and a role note are both asked for. Every platform goes by the name
 * of what it is ("Codex CLI"), so two members putting the same one in would
 * have two Agents that an `@` could not tell apart. The name is what the group
 * names this one by, and nobody else in the group may go by it.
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

const name = ref('')
const description = ref('')
const saving = ref(false)
const error = ref('')
/** Set once adding was tried: until then an empty field is not called empty. */
const tried = ref(false)
const nameEl = ref<HTMLInputElement | null>(null)
const descriptionEl = ref<HTMLTextAreaElement | null>(null)

const humans = computed(() => props.group?.members.filter(member => member.kind === 'human').length || 0)
const agents = computed(() => props.group?.members.filter(member => member.kind === 'agent').length || 0)
const platformNote = computed(() => (
  [t('onlineGroups.cliAgentHint'), props.profile?.version?.trim()].filter(Boolean).join(' · ')
))
const knowsHint = computed(() => t('onlineGroups.cliAgentKnowsHint', { humans: humans.value, agents: agents.value }))
const descriptionLength = computed(() => description.value.trim().length)

/** The name as it goes to the group: trimmed, and without the `@` a person may well write in front of it. */
const wantedName = computed(() => name.value.trim().replace(/^[@＠]+/, '').trim())
/**
 * The row the platform has in this group already, when it is being put in
 * again under another name: that one does not count against the new name.
 */
const ownRowId = computed(() => (
  props.identity && props.profile ? `${props.identity.instanceId}:agent:${props.profile.agentId}` : ''
))
const nameTakenBy = computed(() => (
  wantedName.value ? onlineGroupMemberCalled(props.group?.members || [], wantedName.value, ownRowId.value) : undefined
))

type Problem = 'required' | 'unusable' | 'taken'
const nameProblem = computed<Problem | ''>(() => {
  if (!wantedName.value) return 'required'
  // Brackets and punctuation alone: nothing that could be written after an `@` and match.
  if (!normalizeMentionToken(wantedName.value)) return 'unusable'
  if (nameTakenBy.value) return 'taken'
  return ''
})
const descriptionProblem = computed<Problem | ''>(() => (description.value.trim() ? '' : 'required'))
const ready = computed(() => !nameProblem.value && !descriptionProblem.value)

/** What is wrong with the name, as it is written: at once where it can never be used, and only once adding was tried where it is not there yet. */
const nameProblemText = computed(() => {
  if (nameProblem.value === 'unusable') return t('onlineGroups.cliAgentNameUnusable')
  if (nameProblem.value === 'taken') return t('onlineGroups.cliAgentNameTaken', { name: wantedName.value })
  if (tried.value && nameProblem.value === 'required') return t('onlineGroups.cliAgentNameRequired')
  return ''
})
const descriptionProblemText = computed(() => (
  tried.value && descriptionProblem.value ? t('onlineGroups.cliAgentRoleRequired') : ''
))
/** The name as the others will write it to name this one. */
const mentionPreview = computed(() => t('onlineGroups.cliAgentNameMention', { name: wantedName.value }))

/** Blank every time it opens, and empty-handed: adding again is not editing what went before. */
function reset (): void {
  name.value = ''
  description.value = ''
  error.value = ''
  tried.value = false
}

watch([() => props.open, () => props.profile?.agentId], ([open]) => {
  if (!open) return
  reset()
  void nextTick(() => nameEl.value?.focus())
}, { immediate: true })

async function submit (): Promise<void> {
  const group = props.group
  const profile = props.profile
  if (saving.value || !props.open || !group || !profile) return
  tried.value = true
  if (!ready.value) {
    // To the first field that is not filled in, where what is missing is said.
    void nextTick(() => (nameProblem.value ? nameEl.value : descriptionEl.value)?.focus())
    return
  }
  saving.value = true
  error.value = ''
  try {
    // Electron's bridge structured-clones its arguments and rejects the Proxy
    // a Vue reactive value is, so only plain data goes across.
    const added = await api.addOnlineGroupAgent(group.id, profile.agentId, undefined, description.value.trim(), wantedName.value)
    emit('added')
    const missed = added.deliveryErrors?.length || 0
    if (missed > 0) {
      error.value = t('onlineGroups.deliveryPartial', { count: missed })
      return
    }
    emit('close')
  } catch (caught) {
    error.value = caught instanceof Error ? caught.message : String(caught)
  } finally {
    saving.value = false
  }
}

/**
 * Enter adds from either field, Shift+Enter breaks the line. The Enter that
 * confirms a Chinese input method's candidate is not this key press (it is
 * still composing), so it is left alone.
 */
function onFieldKeydown (event: KeyboardEvent): void {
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
    <div v-if="props.open && props.profile && props.group" class="cli-agent-backdrop" @click.self="emit('close')">
      <section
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
          <button type="button" :aria-label="$t('common.close')" @click="emit('close')">✕</button>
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

          <!-- A refusal is read first: it is why nothing was added. -->
          <p v-if="error" class="cli-agent-banner error">{{ error }}</p>

          <!-- The name first: it is what everybody in the group names this one by. -->
          <section class="cli-agent-section">
            <label class="cli-agent-label" for="online-group-cli-agent-name">
              <span>{{ $t('onlineGroups.cliAgentNameLabel') }}</span>
              <span class="cli-agent-count">{{ wantedName.length }} / {{ ONLINE_GROUP_AGENT_NAME_MAX }}</span>
            </label>
            <input
              id="online-group-cli-agent-name"
              ref="nameEl"
              v-model="name"
              class="cli-agent-input"
              type="text"
              :maxlength="ONLINE_GROUP_AGENT_NAME_MAX"
              :placeholder="$t('onlineGroups.cliAgentNamePlaceholder')"
              autocomplete="off"
              spellcheck="false"
              :disabled="saving"
              @keydown="onFieldKeydown"
            >
            <p v-if="nameProblemText" class="cli-agent-problem">{{ nameProblemText }}</p>
            <!-- Shown as it is typed, so that the name is seen for what it is used for. -->
            <p v-else-if="wantedName" class="cli-agent-hint">{{ mentionPreview }}</p>
            <p class="cli-agent-hint">{{ $t('onlineGroups.cliAgentNameHint') }}</p>
          </section>

          <section class="cli-agent-section">
            <label class="cli-agent-label" for="online-group-cli-agent-description">
              <span>{{ $t('onlineGroups.cliAgentRoleLabel') }}</span>
              <span class="cli-agent-count">{{ descriptionLength }} / {{ ONLINE_GROUP_AGENT_DESCRIPTION_MAX }}</span>
            </label>
            <textarea
              id="online-group-cli-agent-description"
              ref="descriptionEl"
              v-model="description"
              class="cli-agent-description"
              rows="4"
              :maxlength="ONLINE_GROUP_AGENT_DESCRIPTION_MAX"
              :placeholder="$t('onlineGroups.cliAgentRolePlaceholder')"
              :disabled="saving"
              @keydown="onFieldKeydown"
            ></textarea>
            <p v-if="descriptionProblemText" class="cli-agent-problem">{{ descriptionProblemText }}</p>
            <p class="cli-agent-hint">{{ $t('onlineGroups.cliAgentRoleHint') }}</p>
          </section>

          <!-- Stated, not implied: this is what the platform is told about
               itself. Last: in a short window the body scrolls, and it is this
               that goes out of sight, not a field. -->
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
        </div>

        <footer class="cli-agent-actions">
          <span class="cli-agent-enter-hint">{{ $t('onlineGroups.cliAgentEnterHint') }}</span>
          <button type="button" :disabled="saving" @click="emit('close')">{{ $t('common.cancel') }}</button>
          <button class="primary" type="button" :disabled="saving" @click="submit">
            {{ saving ? $t('onlineGroups.cliAgentAdding') : $t('onlineGroups.cliAgentJoin') }}
          </button>
        </footer>
      </section>
    </div>
  </Teleport>
</template>

<style scoped>
.cli-agent-backdrop {
  position: fixed;
  inset: 0;
  z-index: 12000;
  display: flex;
  align-items: center;
  justify-content: center;
  padding: 24px;
  background: rgba(11, 18, 28, 0.46);
  backdrop-filter: blur(5px);
}
.cli-agent-dialog {
  display: flex;
  flex-direction: column;
  width: min(480px, 100%);
  max-height: min(680px, 92vh);
  overflow: hidden;
  border: 1px solid color-mix(in srgb, var(--app-border-strong) 78%, transparent);
  border-radius: 18px;
  background: var(--app-panel);
  box-shadow: 0 26px 80px rgba(5, 13, 23, 0.4);
  color: var(--app-text);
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
  font-size: 0.86rem;
}
.cli-agent-head small {
  overflow: hidden;
  color: var(--app-text-faint);
  font-size: 0.7rem;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.cli-agent-head button {
  display: inline-flex;
  flex: 0 0 auto;
  align-items: center;
  justify-content: center;
  width: 28px;
  height: 28px;
  padding: 0;
  border: 1px solid var(--app-border);
  border-radius: 8px;
  background: var(--app-panel-muted);
  color: var(--app-text-muted);
  cursor: pointer;
  font: inherit;
  font-size: 0.72rem;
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
  border-radius: 12px;
  background: color-mix(in srgb, var(--app-panel-muted) 54%, var(--app-panel));
}
.cli-agent-glyph {
  display: inline-flex;
  flex: 0 0 30px;
  align-items: center;
  justify-content: center;
  width: 30px;
  height: 30px;
  border-radius: 9px;
  background: var(--app-panel-muted);
  font-size: 0.95rem;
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
  font-size: 0.82rem;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.cli-agent-platform-copy small {
  overflow: hidden;
  color: var(--app-text-faint);
  font-size: 0.68rem;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.cli-agent-kind {
  flex: 0 0 auto;
  padding: 1px 6px;
  border-radius: 999px;
  background: color-mix(in srgb, var(--app-panel-muted) 80%, transparent);
  color: var(--app-text-faint);
  font-family: ui-monospace, 'SF Mono', Menlo, monospace;
  font-size: 0.6rem;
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
  color: var(--app-text-muted);
  font-size: 0.75rem;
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
  color: var(--app-text-faint);
  font-size: 0.72rem;
}
.cli-agent-facts dd {
  min-width: 0;
  margin: 0;
  overflow: hidden;
  color: var(--app-text-strong);
  font-size: 0.78rem;
  font-weight: 600;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.cli-agent-hint {
  margin: 0;
  color: var(--app-text-faint);
  font-size: 0.7rem;
  line-height: 1.5;
}
.cli-agent-banner {
  flex: 0 0 auto;
  margin: 0;
  padding: 8px 11px;
  border-radius: 9px;
  font-size: 0.75rem;
}
.cli-agent-banner.error {
  background: color-mix(in srgb, var(--app-danger) 12%, transparent);
  color: var(--app-danger);
}
.cli-agent-label {
  display: flex;
  align-items: baseline;
  justify-content: space-between;
  gap: 10px;
  color: var(--app-text-muted);
  font-size: 0.75rem;
}
.cli-agent-label > span:first-child {
  font-weight: 600;
}
.cli-agent-count {
  color: var(--app-text-faint);
  font-size: 0.66rem;
  font-variant-numeric: tabular-nums;
}
.cli-agent-input,
.cli-agent-description {
  box-sizing: border-box;
  width: 100%;
  padding: 9px 11px;
  border: 1px solid var(--app-border-strong);
  border-radius: 10px;
  outline: none;
  background: var(--app-input-bg);
  color: var(--app-text);
  font: inherit;
  font-size: 0.78rem;
  line-height: 1.55;
}
.cli-agent-input {
  height: 36px;
}
.cli-agent-description {
  min-height: 88px;
  resize: vertical;
}
.cli-agent-input:focus,
.cli-agent-description:focus {
  border-color: var(--app-accent-strong);
  box-shadow: 0 0 0 2px color-mix(in srgb, var(--app-accent-soft) 55%, transparent);
}
.cli-agent-input:disabled,
.cli-agent-description:disabled {
  opacity: 0.6;
}
.cli-agent-problem {
  margin: 0;
  color: var(--app-danger);
  font-size: 0.7rem;
  line-height: 1.5;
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
  color: var(--app-text-faint);
  font-size: 0.66rem;
}
.cli-agent-actions button {
  padding: 7px 11px;
  border: 1px solid var(--app-border-strong);
  border-radius: 9px;
  background: var(--app-panel-muted);
  color: var(--app-text);
  cursor: pointer;
  font: inherit;
  font-size: 0.74rem;
}
.cli-agent-actions button.primary {
  border-color: var(--app-accent-strong);
  background: var(--app-accent-strong);
  color: var(--app-accent-contrast, #fff);
}
.cli-agent-actions button:disabled {
  opacity: 0.45;
  cursor: not-allowed;
}
</style>
