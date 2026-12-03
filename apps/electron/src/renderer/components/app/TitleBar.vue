<script setup lang="ts">
import UiIconText from '../ui/icon/UiIconText.vue'
import { XIcon as LucideXIcon, MinusIcon as LucideMinusIcon, PlusIcon as LucidePlusIcon, CopyIcon as LucideCopyIcon } from '@lucide/vue'
import { superellipseIcon } from '../../lib/superellipse-icon'
const XIcon = superellipseIcon(LucideXIcon)
const MinusIcon = superellipseIcon(LucideMinusIcon)
const PlusIcon = superellipseIcon(LucidePlusIcon)
const CopyIcon = superellipseIcon(LucideCopyIcon)
import UiButton from '../ui/button/Button.vue'
import { computed } from 'vue'
import { useI18n } from 'vue-i18n'

const props = withDefaults(defineProps<{
  title?: string
  icon?: string
  subtitle?: string
  isMaximized?: boolean
  /** design v1.7 titlebar: when set, the center shows `WorldBase · {viewLabel} · {contextTitle}`. */
  viewLabel?: string
  contextTitle?: string
  floating?: boolean
}>(), {
  title: 'WorldBase',
  icon: 'svg:globe',
  subtitle: '',
  isMaximized: false,
  viewLabel: '',
  contextTitle: '',
  floating: false
})

const emit = defineEmits<{
  (e: 'minimize'): void
  (e: 'maximize'): void
  (e: 'close'): void
}>()

const { t } = useI18n()

type NavigatorWithUserAgentData = Navigator & {
  userAgentData?: {
    platform?: string
  }
}

const isWindows = computed(() => {
  if (typeof navigator === 'undefined') return false
  const platform = (navigator as NavigatorWithUserAgentData).userAgentData?.platform || navigator.platform || navigator.userAgent
  return /win/i.test(platform)
})

const maximizeLabel = computed(() => props.isMaximized ? t('appShell.restore') : t('appShell.maximize'))
</script>

<template>
  <div class="titlebar" :class="{ windows: isWindows, floating: props.floating }">
    <div v-if="!isWindows" class="titlebar-controls traffic-controls">
      <UiButton variant="ghost" size="window" class="titlebar-traffic close" type="button" @click.stop="emit('close')" :title="$t('common.close')">
        <XIcon class="titlebar-traffic-glyph size-2.5" aria-hidden="true" />
      </UiButton>
      <UiButton variant="ghost" size="window" class="titlebar-traffic minimize" @click="emit('minimize')" :title="$t('appShell.minimize')">
        <MinusIcon class="titlebar-traffic-glyph size-2.5" aria-hidden="true" />
      </UiButton>
      <UiButton variant="ghost" size="window" class="titlebar-traffic maximize" @click="emit('maximize')" :title="maximizeLabel">
        <component :is="props.isMaximized ? CopyIcon : PlusIcon" class="titlebar-traffic-glyph size-2.5" aria-hidden="true" />
      </UiButton>
    </div>

    <div class="titlebar-drag">
      <div v-if="!props.floating" class="titlebar-island">
        <div v-if="props.viewLabel" class="titlebar-context">
          <strong>{{ props.title }}</strong>
          <span class="titlebar-context-sep">·</span>
          <span>{{ props.viewLabel }}</span>
          <template v-if="props.contextTitle">
            <span class="titlebar-context-sep">·</span>
            <span class="titlebar-context-title">{{ props.contextTitle }}</span>
          </template>
        </div>
        <div v-else class="titlebar-brand">
          <span class="titlebar-icon"><UiIconText :text="props.icon" /></span>
          <div class="titlebar-copy">
            <span class="titlebar-title">{{ props.title }}</span>
            <!-- <span v-if="props.subtitle" class="titlebar-subtitle">{{ props.subtitle }}</span> -->
          </div>
        </div>
        <span v-if="props.viewLabel" class="titlebar-platform" aria-hidden="true">DESKTOP</span>
      </div>
    </div>

    <div v-if="isWindows" class="titlebar-controls windows-controls">
      <UiButton variant="ghost" size="row" class="titlebar-win-button" @click="emit('minimize')" :title="$t('appShell.minimize')" :aria-label="$t('appShell.minimize')">
        <span class="titlebar-win-glyph minimize"></span>
      </UiButton>
      <UiButton variant="ghost" size="row" class="titlebar-win-button" @click="emit('maximize')" :title="maximizeLabel" :aria-label="maximizeLabel">
        <span class="titlebar-win-glyph" :class="props.isMaximized ? 'restore' : 'maximize'"></span>
      </UiButton>
      <UiButton variant="ghost" size="row" class="titlebar-win-button close" type="button" @click.stop="emit('close')" :title="$t('common.close')" :aria-label="$t('common.close')">
        <span class="titlebar-win-close">×</span>
      </UiButton>
    </div>
  </div>
</template>

<style scoped>
@reference '../../../tailwind.css';

.titlebar {
  position: relative;
  display: flex;
  align-items: center;
  justify-content: space-between;
  height: 38px;
  padding: 0 12px;
  box-sizing: border-box;
  background: transparent;
  flex-shrink: 0;
  user-select: none;
  gap: 10px;
  -webkit-app-region: drag;
}

.titlebar.windows {
  height: 34px;
  padding: 0 0 0 12px;
  gap: 0;
  background: transparent;
}

