<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, onMounted, ref, shallowRef, watch } from 'vue'
import {
  ArrowLeft, ArrowUp, ArrowUpRight, AtSign, Bell, BellOff, CheckCheck, ChevronRight,
  CircleAlert, CircleCheck, Clock3, KeyRound, LoaderCircle, MessageCircleQuestionMark,
  MessagesSquare, Plus, Settings2, ShieldQuestionMark, Sparkles
} from '@lucide/vue'
import { desktopTargetKey, type DesktopActivity, type DesktopSnapshot } from '../../shared/desktop-notifications'
import { applyThemePreference, watchSystemThemeChange } from '../utils/theme'
import UiButton from '../components/ui/button/Button.vue'
import UiTextarea from '../components/ui/textarea/Textarea.vue'
import { activitySections, activityTime } from './activity'

const api = window.desktopPanel
const material = new URLSearchParams(window.location?.search).get('material')
const macMaterial = material === 'glass' || material === 'vibrancy'
const snapshot = shallowRef<DesktopSnapshot>()
const quick = computed(() => snapshot.value?.quick)
const chinese = computed(() => snapshot.value?.locale !== 'en-US')
const label = (zh: string, en: string) => chinese.value ? zh : en
const now = ref(Date.now())
const paused = computed(() => (snapshot.value?.preferences.quietUntil ?? 0) > now.value)
const expanded = ref(false)
const sections = computed(() => activitySections(snapshot.value?.rows || [], expanded.value))
const hasMore = computed(() => sections.value.some(section => section.count > section.items.length))
const groupNames = computed(() => ({
  attention: label('待处理', 'Needs input'), unread: label('未读', 'Unread'), running: label('进行中', 'Running')
}))
const statuses = computed(() => ({
  auth: [ShieldQuestionMark, label('等待授权', 'Waiting for permission')],
  password: [KeyRound, label('等待输入密码', 'Password needed')],
  ask: [MessageCircleQuestionMark, label('等待回答', 'Waiting for an answer')],
  intervention: [MessageCircleQuestionMark, label('需要你处理', 'Needs your input')],
  mentioned: [AtSign, label('有人在群里提到了你', 'You were mentioned')],
  failed: [CircleAlert, label('执行失败', 'Task failed')],
  unread: [CircleCheck, label('已有新回复', 'New reply')],
  running: [Clock3, label('正在执行', 'In progress')]
} as const))
function status (item: DesktopActivity) {
  return item.attention || (item.mentioned ? 'mentioned' : item.failed ? 'failed' : item.unread ? 'unread' : 'running')
}
function detail (item: DesktopActivity) {
  if (item.target.kind === 'conversation' && quick.value?.unsaved && item.target.id === quick.value.id) {
    return quick.value.running ? label('正在保存…', 'Saving…') : label('保存失败，点击重试', 'Could not save · Open to retry')
  }
  const state = status(item)
  if (state === 'running' && item.detail) return item.detail
  if (state === 'unread') {
    if (item.target.kind === 'report') return label('执行完成，查看报告', 'Completed · View report')
    if (item.target.kind === 'studio') return label('生成完成，查看结果', 'Generated · View result')
  }
  return statuses.value[state][1]
}

const panel = ref<HTMLElement>()
const header = ref<HTMLElement>()
const scroller = ref<HTMLElement>()
const content = ref<HTMLElement>()
const footer = ref<HTMLElement>()
const composer = ref<HTMLElement>()
const editor = ref<HTMLTextAreaElement>()
const visible = ref(false)
const view = ref<'tasks' | 'new' | 'thread' | 'sending'>('tasks')
const loadingFailed = ref(false)
const error = ref('')
const sending = ref(false)
const retryingSave = ref(false)
const freshDraft = ref('')
const followUp = ref('')
const draft = computed({
  get: () => view.value === 'thread' ? followUp.value : freshDraft.value,
  set: text => { if (view.value === 'thread') followUp.value = text; else freshDraft.value = text }
})
const canSend = computed(() => Boolean(snapshot.value && !sending.value && !quick.value?.running && !quick.value?.unsaved && draft.value.trim()))
const showThread = computed(() => view.value === 'thread' && !!quick.value)
const failedText = computed(() => {
  const last = quick.value?.messages.at(-1)
  return quick.value?.error && !quick.value.unsaved && last?.role === 'user' ? last.text : ''
})
const prompt = computed(() => showThread.value ? label('继续追问…', 'Ask a follow-up…') : label('快速对话，问点什么…', 'Start a quick chat…'))
let lastRead = ''
let clock: ReturnType<typeof setInterval> | undefined
let observer: ResizeObserver | undefined
let lastLayout = ''
const unsubscribe: Array<() => void> = []

