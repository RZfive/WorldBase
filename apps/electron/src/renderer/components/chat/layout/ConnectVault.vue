<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref, shallowRef, watch } from 'vue'
import { useI18n } from 'vue-i18n'
import UiButton from '../../ui/button/Button.vue'
import UiInput from '../../ui/input/Input.vue'
import UiNativeSelect from '../../ui/native-select/NativeSelect.vue'
import type { Binding, VaultEntry, VaultResult } from '../../../../shared/connect.js'

const props = defineProps<{ binding: Binding, revision: number }>()
const { t, locale } = useI18n()
const api = window.electronAPI!
const cloud = shallowRef<VaultResult>()
const entries = shallowRef<VaultEntry[]>([])
const sources = shallowRef<VaultEntry[]>([])
const sourceId = ref('')
const selected = computed(() => sources.value.find(s => s.id === sourceId.value))
const suffix = computed(() => props.binding.account.id.slice(-8))
const input = ref('')
const pending = ref('')
const displayed = ref('')
const qr = ref('')
const unlocked = ref(false)
const clearing = ref(false)
const confirmation = ref('')
const busy = ref(false)
const notice = ref('')
const problem = ref('')
// Never store a recovery code in the settings store, logs or browser storage.
let recovery = ''
let generation = 0
let timer: ReturnType<typeof setTimeout> | undefined
function lock () {
  generation++
  clearTimeout(timer)
  recovery = pending.value = input.value = displayed.value = qr.value = confirmation.value = ''
  unlocked.value = clearing.value = false
  entries.value = sources.value = []
  sourceId.value = notice.value = problem.value = ''
}
function arm () {
  clearTimeout(timer)
  timer = setTimeout(lock, 300_000)
}
function hidden () { if (document.hidden) lock() }
const call = (action: string, fields: Record<string, unknown> = {}) =>
  api.connect({ op: 'vault', spaceId: props.binding.spaceId, action, ...fields })
function update (result: VaultResult) {
  if (result.enabled == null || result.revision == null) throw new Error(t('connect.vaultError'))
  cloud.value = { enabled: result.enabled, revision: result.revision, updatedAt: result.updatedAt }
  entries.value = result.entries ?? []
}
async function run (fn: (current: () => boolean) => Promise<void>) {
  if (busy.value) return
  const version = generation
  const current = () => version === generation
  busy.value = true
  problem.value = notice.value = ''
  try {
    await fn(current)
    if (current() && (input.value || pending.value || recovery)) arm()
  } catch (error) {
    if (!current()) return
    const reason = error instanceof Error ? error.message.replace(/^Error invoking remote method '[^']+': (?:Error: )?/, '') : ''
    problem.value = reason.includes(t('connect.cancelled')) ? t('connect.cancelled')
      : locale.value.startsWith('zh') && /^[\u4e00-\u9fff][^\r\n]{1,150}$/.test(reason) ? reason : t('connect.vaultError')
  } finally { busy.value = false }
}
function refresh () {
  if (busy.value) return
  lock()
  cloud.value = undefined
  void run(async current => {
    const state = await call('status')
    if (current()) update(state)
  })
}
function generate () {
  void run(async current => {
    const result = await call('generate')
    if (!current() || !result.code) return
    qr.value = ''
    pending.value = displayed.value = result.code
  })
}
function showQR () {
  void run(async current => {
    const code = displayed.value
    const image = await import('qrcode')
    const data = await image.toDataURL(code, { margin: 4, width: 196 })
    if (current() && displayed.value === code) qr.value = data
  })
}
function copy () {
  void run(async current => {
    await navigator.clipboard.writeText(displayed.value)
    if (current()) notice.value = t('connect.vaultCopied')
  })
}
function open () {
  const code = pending.value || input.value.trim()
  const creating = !!pending.value
  if (!code) return
  void run(async current => {
    const local = await call('sources')
    if (!current()) return
    if (cloud.value?.enabled) {
      const revision = cloud.value.revision
      const result = await (creating
        ? call('rotate', { revision, recovery, newRecovery: code })
        : call('unlock', { revision, recovery: code }))
      if (!current()) return
      update(result)
      if (creating) notice.value = t('connect.vaultRotated')
    }
    sources.value = local.sources || []
    sourceId.value = sources.value[0]?.id ?? ''
    recovery = code
    pending.value = input.value = displayed.value = qr.value = ''
    unlocked.value = true
  })
}
function change (action: 'put' | 'remove' | 'import' | 'clear', target?: VaultEntry) {
  const revision = cloud.value?.revision
  if (revision == null || (action !== 'clear' && (!target || !recovery))) return
  void run(async current => {
    const result = await call(action, action === 'clear' ? { revision, confirmation: confirmation.value } : {
      revision, recovery, expectedUrl: target!.baseUrl, ...(action === 'put' ? { sourceId: target!.id } : { entryId: target!.id })
    })
    if (!current()) return
    if (action === 'import') {
      if (!result.saved) throw new Error(t('connect.vaultError'))
      notice.value = t('connect.vaultImported')
      return
    }
    if (action === 'clear') lock()
    update(result)
    notice.value = t('connect.' + ({ put: 'vaultUploaded', remove: 'vaultRemoved', clear: 'vaultCleared' }[action]))
  })
}
watch(() => props.revision, refresh, { immediate: true })
onMounted(() => document.addEventListener('visibilitychange', hidden))
onBeforeUnmount(() => { document.removeEventListener('visibilitychange', hidden); lock() })
</script>

