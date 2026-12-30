<script setup lang="ts">
import UiIcon from '../../ui/icon/UiIcon.vue'
import UiIconText from '../../ui/icon/UiIconText.vue'
import UiButton from '../../ui/button/Button.vue'
import { computed } from 'vue'
import type { OnlineGroupBackground } from '../../../../shared/online-group-types.js'
import {
  onlineGroupBackgroundGradient,
  profileInitial
} from './online-group-profile'

interface IdentityProfile {
  displayName: string
  avatar?: string
  background?: OnlineGroupBackground
  tags?: string[]
}

const props = defineProps<{
  profile: IdentityProfile
  editable?: boolean
  compact?: boolean
  tone?: 'profile' | 'plain' | 'list'
  badge?: string
  badgeKind?: 'you' | 'owner' | 'admin' | 'agent'
  presence?: 'online' | 'offline'
  /**
   * Member list only: the whole card folds the Agents this human brought
   * along. `agentCount` labels the fold; `expanded` is its controlled state.
   */
  toggleable?: boolean
  agentCount?: number
  expanded?: boolean
}>()

const emit = defineEmits<{
  (e: 'edit'): void
  (e: 'toggle'): void
}>()

const editOnAvatar = computed(() => Boolean(props.editable) && props.tone === 'list')
const editOnClick = computed(() => Boolean(props.editable) && !props.toggleable && props.tone !== 'list')
const avatarEditable = computed(() => editOnAvatar.value || editOnClick.value)

const background = computed(() => props.tone === 'list' ? 'transparent' : props.tone === 'plain' ? 'var(--ui-field)' : onlineGroupBackgroundGradient(props.profile.background))
const avatarText = computed(() => props.profile.avatar?.trim() || profileInitial(props.profile.displayName))
const visibleTags = computed(() => (props.profile.tags || []).slice(0, props.compact ? 2 : 4))
const extraTagCount = computed(() => Math.max(0, (props.profile.tags || []).length - visibleTags.value.length))

function onAvatarClick (event: MouseEvent): void {
  if (!avatarEditable.value) return
  event.stopPropagation()
  emit('edit')
}
</script>

<template>
  <div
    class="identity-card"
    :class="{
      compact: props.compact,
      list: props.tone === 'list',
      plain: props.tone === 'plain',
      toggleable: props.toggleable,
      folded: props.toggleable && !props.expanded
    }"
    :style="{ background }"
    :role="props.toggleable ? 'button' : undefined"
    :tabindex="props.toggleable ? 0 : undefined"
    :aria-expanded="props.toggleable ? Boolean(props.expanded) : undefined"
    @click="props.toggleable && emit('toggle')"
    @keydown.enter.self.prevent="props.toggleable && emit('toggle')"
    @keydown.space.self.prevent="props.toggleable && emit('toggle')"
  >
    <span class="identity-avatar-wrap">
      <component
        :is="avatarEditable ? 'button' : 'span'"
        class="identity-avatar"
        :class="{ 'identity-avatar-edit': editOnAvatar }"
        :style="props.tone === 'list' ? {background: onlineGroupBackgroundGradient(props.profile.background)} : undefined"
        :type="avatarEditable ? 'button' : undefined"
        :title="avatarEditable ? $t('onlineGroups.editIdentity') : props.tone === 'list' ? props.profile.displayName : undefined"
        :aria-label="editOnAvatar ? $t('onlineGroups.editIdentity') : undefined"
        @click="onAvatarClick"
      >
        <img v-if="avatarText.startsWith('data:image/')" :src="avatarText" alt="" />
        <span v-else><UiIconText :text="avatarText" /></span>
        <span v-if="editOnAvatar" class="identity-avatar-pencil" aria-hidden="true"><UiIcon name="pencil" /></span>
      </component>
      <span v-if="props.tone === 'list' && props.presence" class="identity-status-dot" :class="props.presence"
        role="img" :aria-label="$t(`onlineGroups.${props.presence}`)" :title="$t(`onlineGroups.${props.presence}`)" />
    </span>
    <div class="identity-main">
      <div class="identity-name-row">
        <component
          :is="editOnClick ? 'button' : 'span'"
          class="identity-name"
          :type="editOnClick ? 'button' : undefined"
          :title="props.tone === 'list' ? props.profile.displayName : editOnClick ? $t('onlineGroups.editIdentity') : undefined"
          @click="editOnClick && emit('edit')"
        >{{ props.profile.displayName }}</component>
        <span v-if="props.badge" class="identity-badge" :class="props.badgeKind">{{ props.badge }}</span>
        <span v-if="props.tone === 'list' && visibleTags.length" class="identity-list-tag" :title="(props.profile.tags || []).join(' · ')">{{ visibleTags[0] }}</span>
        <span v-if="props.presence && props.tone !== 'list'" class="identity-presence" :class="props.presence">
          <span aria-hidden="true" />
          {{ $t(`onlineGroups.${props.presence}`) }}
        </span>
      </div>

      <div v-if="props.tone !== 'list' && (visibleTags.length || (props.editable && !props.toggleable))" class="identity-tags">
        <span v-for="tag in visibleTags" :key="tag" class="identity-tag">{{ tag }}</span>
        <span v-if="extraTagCount > 0" class="identity-tag more">+{{ extraTagCount }}</span>
        <span v-if="props.editable && !props.toggleable && visibleTags.length === 0" class="identity-tag add">{{ $t('onlineGroups.addTags') }}</span>
      </div>
    </div>
    <!-- Fold affordance: how many Agents hang off this human, and which way they go. -->
    <span v-if="props.toggleable" class="identity-fold">
      <span v-if="props.agentCount" class="identity-fold-count" :aria-label="`${props.agentCount} ${$t('onlineGroups.agentBadge')}`" :title="`${props.agentCount} ${$t('onlineGroups.agentBadge')}`"><UiIcon name="bot" />{{ props.agentCount }}</span>
      <svg
        class="identity-fold-caret"
        width="10"
        height="10"
        viewBox="0 0 16 16"
        fill="none"
        stroke="currentColor"
        stroke-width="1.8"
        stroke-linecap="round"
        stroke-linejoin="round"
      >
        <path d="M4.5 6.25L8 9.75l3.5-3.5" />
      </svg>
    </span>
    <UiButton variant="ghost" size="icon-xs"
      v-if="props.editable && props.tone !== 'list'"
      type="button"
      class="identity-edit-hint"
      :title="$t('onlineGroups.editIdentity')"
      :aria-label="$t('onlineGroups.editIdentity')"
      @click.stop="emit('edit')"
    ><UiIcon name="pencil" /></UiButton>
  </div>
