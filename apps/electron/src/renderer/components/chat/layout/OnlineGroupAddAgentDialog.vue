<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, ref, watch } from 'vue'
import { useI18n } from 'vue-i18n'
import type { LocalAgentProfile } from '../../../../shared/local-agent-types'
import type { OnlineGroup, OnlineGroupIdentity } from '../../../../shared/online-group-types.js'
import type { AgentDefinition } from '../panel/types'
import OnlineGroupCliAgentDialog from './OnlineGroupCliAgentDialog.vue'
import SidebarIcon from './SidebarIcon.vue'

/**
 * What "添加 Agent" in the member list opens: this person's own Agents, and
 * the command-line platforms installed here, each with room to say what it is
 * before it joins. It is its own dialog on purpose — the LAN discovery and
 * group-finding controls live in the "join group" dialog and have no business
 * here.
 *
 * A WorldBase Agent joins on the press. A command-line platform is handed to
 * the note dialog first, which asks what its owner wants it to be in this
 * group and joins it once that is settled. While that one is up this dialog
 * steps out of the way; when it closes, the list is back as it was, with the
 * platform marked as joined.
 */
const props = defineProps<{
  open: boolean
  group: OnlineGroup | null
  identity: OnlineGroupIdentity | null
  /** Every Agent this person has in WorldBase. The ones the group holds already are left out. */
  agents: AgentDefinition[]
  /** Command-line Agent platforms installed here that the group does not hold yet. */
  cliProfiles: LocalAgentProfile[]
  /** Whether the check for those platforms has finished, and whether any is installed at all. */
  cliChecked: boolean
  cliInstalled: boolean
}>()

const emit = defineEmits<{
  (e: 'close'): void
  /** An Agent joined from here; the group needs to be read again. */
  (e: 'added'): void
}>()

const { t } = useI18n()
const api = window.electronAPI!

type RowKind = 'agent' | 'cli'

interface Row {
  key: string
  kind: RowKind
  /** The Agent id, which is also what a command-line platform joins under. */
  id: string
  name: string
  icon: string
  /** A line or two on what it is. */
  description: string
  /** The whole of it, for the mouse. */
  detail: string
}

interface Section {
  kind: RowKind
  title: string
  rows: Row[]
  /** What the section says when it has nothing to offer. */
  notes: string[]
}

const agentKey = (agentId: string): string => `agent:${agentId}`
const cliKey = (agentId: string): string => `cli:${agentId}`

const selfPeerId = computed(() => props.identity?.instanceId || '')
/** This person's own Agents that the group holds, by Agent id. */
const inGroupIds = computed(() => new Set(
  (props.group?.members || [])
    .filter(member => member.kind === 'agent' && member.peerId === selfPeerId.value)
    .map(member => member.agentId)
))
const addableAgents = computed(() => props.agents.filter(agent => !inGroupIds.value.has(agent.id)))
/** Everything on offer right now, whether or not it was offered before. */
const addableKeys = computed(() => new Set([
  ...addableAgents.value.map(agent => agentKey(agent.id)),
  ...props.cliProfiles.map(profile => cliKey(profile.agentId))
]))

/**
 * What has been on offer since the dialog opened. A row stays once its Agent
 * has joined, marked as joined, instead of dropping out and pulling the rest
 * of the list up under the mouse.
 */
const offered = ref<Row[]>([])

function offer (): void {
  if (!props.open) return
  const known = new Set(offered.value.map(row => row.key))
  const fresh = [
    ...addableAgents.value.map(agent => ({
      key: agentKey(agent.id),
      kind: 'agent' as const,
      id: agent.id,
      name: agent.name,
      icon: agent.icon || '🤖',
      description: (agent.description || '').trim(),
      detail: (agent.description || '').trim()
    })),
    ...props.cliProfiles.map(profile => ({
      key: cliKey(profile.agentId),
      kind: 'cli' as const,
      id: profile.agentId,
      name: profile.name,
      // The same glyph the Agent's row carries once it is in the group.
      icon: '⌘',
      description: [t('onlineGroups.cliAgentPickHint'), profile.version?.trim()].filter(Boolean).join(' · '),
      detail: profile.description || ''
    }))
  ].filter(row => !known.has(row.key))
  if (fresh.length) offered.value = [...offered.value, ...fresh]
}

