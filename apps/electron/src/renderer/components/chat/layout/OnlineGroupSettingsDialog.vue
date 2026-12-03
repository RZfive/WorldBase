<script setup lang="ts">
import UiIconPicker from '../../ui/icon/UiIconPicker.vue'
import { normalizeUiIcon } from '../../../lib/ui-icons'
import UiIconText from '../../ui/icon/UiIconText.vue'
import UiRadio from '../../ui/radio/Radio.vue'
import UiSwitch from '../../ui/switch/Switch.vue'
import UiButton from '../../ui/button/Button.vue'
import UiInput from '../../ui/input/Input.vue'
import UiTextarea from '../../ui/textarea/Textarea.vue'
import { computed, reactive, ref, watch } from 'vue'
import { useI18n } from 'vue-i18n'
import type {
  OnlineGroup,
  OnlineGroupIdentity,
  OnlineGroupJoinPolicy
} from '../../../../shared/online-group-types.js'
import { normalizeOnlineGroupJoinPolicy } from '../../../../shared/online-group-join-policy'
import { ONLINE_GROUP_JOIN_POLICY_OPTIONS } from './online-group-join'
import { useDrawerDismiss } from './use-drawer-dismiss'

const props = defineProps<{
  open: boolean
  group: OnlineGroup | null
  identity: OnlineGroupIdentity | null
}>()

const emit = defineEmits<{
  (e: 'close'): void
  (e: 'saved'): void
  (e: 'delete-group'): void
  (e: 'leave-group'): void
  /** Who may join changed; the group needs to be read again, the drawer stays. */
  (e: 'changed'): void
}>()

const { t } = useI18n()
// The drawer has no backdrop — the chat beside it stays usable — so a press
// that starts and ends outside of it (or Escape) is what folds it away.
const drawerEl = ref<HTMLElement | null>(null)
const isOpen = computed(() => props.open && Boolean(props.group))
useDrawerDismiss(drawerEl, () => isOpen.value, () => emit('close'))
const saving = ref(false)
const error = ref('')
const messageReminders = ref<boolean | null>(null)
const savingMessageReminders = ref(false)
const messageRemindersError = ref('')
const form = reactive({
  name: '',
  icon: 'svg:globe',
  description: ''
})

const canEdit = computed(() => Boolean(
  props.group
  && props.identity
  && (props.group.ownerPeerId === props.identity.instanceId || props.group.accessRole === 'admin')
))
const isOwner = computed(() => props.group?.ownerPeerId === props.identity?.instanceId)
const humanCount = computed(() => props.group?.members.filter(member => member.kind === 'human').length || 0)
const agentCount = computed(() => props.group?.members.filter(member => member.kind === 'agent').length || 0)
const changed = computed(() => Boolean(
  props.group
  && (form.name !== props.group.name
    || form.icon !== normalizeUiIcon(props.group.icon || 'svg:globe')
    || form.description !== props.group.description)
))

// Who may join is the owner's call alone; admins edit the content above.
const canSetJoinPolicy = computed(() => isOwner.value)
const joinPolicy = ref<OnlineGroupJoinPolicy>('approval')
const savingJoinPolicy = ref(false)
const joinPolicyError = ref('')
// Whoever cannot change it sees the group as it is now, even if the owner changes it while this is open.
const shownJoinPolicy = computed<OnlineGroupJoinPolicy>(() => (
  canSetJoinPolicy.value ? joinPolicy.value : normalizeOnlineGroupJoinPolicy(props.group?.joinPolicy)
))

function seed (): void {
  if (!props.group) return
  form.name = props.group.name
  form.icon = normalizeUiIcon(props.group.icon || 'svg:globe')
  form.description = props.group.description
  joinPolicy.value = normalizeOnlineGroupJoinPolicy(props.group.joinPolicy)
  error.value = ''
  joinPolicyError.value = ''
}

watch(() => props.open, (open) => {
  if (open) seed()
}, { immediate: true })

watch(() => props.group?.id, () => {
  if (props.open) seed()
})

watch([() => props.open, () => props.group?.id], async ([open, groupId], _, onCleanup) => {
  messageReminders.value = null
  messageRemindersError.value = ''
  const api = window.electronAPI
  if (!open || !groupId || !api?.getOnlineGroupMessageReminders) return
  let current = true
  onCleanup(() => { current = false })
  try {
    const enabled = await api.getOnlineGroupMessageReminders(groupId)
    if (current) messageReminders.value = enabled
  } catch (caught) {
    if (current) messageRemindersError.value = caught instanceof Error ? caught.message : String(caught)
  }
}, { immediate: true })