// Use the natural height of the list, not the clipped viewport. Electron
// clamps the window to the active monitor; the header and composer stay put.
function resize () {
  if (!visible.value || !panel.value || !scroller.value || !content.value) return
  const height = view.value === 'tasks'
    ? Math.min(540, Math.max(216, panel.value.offsetHeight - scroller.value.offsetHeight + content.value.offsetHeight))
    : 480
  const rect = material === 'glass' && composer.value?.getBoundingClientRect()
  const bounds = rect ? [rect.left, window.innerHeight - rect.bottom, rect.width, rect.height] as const : undefined
  const key = [height, ...(bounds ?? [])].join(':')
  if (lastLayout !== key) {
    if (bounds) api.resize(height, bounds)
    else api.resize(height)
    lastLayout = key
  }
}
function atBottom () {
  const el = scroller.value
  return el && el.scrollHeight - el.scrollTop - el.clientHeight < 12
}
function readLatest () {
  const chat = quick.value
  if (!chat || !showThread.value || chat.running || chat.unsaved || !visible.value || !document.hasFocus() ||
    document.visibilityState !== 'visible' || !atBottom()) return
  const last = chat.messages.at(-1)
  if (!chat.error && last?.role !== 'assistant') return
  const key = chat.turnId
  if (lastRead === key) return
  lastRead = key
  api.read(chat.id, chat.turnId)
}
function scrollLatest () {
  if (scroller.value) scroller.value.scrollTop = scroller.value.scrollHeight
  readLatest()
}
function navigate (to: 'tasks' | 'new' | 'thread') {
  view.value = to
  error.value = ''
  expanded.value = false
  void nextTick(() => {
    resize()
    if (to === 'thread') scrollLatest()
    else if (scroller.value) scroller.value.scrollTop = 0
    editor.value?.focus({ preventScroll: true })
  })
}
function openItem (item: DesktopActivity) {
  if (item.target.kind === 'conversation' && item.target.id === quick.value?.id && !item.attention) navigate('thread')
  else api.open(item.target)
}
function openMain () {
  if (showThread.value && (quick.value?.unsaved || quick.value?.running)) return
  const id = showThread.value && quick.value?.id
  api.open(id ? { kind: 'conversation', id, refresh: true } : { kind: 'conversation', id: '' })
}
async function retrySave () {
  const chat = quick.value
  if (!chat?.unsaved || chat.running || retryingSave.value) return
  error.value = ''
  retryingSave.value = true
  try {
    await api.retrySave(chat.id, chat.turnId)
  } catch {
    error.value = label('无法重试保存，请稍后再试。', 'Could not retry saving. Please try again later.')
  } finally {
    retryingSave.value = false
  }
}
async function toggleQuiet () {
  error.value = ''
  try {
    await api.configure({ quietUntil: paused.value ? 0 : Date.now() + 3600000 })
  } catch {
    error.value = label('无法更新提醒设置，请重试。', 'Could not change notifications. Try again.')
  }
}
async function send () {
  if (!canSend.value) return
  const previous = view.value
  const previousChat = quick.value
  const id = showThread.value ? quick.value?.id : undefined
  const text = draft.value.trim()
  error.value = ''
  sending.value = true
  view.value = 'sending'
  try {
    await api.send(text, id)
    if (id) followUp.value = ''
    else freshDraft.value = ''
    if (quick.value !== previousChat && failedText.value) followUp.value = failedText.value
    if (view.value === 'sending') navigate('thread')
  } catch {
    if (view.value === 'sending') view.value = previous
    error.value = label('发送失败。请检查模型设置后重试。', 'Could not send. Check your model settings and try again.')
  } finally {
    sending.value = false
    await nextTick()
    editor.value?.focus({ preventScroll: true })
  }
}
function editorKey (event: KeyboardEvent) {
  if (event.key !== 'Enter' || event.shiftKey || event.isComposing || event.keyCode === 229) return
  event.preventDefault()
  if (!event.repeat) void send()
}
function apply (state: DesktopSnapshot) {
  const follow = showThread.value && atBottom()
  const failed = state.quick?.error && (!quick.value?.error || quick.value.unsaved || quick.value.id !== state.quick.id)
  if (quick.value?.id !== state.quick?.id) {
    followUp.value = ''
    if (!state.quick && view.value === 'thread') navigate('tasks')
  }
  if (state.quick?.running) lastRead = ''
  snapshot.value = state
  if (failed && !followUp.value) followUp.value = failedText.value
  loadingFailed.value = false
  if (follow) void nextTick(scrollLatest)
}
async function load () {
  loadingFailed.value = false
  try {
    const state = await api.getState()
    if (!snapshot.value) apply(state)
  } catch {
    loadingFailed.value = !snapshot.value
  }
}
function onVisible (shown: boolean, mode: 'tasks' | 'chat') {
  clearInterval(clock)
  visible.value = shown
  if (!shown) {
    // Avoid painting the previous chat when the native window reopens.
    view.value = 'tasks'
    return
  }
  now.value = Date.now()
  clock = setInterval(() => { now.value = Date.now() }, 1000)
  lastLayout = ''
  navigate(mode === 'chat' ? (quick.value?.running || quick.value?.unsaved ? 'thread' : 'new') : 'tasks')
}

