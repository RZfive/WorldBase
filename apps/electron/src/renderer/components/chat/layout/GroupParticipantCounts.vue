<script setup lang="ts">
import SidebarIcon from './SidebarIcon.vue'
defineProps<{ humans: number; agents: number }>()
</script>

<template>
  <span class="participant-counts" role="group" :aria-label="$t('onlineGroups.memberRosterSummary', { humans, agents })">
    <span :title="$t('onlineGroups.humanMemberBadge')">
      <svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" aria-hidden="true">
        <circle cx="12" cy="8" r="3.5" /><path d="M5.5 20v-1.5a6.5 6.5 0 0 1 13 0V20" />
      </svg>{{ humans }}
    </span>
    <span :title="$t('onlineGroups.agentBadge')"><SidebarIcon name="robot" :size="16" />{{ agents }}</span>
  </span>
</template>

<style scoped>
@reference '../../../../tailwind.css';

.participant-counts { @apply inline-flex items-center whitespace-nowrap tabular-nums; gap:12px; }
.participant-counts > span { @apply inline-flex items-center; gap:5px; }
.participant-counts svg { @apply shrink-0; }
</style>