async function saveMessageReminders (enabled: boolean): Promise<void> {
  if (!props.group || messageReminders.value === null || savingMessageReminders.value) return
  savingMessageReminders.value = true
  messageRemindersError.value = ''
  try {
    await window.electronAPI!.saveOnlineGroupMessageReminders(props.group.id, enabled)
    messageReminders.value = enabled
  } catch (caught) {
    messageRemindersError.value = caught instanceof Error ? caught.message : String(caught)
  } finally {
    savingMessageReminders.value = false
  }
}

async function save (): Promise<void> {
  if (!props.group || !canEdit.value || saving.value) return
  if (!form.name.trim()) {
    error.value = t('onlineGroups.nameRequired')
    return
  }
  saving.value = true
  error.value = ''
  try {
    await window.electronAPI!.updateOnlineGroup(props.group.id, {
      name: form.name.trim(),
      icon: form.icon.trim() || 'svg:globe',
      description: form.description.trim()
    })
    emit('saved')
  } catch (caught) {
    error.value = caught instanceof Error ? caught.message : String(caught)
  } finally {
    saving.value = false
  }
}

/**
 * Takes effect the moment it is chosen, on its own: it is a switch, not part
 * of the text above, and everyone in the group sees the change at once. A
 * choice that cannot be saved goes back to what it was.
 */
async function chooseJoinPolicy (policy: OnlineGroupJoinPolicy): Promise<void> {
  if (!props.group || !canSetJoinPolicy.value || savingJoinPolicy.value) return
  if (policy === joinPolicy.value) return
  const previous = joinPolicy.value
  joinPolicy.value = policy
  savingJoinPolicy.value = true
  joinPolicyError.value = ''
  try {
    await window.electronAPI!.updateOnlineGroup(props.group.id, { joinPolicy: policy })
    emit('changed')
  } catch (caught) {
    joinPolicy.value = previous
    joinPolicyError.value = caught instanceof Error ? caught.message : String(caught)
    syncJoinPolicyRadios()
  } finally {
    savingJoinPolicy.value = false
  }
}

/**
 * Writes the policy into the radios themselves. A press moves the dot on its
 * own; putting the state back leaves nothing for Vue to see changed, so
 * without this the drawer would show the choice that just failed.
 */
function syncJoinPolicyRadios (): void {
  const inputs = drawerEl.value?.querySelectorAll<HTMLInputElement>('input[name="online-group-join-policy"]')
  inputs?.forEach(input => {
    input.checked = input.value === joinPolicy.value
  })
}
</script>

