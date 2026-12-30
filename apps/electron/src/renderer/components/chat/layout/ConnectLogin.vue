<script setup lang="ts">
import { useI18n } from 'vue-i18n'
import { ArrowUpRight, Globe, MonitorSmartphone, ShieldCheck } from '@lucide/vue'
import UiButton from '../../ui/button/Button.vue'
import { useConnectAccount } from '../../../utils/connect-account'
import { regionForTimeZone } from '../../../../shared/connect'

defineProps<{ now: number }>()
const emit = defineEmits<{ error: [unknown], reset: [] }>()
const { t } = useI18n()
const { pending, browserLogin, busy, submit, openBrowser } = useConnectAccount()

async function perform (action: 'login' | 'cancel' | 'open') {
  emit('reset')
  try {
    if (action === 'open') await openBrowser()
    else if (action === 'cancel') await submit('cancel')
    else await submit('login', {
      name: t('connect.defaultDesktop'),
      region: regionForTimeZone(Intl.DateTimeFormat().resolvedOptions().timeZone || '')
    })
  } catch (e) { emit('error', e) }
}
</script>

<template>
  <section class="login card" :aria-busy="busy">
    <template v-if="pending">
      <div class="login-glyph"><ShieldCheck aria-hidden="true" /></div>
      <h3 v-if="browserLogin && pending.expiresAt <= now" role="status">{{ t('connect.expired') }}</h3>
      <template v-else>
        <h3>{{ t('connect.waiting') }}</h3>
        <p v-if="!browserLogin">{{ t('connect.unfinished') }}</p>
        <template v-else>
          <p>{{ t(pending.loginUrl ? 'connect.autoBind' : 'connect.resumeBrowser') }}</p>
          <div class="verification" role="status">
            <small>{{ t('connect.security') }}</small>
            <code>{{ pending.safetyCode }}</code>
            <small>{{ t('connect.expires', { time: new Date(pending.expiresAt * 1000).toLocaleTimeString() }) }}</small>
          </div>
        </template>
      </template>
      <div class="line login-options">
        <UiButton variant="ghost" size="sm" :disabled="busy" @click="perform('cancel')">{{ t('common.cancel') }}</UiButton>
        <UiButton v-if="pending.loginUrl && pending.expiresAt > now" variant="secondary" size="sm" :disabled="busy" @click="perform('open')">
          {{ t('connect.openBrowser') }}<ArrowUpRight aria-hidden="true" />
        </UiButton>
      </div>
    </template>
    <template v-else>
      <div class="login-glyph"><MonitorSmartphone aria-hidden="true" /></div>
      <h3>{{ t('connect.signIn') }}</h3>
      <p>{{ t('connect.browserHint') }}</p>
      <UiButton type="button" size="lg" class="continue" :disabled="busy" @click="perform('login')">
        <Globe aria-hidden="true" />
        {{ t(busy ? 'common.loading' : 'connect.signInAction') }}
        <ArrowUpRight aria-hidden="true" />
      </UiButton>
    </template>
  </section>
</template>

<style scoped>
@reference '../../../../tailwind.css';

.wb-connect .login.card {
  width:min(100%, 404px); margin:0 auto; padding:32px;
  @apply text-center; border:1px solid var(--ui-stroke); gap:10px;
}
.login-glyph {
  @apply grid place-items-center; margin:0 auto 6px; width:50px; height:50px;
  color:var(--ui-accent-ink); background:var(--app-accent-soft); border-radius:var(--ui-radius-panel);
}
.login-glyph svg { width:26px; height:26px; stroke-width:1.65; }
.login h3 { font-size:21px; line-height:1.35; }
.login p { font-size:13px; line-height:1.65; text-wrap:balance; }
.continue { margin-top:14px; }
.login .login-options { justify-content:center; }
.verification { display:grid; gap:5px; background:var(--ui-canvas); margin:8px 0; padding:14px; border-radius:var(--ui-radius-control); }
.verification code { font-size:clamp(16px, 4cqi, 22px); letter-spacing:0.08em; font-weight:600; }
@container (max-width:400px) {
  .wb-connect .login.card { padding:24px 20px; }
}
</style>
