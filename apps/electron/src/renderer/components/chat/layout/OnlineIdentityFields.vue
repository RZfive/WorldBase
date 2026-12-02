<script setup lang="ts">
import UiIconText from '../../ui/icon/UiIconText.vue'
import UiButton from '../../ui/button/Button.vue'
import UiInput from '../../ui/input/Input.vue'
import { ref } from 'vue'
import { normalizeUiIcon } from '../../../lib/ui-icons'
import type { OnlineIdentityDraft } from './online-group-profile'
import {
  ONLINE_GROUP_AVATARS,
  ONLINE_GROUP_BACKGROUNDS,
  ONLINE_GROUP_MAX_TAGS,
  ONLINE_GROUP_TAG_PRESETS,
  onlineGroupBackgroundGradient,
  toggleIdentityTag
} from './online-group-profile'

/**
 * The four things a person shows as in a group: name, avatar, background and
 * tags. Every identity editor is built from these fields; the dialogs around
 * them differ, and each owns its own.
 */
const props = defineProps<{
  modelValue: OnlineIdentityDraft
  disabled?: boolean
}>()

const emit = defineEmits<{
  (e: 'update:modelValue', value: OnlineIdentityDraft): void
}>()

const tagDraft = ref('')

function set (patch: Partial<OnlineIdentityDraft>): void {
  if (props.disabled) return
  emit('update:modelValue', { ...props.modelValue, ...patch })
}

function setName (event: Event): void {
  set({ displayName: (event.target as HTMLInputElement).value })
}

function setCustomAvatar (event: Event): void {
  set({ avatar: (event.target as HTMLInputElement).value })
}

function toggleTag (tag: string): void {
  set({ tags: toggleIdentityTag(props.modelValue.tags, tag) })
}

function addTag (): void {
  const tag = tagDraft.value.trim().slice(0, 16)
  if (!tag) return
  if (!props.modelValue.tags.includes(tag)) {
    set({ tags: [...props.modelValue.tags, tag].slice(0, ONLINE_GROUP_MAX_TAGS) })
  }
  tagDraft.value = ''
}
</script>

<template>
  <label class="identity-field">
    <span>{{ $t('onlineGroups.displayName') }}</span>
    <UiInput as-child><input :value="modelValue.displayName" maxlength="80" :disabled="disabled" @input="setName" /></UiInput>
  </label>
  <div class="identity-field">
    <span>{{ $t('onlineGroups.avatar') }}</span>
    <div class="identity-option-row">
      <UiButton variant="ghost" size="row"
        v-for="avatar in ONLINE_GROUP_AVATARS"
        :key="avatar"
        type="button"
        class="identity-choice avatar"
        :class="{ active: normalizeUiIcon(modelValue.avatar) === avatar }"
        :disabled="disabled"
        @click="set({ avatar })"
      ><UiIconText :text="avatar" /></UiButton>
      <UiInput as-child><input
        class="identity-choice-input"
        :value="normalizeUiIcon(modelValue.avatar).startsWith('svg:') ? '' : modelValue.avatar"
        maxlength="40"
        :disabled="disabled"
        :placeholder="$t('onlineGroups.customAvatar')"
        @input="setCustomAvatar"
      /></UiInput>
    </div>
  </div>
  <div class="identity-field">
    <span>{{ $t('onlineGroups.background') }}</span>
    <div class="identity-option-row">
      <UiButton variant="ghost" size="row"
        v-for="item in ONLINE_GROUP_BACKGROUNDS"
        :key="item.id"
        type="button"
        class="identity-swatch"
        :class="{ active: modelValue.background === item.id }"
        :style="{ background: onlineGroupBackgroundGradient(item.id) }"
        :title="item.label"
        :disabled="disabled"
        @click="set({ background: item.id })"
      />
    </div>
  </div>
  <div class="identity-field">
    <span>{{ $t('onlineGroups.tags') }}</span>
    <div class="identity-option-row">
      <UiButton variant="ghost" size="row"
        v-for="tag in ONLINE_GROUP_TAG_PRESETS"
        :key="tag"
        type="button"
        class="identity-choice"
        :class="{ active: modelValue.tags.includes(tag) }"
        :disabled="disabled"
        @click="toggleTag(tag)"
      >{{ tag }}</UiButton>
    </div>
    <div class="identity-tag-custom">
      <UiInput as-child><input
        v-model="tagDraft"
        maxlength="16"
        :disabled="disabled"
        :placeholder="$t('onlineGroups.tagPlaceholder')"
        @keydown.enter.prevent="addTag"
      /></UiInput>
      <UiButton variant="secondary" size="sm" type="button" :disabled="disabled || !tagDraft.trim()" @click="addTag">＋</UiButton>
    </div>
    <div v-if="modelValue.tags.length" class="identity-option-row">
      <UiButton variant="ghost" size="row"
        v-for="tag in modelValue.tags"
        :key="tag"
        type="button"
        class="identity-choice selected"
        :disabled="disabled"
        @click="toggleTag(tag)"
      >
        {{ tag }} <span aria-hidden="true">×</span>
      </UiButton>
    </div>
  </div>
</template>

<style scoped>
@reference '../../../../tailwind.css';

.identity-field {
  display: flex;
  flex-direction: column;
  gap: 8px;
  min-width: 0;
}
.identity-field > span {
  @apply text-(--app-text-faint) text-ui-caption;
  font-weight: 650;
  letter-spacing: normal;
  @apply uppercase;
}
.identity-field input {
  width: 100%;
}
.identity-field input:disabled,
.identity-option-row button:disabled {
  opacity: 0.6;
  @apply cursor-not-allowed;
}
.identity-option-row {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 6px;
}
.identity-choice {
  min-width: 30px;
  height: 30px;
  padding: 0 7px;
  @apply cursor-pointer;
}
.identity-choice.active {
  @apply text-(--app-accent-strong);
}
/* Avatar choices share the same stroke SVG treatment as the shell. */
.identity-choice.selected {
  height: 25px;
  min-width: 0;
  padding: 0 7px;
}
.identity-choice.selected span {
  margin-left: 3px;
  @apply text-(--app-text-faint);
}
.identity-choice-input {
  width: 92px;
  flex: 1 1 92px;
  min-width: 72px;
}
.identity-swatch {
  width: 34px;
  height: 26px;
  padding: 0;
  @apply cursor-pointer;
}
.identity-tag-custom {
  display: flex;
  align-items: center;
  gap: 6px;
}
.identity-tag-custom > button {
  width: 30px;
  flex: 0 0 30px;
  @apply cursor-pointer;
}
.identity-tag-custom > button:disabled {
  opacity: 0.42;
  @apply cursor-not-allowed;
}
</style>