<template>
  <!--
    Right-hand settings drawer, the counterpart of the three-dot button. It
    renders in place: the chat panel's drawer slot parks it under the title
    row, flush with the panel's right edge, so it never covers the title.
  -->
  <Transition name="group-drawer">
    <section
      v-if="props.open && props.group"
      ref="drawerEl"
      class="group-settings-drawer"
      role="dialog"
      aria-modal="false"
      :aria-label="$t('onlineGroups.groupSettings')"
    >
      <header class="group-settings-head">
        <div>
          <span class="group-settings-icon" aria-hidden="true"><UiIconText :text="form.icon || 'svg:globe'" /></span>
          <strong>{{ $t('onlineGroups.groupSettings') }}</strong>
        </div>
        <UiButton variant="secondary" size="sm" type="button" :aria-label="$t('common.close')" @click="emit('close')">✕</UiButton>
      </header>

      <div class="group-settings-body">
        <div class="group-settings-summary">
          <span>{{ $t('onlineGroups.humanCount', { count: humanCount }) }}</span>
          <span>{{ $t('onlineGroups.agentCount', { count: agentCount }) }}</span>
          <span>{{ $t('onlineGroups.ownerName', { name: props.group.ownerName }) }}</span>
        </div>

        <section class="group-settings-section">
          <h3>{{ $t('onlineGroups.groupContent') }}</h3>
          <div class="group-settings-form">
            <div class="group-settings-row">
              <label class="group-settings-field compact">
                <span>{{ $t('onlineGroups.icon') }}</span>
                <UiIconPicker v-model="form.icon" :disabled="!canEdit" />
              </label>
              <label class="group-settings-field">
                <span>{{ $t('onlineGroups.groupName') }}</span>
                <UiInput as-child><input v-model="form.name" maxlength="80" :disabled="!canEdit" /></UiInput>
              </label>
            </div>
            <label class="group-settings-field">
              <span>{{ $t('onlineGroups.description') }}</span>
              <UiTextarea as-child><textarea v-model="form.description" rows="3" maxlength="1000" :disabled="!canEdit" /></UiTextarea>
            </label>
          </div>
          <p v-if="error" class="group-settings-error">{{ error }}</p>
          <div v-if="canEdit" class="group-settings-save">
            <UiButton variant="default" size="sm" type="button" class="primary" :disabled="saving || !changed" @click="save">
              {{ saving ? $t('onlineGroups.syncing') : $t('onlineGroups.saveChanges') }}
            </UiButton>
          </div>
        </section>

        <section class="group-settings-section">
          <h3>{{ $t('onlineGroups.joinPolicy') }}</h3>
          <div class="group-settings-radios" :class="{ locked: !canSetJoinPolicy }">
            <label
              v-for="option in ONLINE_GROUP_JOIN_POLICY_OPTIONS"
              :key="option.id"
              class="group-settings-radio"
              :class="{ active: shownJoinPolicy === option.id }"
            >
              <UiRadio as-child><input
                type="radio"
                name="online-group-join-policy"
                :value="option.id"
                :checked="shownJoinPolicy === option.id"
                :disabled="!canSetJoinPolicy || savingJoinPolicy"
                @change="chooseJoinPolicy(option.id)"
              /></UiRadio>
              <span class="group-settings-radio-copy">
                <strong>{{ $t(option.label) }}</strong>
                <small>{{ $t(option.hint) }}</small>
              </span>
            </label>
          </div>
          <p v-if="joinPolicyError" class="group-settings-error">{{ joinPolicyError }}</p>
          <p v-else-if="!canSetJoinPolicy" class="group-settings-hint">{{ $t('onlineGroups.joinPolicyOwnerOnly') }}</p>
        </section>

        <section class="group-settings-section">
          <div class="group-settings-reminders">
            <h3>{{ $t('onlineGroups.messageReminders') }}</h3>
            <UiSwitch
              :aria-label="$t('onlineGroups.messageReminders')"
              :model-value="messageReminders ?? true"
              :disabled="messageReminders === null || savingMessageReminders"
              @update:model-value="saveMessageReminders"
            />
          </div>
          <p v-if="messageRemindersError" class="group-settings-error" role="alert">{{ messageRemindersError }}</p>
        </section>

        <section class="group-settings-danger">
          <h3>{{ $t('onlineGroups.groupManagement') }}</h3>
          <UiButton variant="destructive" size="sm" v-if="isOwner" type="button" class="danger" @click="emit('delete-group')">
            {{ $t('onlineGroups.deleteGroup') }}
          </UiButton>
          <UiButton variant="destructive" size="sm" v-else type="button" @click="emit('leave-group')">
            {{ $t('onlineGroups.leave') }}
          </UiButton>
        </section>
      </div>
    </section>
  </Transition>
</template>

<style scoped>
@reference '../../../../tailwind.css';

/*
 * Right-hand drawer. Its slot in the chat panel fixes where it sits; the look
 * is decided here. The canvas is laid under the panel tint because
 * --app-panel is ~92% alpha: without the opaque base, chat text scrolled
 * behind the drawer would ghost through it.
 */
