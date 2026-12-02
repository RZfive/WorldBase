<script setup lang="ts">
import UiIcon from '../ui/icon/UiIcon.vue'
import UiButton from '../ui/button/Button.vue'
import { computed } from 'vue'
import { useI18n } from 'vue-i18n'
import { appUpdateState } from '../../utils/app-update-state'
import { resolveProjectIcon } from '../../utils/project-icon'

interface RunningApp {
  id: string
  name: string
  kind: 'project' | 'browser'
  type: string
  icon?: string
  url?: string
  port?: number
  isWindow: boolean
  closable?: boolean
  savedToLaunchpad?: boolean
  pinned?: boolean
  isRunning?: boolean
}

const props = defineProps<{
  currentView: 'chat' | 'app' | 'source' | 'settings' | 'studio' | 'automation'
  showLaunchpad: boolean
  runningApps: Map<string, RunningApp>
  pinnedApps: RunningApp[]
  embeddedProjectId: string | null
}>()

const emit = defineEmits<{
  (e: 'openChat'): void
  (e: 'openStudio'): void
  (e: 'openAutomation'): void
  (e: 'toggleLaunchpad'): void
  (e: 'openSettings'): void
  (e: 'switchToApp', app: RunningApp): void
  (e: 'closeApp', appId: string): void
  (e: 'contextMenu', event: MouseEvent, app: RunningApp): void
}>()

const { t } = useI18n()

const { updateAvailable } = appUpdateState

/** Gear tooltip doubles as the update hint while a newer version is pending. */
const settingsDockLabel = computed(() =>
  updateAvailable.value
    ? `${t('appShell.settings')} · ${t('appShell.updateAvailable')}`
    : t('appShell.settings')
)

function handleContextMenu (event: MouseEvent, app: RunningApp): void {
  emit('contextMenu', event, app)
}

function resolveIcon (app: RunningApp) {
  return resolveProjectIcon(app.type, app.icon)
}

function appTitle (app: RunningApp): string {
  return app.name + (app.isWindow ? t('appShell.independentWindowSuffix') : '')
}

function canCloseApp (app: RunningApp): boolean {
  return Boolean(app.closable && (app.isRunning ?? true))
}

function closeTitle (app: RunningApp): string {
  return app.kind === 'project' ? t('appShell.dockStop') : t('appShell.dockCloseWebPage')
}

/** design v1.7 dock: running apps render as character badges (first grapheme). */
function appInitial (app: RunningApp): string {
  const match = /[\p{L}\p{N}]/u.exec(app.name || '')
  return (match?.[0] || '·').toUpperCase()
}
</script>

