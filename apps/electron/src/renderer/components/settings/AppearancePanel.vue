<script setup lang="ts">
import UiIconText from '../ui/icon/UiIconText.vue'
import UiButton from '../ui/button/Button.vue'
import { computed, onMounted, onUnmounted, ref } from 'vue'
import { useI18n } from 'vue-i18n'
import type { ThemePreference } from '../../utils/theme'
import { applyThemePreference, resolveThemePreference, watchSystemThemeChange } from '../../utils/theme'

interface ThemeOption {
  id: ThemePreference
  labelKey: string
  descKey: string
  previewTone: 'light' | 'dark' | 'system'
}

const { t } = useI18n()

const themeOptions: ThemeOption[] = [
  {
    id: 'system',
    labelKey: 'settings.appearancePanel.themeSystem',
    descKey: 'settings.appearancePanel.themeSystemDesc',
    previewTone: 'system'
  },
  {
    id: 'light',
    labelKey: 'settings.appearancePanel.themeLight',
    descKey: 'settings.appearancePanel.themeLightDesc',
    previewTone: 'light'
  },
  {
    id: 'dark',
    labelKey: 'settings.appearancePanel.themeDark',
    descKey: 'settings.appearancePanel.themeDarkDesc',
    previewTone: 'dark'
  }
]

const preference = ref<ThemePreference>('system')
const saving = ref(false)
const feedback = ref('')

let stopThemeWatcher: (() => void) | null = null

const effectiveThemeLabel = computed(() => {
  const resolved = resolveThemePreference(preference.value)
  return resolved === 'dark' ? t('settings.appearancePanel.statusDark') : t('settings.appearancePanel.statusLight')
})

async function loadThemePreference () {
  try {
    const nextPreference = await window.electronAPI?.getThemePreference?.()
    preference.value = nextPreference || 'system'
  } catch {
    preference.value = 'system'
  }

  applyThemePreference(preference.value)
}

async function selectTheme (nextPreference: ThemePreference) {
  if (saving.value) return

  const previousPreference = preference.value
  preference.value = nextPreference
  applyThemePreference(nextPreference)

  saving.value = true
  feedback.value = ''

  try {
    await window.electronAPI?.saveThemePreference?.(nextPreference)
    feedback.value = t('settings.appearancePanel.saved')
  } catch (err) {
    preference.value = previousPreference
    applyThemePreference(previousPreference)
    feedback.value = t('common.saveFailed', { message: (err as Error).message })
  } finally {
    saving.value = false
    window.setTimeout(() => {
      feedback.value = ''
    }, 1800)
  }
}

onMounted(async () => {
  await loadThemePreference()
  stopThemeWatcher = watchSystemThemeChange(() => {
    if (preference.value === 'system') {
      applyThemePreference('system')
    }
  })
})

onUnmounted(() => {
  stopThemeWatcher?.()
})
</script>

<template>
  <div class="ap-root">
    <div class="ap-header">
      <h3 class="ap-title">{{ $t('settings.appearancePanel.title') }}</h3>
      <p class="ap-desc">{{ $t('settings.appearancePanel.description', { status: effectiveThemeLabel }) }}</p>
      <span v-if="feedback" class="ap-feedback">{{ feedback }}</span>
    </div>

    <div class="ap-separator" />

    <div class="ap-list">
      <UiButton variant="ghost" size="row"
        v-for="option in themeOptions"
        :key="option.id"
        :class="['ap-item', { active: preference === option.id }]"
        @click="selectTheme(option.id)"
      >
        <div class="ap-item-left">
          <span class="ap-item-icon"><UiIconText :text="option.previewTone === 'light' ? 'svg:sun' : option.previewTone === 'dark' ? 'svg:moon' : 'svg:laptop'" /></span>
          <div class="ap-item-text">
            <span class="ap-item-label">{{ $t(option.labelKey) }}</span>
            <span class="ap-item-hint">{{ $t(option.descKey) }}</span>
          </div>
        </div>
        <span v-if="preference === option.id" class="ap-check">✓</span>
      </UiButton>
    </div>

    <div class="ap-separator" />

    <div class="ap-note">
      <span class="ap-note-title">{{ $t('settings.appearancePanel.noteTitle') }}</span>
      <p>{{ $t('settings.appearancePanel.noteText') }}</p>
    </div>
  </div>
</template>

<style scoped>
@reference '../../../tailwind.css';

.ap-root {
  height: 100%;
  display: flex;
  flex-direction: column;
  padding: 20px 28px;
  overflow-y: auto;
  @apply text-foreground;
}

.ap-header {
  display: flex;
  flex-direction: column;
  gap: 4px;
}

.ap-title {
  margin: 0;
  @apply text-ui-dialog text-(--app-text-strong);
}

.ap-desc {
  margin: 0;
  @apply text-ui-caption text-muted-foreground;
}

.ap-feedback {
  @apply text-ui-caption text-ui-accent;
  margin-top: 2px;
}

.ap-separator {
  height: 1px;
  @apply [background:var(--app-border)];
  margin: 16px 0;
}

.ap-list {
  display: flex;
  flex-direction: column;
}

.ap-item {
  display: flex;
  align-items: center;
  justify-content: space-between;
  padding: 12px 4px;
  border-bottom: 1px solid var(--app-border);
  @apply cursor-pointer;
  transition: background 0.12s;
}
.ap-item:last-child { border-bottom: none; }

.ap-item-left {
  display: flex;
  align-items: center;
  gap: 12px;
}

.ap-item-icon {
  @apply text-[length:1.3em];
  flex-shrink: 0;
  width: 32px;
  @apply text-center;
}

.ap-item-text {
  display: flex;
  flex-direction: column;
  gap: 2px;
}

.ap-item-label {
  @apply text-ui-caption font-medium text-foreground;
}

.ap-item-hint {
  @apply text-ui-caption text-(--app-text-faint);
}

.ap-check {
  @apply text-ui-body text-ui-accent font-semibold;
  flex-shrink: 0;
  margin-right: 4px;
}

.ap-note {
  @apply text-ui-caption text-muted-foreground;
  line-height: 1.5;
}

.ap-note-title {
  @apply font-semibold text-(--app-text-soft);
  margin-bottom: 4px;
  display: block;
}

.ap-note p {
  margin: 0;
}
</style>
