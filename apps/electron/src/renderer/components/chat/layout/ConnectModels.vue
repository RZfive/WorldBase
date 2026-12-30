<script setup lang="ts">
import { computed, ref, shallowRef, watch } from 'vue'
import { useI18n } from 'vue-i18n'
import UiButton from '../../ui/button/Button.vue'
import UiInput from '../../ui/input/Input.vue'
import UiCheckbox from '../../ui/checkbox/Checkbox.vue'
import UiNativeSelect from '../../ui/native-select/NativeSelect.vue'
import { connectPageUrl, type Catalog, type Directory, type Policy } from '../../../../shared/connect'

const props = defineProps<{ directory: Directory, revision: number }>()
const emit = defineEmits<{ error: [unknown] }>()
const { t, locale } = useI18n()
const api = window.electronAPI!
const catalog = shallowRef<Catalog>()
const plan = computed(() => catalog.value?.entitlements)
const hosts = computed(() => props.directory.devices.filter(d => d.kind === 'desktop' && d.accountId === props.directory.account.id))
const busy = ref(false)
const saved = ref(false)
const draft = ref<Policy>()
const modes = ['local', 'byok', 'worldbase_cloud'] as const

function apply (profile: Policy) {
  draft.value = {
    mode: profile.mode, modelId: profile.modelId, revision: profile.revision,
    dailyTokens: profile.dailyTokens, perRunTokens: profile.perRunTokens,
    allowedHostIds: profile.allowedHostIds.filter(id => hosts.value.some(h => h.id === id))
  }
}
async function load () {
  if (busy.value) return
  busy.value = true
  try {
    const result = await api.connect({ op: 'models', spaceId: props.directory.spaceId })
    catalog.value = result
    apply(result.profile)
    saved.value = false
  } catch (e) { emit('error', e) } finally { busy.value = false }
}
async function managePlan () {
  try {
    const result = await api.openExternalUrl(connectPageUrl('plan', locale.value))
    if (!result.ok) throw new Error(result.error ?? t('connect.error'))
  } catch (e) { emit('error', e) }
}
async function save () {
  const item = draft.value
  if (!item || busy.value) return
  busy.value = true
  try {
    apply(await api.connect({ op: 'saveProfile', spaceId: props.directory.spaceId, profile: {
      mode: item.mode, modelId: item.mode === 'local' ? null : item.modelId, revision: item.revision,
      dailyTokens: Number(item.dailyTokens), perRunTokens: Number(item.perRunTokens),
      allowedHostIds: [...item.allowedHostIds]
    } }))
    saved.value = true
  } catch (e) { emit('error', e) } finally { busy.value = false }
}
watch(() => props.revision, load, { immediate: true })
</script>

<template>
  <form v-if="plan && draft && catalog" class="card" @input="saved = false" @submit.prevent="save">
    <div class="line">
      <h3>{{ t(plan.plan === 'pro' ? 'connect.pro' : plan.plan === 'trial' ? 'connect.trial' : 'connect.free') }}</h3>
      <UiButton type="button" size="sm" variant="secondary" @click="managePlan">{{ t('connect.managePlan') }}</UiButton>
      <small v-if="plan.validUntil && plan.plan !== 'free'">{{ t('connect.expires', { time: new Date(plan.validUntil * 1000).toLocaleDateString() }) }}</small>
    </div>
    <p>{{ t('connect.planLimits', { devices: plan.deviceLimit, groups: plan.groupLimit }) }}</p>
    <dl class="plan-usage">
      <div v-if="plan.tokenBalance != null"><dt>{{ t('connect.balance') }}</dt><dd>{{ plan.tokenBalance.toLocaleString(locale) }}</dd></div>
      <div><dt>{{ t('connect.dailyLimit') }}</dt><dd>{{ plan.dailyTokens.toLocaleString(locale) }}</dd></div>
    </dl>
    <p v-if="!plan.gatewayEnabled">{{ t('connect.noCloud') }}</p>
    <div class="line">
      <label>{{ t('connect.mode') }}
        <UiNativeSelect v-model="draft.mode" :disabled="busy">
          <option v-for="key in modes" :key="key" :value="key" :disabled="key !== 'local' && (!catalog.models.length || (key === 'worldbase_cloud' && (!plan.cloud || !plan.gatewayEnabled)))">{{ t('connect.' + key) }}</option>
        </UiNativeSelect>
      </label>
      <label v-if="draft.mode !== 'local'">{{ t('connect.model') }}
        <UiNativeSelect v-model="draft.modelId" :disabled="busy" required>
          <option :value="null" disabled>{{ t('connect.modelHint') }}</option>
          <option v-for="model in catalog.models" :key="model.id" :value="model.id">{{ model.provider }} · {{ model.label }}</option>
        </UiNativeSelect>
      </label>
    </div>
    <div class="line">
      <label class="grow">{{ t('connect.daily') }}
        <UiInput as-child><input v-model.number="draft.dailyTokens" type="number" min="0" step="1" :max="draft.mode === 'worldbase_cloud' ? plan.dailyTokens : 100000000" required :disabled="busy" /></UiInput>
      </label>
      <label class="grow">{{ t('connect.run') }}
        <UiInput as-child><input v-model.number="draft.perRunTokens" type="number" min="0" step="1" :max="draft.dailyTokens" required :disabled="busy" /></UiInput>
      </label>
    </div>
    <strong>{{ t('connect.hosts') }}</strong>
    <label v-for="host in hosts" :key="host.id" class="line check">
      <UiCheckbox as-child><input v-model="draft.allowedHostIds" type="checkbox" :value="host.id" :disabled="busy" /></UiCheckbox>
      {{ host.name }} · {{ host.safetyCode }}
    </label>
    <div class="line">
      <UiButton size="sm" type="submit" :disabled="busy || (draft.mode !== 'local' && !catalog.models.some(m => m.id === draft?.modelId))">{{ t('common.save') }}</UiButton>
      <p v-if="saved" role="status">{{ t('connect.saved') }}</p>
    </div>
  </form>
  <p v-else-if="busy">{{ t('common.loading') }}</p>
</template>

<style scoped>
@reference '../../../../tailwind.css';

.plan-usage { @apply grid; grid-template-columns:repeat(auto-fit,minmax(min(190px, 100%),1fr)); gap:10px; }
.plan-usage div { background:var(--ui-canvas); padding:12px 16px; border-radius:var(--ui-radius-control); }
.plan-usage dt { font-size:12px; color:var(--ui-muted); }
.plan-usage dd { @apply font-semibold tabular-nums; font-size:19px; margin-top:3px; }
</style>