<template>
  <aside class="dock-bar">
    <!-- design v1.7: core workbench entries = chat / studio / automation -->
    <div class="dock-top">
      <div
        :class="['dock-item', { 'dock-active': props.currentView === 'chat' && !props.showLaunchpad }]"
        :title="$t('appShell.aiChatTitle')"
        :data-tip="$t('appShell.chat')"
        @click="emit('openChat')"
      >
        <span class="dock-item-surface">
          <svg class="dock-item-svg" width="17" height="17" viewBox="0 0 16 16" fill="none" aria-hidden="true">
            <path d="M2.5 3.5h11v7h-6L4 13.5v-3H2.5z" stroke="currentColor" stroke-width="1.3" stroke-linejoin="round" />
          </svg>
        </span>
        <span class="dock-tooltip">{{ $t('appShell.chat') }}</span>
      </div>

      <div
        :class="['dock-item', { 'dock-active': props.currentView === 'studio' && !props.showLaunchpad }]"
        :title="$t('appShell.studioTitle')"
        :data-tip="$t('appShell.studio')"
        @click="emit('openStudio')"
      >
        <span class="dock-item-surface">
          <svg class="dock-item-svg" width="17" height="17" viewBox="0 0 16 16" fill="none" aria-hidden="true">
            <path d="M8 1.9c-3.4 0-6.1 2.6-6.1 5.8 0 3.1 2.5 5.7 5.6 5.7.9 0 1.5-.7 1.3-1.5-.2-.8.4-1.6 1.3-1.6h1.5c1.3 0 2.4-1.1 2.4-2.4 0-3.3-2.7-6-6-6z" stroke="currentColor" stroke-width="1.2" />
            <circle cx="5.3" cy="6.3" r="0.95" fill="currentColor" />
            <circle cx="8" cy="4.6" r="0.95" fill="currentColor" />
            <circle cx="10.7" cy="6.3" r="0.95" fill="currentColor" />
          </svg>
        </span>
        <span class="dock-tooltip">{{ $t('appShell.studio') }}</span>
      </div>

      <div
        :class="['dock-item', { 'dock-active': props.currentView === 'automation' && !props.showLaunchpad }]"
        :title="$t('appShell.automationTitle')"
        :data-tip="$t('appShell.automation')"
        @click="emit('openAutomation')"
      >
        <span class="dock-item-surface">
          <svg class="dock-item-svg" width="17" height="17" viewBox="0 0 16 16" fill="none" aria-hidden="true">
            <circle cx="7.6" cy="8.4" r="5.15" stroke="currentColor" stroke-width="1.2" />
            <path d="M7.6 5.5v2.9l1.9 1.15" stroke="currentColor" stroke-width="1.2" stroke-linecap="round" stroke-linejoin="round" />
            <path d="M12.6 1.65l.28.82.82.28-.82.28-.28.82-.28-.82-.82-.28.82-.28.28-.82Z" fill="currentColor" />
          </svg>
        </span>
        <span class="dock-tooltip">{{ $t('appShell.automation') }}</span>
      </div>
    </div>

    <div class="dock-divider" aria-hidden="true"></div>

    <div class="dock-apps">
      <template v-if="props.pinnedApps.length">
        <div
          v-for="app in props.pinnedApps"
          :key="'pin-' + app.id"
          :class="['dock-item', 'dock-app', 'dock-pinned', { 'dock-active': props.currentView === 'app' && props.embeddedProjectId === app.id, 'dock-windowed': app.isWindow, 'dock-running': app.isRunning }]"
          :title="appTitle(app)"
          :data-tip="app.name"
          @click="emit('switchToApp', app)"
          @contextmenu="handleContextMenu($event, app)"
        >
          <span class="dock-item-surface">
            <span class="dock-item-icon-wrap">
              <img v-if="resolveIcon(app).kind === 'image'" :src="resolveIcon(app).value" alt="" class="dock-item-icon dock-item-icon-image" />
              <span v-else class="dock-item-badge">{{ appInitial(app) }}</span>
            </span>
            <span class="dock-pin-badge" :title="$t('appShell.pinnedToDock')"><UiIcon name="pin" /></span>
            <span v-if="app.isWindow" class="dock-window-badge"><UiIcon name="arrow-up-right" /></span>
            <UiButton variant="ghost" size="icon-sm"
              v-if="canCloseApp(app)"
              class="dock-close-btn"
              type="button"
              :title="closeTitle(app)"
              :aria-label="closeTitle(app)"
              @click.stop="emit('closeApp', app.id)"
            >
              ×
            </UiButton>
            <span v-if="app.isRunning" class="dock-running-dot"></span>
          </span>
          <span class="dock-tooltip">{{ app.name }}</span>
        </div>

        <div v-if="props.runningApps.size" class="dock-divider dock-divider-inline" aria-hidden="true"></div>
      </template>

      <div
        v-for="[appId, app] in props.runningApps"
        :key="appId"
        :class="['dock-item', 'dock-app', { 'dock-active': props.currentView === 'app' && props.embeddedProjectId === appId, 'dock-windowed': app.isWindow, 'dock-running': app.closable }]"
        :title="appTitle(app)"
        :data-tip="app.name"
        @click="emit('switchToApp', app)"
        @contextmenu="handleContextMenu($event, app)"
      >
        <span class="dock-item-surface">
          <span class="dock-item-icon-wrap">
            <img v-if="resolveIcon(app).kind === 'image'" :src="resolveIcon(app).value" alt="" class="dock-item-icon dock-item-icon-image" />
            <span v-else class="dock-item-badge">{{ appInitial(app) }}</span>
          </span>
          <span v-if="app.isWindow" class="dock-window-badge"><UiIcon name="arrow-up-right" /></span>
          <UiButton variant="ghost" size="icon-sm"
            v-if="canCloseApp(app)"
            class="dock-close-btn"
            type="button"
            :title="closeTitle(app)"
            :aria-label="closeTitle(app)"
            @click.stop="emit('closeApp', app.id)"
          >
            ×
          </UiButton>
          <span class="dock-running-dot"></span>
        </span>
        <span class="dock-tooltip">{{ app.name }}</span>
      </div>
    </div>

    <div class="dock-bottom">
      <div class="dock-divider" aria-hidden="true"></div>

      <!-- 应用中心：app grid (launchpad) -->
      <div
        :class="['dock-item', { 'dock-active': props.showLaunchpad }]"
        :title="$t('appShell.launchpad')"
        :data-tip="$t('appShell.launchpad')"
        @click="emit('toggleLaunchpad')"
      >
        <span class="dock-item-surface">
          <svg class="dock-item-svg" width="17" height="17" viewBox="0 0 16 16" fill="none" aria-hidden="true">
            <rect x="2.75" y="2.75" width="4.5" height="4.5" rx="1.3" stroke="currentColor" stroke-width="1.3" />
            <rect x="8.75" y="2.75" width="4.5" height="4.5" rx="1.3" stroke="currentColor" stroke-width="1.3" />
            <rect x="2.75" y="8.75" width="4.5" height="4.5" rx="1.3" stroke="currentColor" stroke-width="1.3" />
            <rect x="8.75" y="8.75" width="4.5" height="4.5" rx="1.3" stroke="currentColor" stroke-width="1.3" />
          </svg>
        </span>
        <span class="dock-tooltip">{{ $t('appShell.launchpad') }}</span>
      </div>

      <!-- 主题切换已移除：深浅主题在 设置 → 外观 中调整 -->
      <div
        :class="['dock-item', { 'dock-active': props.currentView === 'settings' && !props.showLaunchpad }]"
        :title="settingsDockLabel"
        :data-tip="settingsDockLabel"
        @click="emit('openSettings')"
      >
        <span class="dock-item-surface">
          <svg class="dock-item-svg" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
            <circle cx="12" cy="12" r="3"/>
            <path d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 1 1-2.83 2.83l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 0 1-4 0v-.09A1.65 1.65 0 0 0 9 19.4a1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 1 1-2.83-2.83l.06-.06a1.65 1.65 0 0 0 .33-1.82 1.65 1.65 0 0 0-1.51-1H3a2 2 0 0 1 0-4h.09A1.65 1.65 0 0 0 4.6 9a1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 1 1 2.83-2.83l.06.06a1.65 1.65 0 0 0 1.82.33H9a1.65 1.65 0 0 0 1-1.51V3a2 2 0 0 1 4 0v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 1 1 2.83 2.83l-.06.06a1.65 1.65 0 0 0-.33 1.82V9a1.65 1.65 0 0 0 1.51 1H21a2 2 0 0 1 0 4h-.09a1.65 1.65 0 0 0-1.51 1z"/>
          </svg>
          <span v-if="updateAvailable" class="dock-update-dot" aria-hidden="true"></span>
        </span>
        <span class="dock-tooltip">{{ settingsDockLabel }}</span>
      </div>
    </div>
  </aside>
