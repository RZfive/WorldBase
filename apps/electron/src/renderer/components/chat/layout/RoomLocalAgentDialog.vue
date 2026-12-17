<script setup lang="ts">
import UiPageTeleport from '../../ui/PageTeleport.vue'
import UiCheckbox from '../../ui/checkbox/Checkbox.vue'
import UiRadio from '../../ui/radio/Radio.vue'
import UiButton from '../../ui/button/Button.vue'
import UiInput from '../../ui/input/Input.vue'
import UiTextarea from '../../ui/textarea/Textarea.vue'
import { computed, nextTick, onBeforeUnmount, onMounted, ref, useId, watch } from 'vue'
import { useI18n } from 'vue-i18n'
import { roomLocalWorkerName, type LocalAgentProfile, type RoomLocalWorker, type RoomLocalWorkspace } from '../../../../shared/local-agent-types'

const props = defineProps<{
  groupId: string
  workers: RoomLocalWorker[]
  taskDirectory?: string | null
  targetProjectId?: string | null
}>()
const emit = defineEmits<{
  (event: 'close'): void
  (event: 'joined', agentName: string): void
}>()

const { t } = useI18n()
const titleId = useId()
const descriptionId = useId()
const dialogRef = ref<HTMLDialogElement | null>(null)
const roleInput = ref<HTMLInputElement | null>(null)
const agents = ref<LocalAgentProfile[]>([])
const workspace = ref<RoomLocalWorkspace | null>(null)
const selectedId = ref('')
const role = ref('')
const instructions = ref('')
const exitAfterTask = ref(false)
const discovering = ref(false)
const loadingWorkspace = ref(false)
const pickingFolder = ref(false)
const savingWorkspace = ref(false)
const joining = ref(false)
const removingId = ref('')
const agentError = ref('')
const workerError = ref('')
const workspaceError = ref('')
let active = true
let workspaceRequest = 0

const availableAgents = computed(() => [...agents.value].sort((left, right) => Number(right.available) - Number(left.available)))
const busy = computed(() => joining.value || pickingFolder.value || savingWorkspace.value || Boolean(removingId.value))
const canJoin = computed(() => Boolean(workspace.value?.source === 'group' && role.value.trim() && !/[@＠]/u.test(role.value) && agents.value.some(agent => {
  return agent.agentId === selectedId.value && agent.available
})) && !discovering.value && !loadingWorkspace.value && !busy.value)
const workspaceLabel = computed(() => {
  if (workspace.value?.source === 'group') return t('chatUi.roomSelectedWorkspace')
  if (workspace.value?.source === 'task') return t('chatUi.roomTaskWorkspace')
  if (workspace.value?.source === 'project') return t('chatUi.roomProjectWorkspace')
  return t('chatUi.roomDefaultWorkspace')
})

function desktopApi () {
  if (!window.electronAPI) throw new Error(t('chatUi.roomLocalAgentDesktopOnly'))
  return window.electronAPI
}

async function discover () {
  if (discovering.value) return
  discovering.value = true
  agentError.value = ''
  try {
    agents.value = await desktopApi().discoverLocalAgents()
    const selectable = agents.value.filter(agent => agent.available)
    if (!selectable.some(agent => agent.agentId === selectedId.value)) selectedId.value = selectable[0]?.agentId || ''
  } catch (error) {
    agentError.value = error instanceof Error ? error.message : String(error)
  } finally {
    discovering.value = false
  }
}

async function loadWorkspace () {
  const request = ++workspaceRequest
  loadingWorkspace.value = true
  workspaceError.value = ''
  try {
    const resolved = await desktopApi().getRoomLocalWorkspace(props.groupId, props.taskDirectory, props.targetProjectId)
    if (request === workspaceRequest) workspace.value = resolved
  } catch (error) {
    if (request === workspaceRequest) {
      workspace.value = null
      workspaceError.value = error instanceof Error ? error.message : String(error)
    }
  } finally {
    if (request === workspaceRequest) loadingWorkspace.value = false
  }
}

async function chooseWorkspace () {
  pickingFolder.value = true
  workspaceError.value = ''
  try {
    const folder = await desktopApi().pickFolderWorkspace()
    if (active && !folder.canceled && folder.rootPath) {
      savingWorkspace.value = true
      const group = await desktopApi().setRoomLocalWorkspace(props.groupId, folder.rootPath, folder.rootName)
      if (active && group.workspaceRoot) {
        workspace.value = { path: group.workspaceRoot, source: 'group' }
      }
    }
  } catch (error) {
    workspaceError.value = error instanceof Error ? error.message : String(error)
  } finally {
    savingWorkspace.value = false
    pickingFolder.value = false
  }
}

