<script setup lang="ts">
import { computed, onScopeDispose, ref, shallowRef, watch } from 'vue'
import { useI18n } from 'vue-i18n'
import { Cloud, CloudDownload, CloudUpload, Monitor } from '@lucide/vue'
import UiButton from '../../ui/button/Button.vue'
import { applyThemePreference } from '../../../utils/theme'
import { applyChatFontPreferences, persistChatFontPreferences } from '../../../utils/chat-font-preferences'
import { useConnectAccount } from '../../../utils/connect-account'
import { isPreferenceUpdate, type AccountPreferences } from '../../../../shared/connect'

type Appearance = Pick<AccountPreferences, 'theme' | 'chatFontSize'>
type Action = 'upload' | 'apply'
const props = defineProps<{ spaceId: string, revision: number }>()
const { t, locale } = useI18n()
const { binding } = useConnectAccount()
const api = window.electronAPI!
const spaceId = props.spaceId
const local = shallowRef<Appearance>()
const cloud = shallowRef<AccountPreferences>()
const confirm = ref<Action>()
const busy = ref(false)
const message = ref('')
const failed = ref(false)
const same = computed(() => !!cloud.value?.revision && !!local.value && equal(local.value, cloud.value))
const themeKeys = { system: 'themeSystem', light: 'themeLight', dark: 'themeDark' } as const
const themeName = (value: Appearance) => t('settings.general.appearance.' + themeKeys[value.theme])
let mounted = true
const current = () => mounted && binding.value?.spaceId === spaceId
onScopeDispose(() => { mounted = false })

function equal (a: Appearance, b: Appearance) {
  return a.theme === b.theme && a.chatFontSize === b.chatFontSize
}
async function readLocal () {
  const [theme, font] = await Promise.all([api.getThemePreference(), api.getChatFontPreferences()])
  const value = { theme, chatFontSize: font.fontSize }
  if (!isPreferenceUpdate({ ...value, revision: 0 })) throw new Error()
  return { value, font }
}
function validate (value: AccountPreferences) {
  if (!isPreferenceUpdate(value) || (value.updatedAt != null && !Number.isSafeInteger(value.updatedAt))) throw new Error()
  return value
}
async function run (task: () => Promise<void>, failure: string) {
  if (busy.value || !current()) return
  busy.value = true
  confirm.value = undefined
  failed.value = false
  message.value = ''
  try { await task() }
  catch {
    // Require a fresh revision after any failed write. Never retry automatically.
    failed.value = true
    message.value = failure
  } finally { busy.value = false }
}
function refresh () {
  return run(async () => {
    const [device, remote] = await Promise.all([readLocal(), api.connect({ op: 'preferences', spaceId })])
    if (!current()) return
    local.value = device.value
    cloud.value = validate(remote)
  }, 'connect.syncUnavailable')
}
function start (action: Action) {
  confirm.value = action
  message.value = ''
}
function save () {
  const action = confirm.value
  const snapshot = cloud.value
  const original = local.value
  if (!action || !original || !snapshot || failed.value || (action === 'apply' && !snapshot.revision)) return
  void run(async () => {
    // Check the account before reading the latest local font family to preserve.
    if (action === 'apply') {
      const latest = validate(await api.connect({ op: 'preferences', spaceId }))
      if (!current()) return
      if (latest.revision !== snapshot.revision || !equal(latest, snapshot)) throw new Error()
    }
    const { value, font } = await readLocal()
    if (!current()) return
    if (!equal(value, original)) throw new Error()
    if (action === 'upload') {
      const saved = await api.connect({ op: 'savePreferences', spaceId, preferences: {
        revision: snapshot.revision, theme: original.theme, chatFontSize: original.chatFontSize
      } })
      if (!current()) return
      if (saved.revision <= snapshot.revision || !equal(original, saved)) throw new Error()
      cloud.value = validate(saved)
      message.value = 'connect.syncUploaded'
      return
    }
    const next = { ...font, fontSize: snapshot.chatFontSize }
    const changeTheme = snapshot.theme !== value.theme
    if (changeTheme && !(await api.saveThemePreference(snapshot.theme)).success) throw new Error()
    try {
      if (!current()) throw new Error()
      if (font.fontSize !== next.fontSize) await persistChatFontPreferences(next)
    } catch (error) {
      if (changeTheme) await api.saveThemePreference(value.theme)
      throw error
    }
    applyThemePreference(snapshot.theme)
    applyChatFontPreferences(next)
    local.value = { theme: snapshot.theme, chatFontSize: snapshot.chatFontSize }
    message.value = 'connect.syncApplied'
  }, 'connect.syncConflict')
}
watch(() => props.revision, refresh, { immediate: true })
</script>

<template>
  <section class="card preferences" :aria-busy="busy">
    <div class="line">
      <h3 class="grow">{{ t('connect.preferences') }}</h3>
      <UiButton v-if="failed" size="sm" variant="secondary" :disabled="busy" @click="refresh">{{ t('connect.refresh') }}</UiButton>
    </div>
    <p>{{ t('connect.syncHint') }}</p>
    <div v-if="local && cloud" class="comparison">
      <div class="stack" data-sync="local">
        <strong class="line"><Monitor aria-hidden="true" />{{ t('connect.me') }}</strong>
        <div>{{ themeName(local) }} · {{ t('connect.syncFont', { size: local.chatFontSize }) }}</div>
      </div>
      <div class="stack" data-sync="cloud">
        <strong class="line"><Cloud aria-hidden="true" />{{ t('connect.syncCloud') }}</strong>
        <div v-if="cloud.revision">{{ themeName(cloud) }} · {{ t('connect.syncFont', { size: cloud.chatFontSize }) }}</div>
        <p v-else>{{ t('connect.syncEmpty') }}</p>
        <small v-if="cloud.revision && cloud.updatedAt">{{ t('connect.syncUpdated', { time: new Date(cloud.updatedAt * 1000).toLocaleString(locale) }) }}</small>
      </div>
    </div>
    <p v-if="message" :class="{ warn: failed }" role="status">{{ t(message) }}</p>
    <p v-else-if="busy" role="status">{{ t('common.loading') }}</p>
    <template v-if="!failed && !busy && cloud && local">
      <div v-if="confirm" class="line">
        <strong class="grow">{{ t(confirm === 'apply' ? 'connect.syncApplyConfirm' : 'connect.syncUploadConfirm') }}</strong>
        <UiButton size="sm" variant="ghost" @click="confirm = undefined">{{ t('common.cancel') }}</UiButton>
        <UiButton size="sm" @click="save">{{ t('connect.confirm') }}</UiButton>
      </div>
      <p v-else-if="same && !message">{{ t('connect.syncSame') }}</p>
      <div v-else-if="!same" class="line">
        <UiButton size="sm" @click="start('upload')"><CloudUpload aria-hidden="true" />{{ t('connect.syncUpload') }}</UiButton>
        <UiButton size="sm" variant="secondary" :disabled="!cloud.revision" @click="start('apply')">
          <CloudDownload aria-hidden="true" />{{ t('connect.syncApply') }}
        </UiButton>
      </div>
    </template>
  </section>
</template>

<style scoped>
@reference '../../../../tailwind.css';

.comparison { @apply grid; grid-template-columns:repeat(auto-fit, minmax(min(100%, 238px), 1fr)); gap:10px; }
.comparison .stack { padding:16px; background:var(--ui-canvas); border-radius:var(--ui-radius-control); gap:6px; }
.comparison svg { @apply size-[16px] text-(--ui-accent-ink); }
</style>
