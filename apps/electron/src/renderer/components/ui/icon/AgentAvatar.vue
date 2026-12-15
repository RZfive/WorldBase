<script setup lang="ts">
import { computed } from 'vue'
import { uiIconName } from '../../../lib/ui-icons'
import { isImageIconSource } from '../../../utils/project-icon'
import UiIcon from './UiIcon.vue'

const props = defineProps<{ icon?: string; compact?: boolean }>()
const glyph = computed(() => uiIconName(props.icon || 'bot'))
</script>

<template>
  <span class="agent-avatar" :class="{ compact }" :data-role="glyph" aria-hidden="true">
    <img v-if="isImageIconSource(icon)" :src="icon" loading="lazy" alt="" />
    <UiIcon v-else :name="glyph" />
  </span>
</template>

<style scoped>
@reference '../../../../tailwind.css';

.agent-avatar {
  display: grid;
  place-items: center;
  @apply shrink-0 overflow-hidden;
  width: 34px;
  height: 34px;
  border-radius: var(--ui-radius-control);
  background: color-mix(in srgb, var(--tone, var(--ui-primary)) 14%, var(--ui-surface));
  color: color-mix(in srgb, var(--tone, var(--ui-accent-ink)) 78%, var(--ui-ink));
  font-size: 19px;
}

.agent-avatar[data-role="globe"] { --tone: #4184dd; }
.agent-avatar[data-role="document"] { --tone: #139e82; }
.agent-avatar[data-role="target"] { --tone: #df803e; }
.agent-avatar[data-role="code"] { --tone: #8f70de; }
.agent-avatar[data-role="brain"] { --tone: #2197af; }
.agent-avatar[data-role="palette"] { --tone: #ce5a85; }

.agent-avatar.compact {
  @apply size-6 rounded-[var(--ui-radius-sm)] text-[15px];
}

.agent-avatar img {
  @apply size-full object-cover;
}
</style>
