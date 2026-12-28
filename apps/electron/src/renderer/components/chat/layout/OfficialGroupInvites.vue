<script setup lang="ts">
import { computed, ref, shallowRef, watch } from 'vue'
import { useI18n } from 'vue-i18n'
import { Copy, QrCode } from '@lucide/vue'
import UiButton from '../../ui/button/Button.vue'
import UiCheckbox from '../../ui/checkbox/Checkbox.vue'
import UiInput from '../../ui/input/Input.vue'
import UiNativeSelect from '../../ui/native-select/NativeSelect.vue'
import type { Directory, GroupInvite } from '../../../../shared/connect.js'
import { groupUrl } from '../../../../shared/official-groups'

const props = defineProps<{ directory: Directory, groupId: string, now: number }>()
const emit = defineEmits<{ error: [unknown], refresh: [], close: [] }>()
const { t } = useI18n()
const api = window.electronAPI!
const legacy = !props.directory.officialGroups
const audienceMode = ref(legacy ? 'directed' : 'multiple')
const directed = computed(() => audienceMode.value === 'directed')
const target = ref('')
const review = ref(legacy)
const duration = ref(legacy ? 900 : 86400)
const uses = ref(10)
const busy = ref(false)
const confirmRevoke = ref('')
const notice = ref('')
const qr = ref('')
const issued = shallowRef<{ url: string, invite: GroupInvite }>()
const entries = computed(() => (props.directory.groupInvites || [])
  .filter(entry => entry.groupId === props.groupId && entry.expiresAt > props.now))
const active = computed(() => {
  const invite = issued.value?.invite
  if (!invite || invite.expiresAt <= props.now) return
  const row = entries.value.find(entry => entry.id === invite.id) ?? invite
  if (row.used + (row.pendingCount ?? 0) < row.maxUses) return row
})
const validTarget = computed(() => !directed.value || /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i.test(target.value.trim()))
const time = (until: number) => new Date(until * 1000).toLocaleString()
watch(directed, single => {
  duration.value = single ? 900 : 86400
  review.value = single
})
watch(() => props.directory.groupInvites, invites => {
  if (issued.value && invites && !invites.some(item => item.id === issued.value?.invite.id)) issued.value = undefined
})
watch(active, async (entry, _, cleanup) => {
  qr.value = ''
  const url = issued.value?.url
  if (!url || !entry) return
  let stale = false
  cleanup(() => { stale = true })
  try {
    const { toDataURL } = await import('qrcode')
    const image = await toDataURL(url, { width: 320, margin: 4, errorCorrectionLevel: 'M' })
    if (!stale) qr.value = image
  } catch {
    if (!stale) notice.value = t('connect.qrUnavailable')
  }
})
async function issue () {
  if (busy.value || !validTarget.value) return
  busy.value = true
  notice.value = confirmRevoke.value = ''
  try {
    const result = await api.connect({
      op: 'link', spaceId: props.directory.spaceId, purpose: 'group', groupId: props.groupId,
      ...(directed.value ? { audience: target.value.trim().toLowerCase() } : {}),
      ...(legacy ? {} : { seconds: duration.value, maxUses: directed.value ? 1 : uses.value, approvalRequired: review.value })
    })
    const url = groupUrl(result.code)
    if (!url || result.purpose !== 'group') throw new Error(t('connect.invalidGroupLink'))
    const invite = legacy
      ? { ...result, groupId: props.groupId, maxUses: 1, approvalRequired: true, used: 0 }
      : result
    if (invite.groupId !== props.groupId) throw new Error(t('connect.invalidGroupLink'))
    issued.value = { url, invite }
    emit('refresh')
  } catch (e) { emit('error', e) } finally { busy.value = false }
}
async function revoke (id: string) {
  if (busy.value) return
  if (confirmRevoke.value !== id) { confirmRevoke.value = id; return }
  busy.value = true
  try {
    await api.connect({ op: 'revokeGroupLink', spaceId: props.directory.spaceId, groupId: props.groupId, linkId: id })
    if (issued.value?.invite.id === id) issued.value = undefined
    notice.value = t('connect.inviteRevoked')
    emit('refresh')
  } catch (e) { emit('error', e) } finally { confirmRevoke.value = ''; busy.value = false }
}
async function copy () {
  if (!issued.value || !active.value) return
  try {
    await navigator.clipboard.writeText(issued.value.url)
    notice.value = t('connect.copied')
  } catch (e) { emit('error', e) }
}
</script>

