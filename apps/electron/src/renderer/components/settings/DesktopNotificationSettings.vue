<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref, shallowRef } from 'vue'
import { useI18n } from 'vue-i18n'
import { ArrowUpRight, Keyboard, X } from '@lucide/vue'
import type { DesktopPreferences, DesktopSnapshot } from '../../../shared/desktop-notifications'
import UiButton from '../ui/button/Button.vue'
import UiSwitch from '../ui/switch/Switch.vue'

const api = window.electronAPI?.desktopNotifications
const { locale } = useI18n()
const label = (zh: string, en: string) => locale.value.startsWith('zh') ? zh : en
const prefs = shallowRef<DesktopPreferences>()
const platform = ref<DesktopSnapshot['platform']>()
const mac = computed(() => platform.value === 'darwin')
const canOpenSettings = computed(() => mac.value || platform.value === 'win32')
const saving = ref(false)
const recording = ref(false)
const error = ref('')
const now = ref(Date.now())
const paused = computed(() => (prefs.value?.quietUntil ?? 0) > now.value)
const options = computed(() => ([
  {
    key: 'badge',
    name: label('应用图标显示通知数', 'Show the app badge'),
    hint: label('待处理与未读按对话或任务合并计数。', 'Count each unread or pending conversation or task once.')
  },
  {
    key: 'tray',
    name: mac.value ? label('在菜单栏显示 WorldBase', 'Show WorldBase in the menu bar') : label('始终在系统托盘显示 WorldBase', 'Always show WorldBase in the system tray'),
    hint: mac.value
      ? label('点击图标查看动态或发起快速对话。右键点击菜单栏或 Dock 图标可退出。', 'Click for activity or quick chat. Right-click the menu bar or Dock icon to quit.')
      : label('点击图标打开小窗，右键可退出。关闭主窗口后会临时显示托盘图标。', 'Click to open the panel or right-click to quit. Closing the main window shows the icon even when this is off.')
  },
  {
    key: 'background',
    name: mac.value ? label('关闭主窗口时收至菜单栏', 'Hide in the menu bar on close') : label('关闭主窗口时收至托盘', 'Hide in the system tray on close'),
    hint: label('默认最小化，任务会继续运行。活跃 Bot 也可单独开启此项。', 'By default, the window minimizes and tasks keep running. Active Bots can also enable this option.')
  },
  { key: 'notifyWaiting', name: label('等待我确认或回答时提醒', 'Notify me when my input is needed') },
  { key: 'notifyFailure', name: label('任务失败时提醒', 'Notify me when a task fails') },
  {
    key: 'showTitles',
    name: label('在系统通知中显示标题', 'Show titles in system notifications'),
    hint: label('开启后，对话或任务名称可能出现在锁屏上。', 'Conversation and task names may appear on your lock screen.')
  }
] as const).filter(entry => entry.key !== 'background' || platform.value !== 'linux'))

let unsubscribe: (() => void) | undefined
let expiry: ReturnType<typeof setTimeout> | undefined
function update (snapshot: DesktopSnapshot) {
  prefs.value = snapshot.preferences
  platform.value = snapshot.platform
  now.value = Date.now()
  clearTimeout(expiry)
  if (paused.value) expiry = setTimeout(() => { now.value = Date.now() }, snapshot.preferences.quietUntil - now.value + 1)
}

async function load () {
  if (!api) return
  error.value = ''
  try {
    const snapshot = await api.getState()
    if (unsubscribe && !prefs.value) update(snapshot)
  } catch {
    if (!prefs.value) error.value = label('暂时无法加载通知设置。', 'Could not load notification settings.')
  }
}
onMounted(() => {
  unsubscribe = api?.onChange(update)
  void load()
})
onBeforeUnmount(() => {
  unsubscribe?.()
  unsubscribe = undefined
  clearTimeout(expiry)
})

async function save (patch: Partial<DesktopPreferences>) {
  if (!api || saving.value) return
  error.value = ''
  saving.value = true
  try {
    const snapshot = await api.configure(patch)
    if (unsubscribe) update(snapshot)
  } catch {
    error.value = patch.shortcut
      ? label('快捷键不可用，请尝试其他组合。原快捷键已保留。', 'Shortcut unavailable. Try a different combination. Your previous shortcut is unchanged.')
      : label('未能保存通知设置，请重试。', 'Could not save notification settings. Please try again.')
  } finally {
    saving.value = false
  }
}

async function openSystemSettings () {
  error.value = ''
  try { await api?.openSystemSettings() } catch {
    error.value = label('无法自动打开，请前往系统设置中的「通知」。', 'Open Notifications in your system settings manually.')
  }
}

const shortcutName = computed(() => {
  if (recording.value) return label('按下快捷键…', 'Press a shortcut…')
  return prefs.value?.shortcut.replace('Command', '⌘').replace('Control', 'Ctrl').replace('Alt', mac.value ? '⌥' : 'Alt') || label('设置快捷键', 'Set shortcut')
})

