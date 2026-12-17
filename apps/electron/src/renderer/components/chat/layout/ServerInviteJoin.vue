<script setup lang="ts">
import UiPageTeleport from '../../ui/PageTeleport.vue'
import { ref, watch } from 'vue'
import { useI18n } from 'vue-i18n'
import UiButton from '../../ui/button/Button.vue'
import UiInput from '../../ui/input/Input.vue'
import UiIcon from '../../ui/icon/UiIcon.vue'
import UiDialogFrame from '../../ui/dialog/DialogFrame.vue'
import UiDialogSurface from '../../ui/dialog/DialogSurface.vue'
import type { ServerInvitePreview } from '../../../../shared/relay-types.js'
import type { OnlineGroup } from '../../../../shared/online-group-types.js'
const { t } = useI18n()
const emit = defineEmits<{ (event: 'joined', group: OnlineGroup): void }>()
const open = ref(false)
function show (): void { link.value = ''; error.value = ''; preview.value = null; open.value = true }
const link = ref(''), error = ref(''), busy = ref(false)
const preview = ref<ServerInvitePreview | null>(null)
watch(link, () => { preview.value = null; error.value = '' })
async function inspect (): Promise<void> {
  busy.value = true; error.value = ''
  try { preview.value = await window.electronAPI!.previewServerInvite(link.value.trim()) }
  catch (e) { error.value = e instanceof Error ? e.message : String(e) }
  finally { busy.value = false }
}
async function join (): Promise<void> {
  if (!preview.value) return
  busy.value = true; error.value = ''
  try {
    const api = window.electronAPI!
    const target = await api.redeemServerInvite(link.value.trim(), preview.value.groupId)
    for (let i = 0; i < 30; i++) {
      const status = await api.getRelayStatus()
      if (status.connected) {
        try {
          const result = await api.requestJoinOnlineGroup(target.peerId, target.groupId)
          if (result.group) { open.value = false; emit('joined', result.group); return }
        } catch (e) { if (i === 29) throw e }
      }
      await new Promise(resolve => setTimeout(resolve, 500))
    }
    throw new Error(t('serverInvite.connectionTimeout'))
  } catch (e) { error.value = e instanceof Error ? e.message : String(e) }
  finally { busy.value = false }
}
</script>
<template>
  <UiButton variant="default" size="sm" type="button" @click="show"><UiIcon name="link" />{{ t('serverInvite.open') }}</UiButton>
  <UiPageTeleport>
    <UiDialogFrame :open="open" :escape-dismiss="!busy" @close="!busy && (open = false)">
      <template #title>{{ t('serverInvite.open') }}</template>
      <div v-if="open" class="invite-dialog-backdrop" @click.self="!busy && (open = false)" @keydown.esc.capture.stop.prevent="!busy && (open = false)">
        <UiDialogSurface>
          <section class="server-invite-join">
            <header class="invite-dialog-heading">
              <h3>{{ t('serverInvite.open') }}</h3>
              <UiButton variant="ghost" size="icon-sm" :disabled="busy" :aria-label="t('common.close')" @click="open = false"><span aria-hidden="true">✕</span></UiButton>
            </header>
    <form class="invite-entry" @submit.prevent="inspect">
      <UiInput v-model="link" :disabled="busy" :aria-label="t('serverInvite.link')" :placeholder="t('serverInvite.placeholder')" />
      <UiButton type="submit" :disabled="busy || !link.trim()">{{ t('serverInvite.preview') }}</UiButton>
    </form>
    <div v-if="preview" class="invite-preview">
      <div><strong>{{ preview.name }}</strong><small>{{ preview.server }}</small><p v-if="preview.description">{{ preview.description }}</p></div>
      <UiButton :disabled="busy" @click="join">{{ busy ? t('serverInvite.joining') : t('serverInvite.confirm') }}</UiButton>
    </div>
    <p v-if="error" class="invite-error" role="alert">{{ error }}</p>
          </section>
        </UiDialogSurface>
      </div>
    </UiDialogFrame>
  </UiPageTeleport>
</template>
<style scoped>
.invite-dialog-backdrop { position:fixed; inset:0; z-index:12010; display:flex; align-items:center; justify-content:center; padding:24px; background:rgb(0 0 0 / .25); }
.server-invite-join { width:min(540px,100%); max-height:calc(100dvh - 48px); overflow-y:auto; padding:24px; corner-shape:superellipse(1.6); }
.invite-dialog-heading { display:flex; align-items:center; justify-content:space-between; gap:16px; margin-bottom:20px; }
.invite-dialog-heading h3 { margin:0; font-size:16px; line-height:24px; font-weight:600; }
@media (max-width:540px) { .invite-entry { flex-direction:column; align-items:stretch !important; } .invite-preview { flex-wrap:wrap; } }
.invite-entry,.invite-preview { display:flex; align-items:center; gap:12px; }
.invite-entry :first-child { flex:1; min-width:0; }
.invite-preview { margin-top:16px; justify-content:space-between; }
.invite-preview strong { font-size:15px; }
.invite-preview small { overflow-wrap:anywhere; display:block; color:var(--ui-muted); margin-top:4px; }
.invite-preview p { font-size:13px; margin:8px 0 0; }
.invite-error { color:var(--ui-danger,#c03940); font-size:13px; margin:10px 0 0; overflow-wrap:anywhere; }
</style>