watch(() => snapshot.value?.theme, theme => applyThemePreference(theme ?? 'system'))
watch(() => snapshot.value?.locale, locale => { if (locale) document.documentElement.lang = locale })
onMounted(() => {
  unsubscribe.push(api.onChange(apply), api.onVisible(onVisible), watchSystemThemeChange(() => {
    applyThemePreference(snapshot.value?.theme ?? 'system')
  }))
  observer = new ResizeObserver(resize)
  for (const el of [header.value, content.value, footer.value, composer.value]) if (el) observer.observe(el)
  window.addEventListener('focus', readLatest)
  document.addEventListener('visibilitychange', readLatest)
  void load()
})
onBeforeUnmount(() => {
  clearInterval(clock)
  observer?.disconnect()
  window.removeEventListener('focus', readLatest)
  document.removeEventListener('visibilitychange', readLatest)
  for (const off of unsubscribe) off()
})
</script>

<template>
  <main ref="panel" class="panel" :class="{ 'mac-material': macMaterial, 'native-glass': material === 'glass' }">
    <header ref="header">
      <div class="toolbar">
        <template v-if="view === 'tasks'">
          <img class="brand" :src="'./icon.png'" alt="" width="24" height="24" />
          <h1>WorldBase</h1>
          <UiButton type="button" variant="ghost" size="icon-sm" :aria-pressed="paused"
            :aria-label="paused ? label('恢复提醒', 'Resume notifications') : label('暂停提醒一小时', 'Pause for one hour')"
            :title="paused ? label('恢复提醒', 'Resume notifications') : label('暂停提醒一小时', 'Pause for one hour')" @click="toggleQuiet">
            <BellOff v-if="paused" aria-hidden="true" /><Bell v-else aria-hidden="true" />
          </UiButton>
          <UiButton type="button" variant="ghost" size="icon-sm" :aria-label="label('通知设置', 'Notification settings')"
            :title="label('通知设置', 'Notification settings')" @click="api.open({ kind: 'settings', id: '' })">
            <Settings2 aria-hidden="true" />
          </UiButton>
        </template>
        <template v-else>
          <UiButton type="button" variant="ghost" size="icon-sm" :aria-label="label('返回动态', 'Back to activity')" @click="navigate('tasks')">
            <ArrowLeft aria-hidden="true" />
          </UiButton>
          <h1>{{ label('快速对话', 'Quick chat') }}</h1>
          <UiButton v-if="showThread && !quick?.unsaved" type="button" variant="ghost" size="icon-sm" :aria-label="label('新对话', 'New chat')"
            :title="label('新对话', 'New chat')" @click="navigate('new')">
            <Plus aria-hidden="true" />
          </UiButton>
        </template>
        <UiButton type="button" variant="ghost" size="icon-sm" :disabled="sending || (showThread && (quick?.running || quick?.unsaved))"
          :aria-label="label('在主窗口打开', 'Open in main window')" :title="label('在主窗口打开', 'Open in main window')" @click="openMain">
          <ArrowUpRight aria-hidden="true" />
        </UiButton>
      </div>
      <div v-if="snapshot && paused && view === 'tasks'" class="paused">
        {{ label('提醒已暂停至', 'Paused until') }} {{ new Date(snapshot.preferences.quietUntil).toLocaleTimeString(snapshot.locale, { hour: '2-digit', minute: '2-digit' }) }}
        <UiButton type="button" variant="ghost" size="xs" @click="toggleQuiet">{{ label('恢复', 'Resume') }}</UiButton>
      </div>
    </header>

    <div ref="scroller" class="viewport" @scroll="readLatest">
      <div ref="content" class="content">
        <div v-if="loadingFailed" class="empty" role="alert">
          {{ label('暂时无法同步动态。', 'Activity is unavailable.') }}
          <UiButton type="button" variant="secondary" size="xs" @click="load">{{ label('重试', 'Retry') }}</UiButton>
        </div>
        <div v-else-if="!snapshot" class="empty" role="status">{{ label('正在同步…', 'Syncing…') }}</div>
        <template v-else-if="view === 'tasks'">
          <div v-if="!sections.length" class="empty" role="status">
            <span v-if="macMaterial" class="empty-medallion"><CheckCheck class="size-[19px]" aria-hidden="true" /></span>
            <CheckCheck v-else class="size-5" aria-hidden="true" />
            <template v-if="macMaterial">
              <strong>{{ label('暂时没有新动态', 'You’re all caught up') }}</strong>
              <span>{{ label('待处理、未读和进行中的任务会显示在这里', 'Pending, unread, and running tasks appear here') }}</span>
            </template>
            <template v-else>{{ label('暂无待处理、未读或运行中的任务', 'No pending, unread or running tasks') }}</template>
          </div>
          <section v-for="section in sections" :key="section.key">
            <h2>{{ groupNames[section.key] }} <span>{{ section.count }}</span></h2>
            <UiButton v-for="row in section.items" :key="desktopTargetKey(row.target)" type="button"
              variant="ghost" size="row" class="activity" :title="row.title + ' · ' + detail(row)" @click="openItem(row)">
              <span class="icon" :class="status(row)">
                <component :is="statuses[status(row)][0]" class="size-[18px]" aria-hidden="true" />
              </span>
              <span class="summary">
                <strong>{{ row.title }}</strong>
                <span>{{ detail(row) }}</span>
              </span>
              <span v-if="row.attention" class="review">{{ label('去处理', 'Review') }}</span>
              <template v-else>
                <time>{{ activityTime(row, now, chinese) }}</time>
                <ChevronRight class="size-3.5" aria-hidden="true" />
              </template>
            </UiButton>
          </section>
        </template>
        <div v-else-if="showThread && quick" class="thread">
          <p v-for="(message, index) in quick.messages" :key="index" :class="message.role" dir="auto">{{ message.text }}</p>
          <span v-if="quick.running" role="status" class="thinking">
            <LoaderCircle class="size-4 motion-safe:animate-spin" aria-hidden="true" /> {{ quick.unsaved ? label('正在保存…', 'Saving…') : label('正在回复…', 'Responding…') }}
          </span>
          <div v-else-if="quick.error" role="alert">
            <p>{{ quick.error }}</p>
            <UiButton v-if="quick.unsaved" type="button" size="xs" variant="secondary" :disabled="retryingSave" @click="retrySave">
              {{ label('重试保存', 'Retry saving') }}
            </UiButton>
            <UiButton v-else-if="failedText && followUp === failedText" type="button" size="xs" variant="secondary" @click="send">
              {{ label('重试', 'Retry') }}
            </UiButton>
            <UiButton v-else-if="failedText && !followUp" type="button" size="xs" variant="secondary"
              @click="followUp = failedText; editor?.focus()">{{ label('重新编辑', 'Edit message') }}</UiButton>
          </div>
        </div>
        <div v-else-if="sending" class="empty" role="status">{{ label('正在发送…', 'Sending…') }}</div>
        <div v-else class="empty intro">
          <MessagesSquare class="size-6" aria-hidden="true" />
          {{ label('新对话会保存在对话历史中', 'New chats appear in your history') }}
        </div>
      </div>
    </div>

    <footer ref="footer">
      <div v-if="view === 'tasks' && (quick || expanded || hasMore)" class="links">
        <UiButton v-if="expanded || hasMore" type="button" size="xs" variant="ghost" :aria-expanded="expanded" @click="expanded = !expanded">
          {{ expanded ? label('收起', 'Show less') : label('全部动态', 'All activity') }}
        </UiButton>
        <UiButton v-if="quick" type="button" size="xs" variant="ghost" @click="navigate('thread')">
          <MessagesSquare aria-hidden="true" /> {{ quick.unsaved ? label('查看未保存的对话', 'View unsaved chat') : label('继续快速对话', 'Continue chat') }}
        </UiButton>
      </div>
      <p v-if="error" class="error" role="alert">{{ error }}</p>
      <div ref="composer" class="compose">
        <UiTextarea as-child>
          <textarea ref="editor" v-model="draft" rows="1" maxlength="8000" :disabled="sending" :placeholder="prompt"
            :aria-label="prompt" @keydown="editorKey" />
        </UiTextarea>
        <div class="toolbar">
          <Sparkles class="size-3.5" aria-hidden="true" />
          <span v-if="quick?.unsaved">{{ label('保存后可继续发送', 'Save the chat to send more') }}</span>
          <span v-else-if="quick?.running && !showThread">{{ label('上一条快速对话正在回复', 'Waiting for your last quick chat') }}</span>
          <span v-else>{{ showThread ? label('继续对话', 'Follow-up') : label('新对话', 'New chat') }} · {{ label('默认助手', 'Default assistant') }}</span>
        <UiButton type="button" :disabled="!canSend" size="icon-xs" class="send rounded-full" :aria-label="label('发送', 'Send')" @click="send">
            <ArrowUp class="size-4" aria-hidden="true" />
          </UiButton>
        </div>
      </div>
    </footer>
  </main>