.group-settings-drawer {
  display: flex;
  flex-direction: column;
  width: 100%;
  height: 100%;
  min-height: 0;
  overflow: hidden;
  border-left: 1px solid color-mix(in srgb, var(--app-border-strong) 76%, transparent);
  @apply bg-background;
  background-image: linear-gradient(var(--app-panel), var(--app-panel));
  box-shadow: none;
  @apply text-foreground;
  /* The slot around the drawer lets clicks through to the chat; the drawer takes them back. */
  pointer-events: auto;
}
@media (prefers-reduced-motion: no-preference) {
  .group-drawer-enter-active {
    transition: transform 0.24s cubic-bezier(0.22, 1, 0.36, 1), opacity 0.2s ease;
  }
  .group-drawer-leave-active {
    transition: transform 0.18s ease-in, opacity 0.16s ease;
  }
  .group-drawer-enter-from,
  .group-drawer-leave-to {
    opacity: 0;
    transform: translateX(32px);
  }
}
.group-settings-head {
  flex: 0 0 auto;
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  padding: 11px 14px 11px 18px;
  border-bottom: 1px solid var(--app-border);
}
.group-settings-head > div {
  display: flex;
  align-items: center;
  gap: 8px;
  min-width: 0;
}
.group-settings-head strong {
  @apply text-ui-caption;
}
.group-settings-icon {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 25px;
  height: 25px;
  @apply rounded-sm;
  background: color-mix(in srgb, var(--app-accent-soft) 62%, transparent);
  @apply text-[length:14px];
}
.group-settings-head button {
  display: inline-flex;
  width: 28px;
  @apply cursor-pointer;
}
.group-settings-body {
  display: flex;
  /* Only the body scrolls; the head with its close button stays put. */
  flex: 1;
  min-height: 0;
  overflow-y: auto;
  flex-direction: column;
  gap: 15px;
  padding: 14px 18px 18px;
}
.group-settings-summary {
  display: flex;
  flex-wrap: wrap;
  gap: 5px;
}
.group-settings-summary span {
  padding: 2px 7px;
  @apply rounded-[999px] [background:var(--app-panel-muted)] text-(--app-text-faint) text-ui-caption; corner-shape: round;
}
.group-settings-section,
.group-settings-danger {
  display: flex;
  flex-direction: column;
  gap: 9px;
}
.group-settings-section h3,
.group-settings-danger h3 {
  margin: 0;
  @apply text-ui-caption text-muted-foreground;
}
.group-settings-form {
  display: flex;
  flex-direction: column;
  gap: 9px;
}
.group-settings-row {
  display: grid;
  grid-template-columns: 66px minmax(0, 1fr);
  align-items: start;
  gap: 10px;
}
.group-settings-reminders {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
}
.group-settings-row :deep(.ui-icon-picker-trigger) {
  width:100%; min-width:0; height:36px; min-height:36px;
  justify-content:space-between; padding:0 10px;
}
.group-settings-row .group-settings-field input { height:36px; min-height:36px; }
.group-settings-field {
  display: flex;
  flex: 1;
  flex-direction: column;
  gap: 8px;
  min-width: 0;
}
.group-settings-field.compact {
  flex: 0 0 64px;
}
.group-settings-field > span {
  line-height:18px;
  @apply text-(--app-text-faint) text-ui-caption;
}
.group-settings-field input,
.group-settings-field textarea {
  width: 100%;
}
.group-settings-field input:disabled,
.group-settings-field textarea:disabled {
  opacity: 0.72;
  @apply cursor-default;
}
.group-settings-field textarea {
  resize: vertical;
}
.group-settings-error {
  margin: 0;
  @apply text-(--app-danger) text-ui-caption;
}
.group-settings-save {
  display: flex;
  justify-content: flex-end;
}
.group-settings-save button,
.group-settings-danger button {
  @apply cursor-pointer;
}
.group-settings-save button:disabled {
  opacity: 0.45;
  @apply cursor-not-allowed;
}
.group-settings-hint {
  margin: 0;
  @apply text-(--app-text-faint) text-ui-caption;
  line-height: 1.5;
}
/* Who may join: three choices, each a row with its own explanation. */
.group-settings-radios {
  display: flex;
  flex-direction: column;
  gap: 5px;
}
.group-settings-radio {
  display: flex;
  align-items: flex-start;
  gap: 9px;
  padding: 8px 9px;
  border: 1px solid var(--app-border);
  @apply rounded-[var(--ui-radius-control)] cursor-pointer;
  transition: border-color 0.16s ease, background 0.16s ease;
}
.group-settings-radio:hover {
  border-color: var(--app-border-strong);
}
.group-settings-radio.active {
  border-color: color-mix(in srgb, var(--app-accent-strong) 56%, transparent);
  background: color-mix(in srgb, var(--app-accent-strong) 8%, var(--app-panel));
}
/* Read-only for everyone but the owner: no press feedback, only the choice shown. */
.group-settings-radios.locked .group-settings-radio {
  @apply cursor-default;
}
.group-settings-radios.locked .group-settings-radio:hover {
  border-color: var(--app-border);
}
.group-settings-radio input {
  margin-top: 1px;
}
.group-settings-radio-copy {
  display: flex;
  flex-direction: column;
  gap: 2px;
  min-width: 0;
}
.group-settings-radio-copy strong {
  @apply text-ui-caption;
  font-weight: 650;
}
.group-settings-radio-copy small {
  @apply text-(--app-text-faint) text-ui-caption;
  line-height: 1.45;
}
.group-settings-danger {
  padding-top: 14px;
  border-top: 1px solid var(--app-border);
}
.group-settings-danger button {
  align-self: flex-start;
}
</style>
