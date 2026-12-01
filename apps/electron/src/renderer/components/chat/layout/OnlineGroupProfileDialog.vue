<script setup lang="ts">
import { computed, onBeforeUnmount, reactive, ref, watch } from 'vue'
import { useI18n } from 'vue-i18n'
import type {
  OnlineGroup,
  OnlineGroupBackground,
  OnlineGroupIdentity,
  OnlineGroupMember
} from '../../../../shared/online-group-types.js'
import OnlineIdentityCard from './OnlineIdentityCard.vue'
import OnlineIdentityFields from './OnlineIdentityFields.vue'
import type { OnlineIdentityDraft } from './online-group-profile'

/**
 * What the pencil on one's own card in the member list opens: this person's
 * card in the group, and, for the owner, who the admins are. It is its own
 * dialog on purpose: the LAN discovery and group-finding controls live in the
 * "join group" dialog and have no business here.
 */
const props = defineProps<{
  open: boolean
  group: OnlineGroup | null
  identity: OnlineGroupIdentity | null
}>()

const emit = defineEmits<{
  (e: 'close'): void
  /** The card or an admin role changed; the group needs to be read again. */
  (e: 'changed'): void
}>()

const { t } = useI18n()
const api = window.electronAPI!

const EMPTY_GROUP: OnlineGroup = {
  id: '', name: '', description: '', ownerPeerId: '', ownerName: '', accessRole: 'member',
  joinPolicy: 'approval', createdAt: '', updatedAt: '', members: [], messages: [], delegations: []
}
const group = computed<OnlineGroup>(() => props.group || EMPTY_GROUP)

const draft = reactive<OnlineIdentityDraft>({ displayName: '', avatar: '', background: 'aurora', tags: [] })
const saving = ref(false)
const roleBusyPeerId = ref('')
const error = ref('')
const notice = ref('')

const selfPeerId = computed(() => props.identity?.instanceId || '')
const isOwner = computed(() => Boolean(selfPeerId.value && group.value.ownerPeerId === selfPeerId.value))
const humans = computed<OnlineGroupMember[]>(() => group.value.members.filter(member => member.kind === 'human'))
/** Admins first, everyone else after, in the order the roster lists them. */
const people = computed<OnlineGroupMember[]>(() => [...humans.value].sort((left, right) => (
  Number(right.accessRole === 'admin') - Number(left.accessRole === 'admin')
)))
/** Everyone but the owner: the people the owner can make an admin. */
const candidates = computed<OnlineGroupMember[]>(() => (
  people.value.filter(member => member.peerId !== group.value.ownerPeerId)
))
const admins = computed<OnlineGroupMember[]>(() => (
  humans.value.filter(member => member.accessRole === 'admin')
))
const isSelfAdmin = computed(() => group.value.accessRole === 'admin')
const changed = computed(() => {
  const identity = props.identity
  if (!identity) return false
  return draft.displayName.trim() !== identity.displayName
    || draft.avatar !== (identity.avatar || '')
    || draft.background !== (identity.background || 'aurora')
    || JSON.stringify(draft.tags) !== JSON.stringify(identity.tags || [])
})

/** Starts from what is saved, not from what was last typed. */
function seed (): void {
  const identity = props.identity
  draft.displayName = identity?.displayName || ''
  draft.avatar = identity?.avatar || ''
  draft.background = identity?.background || 'aurora'
  draft.tags = [...(identity?.tags || [])]
  error.value = ''
  notice.value = ''
}

// The group and identity objects are replaced on every catalog refresh, so
// the draft follows only the dialog opening and the group it was opened for;
// a refresh while it is open must not wipe what is being typed.
watch([() => props.open, () => props.group?.id], ([open]) => {
  if (open) seed()
}, { immediate: true })

function errorMessage (value: unknown): string {
  return value instanceof Error ? value.message : String(value)
}

/**
 * Folds the editor's draft back into the card draft. Written out rather than
 * as `v-model` on the draft: that assigns a fresh plain object over the
 * reactive one, and the card would stop following the edits.
 */
function patchDraft (value: OnlineIdentityDraft): void {
  Object.assign(draft, value)
}