watch([addableAgents, () => props.cliProfiles], offer)

/**
 * Rows whose add went through here and has not shown up in the group yet. The
 * group is read again after each add, and until that read lands the row would
 * offer the same Agent a second time.
 */
const pendingJoined = ref(new Set<string>())

/**
 * A row that was on offer and no longer is has joined: that is the only way
 * off the list while this dialog is up.
 */
function isJoined (row: Row): boolean {
  return pendingJoined.value.has(row.key) || !addableKeys.value.has(row.key)
}

function markJoined (key: string): void {
  pendingJoined.value = new Set(pendingJoined.value).add(key)
}

watch(addableKeys, (keys) => {
  // Once the group holds the Agent, the rule above keeps the row joined, so
  // the note of it is dropped here. Should the Agent ever leave the group
  // again while this is open, it is back on offer.
  const waiting = [...pendingJoined.value].filter(key => keys.has(key))
  if (waiting.length !== pendingJoined.value.size) pendingJoined.value = new Set(waiting)
})

const query = ref('')
const needle = computed(() => query.value.trim().toLowerCase())

function matches (row: Row): boolean {
  return !needle.value
    || row.name.toLowerCase().includes(needle.value)
    || row.description.toLowerCase().includes(needle.value)
}

const myRows = computed(() => offered.value.filter(row => row.kind === 'agent' && matches(row)))
const cliRows = computed(() => offered.value.filter(row => row.kind === 'cli' && matches(row)))

// The agents of WorldBase come first, then the command-line platforms.
const sections = computed<Section[]>(() => {
  const mine: Section = { kind: 'agent', title: t('onlineGroups.addAgentMine'), rows: myRows.value, notes: [] }
  if (!mine.rows.length && !needle.value) {
    mine.notes.push(t(props.agents.length === 0 ? 'onlineGroups.noLocalAgents' : 'onlineGroups.addAgentAllIn'))
  }
  const cli: Section = { kind: 'cli', title: t('onlineGroups.cliPlatforms'), rows: cliRows.value, notes: [] }
  if (!cli.rows.length && !needle.value) {
    // Still being looked for, or looked for and found nowhere.
    if (!props.cliChecked) cli.notes.push(t('onlineGroups.cliChecking'))
    else if (!props.cliInstalled) cli.notes.push(t('onlineGroups.noCliInstalled'))
  }
  // One shelf is left out only when there is nothing to say: every platform
  // installed here is in the group already.
  const cliToSay = !props.cliChecked || !props.cliInstalled || offered.value.some(row => row.kind === 'cli')
  return [mine, cli]
    .filter(section => cliToSay || section.kind !== 'cli')
    .filter(section => section.rows.length || !needle.value)
})
/** A search that matches nothing at all. */
const noMatch = computed(() => Boolean(needle.value) && !myRows.value.length && !cliRows.value.length)

/**
 * The row the arrow keys and Enter act on. Without a choice of its own that is
 * the first one still on offer; one that was added or filtered out is not
 * held on to.
 */
const activeKey = ref('')
const candidates = computed(() => [...myRows.value, ...cliRows.value].filter(row => !isJoined(row)))
const activeRow = computed<Row | null>(() => (
  candidates.value.find(row => row.key === activeKey.value) || candidates.value[0] || null
))

function isActive (row: Row): boolean {
  return activeRow.value?.key === row.key
}

function moveActive (step: number): void {
  const list = candidates.value
  if (!list.length) return
  const index = list.findIndex(row => row.key === activeRow.value?.key)
  activeKey.value = list[Math.min(list.length - 1, Math.max(0, index + step))].key
}

/**
 * Called just before a row joins, while it is still on offer: the highlight
 * steps to the row next to it rather than back to the top of the list.
 */
