<script setup lang="ts">
import { computed, inject, ref, watch } from 'vue'
import { useI18n } from 'vue-i18n'
import { Check, ChevronRight, History, Inbox, Network } from '@lucide/vue'
import { isBotWorkspaceId } from '../../../../shared/bot-workspace.js'
import type { TeamInboxItem } from '../../../../shared/team.js'
import UiButton from '../../ui/button/Button.vue'
import UiInput from '../../ui/input/Input.vue'
import { Popover, PopoverContent, PopoverTrigger } from '../../ui/popover'
import { subagentWorkspaceKey, type TeamTab } from '../../workspace/subagent-workspace'

const emit = defineEmits<{ show: [conversation: string, root?: string, page?: TeamTab] }>()
const { t, locale } = useI18n()
const { archive, entryVisible } = inject(subagentWorkspaceKey)!
const { inbox, inboxError, conversation, runs } = archive
const open = ref(false)
const filter = ref<'needsMe' | 'runningRuns' | 'allRuns'>('allRuns')
const filters = ['needsMe', 'runningRuns', 'allRuns'] as const
const query = ref('')
const problem = ref(false)
const limit = ref(30)
const scroller = ref<HTMLElement>()
// Keep the open menu in place under the pointer during simultaneous updates.
// Reapply the latest ordering the next time the user opens it.
const order = ref(new Map<string, number>())
watch([inbox, open], ([rows, showing]) => {
  if (!showing) { order.value.clear(); return }
  for (const row of rows) {
    if (!order.value.has(row.rootId)) order.value.set(row.rootId, order.value.size)
  }
}, { flush: 'sync' })
const active = computed(() => inbox.value.filter(item => item.status === 'live'))
// The host keeps quiet workers in a separate counter for recency.
const runningCount = (row: TeamInboxItem) => row.running + (row.quiet ?? 0)
const stats = computed(() => {
  const list = active.value
  const bots = new Set(list.filter(item => isBotWorkspaceId(item.conversationId)).map(item => item.conversationId))
  const members = list.reduce((n, row) => n + (row.members ?? 0), 0)
  const running = list.reduce((n, row) => n + runningCount(row), 0)
  return [
    members && t('team.activeTotals', { runs: list.length, members, running }),
    bots.size && t('team.botTotals', { n: bots.size })
  ].filter(Boolean).join(' · ')
})
watch([filter, query, open], () => {
  limit.value = 30
  if (scroller.value) scroller.value.scrollTop = 0
})
const current = computed(() => runs.value.find(r => r.mode === 'team'))
const pending = computed(() => inbox.value.filter(item => item.pending).length)
const live = computed(() => active.value.length)
const label = computed(() => pending.value ? t('team.pendingTotal', { n: pending.value }) : t('team.inbox'))
const visible = computed(() => {
  const q = query.value.trim().toLocaleLowerCase()
  return inbox.value.filter(item => {
    if (filter.value === 'needsMe' && !item.pending || filter.value === 'runningRuns' && item.status !== 'live') return false
    return !q || [item.label, isBotWorkspaceId(item.conversationId) ? 'Bot' : t('team.chatLabel'), item.project || t('team.noProject')].some(text => text.toLocaleLowerCase().includes(q))
  }).sort((a, b) => (order.value.get(a.rootId) ?? Infinity) - (order.value.get(b.rootId) ?? Infinity))
})
const format = computed(() => new Intl.DateTimeFormat(locale.value, {
  month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit', hour12: false
}))
const date = (at: number) => format.value.format(at)
function summary (item: TeamInboxItem) {
  return [
    item.status !== 'live' ? t('team.' + item.status)
      : runningCount(item) ? t('team.inProgress', { n: runningCount(item) }) : !item.queued && !item.attention && t('team.live'),
    item.quiet && t('team.quietCount', { n: item.quiet }),
    item.queued && t('team.queued', { n: item.queued }),
    item.attention && t('team.attention', { n: item.attention }),
    item.staged && t('team.stagedCount', { n: item.staged }),
    item.backgroundReport && t('team.backgroundReport')
  ].filter(Boolean).join(' · ')
}
function show (item: TeamInboxItem) {
  open.value = false
  emit('show', item.conversationId, item.rootId,
    item.status === 'live' || item.status === 'interrupted' && !item.staged ? 'roster' : 'deliveries')
}
async function seen ({ rootId, conversationId, lastOrder }: TeamInboxItem) {
  const accepted = await archive.api?.acknowledge({ rootId, conversationId, lastOrder }).catch(() => false)
  problem.value = !accepted
  await archive.refreshInbox()
}
watch(open, active => {
  if (!active) return
  void archive.refreshInbox()
  problem.value = false
  filter.value = pending.value ? 'needsMe' : 'allRuns'
  query.value = ''
})
</script>

