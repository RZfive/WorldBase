<script setup lang="ts">
import { computed, onBeforeUnmount, ref, watch } from 'vue'
import UiButton from '../../ui/button/Button.vue'
import UiCheckbox from '../../ui/checkbox/Checkbox.vue'
import UiInput from '../../ui/input/Input.vue'
import UiNativeSelect from '../../ui/native-select/NativeSelect.vue'
import UiTextarea from '../../ui/textarea/Textarea.vue'
import CliAgentInviteDialog from './CliAgentInviteDialog.vue'
import CliAgentModelFields from './CliAgentModelFields.vue'
import type { AgentDefinition, AgentGroupDefinition, AIExecutionAuthMode } from '../panel/types'
import { localWorkerKindFromId, type RoomLocalWorker } from '../../../../shared/local-agent-types'
import type { OnlineGroup, OnlineGroupMember } from '../../../../shared/online-group-types'

const props = defineProps<{
  group: AgentGroupDefinition
  onlineGroup?: OnlineGroup | null
  onlineMember?: OnlineGroupMember
  worker?: RoomLocalWorker
  agent?: AgentDefinition
  authMode?: AIExecutionAuthMode
}>()
const emit = defineEmits<{ close: []; groupChanged: [AgentGroupDefinition]; onlineChanged: []; agentChanged: [AgentDefinition]; authModeChanged: [AIExecutionAuthMode] }>()

const online = props.onlineGroup && props.onlineMember ? { group: props.onlineGroup, member: props.onlineMember } : undefined
const worker = props.worker
const agentId = online?.member.agentId || props.agent?.id || (worker && `local_cli_${worker.kind}`) || ''
const detectedKind = agentId.startsWith('local_cli_') ? agentId.slice('local_cli_'.length) : undefined
const cliKind = worker?.kind || (online?.member.agentRuntime === 'local-cli' ? localWorkerKindFromId(agentId) : null) ||
  ((online?.member.agentRuntime === 'local-cli' || props.agent?.providerId === 'local-cli') &&
  (detectedKind === 'codex' || detectedKind === 'claude' || detectedKind === 'opencode') ? detectedKind : undefined)
const cliPlatformId = cliKind ? `local_cli_${cliKind}` : agentId
const supportsCliOptions = Boolean(cliKind && (worker || online))
const name = ref(online?.member.agentName || worker?.role || props.agent?.name || '')
const description = ref(online?.member.agentDescription ?? worker?.instructions ?? props.agent?.description ?? '')
const providerId = ref('')
const modelId = ref(worker?.modelId || '')
const reasoningEffort = ref(worker?.reasoningEffort || '')
const temperature = ref<string | number>('')
const providers = ref<Awaited<ReturnType<NonNullable<typeof window.electronAPI>['getProviders']>>['providers']>([])
const currentProvider = computed(() => providers.value.find(provider => provider.id === providerId.value))
const models = computed(() => Array.from(new Set([modelId.value, ...(currentProvider.value?.models || [])].filter(Boolean))))
const granted = ref<string[]>([])
const authMode = ref(props.authMode)
let savedGrants: string[] = []
let initialRuntime = ''
const peers = computed(() => props.onlineGroup?.members.filter(member => member.kind === 'human' && member.peerId !== online?.member.peerId) ?? [])
const definition = ref(props.agent)
const loading = ref(true)
const ready = ref(false)
const saving = ref(false)
const error = ref('')
let mounted = true
onBeforeUnmount(() => { mounted = false })

watch(providerId, () => {
  if (ready.value) modelId.value = currentProvider.value?.activeModel || ''
}, { flush: 'sync' })

function runtimeSignature (): string {
  return JSON.stringify([providerId.value, modelId.value, reasoningEffort.value, String(temperature.value)])
}

async function load (): Promise<void> {
  loading.value = true
  error.value = ''
  const api = window.electronAPI!
  try {
    if (online) {
      const settings = await api.getOnlineGroupAgentSettings(online.group.id, online.member.id)
      savedGrants = settings.grantedPeerIds
      granted.value = [...savedGrants]
      modelId.value = settings.modelId || ''
      reasoningEffort.value = settings.reasoningEffort || ''
    }
    if (!cliKind) {
      const config = await api.getProviders()
      definition.value = online ? await api.getAgent(agentId) || undefined : props.agent
      providers.value = config.providers
      const agent = definition.value
      providerId.value = agent?.providerId || config.activeProviderId || config.providers[0]?.id || ''
      modelId.value = agent?.modelId || currentProvider.value?.activeModel || ''
      temperature.value = agent?.temperature ?? ''
    }
    initialRuntime = runtimeSignature()
    ready.value = true
  } catch (caught) {
    error.value = caught instanceof Error ? caught.message : String(caught)
  } finally {
    loading.value = false
  }
}
void load()

