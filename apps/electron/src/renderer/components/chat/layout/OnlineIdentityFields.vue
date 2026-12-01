<script setup lang="ts">
import { ref } from 'vue'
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
    <input :value="modelValue.displayName" maxlength="80" :disabled="disabled" @input="setName" />
  </label>
  <div class="identity-field">
    <span>{{ $t('onlineGroups.avatar') }}</span>
    <div class="identity-option-row">
      <button
        v-for="avatar in ONLINE_GROUP_AVATARS"
        :key="avatar"
        type="button"
        class="identity-choice avatar"
        :class="{ active: modelValue.avatar === avatar }"
        :disabled="disabled"
        @click="set({ avatar })"
      >{{ avatar }}</button>
      <input
        class="identity-choice-input"
        :value="modelValue.avatar"
        maxlength="8"
        :disabled="disabled"
        :placeholder="$t('onlineGroups.customAvatar')"
        @input="setCustomAvatar"
      />
    </div>
  </div>
  <div class="identity-field">
    <span>{{ $t('onlineGroups.background') }}</span>
    <div class="identity-option-row">
      <button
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
      <button
        v-for="tag in ONLINE_GROUP_TAG_PRESETS"
        :key="tag"
        type="button"
        class="identity-choice"
        :class="{ active: modelValue.tags.includes(tag) }"
        :disabled="disabled"
        @click="toggleTag(tag)"
      >{{ tag }}</button>
    </div>
    <div class="identity-tag-custom">
      <input
        v-model="tagDraft"
        maxlength="16"
        :disabled="disabled"
        :placeholder="$t('onlineGroups.tagPlaceholder')"
        @keydown.enter.prevent="addTag"
      />
      <button type="button" :disabled="disabled || !tagDraft.trim()" @click="addTag">＋</button>
    </div>
    <div v-if="modelValue.tags.length" class="identity-option-row">
      <button
        v-for="tag in modelValue.tags"
        :key="tag"
        type="button"
        class="identity-choice selected"
        :disabled="disabled"
        @click="toggleTag(tag)"
      >
        {{ tag }} <span aria-hidden="true">×</span>
      </button>
    </div>
  </div>
</template>

<style scoped>
.identity-field {
  display: flex;
  flex-direction: column;
  gap: 5px;
  min-width: 0;
}
.identity-field > span {
  color: var(--app-text-faint);
  font-size: 0.68rem;
  font-weight: 650;
  letter-spacing: 0.03em;
  text-transform: uppercase;
}
.identity-field input {
  width: 100%;
  border: 1px solid var(--app-border);
  border-radius: 9px;
  outline: none;
  background: var(--app-input-bg);
  color: var(--app-text);
  font: inherit;
  font-size: 0.82rem;
  padding: 8px 10px;
}
.identity-field input:focus {
  border-color: color-mix(in srgb, var(--app-accent-strong) 48%, var(--app-border));
}
.identity-field input:disabled,
.identity-option-row button:disabled {
  opacity: 0.6;
  cursor: not-allowed;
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
  border: 1px solid var(--app-border);
  border-radius: 8px;
  background: var(--app-panel-muted);
  color: var(--app-text);
  cursor: pointer;
  font: inherit;
  font-size: 0.73rem;
}
.identity-choice:hover:not(:disabled) {
  border-color: var(--app-border-strong);
}
.identity-choice.active {
  border-color: color-mix(in srgb, var(--app-accent-strong) 64%, transparent);
  background: color-mix(in srgb, var(--app-accent-strong) 13%, var(--app-panel));
  color: var(--app-accent-strong);
}
/* The avatar choices show the emoji at full size. */
.identity-choice.avatar {
  font-size: 16px;
}
.identity-choice.selected {
  height: 25px;
  min-width: 0;
  padding: 0 7px;
  border-radius: 999px;
  font-size: 0.68rem;
}
.identity-choice.selected span {
  margin-left: 3px;
  color: var(--app-text-faint);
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
  border: 2px solid transparent;
  border-radius: 8px;
  box-shadow: inset 0 0 0 1px rgba(255, 255, 255, 0.24);
  cursor: pointer;
}
.identity-swatch.active {
  border-color: var(--app-accent-strong);
  box-shadow: 0 0 0 2px color-mix(in srgb, var(--app-accent-strong) 20%, transparent);
}
.identity-tag-custom {
  display: flex;
  align-items: center;
  gap: 6px;
}
.identity-tag-custom > button {
  width: 30px;
  height: 30px;
  flex: 0 0 30px;
  padding: 0;
  border: 1px solid var(--app-border);
  border-radius: 8px;
  background: var(--app-panel-muted);
  color: var(--app-text-muted);
  cursor: pointer;
  font: inherit;
}
.identity-tag-custom > button:disabled {
  opacity: 0.42;
  cursor: not-allowed;
}
</style>