function record (event: KeyboardEvent) {
  if (!recording.value || event.key === 'Tab') return
  event.stopPropagation()
  event.preventDefault()
  if (event.key === 'Escape') {
    recording.value = false
    return
  }
  if (event.isComposing || event.repeat || ['Control', 'Meta', 'Shift', 'Alt'].includes(event.key)) return
  const key = /^(?:Key([A-Z])|Digit([0-9]))$/.exec(event.code)
  if (!key || (!mac.value && event.metaKey) || !(event.ctrlKey || event.metaKey || event.altKey)) {
    error.value = mac.value
      ? label('请用 ⌘、Ctrl 或 ⌥ 搭配字母或数字。', 'Use ⌘, Ctrl or ⌥ with a letter or number.')
      : label('请用 Ctrl 或 Alt 搭配字母或数字。', 'Use Ctrl or Alt with a letter or number.')
    return
  }
  const shortcut = [event.metaKey && 'Command', event.ctrlKey && 'Control', event.altKey && 'Alt', event.shiftKey && 'Shift', key[1] || key[2]].filter(Boolean).join('+')
  recording.value = false
  void save({ shortcut })
}
</script>

<template>
  <section v-if="api" id="desktop-notifications" class="desktop-prefs" aria-labelledby="desktop-prefs-heading">
    <div class="setting">
      <h3 id="desktop-prefs-heading">
        {{ mac ? label('通知与菜单栏', 'Notifications and menu bar') : label('通知与托盘', 'Notifications and tray') }}
      </h3>
      <UiButton variant="secondary" size="sm" type="button" @click="api.show('tasks')">
        {{ label('打开小窗', 'Open panel') }} <ArrowUpRight aria-hidden="true" />
      </UiButton>
    </div>
    <template v-if="prefs">
      <div v-for="entry of options" :key="entry.key" class="setting">
        <div>
          <strong>{{ entry.name }}</strong>
          <p v-if="'hint' in entry" :id="'desktop-hint-' + entry.key">{{ entry.hint }}</p>
        </div>
        <UiSwitch :model-value="prefs[entry.key]" :disabled="saving" :aria-label="entry.name"
          :aria-describedby="'hint' in entry ? 'desktop-hint-' + entry.key : undefined"
          @update:model-value="save({ [entry.key]: $event })" />
      </div>
      <div class="setting">
        <div>
          <strong>{{ label('暂停提醒一小时', 'Pause notifications for an hour') }}</strong>
          <p v-if="paused">{{ label('将自动恢复提醒', 'Resumes at') }} · {{ new Date(prefs.quietUntil).toLocaleTimeString(locale, { hour: '2-digit', minute: '2-digit' }) }}</p>
          <p v-else>{{ label('暂停期间仍显示图标数量。', 'The badge stays up to date.') }}</p>
        </div>
        <UiSwitch :model-value="paused" :disabled="saving" :aria-label="label('暂停提醒一小时', 'Pause notifications for an hour')"
          @update:model-value="save({ quietUntil: $event ? Date.now() + 3600000 : 0 })" />
      </div>
      <div class="setting shortcut">
        <div>
          <strong>{{ label('快速对话全局快捷键', 'Quick chat shortcut') }}</strong>
          <p>{{ recording ? label('按 Esc 取消录制。', 'Press Esc to cancel.') : label('使用其他应用时也可唤起小窗。', 'Open the panel from any app.') }}</p>
        </div>
        <div class="actions">
          <UiButton type="button" variant="secondary" size="sm" :disabled="saving" :aria-pressed="recording"
            @click="recording = !recording; error = ''" @blur="recording = false" @keydown="record">
            <Keyboard aria-hidden="true" /> {{ shortcutName }}
          </UiButton>
          <UiButton v-if="prefs.shortcut" type="button" variant="ghost" size="icon-sm" :disabled="saving"
            :aria-label="label('清除快捷键', 'Clear shortcut')" @click="save({ shortcut: '' })">
            <X aria-hidden="true" />
          </UiButton>
        </div>
      </div>
      <div class="setting test-notification">
        <p>{{ label('未收到提醒？请在系统设置中允许 WorldBase 发送通知。', 'If notifications do not appear, allow WorldBase notifications in system settings.') }}</p>
        <div class="actions">
          <UiButton v-if="canOpenSettings" variant="ghost" size="sm" type="button" @click="openSystemSettings">
            {{ label('系统设置', 'System settings') }} <ArrowUpRight aria-hidden="true" />
          </UiButton>
          <UiButton variant="secondary" size="sm" type="button" @click="api.test()">{{ label('测试通知', 'Send test') }}</UiButton>
        </div>
      </div>
    </template>
    <div v-if="error" class="setting">
      <p role="alert">{{ error }}</p>
      <UiButton v-if="!prefs" variant="secondary" size="sm" type="button" @click="load">{{ label('重试', 'Retry') }}</UiButton>
    </div>
  </section>
</template>

<style scoped>
@reference '../../../tailwind.css';

.desktop-prefs {
  @apply min-w-0 bg-ui-surface rounded-[var(--ui-radius-panel)] px-4 py-1;
  border: 1px solid var(--ui-stroke);
}
.setting {
  @apply flex items-center justify-between gap-4 py-3;
  overflow-wrap: anywhere;
}
.setting + .setting { border-top: 1px solid var(--ui-stroke); }
.setting h3 { @apply font-semibold text-ui-section; }
.setting strong { @apply font-medium text-ui-body; }
.setting p { @apply text-ui-caption text-ui-muted; }
.setting p[role="alert"] { color: var(--app-danger); }
.setting strong + p { margin-top: 4px; }
.actions { @apply flex items-center gap-1; }
@container general (max-width: 460px) {
  .shortcut, .test-notification { flex-wrap: wrap; gap: 8px; }
}
</style>