async function save (): Promise<void> {
  if (saving.value || !props.group) return
  if (!draft.displayName.trim()) {
    error.value = t('onlineGroups.nameRequired')
    return
  }
  saving.value = true
  error.value = ''
  try {
    // Electron's bridge structured-clones its arguments and rejects the Proxy
    // a Vue reactive value is, so only plain data goes across.
    await api.saveOnlineGroupIdentity({
      displayName: draft.displayName.trim(),
      avatar: draft.avatar,
      background: draft.background,
      tags: [...draft.tags]
    })
    emit('changed')
    emit('close')
  } catch (caught) {
    error.value = errorMessage(caught)
  } finally {
    saving.value = false
  }
}

async function toggleAdmin (member: OnlineGroupMember): Promise<void> {
  if (!props.group || !isOwner.value || roleBusyPeerId.value) return
  const accessRole = member.accessRole === 'admin' ? 'member' : 'admin'
  roleBusyPeerId.value = member.peerId
  error.value = ''
  try {
    await api.setOnlineGroupMemberAccessRole(props.group.id, member.peerId, accessRole)
    notice.value = t(accessRole === 'admin' ? 'onlineGroups.adminSet' : 'onlineGroups.adminUnset', {
      name: member.peerName
    })
    emit('changed')
  } catch (caught) {
    error.value = errorMessage(caught)
  } finally {
    roleBusyPeerId.value = ''
  }
}

function memberProfile (member: OnlineGroupMember): {
  displayName: string
  avatar?: string
  background?: OnlineGroupBackground
  tags?: string[]
} {
  return {
    displayName: member.peerName,
    avatar: member.avatar,
    background: member.background,
    tags: member.tags
  }
}

function onKeydown (event: KeyboardEvent): void {
  if (event.key === 'Escape' && props.open && !saving.value) emit('close')
}

if (typeof window !== 'undefined') {
  window.addEventListener('keydown', onKeydown)
  onBeforeUnmount(() => window.removeEventListener('keydown', onKeydown))
}
</script>

<template>
  <Teleport to="body">
    <div v-if="props.open && props.group" class="group-profile-backdrop" @click.self="emit('close')">
      <section
        class="group-profile-dialog"
        role="dialog"
        aria-modal="true"
        :aria-label="$t('onlineGroups.profileTitle')"
      >
        <header class="group-profile-head">
          <div>
            <strong>{{ $t('onlineGroups.profileTitle') }}</strong>
            <small>{{ $t('onlineGroups.profileScope', { group: group.name }) }}</small>
          </div>
          <button type="button" :aria-label="$t('common.close')" @click="emit('close')">✕</button>
        </header>

        <p v-if="error" class="group-profile-banner error">{{ error }}</p>
        <p v-else-if="notice" class="group-profile-banner notice">{{ notice }}</p>

        <div class="group-profile-body">
          <section class="group-profile-section">
            <h3>{{ $t('onlineGroups.profileCard') }}</h3>
            <!-- The card as the group will show it, following every edit. -->
            <OnlineIdentityCard :profile="draft" />
            <OnlineIdentityFields :model-value="draft" :disabled="saving" @update:model-value="patchDraft" />
            <p class="group-profile-hint">{{ $t('onlineGroups.profileSharedHint') }}</p>
            <div class="group-profile-actions">
              <button type="button" :disabled="saving" @click="emit('close')">{{ $t('common.cancel') }}</button>
              <button class="primary" type="button" :disabled="saving || !changed" @click="save">
                {{ saving ? $t('onlineGroups.saving') : $t('common.save') }}
              </button>
            </div>
          </section>

          <section class="group-profile-section">
            <div class="group-profile-section-head">
              <h3>{{ $t('onlineGroups.admins') }}</h3>
              <span v-if="isSelfAdmin" class="group-profile-self-role">{{ $t('onlineGroups.youAreAdmin') }}</span>
            </div>
            <p class="group-profile-hint">
              {{ isOwner ? $t('onlineGroups.adminOwnerHint') : $t('onlineGroups.adminMemberHint') }}
            </p>
            <template v-if="isOwner">
              <div v-for="member in candidates" :key="member.id" class="group-profile-member">
                <OnlineIdentityCard
                  compact
                  :profile="memberProfile(member)"
                  :badge="member.accessRole === 'admin' ? $t('onlineGroups.roleAdmin') : undefined"
                  badge-kind="admin"
                />
                <button
                  type="button"
                  :class="{ active: member.accessRole === 'admin' }"
                  :disabled="Boolean(roleBusyPeerId)"
                  @click="toggleAdmin(member)"
                >
                  {{ member.accessRole === 'admin' ? $t('onlineGroups.unsetAdmin') : $t('onlineGroups.setAdmin') }}
                </button>
              </div>
              <p v-if="candidates.length === 0" class="group-profile-hint">{{ $t('onlineGroups.noOtherMembers') }}</p>
            </template>
            <p v-else class="group-profile-admin-list">
              {{ admins.length ? admins.map(member => member.peerName).join(' · ') : $t('onlineGroups.noAdmins') }}
            </p>
          </section>
        </div>
      </section>
    </div>
  </Teleport>