async function join () {
  if (!canJoin.value) return
  joining.value = true
  agentError.value = ''
  try {
    const { worker } = await desktopApi().inviteRoomLocalWorker(selectedId.value, props.groupId, {
      role: role.value,
      instructions: instructions.value,
      exitAfterTask: exitAfterTask.value
    })
    if (!active) return
    emit('joined', roomLocalWorkerName(worker))
    role.value = ''
    instructions.value = ''
    await nextTick()
    roleInput.value?.focus()
  } catch (error) {
    agentError.value = error instanceof Error ? error.message : String(error)
  } finally {
    joining.value = false
  }
}

function close () {
  if (!busy.value) emit('close')
}

async function removeWorker (worker: RoomLocalWorker) {
  if (busy.value) return
  removingId.value = worker.id
  workerError.value = ''
  try {
    await desktopApi().removeRoomLocalWorker(props.groupId, worker.id)
  } catch (error) {
    workerError.value = error instanceof Error ? error.message : String(error)
  } finally {
    removingId.value = ''
  }
}

watch(() => [props.taskDirectory, props.targetProjectId], loadWorkspace, { immediate: true })
onMounted(() => {
  dialogRef.value?.showModal()
  void discover()
})
onBeforeUnmount(() => {
  active = false
  workspaceRequest += 1
  dialogRef.value?.close()
})
</script>