</template>

<style scoped>
@reference '../../tailwind.css';

.panel {
  @apply flex flex-col h-full bg-ui-surface text-ui-ink text-ui-body;
  box-shadow: inset 0 0 0 1px var(--ui-stroke);
  padding: 9px 10px 10px;
  user-select: none;
}
.toolbar, .links, .paused, .thinking { @apply flex items-center gap-1; }
.toolbar h1 { @apply text-ui-section font-semibold grow; }
.brand { margin: 0 4px; border-radius: var(--ui-radius-xs); }
.viewport {
  flex: 1 1 auto;
  min-height: 0;
  overflow: auto;
  scrollbar-width: thin;
  scrollbar-color: var(--app-scrollbar) transparent;
}
.content { display: flow-root; }
.empty {
  @apply flex flex-col items-center justify-center text-ui-caption text-ui-muted gap-2;
  min-height: 85px;
  text-align: center;
}
.intro { min-height: 220px; }
.paused { @apply px-2 text-ui-caption text-ui-muted justify-between; }
.links { @apply justify-center py-1; border-top: 1px solid var(--ui-stroke); }
h2 {
  @apply flex items-center gap-1.5 font-medium text-ui-caption text-ui-muted;
  margin: 9px 8px 3px;
}
.activity { display: flex; width: 100%; padding: 5px 8px; gap: 9px; }
.activity:focus-visible { outline-offset: -1px; }
.icon {
  @apply grid place-items-center shrink-0 size-8 text-ui-accent;
  border-radius: 10px;
  background: color-mix(in srgb, currentColor 10%, var(--ui-surface));
}
.auth, .password, .ask, .intervention, .review {
  color: color-mix(in srgb, var(--app-warning) 83%, var(--ui-ink));
}
.unread { color: var(--ui-online-badge-text); }
.failed, [role="alert"] { color: var(--app-danger); }
.summary { @apply grid flex-1 min-w-0 text-ui-caption; }
.summary > * { @apply truncate; }
.summary strong { @apply text-ui-body text-ui-ink font-medium; }
.review { @apply px-2 py-1 text-ui-caption font-medium; background: var(--app-warning-soft); border-radius: var(--ui-radius-xs); }
time, h2 span { @apply text-ui-caption tabular-nums; }
.thread {
  @apply flex flex-col gap-3 px-1 py-3;
  user-select: text;
  overflow-wrap: anywhere;
}
.thread p { white-space: pre-wrap; }
.thread .user {
  @apply self-end py-2 px-3 bg-ui-field;
  max-width: 92%;
  border-radius: var(--ui-radius-control);
}
.thinking { @apply gap-2 text-ui-muted; }
.error { @apply text-ui-caption p-2; }
.compose {
  @apply bg-ui-field px-2 py-1.5 mt-1;
  border-radius: var(--ui-radius-control);
}
.compose:focus-within { box-shadow: inset 0 0 0 1px var(--ui-check-border); }
.compose textarea {
  @apply bg-transparent resize-none px-1 py-1;
  display: block;
  field-sizing: content;
  min-height: 30px;
  max-height: 82px;
  outline: none;
  user-select: text;
}
.compose .toolbar { @apply pl-1 pt-1 text-ui-caption text-ui-muted; }
.compose .toolbar span { @apply truncate grow; }