</template>

<style scoped>
.group-profile-backdrop {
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
.group-profile-dialog {
  display: flex;
  flex-direction: column;
  width: min(480px, 100%);
  max-height: min(720px, 92vh);
  overflow: hidden;
  border: 1px solid color-mix(in srgb, var(--app-border-strong) 78%, transparent);
  border-radius: 18px;
  background: var(--app-panel);
  box-shadow: 0 26px 80px rgba(5, 13, 23, 0.4);
  color: var(--app-text);
}
.group-profile-head {
  display: flex;
  flex: 0 0 auto;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  padding: 13px 15px 13px 18px;
  border-bottom: 1px solid var(--app-border);
}
.group-profile-head > div {
  display: flex;
  flex-direction: column;
  gap: 2px;
  min-width: 0;
}
.group-profile-head strong {
  font-size: 0.86rem;
}
.group-profile-head small {
  overflow: hidden;
  color: var(--app-text-faint);
  font-size: 0.7rem;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.group-profile-head button {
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
.group-profile-banner {
  flex: 0 0 auto;
  margin: 0;
  padding: 8px 18px;
  border-bottom: 1px solid var(--app-border);
  font-size: 0.75rem;
}
.group-profile-banner.error {
  background: color-mix(in srgb, var(--app-danger) 12%, transparent);
  color: var(--app-danger);
}
.group-profile-banner.notice {
  background: color-mix(in srgb, var(--app-accent-strong) 10%, transparent);
  color: var(--app-accent-strong);
}
/* Only the body scrolls; the head with its close button stays put. */
.group-profile-body {
  display: flex;
  flex: 1;
  flex-direction: column;
  gap: 16px;
  min-height: 0;
  overflow-y: auto;
  padding: 15px 18px 18px;
}
.group-profile-section {
  display: flex;
  flex-direction: column;
  gap: 10px;
}
.group-profile-section + .group-profile-section {
  padding-top: 15px;
  border-top: 1px solid var(--app-border);
}
.group-profile-section h3 {
  margin: 0;
  color: var(--app-text-muted);
  font-size: 0.75rem;
}
.group-profile-section-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
}
.group-profile-self-role {
  padding: 1px 7px;
  border-radius: 999px;
  background: color-mix(in srgb, #58a6ff 16%, transparent);
  color: var(--app-accent-strong);
  font-size: 0.64rem;
  font-weight: 650;
}
.group-profile-hint {
  margin: 0;
  color: var(--app-text-faint);
  font-size: 0.7rem;
  line-height: 1.5;
}
.group-profile-actions {
  display: flex;
  justify-content: flex-end;
  gap: 7px;
  padding-top: 2px;
}
.group-profile-actions button,
.group-profile-member > button {
  padding: 7px 11px;
  border: 1px solid var(--app-border-strong);
  border-radius: 9px;
  background: var(--app-panel-muted);
  color: var(--app-text);
  cursor: pointer;
  font: inherit;
  font-size: 0.74rem;
}
.group-profile-actions button.primary {
  border-color: var(--app-accent-strong);
  background: var(--app-accent-strong);
  color: var(--app-accent-contrast, #fff);
}
.group-profile-actions button:disabled,
.group-profile-member > button:disabled {
  opacity: 0.45;
  cursor: not-allowed;
}
/* One roster row: the person's card, and the one thing the owner can change about it. */
.group-profile-member {
  display: flex;
  align-items: center;
  gap: 8px;
  min-width: 0;
}
.group-profile-member > :first-child {
  flex: 1;
  min-width: 0;
}
.group-profile-member > button {
  flex: 0 0 auto;
  font-size: 0.7rem;
}
/* Taking a role back reads as the quieter of the two presses. */
.group-profile-member > button.active {
  border-color: var(--app-border);
  background: transparent;
  color: var(--app-text-muted);
}
.group-profile-admin-list {
  margin: 0;
  color: var(--app-text);
  font-size: 0.78rem;
}
</style>