<template>
  <Popover v-if="inbox.length || inboxError || open" v-model:open="open">
    <PopoverTrigger as-child>
      <UiButton size="sm" type="button" variant="ghost" class="team-inbox-toggle" :title="label" :aria-label="label">
        <Inbox v-if="pending" class="size-4" /><Network v-else-if="live" class="size-4" /><History v-else class="size-4" />
        <span v-if="pending || live" :class="{ attention: pending }">{{ (pending || live) > 99 ? '99+' : pending || live }}</span>
      </UiButton>
    </PopoverTrigger>
    <PopoverContent align="end" :side-offset="7" :collision-padding="8"
      class="team-inbox z-[6000] flex max-h-[min(510px,calc(100vh-74px),var(--reka-popover-content-available-height,100vh))] w-[min(360px,calc(100vw-24px))] flex-col p-0 text-ui-ink"
      :aria-label="t('team.inbox')">
      <header>
        <strong>{{ t('team.inbox') }}</strong>
        <label>
          <UiInput as-child variant="search">
            <input v-model="query" type="search" :aria-label="t('team.projectSearch')" :placeholder="t('team.projectSearch')">
          </UiInput>
        </label>
      </header>
      <p v-if="stats" class="px-3 pb-2 text-xs text-ui-muted">{{ stats }}</p>
      <div class="inbox-filters">
        <UiButton v-for="key in filters" :key="key" size="xs" type="button" variant="ghost"
          :aria-pressed="filter === key" @click="filter = key">
          {{ t('team.' + key) }}<span v-if="key !== 'allRuns'">{{ key === 'needsMe' ? pending : live }}</span>
        </UiButton>
      </div>
      <p v-if="inboxError || problem" class="px-3 py-2 text-xs" role="alert">
        {{ t(inboxError ? 'team.unreachable' : 'team.seenFailed') }}
        <UiButton size="xs" type="button" variant="ghost" @click="problem = false; archive.refreshInbox()">{{ t('team.reload') }}</UiButton>
      </p>
      <div ref="scroller" class="inbox-list">
        <p v-if="!visible.length && !inboxError" class="px-3 py-6 text-center text-xs text-ui-muted">{{ t('team.inboxEmpty') }}</p>
        <article v-for="item in visible.slice(0, limit)" :key="item.rootId">
          <UiButton type="button" variant="ghost" size="row" class="inbox-row"
            :title="item.quiet ? item.label + ' · ' + summary(item) : item.label" :aria-current="item.conversationId === conversation || undefined" @click="show(item)">
            <span class="row-top"><span><b v-if="isBotWorkspaceId(item.conversationId)" class="bot-owner">Bot</b>{{ item.project || t('team.noProject') }}</span><time>{{ date(item.updatedAt) }}</time></span>
            <b>{{ item.label || t('team.runLabel') }}</b>
            <span class="row-state" :class="{ attention: item.pending }">{{ summary(item) }}</span>
            <ChevronRight v-if="!item.pending || item.status === 'live'" class="size-3.5" />
          </UiButton>
          <UiButton v-if="item.pending && item.status !== 'live'" size="icon-xs" type="button" variant="ghost"
            class="inbox-seen" :title="t('team.markSeenHint')" :aria-label="t('team.markSeen')" @click="seen(item)">
            <Check />
          </UiButton>
        </article>
        <UiButton v-if="visible.length > limit" size="sm" type="button" variant="ghost" class="w-full"
          @click="limit += 30">{{ t('team.inboxMore', { n: Math.min(30, visible.length - limit) }) }}</UiButton>
      </div>
    </PopoverContent>
  </Popover>
  <UiButton v-else-if="current && conversation && !entryVisible" size="icon-sm" variant="ghost" type="button"
    :aria-label="t('team.history')" :title="t('team.history')" @click="emit('show', conversation, current.rootId)">
    <History class="size-4" />
  </UiButton>
</template>

<style scoped>
@reference '../../../../tailwind.css';
.row-top .bot-owner { display:inline-block; border-radius:4px; font-size:10px; padding:0 5px; margin-right:5px; background:var(--ui-field); color:var(--ui-accent-ink); }
.team-inbox-toggle { gap: 5px; padding-inline: 8px; font-size: 12px; }
.attention { color: var(--app-warning); font-weight: 600; }
.team-inbox header, .inbox-filters, .row-top { @apply flex min-w-0 items-center; }
.team-inbox header { padding: 12px 12px 9px; gap: 12px; justify-content: space-between; }
.team-inbox strong { font-size: 13px; }
.team-inbox label { display: flex; align-items: center; position: relative; max-width: 56%; color: var(--ui-muted); }
.team-inbox input { font-size: 12px; height: 29px; }
.inbox-filters { flex-wrap:wrap; padding: 0 10px 9px; gap: 3px; border-bottom: 1px solid var(--ui-stroke); }
.inbox-filters button { padding-inline: 8px; font-size: 12px; color: var(--ui-muted); }
.inbox-filters button[aria-pressed=true] { background: var(--ui-field); color: var(--ui-ink); }
.inbox-list { min-height:0; min-width:0; overflow: auto; overscroll-behavior: contain; padding: 5px; }
.inbox-list article { position: relative; }
.inbox-row { position: relative; display: grid; grid-template-columns: minmax(0, 1fr); width: 100%; gap: 3px; padding: 9px; text-align: left; font-size: 12px; line-height: 18px; color: var(--ui-muted); }
.row-top { gap: 4px; font-size: 11px; justify-content: space-between; }
.row-top span, .inbox-row b { @apply truncate; }
.row-top time { flex: none; }
.inbox-row b { font-size: 13px; color: var(--ui-ink); font-weight: 550; }
.inbox-row .row-state { font-size: 11.5px; white-space: normal; padding-right: 27px; }
.inbox-row > svg, .inbox-seen { position: absolute; bottom: 9px; right: 9px; }
.inbox-seen { bottom: 5px; right: 5px; }
</style>