async function save (): Promise<void> {
  if (!ready.value || saving.value || !name.value.trim()) return
  const api = window.electronAPI!
  saving.value = true
  error.value = ''
  const cliOptions = { modelId: modelId.value, reasoningEffort: reasoningEffort.value }
  const agentName = name.value.trim()
  const summary = description.value.trim()
  const runtimeChanged = initialRuntime !== runtimeSignature()
  try {
    if (online && (agentName !== online.member.agentName || summary !== (online.member.agentDescription ?? '') || (cliKind && runtimeChanged))) {
      await api.updateOnlineGroupAgent(online.group.id, online.member.id, agentName, summary, cliKind && runtimeChanged ? cliOptions : undefined)
      emit('onlineChanged')
    }
    if (worker) {
      const group = await api.updateRoomLocalWorker(props.group.id, worker.id, {
        role: agentName, instructions: summary, exitAfterTask: worker.exitAfterTask, ...cliOptions
      })
      emit('groupChanged', group)
    } else if (definition.value && (!online || (!cliKind && runtimeChanged))) {
      const runtime = cliKind || !runtimeChanged ? {} : {
        providerId: providerId.value || undefined,
        modelId: modelId.value || undefined,
        temperature: temperature.value === '' ? null : Number(temperature.value)
      }
      const agent = await api.saveAgent({
        id: definition.value.id, ...runtime,
        ...(!online ? { name: agentName, description: summary } : {})
      })
      emit('agentChanged', agent)
    }
    if (online && (savedGrants.length !== granted.value.length || savedGrants.some(peerId => !granted.value.includes(peerId)))) {
      savedGrants = await api.setOnlineGroupAgentGrants(online.group.id, online.member.id, [...granted.value])
    }
    if (!online && authMode.value && authMode.value !== props.authMode) emit('authModeChanged', authMode.value)
    if (mounted) emit('close')
  } catch (caught) {
    error.value = caught instanceof Error ? caught.message : String(caught)
  } finally {
    saving.value = false
  }
}
</script>

