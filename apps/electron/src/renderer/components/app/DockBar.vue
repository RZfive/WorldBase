<script setup lang="ts">
import { X } from '@lucide/vue'
import UiIcon from '../ui/icon/UiIcon.vue'
import SidebarIcon from '../chat/layout/SidebarIcon.vue'
import UiButton from '../ui/button/Button.vue'
import { computed } from 'vue'
import { useI18n } from 'vue-i18n'
import DockAccountMenu from './DockAccountMenu.vue'
import CompanionAvatar from '../companion/CompanionAvatar.vue'
import ApplicationMark from '../ui/icon/ApplicationMark.vue'
import WorkbenchGlyph from '../ui/icon/WorkbenchGlyph.vue'
import { desktopCounts, type DesktopActivity } from '../../../shared/desktop-notifications'
import { isCompanionThread } from '../../../shared/companion'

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
  currentView: 'chat' | 'app' | 'source' | 'settings' | 'studio' | 'automation' | 'companion'
  companionState?: 'idle' | 'busy' | 'waiting'
  activity?: DesktopActivity[]
  showLaunchpad: boolean
  runningApps: Map<string, RunningApp>
  pinnedApps: RunningApp[]
  embeddedProjectId: string | null
}>()

const emit = defineEmits<{
  (e: 'openCompanion'): void
  (e: 'openChat'): void
  (e: 'openStudio'): void
  (e: 'openAutomation'): void
  (e: 'toggleLaunchpad'): void
  (e: 'openSettings', category: string): void
  (e: 'switchToApp', app: RunningApp): void
  (e: 'closeApp', appId: string): void
  (e: 'contextMenu', event: MouseEvent, app: RunningApp): void
}>()

const { t, locale } = useI18n()
const companionOpen = computed(() => props.currentView === 'companion' && !props.showLaunchpad)
const companionLabel = computed(() => {
  const en = locale.value === 'en-US'
  const title = en ? 'My companion' : '我的管家'
  if (props.companionState === 'waiting') return title + (en ? ' · Needs attention' : ' · 等你处理')
  if (props.companionState === 'busy') return title + (en ? ' · Working' : ' · 工作中')
  return title
})

const dockLabels = computed(() => {
  const chat: DesktopActivity[] = []
  const studio: DesktopActivity[] = []
  const automation: DesktopActivity[] = []
  for (const row of props.activity || []) {
    if (row.target.kind === 'conversation' && isCompanionThread(row.target.id)) continue
    if (row.target.kind === 'report') automation.push(row)
    else if (row.target.kind === 'studio') studio.push(row)
    else if (row.target.kind !== 'settings') chat.push(row)
  }
  function label (rows: DesktopActivity[], name: string, title: string) {
    const { badgeCount, attentionCount, unreadCount, runningCount } = desktopCounts(rows)
    const summary = badgeCount || runningCount ? ' · ' + t('chatUi.conversationActivity.summary', {
      attention: attentionCount, unread: unreadCount, running: runningCount
    }) : ''
    return { badge: badgeCount > 99 ? '99+' : badgeCount || '', tip: name + summary, title: title + summary }
  }
  return {
    chat: label(chat, t('appShell.chat'), t('appShell.aiChatTitle')),
    studio: label(studio, t('appShell.studio'), t('appShell.studioTitle')),
    automation: label(automation, t('appShell.automation'), t('appShell.automationTitle'))
  }
})

function handleContextMenu (event: MouseEvent, app: RunningApp): void {
  emit('contextMenu', event, app)
}

function appTitle (app: RunningApp): string {
  return app.name + (app.isWindow ? t('appShell.independentWindowSuffix') : '')
}

function canCloseApp (app: RunningApp): boolean {
  return Boolean(app.closable && (app.isRunning ?? true) && (app.kind !== 'browser' || app.isWindow))
}

function closeTitle (app: RunningApp): string {
  return app.kind === 'project' ? t('appShell.dockStop') : t('appShell.dockCloseWebPage')
}

</script>

