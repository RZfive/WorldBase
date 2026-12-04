<script setup lang="ts">
import UiIconText from '../ui/icon/UiIconText.vue'
import { XIcon as LucideXIcon, MinusIcon as LucideMinusIcon, CopyIcon as LucideCopyIcon, SquareIcon as LucideSquareIcon, Maximize2Icon, Minimize2Icon } from '@lucide/vue'
import { superellipseIcon } from '../../lib/superellipse-icon'
const XIcon = superellipseIcon(LucideXIcon)
const MinusIcon = superellipseIcon(LucideMinusIcon)
const CopyIcon = superellipseIcon(LucideCopyIcon)
const SquareIcon = superellipseIcon(LucideSquareIcon)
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

const emit = defineEmits(['minimize', 'maximize', 'close'])

const { t } = useI18n()
const browser = navigator as Navigator & { userAgentData?: { platform?: string } }
const isWindows = /^win/i.test(browser.userAgentData?.platform || browser.platform)
const controlActions = isWindows ? ['minimize', 'maximize', 'close'] as const : ['close', 'minimize', 'maximize'] as const
const controlLabels = computed(() => ({
  close: t('common.close'),
  minimize: t('appShell.minimize'),
  maximize: t(props.isMaximized ? 'appShell.restore' : 'appShell.maximize')
}))
const controlIcons = computed(() => ({
  close: XIcon,
  minimize: MinusIcon,
  maximize: isWindows
    ? (props.isMaximized ? CopyIcon : SquareIcon)
    : (props.isMaximized ? Minimize2Icon : Maximize2Icon)
}))
</script>

<template>
  <div class="titlebar" :class="{ floating: props.floating }">
    <div class="titlebar-controls" :class="isWindows ? 'windows-controls' : 'traffic-controls'">
      <UiButton
        v-for="action in controlActions"
        :key="action"
        variant="ghost"
        size="window"
        class="titlebar-control"
        :class="action"
        type="button"
        :title="controlLabels[action]"
        :aria-label="controlLabels[action]"
        @click.stop="emit(action)"
      >
        <component
          :is="controlIcons[action]"
          class="titlebar-control-glyph size-3"
          :data-glyph="action === 'maximize' && props.isMaximized ? 'restore' : action"
          aria-hidden="true"
        />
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
  </div>
</template>

<style scoped>
@reference '../../../tailwind.css';

.titlebar {
  position: relative;
  display: flex;
  align-items: center;
  justify-content: space-between;
  height: var(--app-titlebar-height, 38px);
  padding: 0 12px;
  box-sizing: border-box;
  background: transparent;
  flex-shrink: 0;
  user-select: none;
  gap: 10px;
  -webkit-app-region: drag;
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
.titlebar.floating .titlebar-controls {
  position: absolute;
  top: 0;
  left: 0;
  width: var(--dock-width, 56px);
  height: var(--dock-top-inset, 32px);
  justify-content: center;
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

.titlebar-control {
  position: relative;
  width: 18px;
  height: 24px;
  border-radius: var(--ui-radius-xs);
  background: transparent;
  -webkit-app-region: no-drag;
}

.titlebar-control::before {
  content: '';
  position: absolute;
  inset: 0;
  margin: auto;
  width: 13px;
  height: 13px;
  border-radius: 50%;
  corner-shape: round;
  background-color: var(--control-color);
}

.titlebar-control.close { --control-color: #ff5f57; }
.titlebar-control.minimize { --control-color: #febc2e; }
.titlebar-control.maximize { --control-color: #28c840; }

.titlebar-control-glyph {
  position: relative;
  color: color-mix(in srgb, var(--control-color) 36%, #171717);
  stroke-width: 2.4;
  opacity: 0;
  transition: opacity 0.12s ease;
}

.titlebar-control-glyph[data-glyph='restore'],
.titlebar-control-glyph[data-glyph='maximize'] {
  width: 9px;
  height: 9px;
}

.titlebar-controls:is(:hover, :has(:focus-visible)) .titlebar-control-glyph {
  opacity: 1;
}

@media (prefers-reduced-motion: reduce) {
  .titlebar-control-glyph {
    transition: none;
  }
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
</style>