<template>
  <UiPageTeleport>
    <dialog data-slot="native-dialog" ref="dialogRef" class="room-agent-dialog" :aria-labelledby="titleId" :aria-describedby="descriptionId" @cancel.prevent="close" @click.self="close">
      <form class="room-agent-surface" @submit.prevent="join">
        <header class="room-agent-header">
          <span class="room-agent-icon header-icon" aria-hidden="true">
            <svg width="21" height="21" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"><path  d="M5.5000 4.0000L18.5000 4.0000L18.5000 4.0000L19.0924 4.0151L19.4613 4.0605L19.7675 4.1361L20.0314 4.2418L20.2600 4.3775L20.4566 4.5434L20.6225 4.7400L20.7582 4.9686L20.8639 5.2325L20.9395 5.5387L20.9849 5.9076L21.0000 6.5000L21.0000 14.5000L20.9849 15.0924L20.9395 15.4613L20.8639 15.7675L20.7582 16.0314L20.6225 16.2600L20.4566 16.4566L20.2600 16.6225L20.0314 16.7582L19.7675 16.8639L19.4613 16.9395L19.0924 16.9849L18.5000 17.0000L5.5000 17.0000L4.9076 16.9849L4.5387 16.9395L4.2325 16.8639L3.9686 16.7582L3.7400 16.6225L3.5434 16.4566L3.3775 16.2600L3.2418 16.0314L3.1361 15.7675L3.0605 15.4613L3.0151 15.0924L3.0000 14.5000L3.0000 6.5000L3.0151 5.9076L3.0605 5.5387L3.1361 5.2325L3.2418 4.9686L3.3775 4.7400L3.5434 4.5434L3.7400 4.3775L3.9686 4.2418L4.2325 4.1361L4.5387 4.0605L4.9076 4.0151L5.5000 4.0000Z" /><path d="M8 21h8m-4-4v4M7 9l2 2-2 2m5 0h4"/></svg>
          </span>
          <div>
            <h2 :id="titleId">{{ $t('chatUi.roomInviteLocalAgent') }}</h2>
            <p :id="descriptionId">{{ $t('chatUi.roomInviteLocalAgentHint') }}</p>
          </div>
          <UiButton variant="ghost" size="icon-sm" class="room-agent-close" type="button" :aria-label="$t('common.close')" :disabled="busy" @click="close">×</UiButton>
        </header>

        <div class="room-agent-body">
          <section class="room-agent-workspace">
            <div class="room-agent-section-head">
              <strong>{{ workspaceLabel }}</strong>
              <UiButton variant="ghost" size="sm" class="room-agent-link" type="button" :disabled="busy" @click="chooseWorkspace">
                {{ workspace?.source === 'group' ? $t('chatUi.roomChangeWorkspace') : $t('chatUi.roomChooseWorkspace') }}
              </UiButton>
            </div>
            <code v-if="workspace" class="room-agent-path" :title="workspace.path">{{ workspace.path }}</code>
            <p v-else-if="loadingWorkspace" class="room-agent-note" role="status">{{ $t('common.loading') }}</p>
            <p v-if="workspace?.source !== 'group' && !loadingWorkspace" class="room-agent-note" role="status">
              {{ $t('chatUi.roomWorkspaceRequired') }}
            </p>
            <p v-if="workspaceError" class="room-agent-error" role="alert">{{ workspaceError }}</p>
          </section>

          <div class="room-agent-section-head">
            <strong>{{ $t('chatUi.roomDiscoveredAgents') }}</strong>
            <UiButton variant="ghost" size="sm" class="room-agent-link" type="button" :disabled="discovering || busy" @click="discover">{{ $t('chatUi.roomRefreshLocalAgents') }}</UiButton>
          </div>
          <p v-if="discovering" class="room-agent-note" role="status">{{ $t('chatUi.roomDiscoveringLocalAgents') }}</p>
          <p v-else-if="!agents.some(agent => agent.available) && !agentError" class="room-agent-note" role="status">{{ $t('chatUi.roomNoLocalAgents') }}</p>
          <div class="room-agent-list" role="radiogroup" :aria-label="$t('chatUi.roomDiscoveredAgents')" :aria-busy="discovering">
            <label
              v-for="agent in availableAgents"
              :key="agent.agentId"
              class="room-agent-row"
              :class="{ selected: selectedId === agent.agentId, unavailable: !agent.available }"
            >
              <span class="room-agent-icon" :data-kind="agent.kind" aria-hidden="true">
                <svg width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="m5 7 5 5-5 5m8 0h6"/></svg>
              </span>
              <span class="room-agent-name">
                <strong>{{ agent.name }}</strong>
                <small>{{ agent.version || $t(agent.available ? 'chatUi.roomAgentInstalled' : 'settings.agentWorkspace.localAgentNotFound') }}</small>
              </span>
              <UiRadio as-child><input v-model="selectedId" type="radio" name="room-local-agent" :value="agent.agentId" :disabled="!agent.available || busy || discovering" /></UiRadio>
            </label>
          </div>
          <fieldset v-if="selectedId" class="room-worker-fields" :disabled="busy">
            <label class="room-worker-label">
              <strong>{{ $t('chatUi.roomWorkerRole') }}</strong>
              <UiInput as-child><input ref="roleInput" v-model="role" maxlength="48" required :placeholder="$t('chatUi.roomWorkerRolePlaceholder')" /></UiInput>
            </label>
            <label class="room-worker-label">
              <strong>{{ $t('chatUi.roomWorkerInstructions') }}</strong>
              <UiTextarea as-child><textarea v-model="instructions" rows="2" maxlength="2000" :placeholder="$t('chatUi.roomWorkerInstructionsPlaceholder')" /></UiTextarea>
            </label>
            <label class="room-worker-option">
              <UiCheckbox as-child><input v-model="exitAfterTask" type="checkbox" /></UiCheckbox>{{ $t('chatUi.roomWorkerAutoExit') }}
            </label>
          </fieldset>
          <p v-if="agentError" class="room-agent-error" role="alert">{{ agentError }}</p>

          <section v-if="props.workers.length || workerError" class="room-worker-roster">
            <div class="room-agent-section-head"><strong>{{ $t('chatUi.roomWorkerRoster', { count: props.workers.length }) }}</strong></div>
            <div v-for="worker in props.workers" :key="worker.id" class="room-worker-row">
              <span class="room-agent-name">
                <strong>{{ roomLocalWorkerName(worker) }}</strong>
                <small>{{ agents.find(agent => agent.kind === worker.kind)?.name || worker.kind }} · {{ $t(worker.exitAfterTask ? 'chatUi.roomWorkerAutoExit' : 'chatUi.roomWorkerStays') }}</small>
              </span>
              <UiButton variant="ghost" size="icon-sm" class="room-agent-link worker-remove" type="button" :disabled="busy" @click="removeWorker(worker)">{{ $t(removingId === worker.id ? 'common.loading' : 'chatUi.roomWorkerLeave') }}</UiButton>
            </div>
            <p v-if="workerError" class="room-agent-error" role="alert">{{ workerError }}</p>
          </section>
        </div>

        <footer class="room-agent-actions">
          <UiButton variant="secondary" size="sm" type="button" :disabled="busy" @click="close">{{ $t('common.close') }}</UiButton>
          <UiButton variant="secondary" size="sm" class="room-agent-join" type="submit" :disabled="!canJoin">{{ $t(joining ? 'chatUi.roomJoiningLocalAgent' : 'chatUi.roomWorkerAdd') }}</UiButton>
        </footer>
      </form>
    </dialog>
  </UiPageTeleport>
</template>

<style scoped>
@reference '../../../../tailwind.css';