<template>
  <aside class="dock-bar">
    <div class="dock-drag-surface ui-window-drag" aria-hidden="true"></div>
    <div class="companion-slot">
      <UiButton type="button" variant="ghost" size="icon" class="dock-companion"
        :aria-label="companionLabel" :aria-pressed="companionOpen"
        :data-tip="companionLabel" @click="emit('openCompanion')">
        <CompanionAvatar :size="40" :active="companionOpen" :state="companionState ?? 'idle'" />
        <span class="dock-tooltip">{{ companionLabel }}</span>
      </UiButton>
    </div>
    <!-- design v1.7: core workbench entries = chat / studio / automation -->
    <div class="dock-top">
      <div
        :class="['dock-item', { 'dock-active': props.currentView === 'chat' && !props.showLaunchpad }]"
        role="button" tabindex="0" :aria-label="dockLabels.chat.tip"
        :title="dockLabels.chat.title"
        :data-tip="dockLabels.chat.tip"
        @click="emit('openChat')"
        @keydown.enter.prevent="emit('openChat')"
        @keydown.space.prevent="emit('openChat')"
      >
        <span class="dock-item-surface">
          <SidebarIcon class="dock-item-svg" name="bubble" :size="17" />
        </span>
        <span v-if="dockLabels.chat.badge" class="dock-count" aria-hidden="true">{{ dockLabels.chat.badge }}</span>
        <span class="dock-tooltip">{{ dockLabels.chat.tip }}</span>
      </div>

      <div
        :class="['dock-item', { 'dock-active': props.currentView === 'studio' && !props.showLaunchpad }]"
        role="button" tabindex="0" :aria-label="dockLabels.studio.tip"
        :title="dockLabels.studio.title"
        :data-tip="dockLabels.studio.tip"
        @click="emit('openStudio')"
        @keydown.enter.prevent="emit('openStudio')"
        @keydown.space.prevent="emit('openStudio')"
      >
        <span class="dock-item-surface">
          <WorkbenchGlyph class="dock-item-svg" name="studio" />
        </span>
        <span v-if="dockLabels.studio.badge" class="dock-count" aria-hidden="true">{{ dockLabels.studio.badge }}</span>
        <span class="dock-tooltip">{{ dockLabels.studio.tip }}</span>
      </div>

      <div
        :class="['dock-item', { 'dock-active': props.currentView === 'automation' && !props.showLaunchpad }]"
        role="button" tabindex="0" :aria-label="dockLabels.automation.tip"
        :title="dockLabels.automation.title"
        :data-tip="dockLabels.automation.tip"
        @click="emit('openAutomation')"
        @keydown.enter.prevent="emit('openAutomation')"
        @keydown.space.prevent="emit('openAutomation')"
      >
        <span class="dock-item-surface">
          <svg class="dock-item-svg" width="17" height="17" viewBox="0 0 16 16" fill="none" aria-hidden="true">
            <circle cx="7.6" cy="8.4" r="5.15" stroke="currentColor" stroke-width="1.2" />
            <path d="M7.6 5.5v2.9l1.9 1.15" stroke="currentColor" stroke-width="1.2" stroke-linecap="round" stroke-linejoin="round" />
            <path d="M12.6 1.65l.28.82.82.28-.82.28-.28.82-.28-.82-.82-.28.82-.28.28-.82Z" fill="currentColor" />
          </svg>
        </span>
        <span v-if="dockLabels.automation.badge" class="dock-count" aria-hidden="true">{{ dockLabels.automation.badge }}</span>
        <span class="dock-tooltip">{{ dockLabels.automation.tip }}</span>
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
              <ApplicationMark class="dock-item-icon" :app-id="app.id" :type="app.type" :icon="app.icon" :size="23" />
            </span>
            <span class="dock-pin-badge" :title="$t('appShell.pinnedToDock')"><UiIcon name="pin" /></span>
            <span v-if="app.isRunning" class="dock-running-dot"></span>
          </span>
          <span v-if="app.isWindow" class="dock-window-badge"><UiIcon name="arrow-up-right" /></span>
          <UiButton variant="ghost" size="window"
            v-if="canCloseApp(app)"
            class="dock-close-btn"
            type="button"
            :title="closeTitle(app)"
            :aria-label="closeTitle(app)"
            @click.stop="emit('closeApp', app.id)"
          >
            <X class="size-[10px]" :stroke-width="2.5" aria-hidden="true" />
          </UiButton>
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
            <ApplicationMark class="dock-item-icon" :app-id="app.id" :type="app.type" :icon="app.icon" :size="23" />
          </span>
          <span class="dock-running-dot"></span>
        </span>
        <span v-if="app.isWindow" class="dock-window-badge"><UiIcon name="arrow-up-right" /></span>
        <UiButton variant="ghost" size="window"
          v-if="canCloseApp(app)"
          class="dock-close-btn"
          type="button"
          :title="closeTitle(app)"
          :aria-label="closeTitle(app)"
          @click.stop="emit('closeApp', app.id)"
        >
          <X class="size-[10px]" :stroke-width="2.5" aria-hidden="true" />
        </UiButton>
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
          <WorkbenchGlyph class="dock-item-svg" name="modules" />
        </span>
        <span class="dock-tooltip">{{ $t('appShell.launchpad') }}</span>
      </div>

      <DockAccountMenu :active="currentView === 'settings' && !showLaunchpad" :view="currentView"
        :show-launchpad="showLaunchpad" @open-settings="emit('openSettings', $event)" />
    </div>
  </aside>
</template>

<style scoped>
@reference '../../../tailwind.css';

.dock-bar {
  --dock-slot-size: 40px;
  --dock-surface-size: 36px;
  --dock-icon-size: 20px;
  --dock-accent: var(--app-accent);
  --dock-accent-soft: var(--app-accent-soft);
  --dock-accent-glow: var(--app-accent-glow);
  box-sizing: border-box;
  position: relative;
  isolation: isolate;
  user-select: none;
  width: var(--dock-width);
  flex-shrink: 0;
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: 6px;
  padding: calc(7px + var(--dock-top-inset, 0px)) calc((var(--dock-width) - var(--dock-slot-size)) / 2) 7px;
  /* The app root owns one native glass material, including both corners. */
  background: transparent;
  --dock-icon-ink: color-mix(in srgb, var(--ui-ink) 78%, var(--ui-surface));
}

