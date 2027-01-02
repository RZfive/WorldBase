<script setup lang="ts">
import { computed, ref } from 'vue'
import { useI18n } from 'vue-i18n'
import { ChevronRight, History, X } from '@lucide/vue'
import type { TeamRecord } from '../../../../shared/team.js'
import { connectionHistory, type TeamMember } from '../team-connections'
import { useTeamEventCopy } from '../team-event-copy'
import { eventSignal } from '../team-timeline'
import UiButton from '../../ui/button/Button.vue'

const props = defineProps<{ member: TeamMember; records: TeamRecord[]; clock: (n: number) => string }>()
defineEmits<{ close: []; seek: [order: number]; inspect: [id: string] }>()
const { t } = useI18n()
const { label, detail } = useTeamEventCopy()
const limit = ref(20)
const items = computed(() => connectionHistory(props.records, props.member.task))
</script>

<template>
  <section class="team-handoff" :aria-label="t('team.links')" :data-signal="member.state.kind">
    <header>
      <UiButton type="button" variant="ghost" size="xs" class="path" @click="$emit('inspect', member.id)">
        <span class="truncate">{{ member.path }}</span><ChevronRight />
      </UiButton>
      <UiButton type="button" variant="ghost" size="icon-xs" :aria-label="t('team.closeDetail')" @click="$emit('close')"><X /></UiButton>
    </header>
    <div class="receipts">
      <UiButton v-for="{record, attempt} in items.slice(0, limit)" :key="record.order" variant="ghost" type="button" size="row"
        class="receipt" :data-signal="eventSignal(record)" :title="t('team.goToEvent') + ' · ' + (detail(record) || label(record))"
        @click="$emit('seek', record.order)">
        <time>{{ clock(record.at) }}</time><b>v{{ attempt }}</b>
        <span class="truncate">{{ label(record) }}<span v-if="detail(record)"> · {{ detail(record) }}</span></span>
        <History /><span class="sr-only">{{ t('team.goToEvent') }}</span>
      </UiButton>
      <UiButton v-if="items.length > limit" size="xs" variant="ghost" type="button" @click="limit += 20">{{ t('team.more') }}</UiButton>
    </div>
  </section>
</template>

<style scoped>
@reference '../../../../tailwind.css';
.team-handoff { @apply flex min-h-0 shrink-0 flex-col; border-top: 1px solid var(--team-border); background: var(--ui-surface); padding: 6px 10px; max-height: min(35%, 210px); }
header { display: flex; min-width: 0; align-items: center; justify-content: space-between; }
.path { color: var(--signal); font-weight: 600; min-width: 0; flex-shrink: 1; }
.receipts { overflow-y: auto; min-height: 0; overscroll-behavior: contain; }
.receipt { display: grid; width: 100%; grid-template-columns: auto auto minmax(0,1fr) auto; gap: 9px; padding: 5px 10px; font-size: 12px; }
.receipt span { color: var(--ui-ink); }
.receipt[data-signal] span { color: var(--signal); }
.receipt time, .receipt b { font-size: 11px; font-weight: 500; }
.receipt svg { width: 13px; height: 13px; }
</style>