</template>

<style scoped>
@reference '../../../tailwind.css';

.dock-bar {
  /* The compact rail is independent of the wider window-control area. */
  --dock-slot-size: 40px;
  --dock-surface-size: 36px;
  --dock-icon-size: 20px;
  --dock-accent: var(--app-accent);
  --dock-accent-soft: var(--app-accent-soft);
  --dock-accent-glow: var(--app-accent-glow);
  box-sizing: border-box;
  width: var(--dock-width);
  flex-shrink: 0;
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: 6px;
  padding: calc(7px + var(--dock-top-inset, 0px)) calc((var(--dock-width) - var(--dock-slot-size)) / 2) 7px;
  background: var(--ui-surface);
}

.dock-top,
.dock-bottom,
.dock-apps {
  display: flex;
  flex-direction: column;
  align-items: center;
  width: 100%;
}

.dock-apps {
  flex: 1;
  gap: 6px;
  padding: 6px 0;
  overflow-y: auto;
  overflow-x: hidden;
}

.dock-apps::-webkit-scrollbar { width: 0; }

.dock-bottom { gap: 6px; }
.dock-top { gap: 6px; }

.dock-item {
  position: relative;
  width: var(--dock-slot-size);
  height: var(--dock-slot-size);
  flex: 0 0 var(--dock-slot-size);
  display: flex;
  align-items: center;
  justify-content: center;
  @apply cursor-pointer;
  user-select: none;
  isolation: isolate;
}

.dock-item::before {
  content: '';
  position: absolute;
  left: -4px;
  top: 50%;
  width: 4px;
  height: 24px;
  @apply rounded-[3px];
  background: var(--dock-accent);
  pointer-events: none;
  box-shadow: none;
  transform: translateY(-50%) scaleY(0.4);
  transform-origin: center;
  opacity: 0;
  transition: opacity 0.18s ease, transform 0.18s ease;
}

.dock-item-surface {
  position: relative;
  width: var(--dock-surface-size);
  height: var(--dock-surface-size);
  display: flex;
  align-items: center;
  justify-content: center;
  @apply rounded-md;
  border: 0;
  background: transparent;
  box-shadow: none;
  overflow: hidden;
  transition: transform 0.18s ease, background 0.18s ease, border-color 0.18s ease, box-shadow 0.18s ease, color 0.18s ease;
  @apply text-muted-foreground;
}

.dock-item-surface::before {
  content: '';
  position: absolute;
  inset: 0;
  border-radius: inherit;
  background: transparent;
  opacity: 0;
  pointer-events: none;
}

.dock-item:hover .dock-item-surface {
  transform: none;
  background: var(--ui-hover);
  box-shadow:
    none;
}

.dock-item:active .dock-item-surface {
  transform: translateY(0) scale(0.98);
}

.dock-item.dock-active::before {
  opacity: 1;
  transform: translateY(-50%) scaleY(1);
}