<template>
  <CliAgentInviteDialog :open="true" :title="$t('onlineGroups.agentSettings')" :busy="saving" @close="emit('close')" @submit="save">
    <p v-if="loading" role="status">{{ $t('common.loading') }}</p>
    <fieldset class="agent-settings-fields" :disabled="!ready || saving">
      <label class="agent-settings-field">
        <span>{{ $t('onlineGroups.agentSettingsName') }}</span>
        <UiInput v-model="name" :maxlength="worker ? 48 : 80" required />
      </label>
      <label class="agent-settings-field">
        <span>{{ $t('onlineGroups.agentSettingsDescription') }}</span>
        <UiTextarea as-child>
          <textarea v-model="description" class="agent-settings-input" rows="3" :maxlength="worker ? 2000 : 1000" />
        </UiTextarea>
      </label>
      <CliAgentModelFields v-if="cliKind && supportsCliOptions" :agent-id="cliPlatformId" :kind="cliKind"
        :group-id="worker ? group.id : undefined" :disabled="saving" keep-default
        v-model:model-id="modelId" v-model:reasoning-effort="reasoningEffort" />
      <template v-else-if="!cliKind && definition">
        <div class="agent-settings-model-row">
          <label class="agent-settings-field">
            <span>{{ $t('onlineGroups.agentSettingsProvider') }}</span>
            <UiNativeSelect v-model="providerId" class="agent-settings-input">
              <option v-for="provider in providers" :key="provider.id" :value="provider.id">{{ provider.name }}</option>
            </UiNativeSelect>
          </label>
          <label class="agent-settings-field">
            <span>{{ $t('localGroupSettings.cliModel') }}</span>
            <UiNativeSelect v-model="modelId" class="agent-settings-input">
              <option v-for="model in models" :key="model" :value="model">{{ model }}</option>
            </UiNativeSelect>
          </label>
        </div>
        <label class="agent-settings-field">
          <span>{{ $t('settings.provider.temperature') }}</span>
          <UiInput v-model="temperature" type="number" min="0" max="2" step="0.01" :placeholder="$t('localGroupSettings.cliDefault')" />
        </label>
        <p class="agent-settings-hint">{{ $t('onlineGroups.agentSettingsSharedModel') }}</p>
      </template>
      <section v-if="online" class="agent-settings-access" aria-labelledby="agent-settings-access-heading">
        <h3 id="agent-settings-access-heading">{{ $t('onlineGroups.agentSettingsGrants') }}</h3>
        <p class="agent-settings-hint">{{ $t('onlineGroups.agentSettingsGrantHint') }}</p>
        <div v-if="peers.length" class="agent-settings-peers">
          <label v-for="peer in peers" :key="peer.peerId" class="agent-settings-peer">
            <UiCheckbox as-child><input v-model="granted" type="checkbox" :value="peer.peerId" /></UiCheckbox>
            <span>{{ peer.peerName }}</span>
            <small :title="peer.peerId">{{ peer.peerId.slice(-8) }}</small>
          </label>
        </div>
        <p v-else class="agent-settings-hint">{{ $t('onlineGroups.agentSettingsNoPeers') }}</p>
      </section>
      <label v-else-if="authMode" class="agent-settings-field agent-settings-access">
        <span>{{ $t('onlineGroups.agentSettingsRoomAuth') }}</span>
        <UiNativeSelect v-model="authMode" class="agent-settings-input">
          <option value="strict">{{ $t('onlineGroups.agentSettingsStrict') }}</option>
          <option value="auto">{{ $t('onlineGroups.agentSettingsAuto') }}</option>
        </UiNativeSelect>
      </label>
    </fieldset>
    <p v-if="error" class="agent-settings-error" role="alert">{{ error }}</p>
    <UiButton v-if="error && !ready" variant="secondary" size="sm" type="button" @click="load">{{ $t('common.retry') }}</UiButton>
    <template #actions>
      <UiButton variant="ghost" size="sm" type="button" :disabled="saving" @click="emit('close')">{{ $t('common.cancel') }}</UiButton>
      <UiButton variant="default" size="sm" type="submit" :disabled="saving || !ready || !name.trim()">{{ $t('common.save') }}</UiButton>
    </template>
  </CliAgentInviteDialog>
</template>

<style scoped>
@reference '../../../../tailwind.css';

.agent-settings-fields { display: grid; gap: 12px; min-width: 0; margin: 0; padding: 0; border: 0; }
.agent-settings-field { display: grid; gap: 5px; min-width: 0; @apply text-ui-caption font-medium; }
.agent-settings-field :deep([data-slot="native-select-wrapper"]) { @apply min-w-0 w-full; }
.agent-settings-input { width: 100%; min-width: 0; min-height: 36px; padding: 8px 12px; border: 0; border-radius: var(--ui-radius-control); @apply bg-ui-field text-ui-body text-ui-ink; }
textarea.agent-settings-input { resize: vertical; }
.agent-settings-input:hover { @apply bg-ui-field-hover; }
.agent-settings-input:focus-visible { outline: 2px solid var(--ui-focus); outline-offset: 2px; }
.agent-settings-model-row { display: grid; grid-template-columns: minmax(0, 2fr) minmax(0, 3fr); gap: 10px; }
.agent-settings-access { display: grid; gap: 6px; padding-top: 12px; border-top: 1px solid var(--app-border); }
.agent-settings-access h3 { @apply text-ui-body font-medium; }
.agent-settings-hint { @apply text-ui-caption text-muted-foreground; }
.agent-settings-peers { display: grid; max-height: 150px; overflow-y: auto; }
.agent-settings-peer { display: grid; grid-template-columns: auto minmax(0, 1fr) auto; align-items: center; gap: 8px; padding: 5px 0; @apply text-ui-caption; }
.agent-settings-peer input { accent-color: var(--ui-primary); }
.agent-settings-peer span { overflow-wrap: anywhere; }
.agent-settings-peer small { @apply text-muted-foreground; }
.agent-settings-error { color: var(--app-danger); overflow-wrap: anywhere; @apply text-ui-caption; }
</style>