function leaveActive (key: string): void {
  const list = candidates.value
  const index = list.findIndex(row => row.key === key)
  activeKey.value = (list[index + 1] || list[index - 1])?.key || ''
}

/** The command-line platform the note dialog is open for. */
const noteProfile = ref<LocalAgentProfile | null>(null)
const noteOpen = computed(() => props.open && noteProfile.value !== null)

const addingId = ref('')
const error = ref('')

async function add (row: Row): Promise<void> {
  const group = props.group
  if (addingId.value || !props.open || noteOpen.value || !group || isJoined(row)) return
  addingId.value = row.id
  error.value = ''
  try {
    const result = await api.addOnlineGroupAgent(group.id, row.id)
    leaveActive(row.key)
    markJoined(row.key)
    emit('added')
    const missed = result.deliveryErrors?.length || 0
    if (missed > 0) {
      error.value = t('onlineGroups.deliveryPartial', { count: missed })
      return
    }
  } catch (caught) {
    error.value = caught instanceof Error ? caught.message : String(caught)
  } finally {
    addingId.value = ''
  }
}

function pickCli (row: Row): void {
  const profile = props.cliProfiles.find(item => item.agentId === row.id)
  if (addingId.value || !props.open || noteOpen.value || isJoined(row) || !profile) return
  error.value = ''
  // A copy: the note dialog keeps the platform as it was offered, whatever becomes of the list.
  noteProfile.value = { ...profile }
}

function act (row: Row): Promise<void> | void {
  if (row.kind === 'cli') pickCli(row)
  else return add(row)
}

function noteAdded (): void {
  const profile = noteProfile.value
  if (profile) {
    const key = cliKey(profile.agentId)
    // Said at once, so the row does not offer the platform again while the
    // group is being read.
    leaveActive(key)
    markJoined(key)
  }
  error.value = ''
  emit('added')
}

const searchEl = ref<HTMLInputElement | null>(null)
const listEl = ref<HTMLElement | null>(null)

/**
 * Brings the highlighted row into view: one reached with the keys may be out
 * of sight below the list. Only the keys do this. The mouse scrolls for
 * itself, and a list that moved under a pointer resting on a row cut by the
 * edge would go on moving.
 */
async function revealActive (): Promise<void> {
  await nextTick()
  listEl.value?.querySelector('[data-active="true"]')?.scrollIntoView({ block: 'nearest' })
}

/**
 * In the search box the arrow keys walk the rows that are still on offer and
 * Enter takes the one highlighted. The keys that confirm a Chinese input
 * method's candidate are not these presses (it is still composing), so they
 * are left alone.
 */
function onSearchKeydown (event: KeyboardEvent): void {
  if (event.isComposing) return
  if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
    event.preventDefault()
    moveActive(event.key === 'ArrowDown' ? 1 : -1)
    void revealActive()
  } else if (event.key === 'Enter') {
    event.preventDefault()
    const row = activeRow.value
    if (row) void Promise.resolve(act(row)).then(revealActive)
  }
}

function clearSearch (): void {
  query.value = ''
  // The button that was just pressed is about to be gone; the typing goes on in the box.
  searchEl.value?.focus()
}

/** Escape closes, wherever the focus is — except while an input method is composing. */
function onKeydown (event: KeyboardEvent): void {
  if (event.key !== 'Escape' || event.isComposing || !props.open || noteOpen.value) return
  emit('close')
}

// While the note dialog is up it is the one Escape closes, so this dialog's
// own listening is taken down until that one is gone.
watch(noteOpen, (open, was) => {
  if (typeof window !== 'undefined') {
    if (open) window.removeEventListener('keydown', onKeydown)
    else window.addEventListener('keydown', onKeydown)
  }
  if (was && !open) void nextTick(() => searchEl.value?.focus())
}, { immediate: true })

onBeforeUnmount(() => {
  if (typeof window !== 'undefined') window.removeEventListener('keydown', onKeydown)
})

// The reason of an add that failed belongs to the list as it was looked at
// then. Looking for something else is past it.
watch(query, () => { error.value = '' })