.titlebar.floating {
  position: absolute;
  inset: 0 0 auto;
  z-index: 100;
  height: 0;
  pointer-events: none;
  -webkit-app-region: no-drag;
}
.titlebar.floating .titlebar-drag {
  inset: 0 0 auto var(--dock-width, 56px);
  height: 8px;
  pointer-events: auto;
  -webkit-app-region: drag;
}
.titlebar.floating .windows-controls {
  position: absolute;
  top: 0;
  right: 0;
  height: 34px;
}
.titlebar.floating .titlebar-controls { pointer-events: auto; }
.titlebar.floating .traffic-controls {
  position: absolute;
  top: 12px;
  left: calc((var(--dock-width, 56px) - 16px) / 2);
  width: 16px;
  flex-direction: column;
  align-items: center;
  gap: 8px;
  pointer-events: none;
}
.titlebar.floating .traffic-controls > button {
  width: 16px;
  height: 16px;
  pointer-events: auto;
}

.titlebar-drag {
  position: absolute;
  inset: 0 92px;
  min-width: 0;
  -webkit-app-region: drag;
  height: 100%;
  display: flex;
  align-items: center;
  justify-content: center;
}

.titlebar.windows .titlebar-drag { inset-inline: 158px; }

.titlebar-island {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 14px;
  width: fit-content;
  max-width: min(560px, 100%);
  min-width: 160px;
  height: 28px;
  padding: 0 16px;
  border: 0;
  border-radius: 999px; corner-shape: round;
  background: rgba(19, 23, 31, .96);
  color: #f5f7fb;
  box-shadow: 0 3px 12px rgba(10, 15, 24, .14);
  backdrop-filter: blur(16px);
  -webkit-backdrop-filter: blur(16px);
  overflow: hidden;
}

.titlebar-brand {
  display: flex;
  align-items: center;
  gap: 8px;
  min-width: 0;
}

.titlebar-icon {
  width: 16px;
  height: 16px;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  background: transparent;
  box-shadow: none;
  @apply text-[length:1em];
}

.titlebar-copy {
  display: flex;
  flex-direction: column;
  min-width: 0;
}

.titlebar-title {
  @apply text-ui-caption font-semibold;
  color: inherit;
  letter-spacing: normal;
  @apply whitespace-nowrap;
  overflow: hidden;
  @apply text-ellipsis;
}

.titlebar-subtitle {
  @apply text-ui-caption text-ui-accent;
  letter-spacing: normal;
  @apply uppercase;
}

.titlebar-controls {
  position: relative;
  z-index: 1;
  display: flex;
  align-items: center;
  -webkit-app-region: no-drag;
}

.traffic-controls {
  gap: 8px;
}

.windows-controls {
  align-self: stretch;
  margin-left: auto;
}

.titlebar-platform {
  flex-shrink: 0;
  padding-left: 12px;
  border-left: 1px solid rgba(255, 255, 255, .15);
  font-family: var(--font-ui);
  font-size: 9px;
  font-weight: 600;
  line-height: 14px;
  letter-spacing: .06em;
  color: #b6bfce;
}

/* design v1.7: `WorldBase · 对话 · {会话标题}` — mono line, brand in UI sans */
.titlebar-context {
  display: flex;
  align-items: center;
  gap: 7px;
  min-width: 0;
  max-width: 100%;
  font-family: var(--font-ui);
  @apply text-ui-caption;
  letter-spacing: normal;
  color: #b6bfce;
}

.titlebar-context strong {
  font-family: var(--font-ui);
  @apply font-semibold;
  letter-spacing: normal;
  color: #f5f7fb;
  @apply whitespace-nowrap;
}

.titlebar-context-sep {
  flex-shrink: 0;
  color: #727e90;
}

.titlebar-context-title {
  min-width: 0;
  overflow: hidden;
  @apply text-ellipsis whitespace-nowrap;
}

.titlebar-traffic {
  width: 13px;
  height: 13px;
  padding: 0;
  display: flex;
  align-items: center;
  justify-content: center;
  border: none;
  @apply rounded-[999px] cursor-pointer; corner-shape: round;
  position: relative;
}

.titlebar-traffic.close { background: #ff5f57; }
.titlebar-traffic.minimize { background: #febc2e; }
.titlebar-traffic.maximize { background: #28c840; }

.titlebar-traffic-glyph {
  width: 10px;
  height: 10px;
  flex: 0 0 10px;
  stroke-width: 2.2;
  opacity: 0;
  @apply text-[rgba(15,_23,_42,_0.78)];
  transition: opacity 0.12s ease;
}

.titlebar-controls:hover .titlebar-traffic-glyph {
  opacity: 1;
}

.titlebar-win-button {
  width: 46px;
  height: 100%;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  padding: 0;
  border: none;
  background: transparent;
  @apply text-(--app-text-strong) cursor-pointer;
  transition: background 0.14s ease;
}

.titlebar-win-button:hover {
  background: rgba(127, 127, 127, 0.16);
}

.titlebar-win-button.close:hover {
  background: #e81123;
  @apply text-[#ffffff];
}

.titlebar-win-glyph {
  position: relative;
  width: 10px;
  height: 10px;
  display: inline-block;
}

.titlebar-win-glyph.minimize::before {
  content: '';
  position: absolute;
  left: 0;
  right: 0;
  bottom: 1px;
  border-top: 1.5px solid currentColor;
}

.titlebar-win-glyph.maximize::before {
  content: '';
  position: absolute;
  inset: 0;
  border: 1.5px solid currentColor;
}

.titlebar-win-glyph.restore::before,
.titlebar-win-glyph.restore::after {
  content: '';
  position: absolute;
  width: 8px;
  height: 8px;
  border: 1.5px solid currentColor;
  background: transparent;
}

.titlebar-win-glyph.restore::before {
  top: 0;
  right: 0;
}

.titlebar-win-glyph.restore::after {
  left: 0;
  bottom: 0;
  @apply [background:var(--app-panel)];
}

.titlebar-win-close {
  @apply text-ui-body;
  line-height: 1;
}
</style>