.mac-material {
  /* Use opaque foreground colors rather than painting over the material. */
  --glass-ink: #0b1018;
  --glass-muted: #1c2634;
  --glass-letter-edge: rgb(255 255 255 / 58%);
  --glass-tint: rgb(248 251 255 / 24%);
  --glass-fill: rgb(248 251 255 / 34%);
  --glass-rim: rgb(255 255 255 / 44%);
  --glass-shade: rgb(39 52 80 / 16%);
  --glass-control: rgb(255 255 255 / 18%);
  --glass-composer-edge: rgb(16 22 31 / 56%);
  --glass-focus: #17427c;
  --glass-accent: #203b62;
  --glass-send: #294b87;
  --glass-danger: #601522;
  padding: 12px;
  /* Match the AppKit surface in desktop-glass.m. */
  border-radius: 24px;
  color: var(--glass-ink);
  background: var(--glass-tint);
  box-shadow: inset 0 1px var(--glass-rim), inset 0 0 0 1px var(--glass-shade);
  overflow: hidden;
}
.mac-material:where([data-theme='dark'] *) {
  --glass-ink: #fcfdff;
  --glass-muted: #edf2f9;
  --glass-letter-edge: rgb(0 0 0 / 75%);
  --glass-tint: rgb(25 31 45 / 38%);
  --glass-fill: rgb(190 205 238 / 13%);
  --glass-rim: rgb(236 244 255 / 23%);
  --glass-shade: rgb(8 13 27 / 37%);
  --glass-control: rgb(221 231 255 / 10%);
  --glass-composer-edge: rgb(246 247 250 / 52%);
  --glass-focus: #d2e5ff;
  --glass-accent: #dae8ff;
  --glass-send: #325995;
  --glass-danger: #ffdee2;
}
.native-glass { background: transparent; box-shadow: none; }
/* Keep a fine edge on the glyphs, not a tint on the glass. */
.mac-material { text-shadow: 0 1px 1px var(--glass-letter-edge); }
.mac-material :deep(button svg), .mac-material .compose .toolbar > svg {
  filter: drop-shadow(0 1px 1px var(--glass-letter-edge));
}
.mac-material header .toolbar { gap: 3px; padding: 0 1px; }
.mac-material button[data-variant='ghost'] { color: var(--glass-muted); transition-property: background-color; }
.mac-material header .toolbar button { border-radius: 50%; }
.mac-material button[data-variant='ghost']:hover { color: var(--glass-ink); background: var(--glass-fill); }
.mac-material .brand { margin: 0 4px 0 0; border-radius: 8px; }
.mac-material h1 { font-size: 15px; font-weight: 650; letter-spacing: -.018em; }
.mac-material .empty { min-height: 108px; gap: 3px; padding: 8px 3px; color: var(--glass-muted); line-height: 1.5; }
.mac-material .empty.intro { min-height: 220px; }
.mac-material .empty strong { color: var(--glass-ink); font-size: 14px; font-weight: 650; }
.mac-material .empty-medallion {
  display: grid;
  place-items: center;
  width: 33px;
  height: 33px;
  margin-bottom: 4px;
  border-radius: 50%;
  color: var(--glass-accent);
  background: linear-gradient(155deg, var(--glass-rim), var(--glass-fill));
  box-shadow: inset 0 0 0 1px var(--glass-rim);
}
.mac-material :is(h2, .paused, .thinking, .summary > span, .activity time) { color: var(--glass-muted); }
.mac-material :is(.summary strong, .review) { color: var(--glass-ink); }
.mac-material [role='alert'] { color: var(--glass-danger); }
.mac-material .compose {
  padding: 7px 8px 7px 10px;
  border-radius: 19px;
  background: linear-gradient(155deg, var(--glass-control), transparent 76%), var(--glass-control);
  box-shadow: inset 0 1px var(--glass-rim), inset 0 0 0 1px var(--glass-shade);
}
/* Keep the AppKit glass clear; mark only the input boundary. */
.native-glass .compose {
  background: transparent;
  border: 1px solid var(--glass-composer-edge);
  padding: 6px 7px 6px 9px;
  box-shadow: none;
}
.mac-material .compose :deep(textarea) {
  appearance: none;
  background: transparent;
  box-shadow: none;
  outline: none;
  caret-color: var(--glass-ink);
  color: var(--glass-ink);
  text-shadow: inherit;
  transition: none;
  font-size: 14px;
  font-weight: 500;
  padding: 4px;
}
/* Focus is local to the editor instead of tracing the full glass perimeter. */
.mac-material .compose:has(textarea:focus-visible) .toolbar > svg { color: var(--glass-focus); }
.mac-material .compose :deep(textarea::placeholder) { color: var(--glass-muted); opacity: 1; text-shadow: inherit; }
.mac-material .compose .toolbar { color: var(--glass-muted); gap: 5px; font-weight: 500; }
.mac-material .compose .toolbar > svg { color: var(--glass-accent); }
.mac-material .send {
  width: 29px;
  height: 29px;
  background: linear-gradient(160deg, rgb(255 255 255 / 12%), transparent 64%), var(--glass-send);
  color: white;
  box-shadow: inset 0 1px var(--glass-rim), 0 2px 5px var(--glass-shade);
  transition: scale 160ms ease, box-shadow 160ms ease;
}
.mac-material .send:disabled {
  opacity: 1;
  color: var(--glass-muted);
  background: var(--glass-control);
  box-shadow: inset 0 1px var(--glass-control);
}
.mac-material .send:not(:disabled):active { scale: .92; }
@media (prefers-reduced-motion: reduce) {
  .mac-material .send { transition: none; }
}
@media (prefers-reduced-transparency: reduce) {
  .mac-material { background: var(--ui-surface); text-shadow: none; }
  .mac-material :deep(button svg), .mac-material .compose .toolbar > svg { filter: none; }
  .mac-material .compose { background: var(--ui-field); }
  .mac-material .compose:has(textarea:focus-visible) { box-shadow: inset 0 -2px var(--glass-focus); }
}
</style>
