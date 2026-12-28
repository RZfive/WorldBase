<script setup lang="ts">
import { watch } from 'vue'
import TeamWorkbench from './TeamWorkbench.vue'
import { newReaderState, type TeamTab } from '../subagent-workspace'

defineEmits<{ close: []; settings: [] }>()
const props = defineProps<{ request: { root: string; page: TeamTab; batchAnchor?: string } }>()
// Bot drawers are keyed by the saved Bot. Never persist their reader in
// the ordinary conversation's tab store, even when both use the same project.
const reader = newReaderState()
watch(() => props.request, ({ root, page, batchAnchor = '' }) => {
  Object.assign(reader.team, { root, page, batchAnchor, selected: '', through: Infinity })
}, { immediate: true })
</script>

<template>
  <div class="team-rail-body min-h-0 min-w-0 flex-1">
    <TeamWorkbench :reader="reader" :legacy="false" bot @settings="$emit('settings')" @close="$emit('close')" />
  </div>
</template>