<template>
  <div class="stack row">
    <form class="stack" @submit.prevent="issue">
      <div class="line">
        <strong class="grow">{{ t('connect.invite') }}</strong>
        <UiButton variant="ghost" type="button" size="sm" :disabled="busy" @click="emit('close')">{{ t('common.close') }}</UiButton>
      </div>
      <div v-if="!legacy" class="line">
        <label class="line">
          <span>{{ t('connect.inviteFor') }}</span>
          <UiNativeSelect v-model="audienceMode" :disabled="busy">
            <option value="multiple">{{ t('connect.multiple') }}</option>
            <option value="directed">{{ t('connect.directed') }}</option>
          </UiNativeSelect>
        </label>
        <label class="line">
          <span>{{ t('connect.duration') }}</span>
          <UiNativeSelect v-model="duration" :disabled="busy">
            <option :value="900">{{ t('connect.minutes', { n: 15 }) }}</option>
            <option v-for="hours in [1, 24]" :key="hours" :value="hours * 3600">{{ t('connect.hours', { n: hours }) }}</option>
            <option :value="604800">{{ t('connect.days', { n: 7 }) }}</option>
          </UiNativeSelect>
        </label>
        <label v-if="!directed" class="line">
          <span>{{ t('connect.maxUses') }}</span>
          <UiNativeSelect v-model="uses" :disabled="busy">
            <option v-for="n in [1, 5, 10, 24]" :key="n" :value="n">{{ n }}</option>
          </UiNativeSelect>
        </label>
      </div>
      <UiInput v-if="directed" v-model="target" :disabled="busy" :placeholder="t('connect.target')" :aria-label="t('connect.target')" maxlength="36" required autocomplete="off" />
      <div class="line">
        <label v-if="!legacy" class="line">
          <UiCheckbox as-child><input v-model="review" type="checkbox" :disabled="busy" /></UiCheckbox>
          {{ t('connect.reviewRequired') }}
        </label>
        <p class="grow">{{ t(review ? 'connect.reviewHint' : 'connect.autoJoinHint') }}</p>
        <UiButton type="submit" size="sm" :disabled="busy || !validTarget"><QrCode aria-hidden="true" />{{ t('connect.makeInvite') }}</UiButton>
      </div>
    </form>
    <div v-if="active && issued" class="line row">
      <img v-if="qr" :src="qr" width="154" height="154" :alt="t('connect.groupQr')" />
      <div class="stack grow">
        <strong>{{ t('connect.linkReady', { uses: active.maxUses }) }} · {{ t(active.approvalRequired ? 'connect.reviewRequired' : 'connect.autoJoin') }}</strong>
        <code class="link">{{ issued.url }}</code>
        <div class="line">
          <UiButton size="sm" variant="secondary" :disabled="busy" @click="copy"><Copy aria-hidden="true" />{{ t('connect.copyLink') }}</UiButton>
          <p>{{ t('connect.expires', { time: time(active.expiresAt) }) }}</p>
        </div>
        <small>{{ t('connect.linkPrivacy') }}</small>
      </div>
    </div>
    <p v-if="notice" role="status">{{ notice }}</p>
    <div v-if="entries.length" class="stack row">
      <strong>{{ t('connect.manageInvites') }}</strong>
      <div v-for="entry of entries" :key="entry.id" class="line">
        <div class="grow">
          <span>{{ entry.audience ? t('connect.directed') + ' · ' + entry.audience.slice(-6) : t('connect.multiple') }} · {{ t(entry.approvalRequired ? 'connect.reviewRequired' : 'connect.autoJoin') }} · {{ entry.id.slice(-6) }}</span>
          <p>{{ t('connect.linkUses', { used: entry.used, max: entry.maxUses, pending: entry.pendingCount || 0 }) }} · {{ t('connect.expires', { time: time(entry.expiresAt) }) }}</p>
          <p v-if="confirmRevoke === entry.id" class="warn">{{ t('connect.revokeInviteHint') }}</p>
        </div>
        <UiButton v-if="confirmRevoke === entry.id" variant="ghost" size="sm" :disabled="busy" @click="confirmRevoke = ''">{{ t('common.cancel') }}</UiButton>
        <UiButton variant="ghost" size="sm" class="warn" :disabled="busy" @click="revoke(entry.id)">{{ t(confirmRevoke === entry.id ? 'connect.confirmRevoke' : 'connect.revokeInvite') }}</UiButton>
      </div>
    </div>
  </div>
</template>

<style scoped>
@reference '../../../../tailwind.css';
.link { overflow-wrap: anywhere; }
img { @apply max-w-full h-auto; image-rendering: pixelated; }
</style>