.dock-drag-surface {
  position: absolute;
  inset: var(--dock-top-inset, 0px) 0 0;
  z-index: -1;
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
  /* The scrollport includes the side gutters so corner controls aren't clipped. */
  width: var(--dock-width);
  flex: 1;
  gap: 6px;
  padding: 6px 0;
  overflow-y: auto;
  overflow-x: hidden;
}

.dock-apps::-webkit-scrollbar { width: 0; }

.dock-bottom { gap: 6px; }
.dock-top { gap: 6px; }
.companion-slot {
  @apply flex flex-col items-center shrink-0;
  gap: 9px;
  padding-top: 2px;
}
.companion-slot::after {
  content: '';
  width: 23px;
  height: 1px;
  background: var(--ui-stroke);
}
.dock-companion {
  -webkit-app-region: no-drag;
  position: relative;
  width: var(--dock-slot-size);
  height: var(--dock-slot-size);
  padding: 0;
  border: 0;
  border-radius: 50%;
}
.companion-slot .dock-companion[aria-pressed] { background: transparent; box-shadow: none; }
@media (prefers-reduced-motion: no-preference) {
  .dock-companion :deep(.companion-avatar) { transition: transform .24s ease; }
  .dock-companion:hover :deep(.companion-avatar) { transform: scale(1.06); }
  .dock-companion:active :deep(.companion-avatar) { transform: scale(.96); }
}

.dock-item {
  -webkit-app-region: no-drag;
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
  @apply rounded-[var(--ui-radius-xs)];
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
  color: var(--dock-icon-ink);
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
  @apply rounded-[var(--ui-radius-control)];
  border: 1px solid var(--app-border);
  box-shadow: none;
  opacity: 0;
  pointer-events: none;
  z-index: 4;
  transition: opacity 0.14s ease, transform 0.14s ease;
}

:is(.dock-item, .dock-companion):is(:hover, :focus-visible) .dock-tooltip {
  opacity: 1;
  transform: translateY(-50%) translateX(0);
}

.dock-count {
  position: absolute;
  z-index: 2;
  top: -2px;
  right: -4px;
  min-width: 16px;
  padding: 0 4px;
  border-radius: 999px;
  corner-shape: round;
  pointer-events: none;
  text-align: center;
  font-size: 10px;
  font-weight: 650;
  font-variant-numeric: tabular-nums;
  line-height: 16px;
  color: white;
  background: var(--app-danger-strong);
  box-shadow: 0 0 0 1.5px var(--ui-surface);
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

.dock-item-icon {
  transition: transform 0.18s ease;
}

.dock-item:hover .dock-item-svg {
  transform: scale(1.08);
}

.dock-item:hover .dock-item-icon {
  transform: scale(1.04);
}

.dock-item.dock-active .dock-item-svg,
.dock-item.dock-active .dock-item-icon {
  transform: none;
  filter: none;
}

.dock-app.dock-windowed .dock-item-surface {
  border-style: dashed;
}

.dock-window-badge,
.dock-close-btn {
  /* Share the top-right gutter, outside the 24px hovered application mark. */
  position: absolute;
  z-index: 2;
  top: -2px;
  right: -8px;
  width: 16px;
  height: 16px;
  @apply inline-flex items-center justify-center rounded-full;
  corner-shape: round;
  pointer-events: none;
  transition: opacity 0.12s ease, color 0.12s ease, background-color 0.12s ease;
}

.dock-window-badge {
  color: var(--dock-icon-ink);
  font-size: 11px;
}

.dock-close-btn {
  opacity: 0;
  color: var(--ui-muted);
  background-color: var(--ui-surface);
  background-clip: padding-box;
  border: 1px solid transparent;
  box-shadow: inset 0 0 0 1px var(--ui-stroke);
}

.dock-app:hover .dock-close-btn,
.dock-close-btn:focus-visible {
  opacity: 1;
  pointer-events: auto;
}

.dock-app:hover:has(.dock-close-btn) .dock-window-badge,
.dock-app:has(.dock-close-btn:focus-visible) .dock-window-badge {
  opacity: 0;
}

.dock-close-btn:is(:hover, :focus-visible) {
  background-color: var(--app-danger-strong);
  color: white;
}

.dock-running-dot {
  position: absolute;
  bottom: 1px;
  width: 4px;
  height: 4px;
  @apply rounded-[999px] [background:var(--app-success)]; corner-shape: round;
  box-shadow: none;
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
  top: 1px;
  left: 1px;
  @apply inline-flex items-center justify-center;
  width: 12px;
  height: 12px;
  border-radius: 50%;
  background: var(--app-panel);
  color: var(--app-text);
  font-size: 9px;
  pointer-events: none;
  z-index: 2;
}
</style>