/* Selection is a short accent block to the left of the glyph. */
.dock-item.dock-active .dock-item-surface {
  background: transparent;
  border: 0;
  @apply text-(--app-accent-strong);
}

.dock-tooltip {
  position: absolute;
  left: calc(100% + 10px);
  top: 50%;
  transform: translateY(-50%) translateX(-4px);
  @apply [background:var(--app-panel-strong)] text-(--app-text-soft) text-ui-caption;
  line-height: 1;
  @apply whitespace-nowrap;
  padding: 7px 10px;
  @apply rounded-[10px];
  border: 1px solid var(--app-border);
  box-shadow: none;
  opacity: 0;
  pointer-events: none;
  z-index: 4;
  transition: opacity 0.14s ease, transform 0.14s ease;
}

.dock-item:hover .dock-tooltip {
  opacity: 1;
  transform: translateY(-50%) translateX(0);
}

.dock-item-icon-wrap {
  position: relative;
  z-index: 1;
  width: var(--dock-icon-size);
  height: var(--dock-icon-size);
  display: inline-flex;
  align-items: center;
  justify-content: center;
}

/* design v1.7: semantic SVG glyphs for the fixed dock icons */
.dock-item-svg {
  position: relative;
  z-index: 1;
  width: var(--dock-icon-size);
  height: var(--dock-icon-size);
  transition: transform 0.18s ease, filter 0.18s ease;
  filter: none;
}

/* running/pinned apps render as character badges (first grapheme of the name) */
.dock-item-badge {
  position: relative;
  z-index: 1;
  font-family: var(--font-ui);
  @apply text-ui-caption font-bold;
  letter-spacing: normal;
  line-height: 1;
  transition: transform 0.18s ease, filter 0.18s ease;
  font-variant-numeric: tabular-nums;
}

.dock-item-icon {
  position: relative;
  z-index: 1;
  @apply text-[length:1.35em];
  line-height: 1;
  transition: transform 0.18s ease, filter 0.18s ease;
  filter: drop-shadow(0 8px 12px rgba(0, 0, 0, 0.22));
}

.dock-item-icon-image {
  width: calc(var(--dock-icon-size) - 2px);
  height: calc(var(--dock-icon-size) - 2px);
  object-fit: contain;
  @apply rounded-[6px];
}

.dock-item:hover .dock-item-svg,
.dock-item:hover .dock-item-badge,
.dock-item:hover .dock-item-icon {
  transform: scale(1.08);
}

.dock-item.dock-active .dock-item-svg,
.dock-item.dock-active .dock-item-badge,
.dock-item.dock-active .dock-item-icon {
  transform: none;
  filter: none;
}

.dock-app.dock-windowed .dock-item-surface {
  border-style: dashed;
}

.dock-window-badge {
  position: absolute;
  top: 4px;
  right: 4px;
  @apply text-ui-caption [background:var(--dock-accent)] text-(--app-text-strong);
  width: 13px;
  height: 13px;
  @apply rounded-[999px];
  display: flex;
  align-items: center;
  justify-content: center;
  line-height: 1;
  @apply font-bold;
}

.dock-close-btn {
  position: absolute;
  top: 3px;
  right: 3px;
  width: 16px;
  display: flex;
  @apply cursor-pointer;
  opacity: 0;
  transition: opacity 0.14s ease, transform 0.14s ease, background 0.14s ease;
  z-index: 2;
}

/* design v1.7: hover 关闭 — the close affordance appears on hover/active only */
.dock-item.dock-running:hover .dock-close-btn {
  opacity: 0.86;
}

.dock-item:hover .dock-close-btn,
.dock-item.dock-active .dock-close-btn {
  opacity: 1;
}

.dock-close-btn:hover {
  transform: scale(1.08);
}

.dock-running-dot {
  position: absolute;
  bottom: 5px;
  width: 5px;
  height: 5px;
  @apply rounded-[999px] [background:var(--app-success)];
  box-shadow: none;
}

/* "update available" badge on the settings gear */
.dock-update-dot {
  position: absolute;
  top: 5px;
  right: 5px;
  width: 8px;
  height: 8px;
  @apply rounded-[999px] [background:var(--app-success)];
  box-shadow: none;
  z-index: 2;
  pointer-events: none;
}

.dock-divider {
  width: 26px;
  height: 1px;
  flex-shrink: 0;
  @apply [background:var(--app-border-strong)];
  opacity: 0.7;
}

.dock-divider-inline {
  margin: 3px 0;
}

.dock-pin-badge {
  position: absolute;
  top: 3px;
  left: 3px;
  @apply text-ui-caption;
  line-height: 1;
  opacity: 0.5;
  pointer-events: none;
  transition: opacity 0.14s ease;
  z-index: 2;
}

.dock-item:hover .dock-pin-badge {
  opacity: 1;
}
</style>