<template>
  <section class="card key-sync" :aria-busy="busy">
    <div class="line">
      <h3 class="grow">{{ t('connect.vault') }}</h3>
      <UiButton v-if="unlocked || pending || input" size="sm" variant="secondary" @click="lock">{{ t('connect.vaultLock') }}</UiButton>
      <UiButton size="sm" variant="ghost" :disabled="busy" @click="refresh">{{ t('connect.refresh') }}</UiButton>
    </div>
    <div>
      <strong v-if="cloud">{{ cloud.enabled ? t('connect.vaultUpdated', { revision: cloud.revision, time: new Date((cloud.updatedAt ?? 0) * 1000).toLocaleString() }) : t('connect.vaultEmpty') }}</strong>
      <p>{{ t('connect.vaultSubtitle') }}</p>
    </div>
    <p v-if="problem || notice" role="status" :class="{ warn: problem }">{{ problem || notice }}</p>
    <template v-if="cloud">
      <template v-if="displayed">
        <div class="stack row">
          <strong>{{ pending && cloud.enabled ? t('connect.vaultRotate') : t('connect.vaultCode') }}</strong>
          <p v-if="pending && cloud.enabled">{{ t('connect.vaultRotateWarning') }}</p>
          <p>{{ t('connect.vaultHint') }}</p>
          <code class="secret">{{ displayed }}</code>
          <div class="line">
            <UiButton size="sm" variant="secondary" :disabled="busy" @click="copy">{{ t('connect.copy') }}</UiButton>
            <UiButton v-if="!qr" size="sm" variant="secondary" :disabled="busy" @click="showQR">{{ t('connect.vaultQR') }}</UiButton>
            <UiButton v-if="!pending" size="sm" variant="ghost" @click="displayed = qr = ''">{{ t('connect.vaultHide') }}</UiButton>
          </div>
          <small>{{ t('connect.vaultCopyNote') }}</small>
          <div v-if="qr">
            <img :src="qr" :alt="t('connect.vaultQR')" width="196" height="196" draggable="false" />
            <small>{{ t('connect.vaultQRNote') }}</small>
          </div>
          <div v-if="pending" class="line">
            <UiButton size="sm" :disabled="busy" @click="open">{{ t('connect.vaultConfirm') }}</UiButton>
            <UiButton size="sm" variant="ghost" :disabled="busy" @click="pending = displayed = qr = ''">{{ t('common.cancel') }}</UiButton>
          </div>
        </div>
      </template>
      <template v-else-if="!unlocked">
        <p>{{ t('connect.vaultManual') }}</p>
        <form v-if="cloud.enabled" class="line" @submit.prevent="open">
          <UiInput as-child><input v-model="input" class="grow" type="password" autocomplete="off" :spellcheck="false"
            maxlength="96" :aria-label="t('connect.vaultCode')" :placeholder="t('connect.vaultPaste')" :disabled="busy" @input="arm" /></UiInput>
          <UiButton size="sm" type="submit" :disabled="busy || !input.trim()">{{ t('connect.vaultUnlock') }}</UiButton>
        </form>
        <div v-else class="line"><UiButton size="sm" :disabled="busy" @click="generate">{{ t('connect.vaultSetup') }}</UiButton></div>
      </template>
      <template v-else>
        <strong>{{ t('connect.vaultSources') }}</strong>
        <p v-if="!cloud.enabled">{{ t('connect.vaultFirst') }}</p>
        <div v-if="selected" class="line">
          <UiNativeSelect v-model="sourceId" :disabled="busy" :aria-label="t('connect.vaultSources')">
            <option v-for="item in sources" :key="item.id" :value="item.id">{{ item.name }} · {{ item.baseUrl }}</option>
          </UiNativeSelect>
          <UiButton size="sm" :disabled="busy" @click="change('put', selected)">{{ t('connect.vaultUpload') }}</UiButton>
        </div>
        <p v-else>{{ t('connect.vaultNone') }}</p>
        <template v-if="cloud.enabled">
          <strong>{{ t('connect.vaultList') }}</strong>
          <p v-if="!entries.length">{{ t('connect.vaultNoEntries') }}</p>
          <div v-for="entry in entries" :key="entry.id" class="line row">
            <div class="grow"><strong>{{ entry.name }}</strong><p>{{ entry.baseUrl }}</p><small>{{ entry.activeModel }}</small></div>
            <UiButton size="sm" variant="secondary" :disabled="busy" @click="change('import', entry)">{{ t('connect.vaultImport') }}</UiButton>
            <UiButton size="sm" class="warn" variant="ghost" :disabled="busy" @click="change('remove', entry)">{{ t('connect.vaultRemove') }}</UiButton>
          </div>
        </template>
        <div class="line row">
          <UiButton size="sm" variant="secondary" :disabled="busy" @click="displayed = recovery">{{ t('connect.vaultShow') }}</UiButton>
          <UiButton v-if="cloud.enabled" size="sm" variant="ghost" :disabled="busy" @click="generate">{{ t('connect.vaultRotate') }}</UiButton>
        </div>
      </template>
      <p>{{ t('connect.vaultAutoLock') }}</p>
      <div v-if="cloud.enabled && !displayed && !unlocked" class="stack row">
        <div v-if="!clearing" class="line">
          <UiButton size="sm" class="warn" variant="ghost" :disabled="busy" @click="clearing = true">{{ t('connect.vaultClear') }}</UiButton>
        </div>
        <template v-else>
          <p class="warn">{{ t('connect.vaultClearWarning') }}</p>
          <label>{{ t('connect.vaultClearHint', { suffix }) }}
            <UiInput v-model="confirmation" maxlength="8" autocomplete="off" :disabled="busy" />
          </label>
          <div class="line">
            <UiButton size="sm" variant="secondary" class="warn" :disabled="busy || confirmation !== suffix" @click="change('clear')">{{ t('connect.vaultClear') }}</UiButton>
            <UiButton size="sm" variant="ghost" @click="clearing = false; confirmation = ''">{{ t('common.cancel') }}</UiButton>
          </div>
        </template>
      </div>
    </template>
    <small v-if="busy">{{ t('common.loading') }}</small>
  </section>
</template>

<style scoped>
@reference '../../../../tailwind.css';

.key-sync .secret { @apply break-all bg-ui-field rounded-(--ui-radius-control); padding:12px; }
.key-sync img { @apply max-w-full h-auto; }
</style>
