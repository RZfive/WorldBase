<script setup lang="ts">
import { ref, watch } from 'vue'
import { useI18n } from 'vue-i18n'
import UiButton from '../ui/button/Button.vue'
import UiIcon from '../ui/icon/UiIcon.vue'
import { usePageInteraction } from '../ui/page-interaction'
import LightAppSurface from './LightAppSurface.vue'
import { openLightApp, type LightAppLink } from './links'

defineProps<{ app: LightAppLink }>()
const { t } = useI18n()
const preview = ref(false)
const trace = ref(false)
// Opening a conversation should never launch all the apps in its history.
watch(usePageInteraction(), visible => { if (!visible) preview.value = false })
</script>

<template>
  <section class="lightapp-card">
    <header>
      <span class="lightapp-glyph"><UiIcon :name="app.format === 'headless' ? 'zap' : 'puzzle'" /></span>
      <div class="lightapp-copy">
        <strong :title="app.name">{{ app.name }}</strong>
        <UiButton v-if="$slots.trace" type="button" size="inline" variant="ghost" class="app-trace-toggle"
          :aria-expanded="trace" :title="t('chatUi.toolTrace.history')" @click="trace = !trace">
          {{ t('lightAppUi.saved') }} <UiIcon name="chevron-right" :class="{ 'rotate-90': trace }" />
        </UiButton>
        <span v-else>{{ t('lightAppUi.saved') }}</span>
      </div>
      <div class="app-actions">
        <UiButton size="sm" variant="secondary" :aria-expanded="preview" @click="preview = !preview">
          <UiIcon :name="preview ? 'x' : 'play'" />{{ t(preview ? 'lightAppUi.collapse' : 'lightAppUi.preview') }}
        </UiButton>
        <UiButton size="icon-sm" variant="ghost" :aria-label="t('lightAppUi.expand')" :title="t('lightAppUi.expand')" @click="openLightApp(app.id)">
          <UiIcon name="arrow-up-right" />
        </UiButton>
      </div>
    </header>
    <div v-if="trace" class="app-trace">
      <slot name="trace" />
      <code>{{ [app.id, app.format].filter(Boolean).join(' · ') }}</code>
    </div>
    <LightAppSurface v-if="preview" :key="app.id" :app-id="app.id" inline />
    <p v-else-if="app.description">{{ app.description }}</p>
  </section>
</template>

<style scoped>
@reference '../../../tailwind.css';
.lightapp-card {
  @apply w-full min-w-0 overflow-hidden rounded-[var(--ui-radius-panel)] bg-ui-surface text-ui-body text-ui-ink;
  border: 1px solid var(--ui-stroke);
}
header { @apply flex flex-wrap items-center gap-2 p-3; }
.lightapp-glyph {
  @apply grid size-9 place-items-center rounded-[var(--ui-radius-sm)] text-lg;
  background: var(--app-accent-soft);
  color: var(--ui-accent-ink);
}
.lightapp-copy { @apply grid min-w-0 flex-1; flex-basis: 116px; }
.app-actions { display: flex; align-items: center; gap: 8px; margin-left: auto; }
strong { @apply truncate font-semibold; }
.app-trace-toggle { justify-self: start; max-width: 100%; white-space: normal; text-align: left; }
.app-trace { padding: 0 16px 12px; overflow-wrap: anywhere; user-select: text; }
.app-trace, .app-trace-toggle, .lightapp-copy span, p { @apply text-ui-caption text-ui-muted; }
p { @apply m-0 px-4 pb-3; overflow-wrap: anywhere; }
</style>