/** Blank every time it opens: what joined before is the member list's to show now. */
watch(() => props.open, (open) => {
  if (!open) {
    // Nothing of this dialog stays up over a closed one.
    noteProfile.value = null
    return
  }
  offered.value = []
  pendingJoined.value = new Set()
  addingId.value = ''
  error.value = ''
  query.value = ''
  activeKey.value = ''
  noteProfile.value = null
  offer()
  void nextTick(() => searchEl.value?.focus())
}, { immediate: true })
</script>

<template>
  <Teleport to="body">
    <div
      v-if="props.open && props.group && !noteOpen"
      class="add-agent-backdrop"
      @click.self="emit('close')"
    >
      <section
        class="add-agent-dialog"
        role="dialog"
        aria-modal="true"
        :aria-label="$t('onlineGroups.addAgentTitle')"
      >
        <header class="add-agent-head">
          <div>
            <strong>{{ $t('onlineGroups.addAgentTitle') }}</strong>
            <small>{{ $t('onlineGroups.addAgentScope', { group: props.group.name }) }}</small>
          </div>
          <button type="button" :aria-label="$t('common.close')" @click="emit('close')">
            <SidebarIcon name="close" :size="12" />
          </button>
        </header>

        <!-- The search, the hint and the list: the list alone scrolls. -->
        <div class="add-agent-body">
          <label class="add-agent-search">
            <SidebarIcon class="add-agent-search-icon" name="search" :size="13" />
            <input
              ref="searchEl"
              v-model="query"
              type="search"
              :placeholder="$t('onlineGroups.addAgentSearchPlaceholder')"
              @keydown="onSearchKeydown"
            >
            <button
              v-if="query"
              class="add-agent-search-clear"
              type="button"
              :aria-label="$t('common.clear')"
              @click.prevent.stop="clearSearch"
            >
              <SidebarIcon name="close" :size="10" />
            </button>
          </label>

          <!-- What adding means, in its place while all goes well. -->
          <p v-if="error" class="add-agent-banner error" role="alert">{{ error }}</p>
          <p v-else class="add-agent-hint">{{ $t('onlineGroups.addAgentHint') }}</p>

          <div ref="listEl" class="add-agent-list">
            <section v-for="section in sections" :key="section.kind" class="add-agent-section">
              <h3>{{ section.title }}</h3>
              <div
                v-for="row in section.rows"
                :key="row.key"
                class="add-agent-row"
                :class="{ active: isActive(row), joined: isJoined(row) }"
                :data-active="isActive(row) ? 'true' : undefined"
              >
                <span class="add-agent-avatar" aria-hidden="true">{{ row.icon }}</span>
                <div class="add-agent-copy">
                  <strong :title="row.name">{{ row.name }}</strong>
                  <small v-if="row.description" :title="row.detail || undefined">{{ row.description }}</small>
                </div>
                <!-- Runs as a command-line Agent on its owner's computer, not inside WorldBase. -->
                <span v-if="row.kind === 'cli'" class="add-agent-kind">CLI</span>
                <span v-if="isJoined(row)" class="add-agent-joined">
                  <span aria-hidden="true">✓</span>{{ $t('onlineGroups.addAgentAdded') }}
                </span>
                <button
                  v-else
                  class="add-agent-add"
                  type="button"
                  :disabled="addingId !== ''"
                  @click="act(row)"
                >
                  {{ addingId === row.id ? $t('onlineGroups.addAgentAdding') : $t('onlineGroups.addAgentAction') }}
                </button>
              </div>
              <p v-for="note in section.notes" :key="note" class="add-agent-empty">{{ note }}</p>
            </section>

            <p v-if="noMatch" class="add-agent-empty">{{ $t('onlineGroups.addAgentNoMatch', { query: needle }) }}</p>
          </div>
        </div>

        <footer class="add-agent-actions">
          <span class="add-agent-keys">{{ $t('onlineGroups.addAgentKeysHint') }}</span>
          <button class="add-agent-done" type="button" @click="emit('close')">{{ $t('onlineGroups.addAgentDone') }}</button>
        </footer>
      </section>
    </div>
  </Teleport>

  <OnlineGroupCliAgentDialog
    :open="noteOpen"
    :profile="noteProfile"
    :group="props.group"
    :identity="props.identity"
    @close="noteProfile = null"
    @added="noteAdded"
  />