.room-agent-dialog {
  position: fixed;
  inset: 0;
  width: min(470px, calc(100vw - 32px));
  height: fit-content;
  max-height: calc(100dvh - 32px);
  margin: auto;
  padding: 0;
  overflow: hidden;
  border: 1px solid var(--app-border-strong);
  @apply rounded-xl [background:var(--app-panel-strong)] text-foreground;
  box-shadow: none;
}

.room-agent-dialog::backdrop {
  background: transparent;
}

.room-agent-surface { display: flex; flex-direction: column; max-height: calc(100dvh - 34px); }
.room-agent-header { display: grid; grid-template-columns: auto 1fr auto; align-items: start; gap: 12px; padding: 20px 20px 15px; }
.room-agent-header h2 { margin: 1px 0 4px; @apply text-(--app-text-strong) text-ui-dialog; line-height: 1.3; }
.room-agent-header p { margin: 0; @apply text-muted-foreground text-ui-caption; line-height: 1.5; }
.room-agent-icon { display: grid; place-items: center; width: 33px; height: 33px; @apply rounded-[var(--ui-radius-control)] [background:var(--app-accent-soft)] text-(--app-accent-strong); }
.header-icon { width: 42px; height: 42px; @apply rounded-[var(--ui-radius-card)]; }
.room-agent-icon[data-kind='claude'] { @apply text-(--app-warning); background: color-mix(in srgb, var(--app-warning) 13%, var(--app-panel)); }
.room-agent-icon[data-kind='opencode'] { @apply text-foreground [background:var(--app-panel-muted)]; }
.room-agent-close { width: 28px; @apply cursor-pointer; }
.room-agent-body { min-height: 0; overflow-y: auto; overscroll-behavior: contain; padding: 0 20px 18px; }
.room-agent-workspace { padding: 10px 12px; margin-bottom: 16px; border: 1px solid var(--app-border); @apply rounded-[var(--ui-radius-control)] [background:var(--app-panel-subtle)]; }
.room-agent-section-head { display: flex; align-items: center; justify-content: space-between; gap: 8px; margin-bottom: 6px; @apply text-ui-caption; }
.room-agent-link { @apply cursor-pointer whitespace-nowrap; }
.room-agent-link:hover:not(:disabled) { text-decoration: underline; }
.room-agent-path { display: block; @apply text-muted-foreground text-ui-caption; line-height: 1.5; overflow-wrap: anywhere; user-select: text; }
.room-agent-list { display: grid; gap: 6px; }
.room-agent-row { display: grid; grid-template-columns: auto minmax(0, 1fr) auto; align-items: center; gap: 10px; padding: 8px 10px; border: 1px solid var(--app-border); @apply rounded-[var(--ui-radius-control)] [background:var(--app-panel)] cursor-pointer; }
.room-agent-row.selected { border-color: color-mix(in srgb, var(--app-accent) 58%, var(--app-border)); background: color-mix(in srgb, var(--app-accent-soft) 52%, var(--app-panel)); }
.room-agent-row.unavailable { opacity: 0.58; @apply cursor-default; }
.room-agent-row input { width: 15px; margin: 0 2px; accent-color: var(--app-accent); }
.room-agent-name { display: grid; gap: 2px; min-width: 0; @apply text-ui-body; }
.room-agent-name small { overflow: hidden; @apply text-muted-foreground text-ui-caption text-ellipsis whitespace-nowrap; }
.room-worker-fields { display: grid; gap: 10px; min-width: 0; margin: 14px 0 0; padding: 0; border: 0; }
.room-worker-label { display: grid; gap: 5px; @apply text-ui-caption; }
.room-worker-label input, .room-worker-label textarea { box-sizing: border-box; width: 100%; }
.room-worker-label textarea { resize: vertical; }
.room-worker-option { display: flex; align-items: center; gap: 6px; @apply text-muted-foreground text-ui-caption; }
.room-worker-option input { margin: 0; accent-color: var(--app-accent); }
.room-worker-roster { margin-top: 15px; padding-top: 11px; border-top: 1px solid var(--app-border); }
.room-worker-row { display: flex; align-items: center; justify-content: space-between; gap: 10px; padding: 7px 0; }
.room-agent-note, .room-agent-error { margin: 6px 0; @apply text-muted-foreground text-ui-caption; line-height: 1.5; overflow-wrap: anywhere; }
.room-agent-error { @apply text-(--app-danger); }
.room-agent-actions { display: flex; justify-content: flex-end; gap: 8px; padding: 12px 20px; border-top: 1px solid var(--app-border); }
.room-agent-actions button { @apply cursor-pointer; }
.room-agent-dialog button:disabled { opacity: 0.55; @apply cursor-not-allowed; }
.room-agent-dialog :focus-visible { outline: 2px solid var(--app-accent); outline-offset: 2px; }
</style>