</template>

<style scoped>
@reference '../../../../tailwind.css';

.identity-card {
  display: flex;
  align-items: center;
  gap: 10px;
  min-width: 0;
  padding: 9px 10px;
  border: 1px solid color-mix(in srgb, var(--app-border-strong) 75%, transparent);
  @apply rounded-[var(--ui-radius-card)] text-(--app-text-strong);
  box-shadow: none;
}
.identity-card.compact {
  gap: 8px;
  padding: 7px 8px;
  @apply rounded-[var(--ui-radius-control)];
}
/* Fold trigger (member list). The card reads as one pressable row: the pencil
   inside stays an independent button, so the click that folds never reaches it. */
.identity-card.toggleable {
  user-select: none;
  @apply cursor-pointer;
  transition: border-color 0.16s ease, box-shadow 0.16s ease;
}
.identity-card.toggleable:hover {
  border-color: rgba(255, 255, 255, 0.42);
  box-shadow: none;
}
.identity-card.toggleable:focus-visible {
  outline: 2px solid var(--ui-focus);
  outline-offset: 2px;
}
.identity-fold {
  display: inline-flex;
  align-items: center;
  gap: 2px;
  flex: 0 0 auto;
  @apply text-inherit;
}
.identity-fold-count {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  min-width: 19px;
  height: 17px;
  padding: 0 5px;
  @apply rounded-[999px]; corner-shape: round;
  background: rgba(255, 255, 255, 0.19);
  @apply text-ui-caption font-bold;
  font-variant-numeric: tabular-nums;
}
.identity-fold-caret {
  opacity: 0.78;
  transition: transform 0.16s ease;
}
.identity-card.folded .identity-fold-caret {
  transform: rotate(-90deg);
}
.identity-avatar-wrap {
  position: relative;
  display: inline-flex;
  flex: 0 0 auto;
}
.identity-status-dot {
  position: absolute;
  right: -1px;
  bottom: -1px;
  width: 9px;
  height: 9px;
  border: 2px solid var(--ui-surface);
  border-radius: 50%;
  corner-shape: round;
  background: var(--ui-muted);
  pointer-events: none;
}
.identity-status-dot.online { background: #27a768; }
.identity-avatar {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 40px;
  height: 40px;
  flex: 0 0 40px;
  padding: 0;
  border: 1px solid rgba(255, 255, 255, 0.22);
  @apply rounded-md;
  background: rgba(255, 255, 255, 0.22);
  @apply text-inherit;
  cursor: inherit;
  font: inherit;
  @apply text-[length:21px];
  overflow: hidden;
  backdrop-filter: none;
}
.compact .identity-avatar {
  width: 30px;
  height: 30px;
  flex-basis: 30px;
  @apply rounded-[var(--ui-radius-control)] text-[length:16px];
}
button.identity-avatar {
  @apply cursor-pointer;
}
.identity-avatar img {
  width: 100%;
  height: 100%;
  object-fit: cover;
}
.identity-avatar-edit {
  position: relative;
}
.identity-avatar-pencil {
  position: absolute;
  inset: 0;
  display: grid;
  place-items: center;
  background: color-mix(in srgb, var(--ui-surface) 85%, transparent);
  color: var(--ui-ink);
  opacity: 0;
  transition: opacity 0.16s ease;
}
.identity-avatar-edit:hover .identity-avatar-pencil,
.identity-avatar-edit:focus-visible .identity-avatar-pencil {
  opacity: 1;
}
.identity-main {
  display: flex;
  flex: 1;
  flex-direction: column;
  gap: 4px;
  min-width: 0;
}
.identity-name-row {
  display: flex;
  align-items: center;
  gap: 6px;
  min-width: 0;
}
.identity-name {
  min-width: 0;
  overflow: hidden;
  padding: 0;
  border: none;
  background: transparent;
  @apply text-inherit;
  cursor: inherit;
  font: inherit;
  @apply text-ui-caption;
  font-weight: 750;
  @apply text-left text-ellipsis whitespace-nowrap;
}
button.identity-name {
  @apply cursor-pointer;
}
.compact .identity-name {
  @apply text-ui-caption;
}
.identity-badge {
  flex: 0 0 auto;
  padding: 1px 6px;
  @apply rounded-[999px]; corner-shape: round;
  background: rgba(255, 255, 255, 0.19);
  @apply text-inherit text-ui-caption;
  font-weight: 650;
}
.identity-badge.owner {
  background: color-mix(in srgb, #f0b43c 24%, rgba(255, 255, 255, 0.16));
}
.identity-badge.admin {
  background: color-mix(in srgb, var(--ui-accent-ink) 24%, rgba(255, 255, 255, 0.16));
}
.identity-presence {
  display: inline-flex;
  align-items: center;
  gap: 3px;
  flex: 0 0 auto;
  color: color-mix(in srgb, var(--app-text-strong) 70%, transparent);
  @apply text-ui-caption font-semibold;
}
.identity-presence > span {
  width: 5px;
  height: 5px;
  @apply rounded-[50%] [background:var(--app-text-faint)]; corner-shape: round;
}
.identity-presence.online {
  @apply text-[#8de2ad];
}
.identity-presence.online > span {
  background: #3bb273;
  box-shadow: none;
}
.identity-tags {
  display: flex;
  align-items: center;
  gap: 4px;
  overflow: hidden;
}
.identity-tag {
  max-width: 92px;
  overflow: hidden;
  padding: 1px 6px;
  @apply rounded-[999px]; corner-shape: round;
  background: rgba(255, 255, 255, 0.18);
  color: color-mix(in srgb, var(--app-text-strong) 86%, transparent);
  @apply text-ui-caption text-ellipsis whitespace-nowrap;
}
.identity-tag.more,
.identity-tag.add {
  color: color-mix(in srgb, var(--app-text-strong) 70%, transparent);
}
.identity-edit-hint {
  flex: 0 0 auto;
  @apply cursor-pointer;
}
/* On a fold trigger the pencil is the only way in to identity editing, so it
   gets its own hit area to read as a separate control from the card. */
.toggleable .identity-edit-hint {
  display: inline-flex;
  width: 20px;
  transition: background 0.16s ease, color 0.16s ease;
}
.toggleable .identity-edit-hint:hover {
  @apply text-inherit;
}

.identity-card.plain { border:0; border-radius: var(--ui-radius-control); padding:12px; }
.identity-card.plain .identity-avatar { border:0; background:var(--ui-surface); color:var(--ui-ink); border-radius: var(--ui-radius-control); }
.identity-card.plain .identity-tag { background:transparent; border:0; padding-left:0; color:var(--ui-muted); }
.identity-card.plain .identity-edit-hint { width:28px; height:28px; padding:0; background:transparent; }
.identity-card.list { min-height:48px; border:0; padding:8px 4px; border-radius:var(--ui-radius-control); gap:8px; transition:background-color 180ms ease; }
.identity-card.list:hover { background:var(--ui-field) !important; }
.identity-card.list .identity-avatar { width:32px; height:32px; flex-basis:32px; border:0; font-size:16px; }
.identity-card.list .identity-main { gap:0; }
.identity-card.list .identity-name-row { flex-wrap:nowrap; gap:5px; }
.identity-card.list .identity-name { flex:0 1 auto; font-size:14px; line-height:20px; font-weight:600; }
.identity-card.list .identity-badge { font-size:10px; line-height:16px; padding:0 5px; background:var(--ui-field); color:var(--ui-muted); font-weight:500; }
.identity-list-tag { flex:0 1 auto; min-width:0; max-width:64px; overflow:hidden; text-overflow:ellipsis; white-space:nowrap; font-size:10px; color:var(--ui-muted); }
.identity-card.list .identity-fold { gap:3px; font-size:10px; color:var(--ui-muted); }
.identity-card.list .identity-fold-count { gap:3px; background:transparent; padding:0; min-width:10px; font-size:10px; font-weight:500; }
.identity-card.list .identity-fold-count :deep(svg) { width:13px; height:13px; flex-shrink:0; }
.identity-card .identity-edit-hint, .identity-card .identity-edit-hint:hover { width:24px; min-width:24px; height:24px; min-height:24px; padding:0; border:0; background:transparent; box-shadow:none; color:var(--ui-muted); }
.identity-card .identity-edit-hint:hover { color:var(--ui-accent-ink); }

</style>