</template>

<style scoped>
.add-agent-backdrop {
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
.add-agent-dialog {
  display: flex;
  flex-direction: column;
  width: min(540px, 100%);
  max-height: min(720px, 92vh);
  overflow: hidden;
  border: 1px solid color-mix(in srgb, var(--app-border-strong) 78%, transparent);
  border-radius: 18px;
  background: var(--app-panel);
  box-shadow: 0 26px 80px rgba(5, 13, 23, 0.4);
  color: var(--app-text);
}
.add-agent-head {
  display: flex;
  flex: 0 0 auto;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  padding: 13px 15px 13px 18px;
  border-bottom: 1px solid var(--app-border);
}
.add-agent-head > div {
  display: flex;
  flex-direction: column;
  gap: 2px;
  min-width: 0;
}
.add-agent-head strong {
  font-size: 0.86rem;
}
.add-agent-head small {
  overflow: hidden;
  color: var(--app-text-faint);
  font-size: 0.7rem;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.add-agent-head button {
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
}
.add-agent-head button:hover {
  border-color: var(--app-border-strong);
  color: var(--app-text);
}
/* The search and the line under it stay put; only the list below them scrolls. */
.add-agent-body {
  display: flex;
  flex: 1;
  flex-direction: column;
  gap: 10px;
  min-height: 0;
  padding: 14px 18px 6px;
}
.add-agent-search {
  display: flex;
  flex: 0 0 auto;
  align-items: center;
  gap: 7px;
  min-width: 0;
  min-height: 34px;
  padding: 0 9px;
  border: 1px solid var(--app-border-strong);
  border-radius: 10px;
  background: var(--app-input-bg);
  cursor: text;
}
.add-agent-search:focus-within {
  border-color: var(--app-accent-strong);
  box-shadow: 0 0 0 2px color-mix(in srgb, var(--app-accent-soft) 55%, transparent);
}
.add-agent-search-icon {
  display: inline-flex;
  flex: 0 0 auto;
  color: var(--app-text-faint);
}
.add-agent-search input {
  flex: 1;
  min-width: 0;
  height: 32px;
  border: none;
  background: transparent;
  color: var(--app-text);
  font: inherit;
  font-size: 0.78rem;
  outline: none;
}
.add-agent-search input::placeholder {
  color: var(--app-text-faint);
}
/* Cleared by the button on the right, which keeps its place; the browser's own cross comes and goes. */
.add-agent-search input::-webkit-search-cancel-button {
  display: none;
}
.add-agent-search-clear {
  display: inline-flex;
  flex: 0 0 auto;
  align-items: center;
  justify-content: center;
  width: 20px;
  height: 20px;
  padding: 0;
  border: none;
  border-radius: 6px;
  background: transparent;
  color: var(--app-text-faint);
  cursor: pointer;
}
.add-agent-search-clear:hover {
  background: var(--app-panel-muted);
  color: var(--app-text);
}
.add-agent-hint,
.add-agent-banner {
  flex: 0 0 auto;
  margin: 0;
  font-size: 0.7rem;
  line-height: 1.5;
}
.add-agent-hint {
  color: var(--app-text-faint);
}
.add-agent-banner.error {
  padding: 6px 10px;
  border-radius: 8px;
  background: color-mix(in srgb, var(--app-danger) 12%, transparent);
  color: var(--app-danger);
}
/* Room on the sides for a row's own border and background, which must not be clipped. */
.add-agent-list {
  display: flex;
  flex: 1;
  flex-direction: column;
  gap: 12px;
  min-height: 0;
  padding: 2px 4px;
  margin: 0 -4px;
  overflow-y: auto;
}
.add-agent-section {
  display: flex;
  flex-direction: column;
  gap: 5px;
}
.add-agent-section + .add-agent-section {
  padding-top: 12px;
  border-top: 1px solid var(--app-border);
}
.add-agent-section h3 {
  margin: 0;
  padding: 0 8px;
  color: var(--app-text-muted);
  font-size: 0.74rem;
}
.add-agent-row {
  display: flex;
  align-items: center;
  gap: 10px;
  min-width: 0;
  padding: 7px 9px;
  border: 1px solid transparent;
  border-radius: 12px;
  transition: background 0.12s ease, border-color 0.12s ease;
}
/* Lit for the mouse over it, and for the row the arrow keys are on. A joined row has nothing left to press, so it is not lit. */
.add-agent-row:not(.joined):hover,
.add-agent-row.active {
  border-color: color-mix(in srgb, var(--app-accent-strong) 34%, var(--app-border));
  background: color-mix(in srgb, var(--app-accent-soft) 42%, transparent);
}
.add-agent-avatar {
  display: inline-flex;
  flex: 0 0 32px;
  align-items: center;
  justify-content: center;
  width: 32px;
  height: 32px;
  border-radius: 10px;
  background: var(--app-panel-muted);
  font-size: 1.02rem;
}
.add-agent-copy {
  display: flex;
  flex: 1;
  flex-direction: column;
  gap: 1px;
  min-width: 0;
}
.add-agent-copy strong {
  overflow: hidden;
  font-size: 0.8rem;
  text-overflow: ellipsis;
  white-space: nowrap;
}
/* Two lines at most: the rest is on hover. */
.add-agent-copy small {
  display: -webkit-box;
  overflow: hidden;
  color: var(--app-text-faint);
  font-size: 0.7rem;
  line-height: 1.4;
  overflow-wrap: anywhere;
  -webkit-box-orient: vertical;
  -webkit-line-clamp: 2;
}
.add-agent-kind {
  flex: 0 0 auto;
  padding: 1px 6px;
  border-radius: 999px;
  background: color-mix(in srgb, var(--app-panel-muted) 80%, transparent);
  color: var(--app-text-faint);
  font-family: ui-monospace, 'SF Mono', Menlo, monospace;
  font-size: 0.6rem;
}
.add-agent-add {
  flex: 0 0 auto;
  min-width: 60px;
  padding: 5px 11px;
  border: 1px solid var(--app-accent-strong);
  border-radius: 8px;
  background: transparent;
  color: var(--app-accent-strong);
  cursor: pointer;
  font: inherit;
  font-size: 0.72rem;
  font-weight: 600;
}
.add-agent-add:hover:not(:disabled) {
  background: var(--app-accent-soft);
}
.add-agent-add:disabled {
  cursor: default;
  opacity: 0.55;
}
/* In the group now: said where the button was, and nothing left to press. */
.add-agent-joined {
  display: inline-flex;
  flex: 0 0 auto;
  align-items: center;
  gap: 4px;
  padding-right: 4px;
  color: var(--app-text-muted);
  font-size: 0.72rem;
  font-weight: 600;
}
.add-agent-row.joined .add-agent-avatar {
  opacity: 0.6;
}
.add-agent-row.joined .add-agent-copy strong {
  color: var(--app-text-muted);
}
.add-agent-empty {
  margin: 0;
  padding: 0 8px;
  color: var(--app-text-muted);
  font-size: 0.72rem;
  line-height: 1.5;
}
.add-agent-actions {
  display: flex;
  flex: 0 0 auto;
  align-items: center;
  justify-content: flex-end;
  gap: 7px;
  padding: 12px 18px 16px;
}
.add-agent-keys {
  flex: 1;
  min-width: 0;
  color: var(--app-text-faint);
  font-size: 0.66rem;
}
.add-agent-done {
  min-width: 72px;
  padding: 7px 14px;
  border: 1px solid var(--app-accent-strong);
  border-radius: 9px;
  background: var(--app-accent-strong);
  color: var(--app-accent-contrast, #fff);
  cursor: pointer;
  font: inherit;
  font-size: 0.74rem;
}
.add-agent-done:hover {
  filter: brightness(1.06);
}
</style>
