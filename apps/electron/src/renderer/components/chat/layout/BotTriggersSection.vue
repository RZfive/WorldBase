<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref } from 'vue'
import { useI18n } from 'vue-i18n'
import UiButton from '../../ui/button/Button.vue'
import UiIcon from '../../ui/icon/UiIcon.vue'
import UiInput from '../../ui/input/Input.vue'
import UiNativeSelect from '../../ui/native-select/NativeSelect.vue'
import UiSwitch from '../../ui/switch/Switch.vue'
import type { BotWorkspaceInfo } from '../../../../shared/bot-workspace'
import type {
  BotTrigger,
  BotTriggerInput,
  BotTriggerKind,
  BotTriggerSnapshot,
  BotUrlTriggerCondition
} from '../../../../shared/bot-trigger-types'

const props = defineProps<{ goalId: string }>()
const { t, locale } = useI18n()
const preferences = 'chatUi.bot.preferences.'

interface BotTriggerApi {
  listBotTriggers?: (goalId: string) => Promise<BotTriggerSnapshot>
  saveBotTrigger?: (goalId: string, input: BotTriggerInput) => Promise<BotTriggerSnapshot>
  deleteBotTrigger?: (goalId: string, triggerId: string) => Promise<BotTriggerSnapshot>
  onBotTriggersChanged?: (callback: (snapshot: BotTriggerSnapshot) => void) => (() => void) | void
}

function botApi (): BotTriggerApi | undefined {
  return window.electronAPI as unknown as BotTriggerApi | undefined
}

const snapshot = ref<BotTriggerSnapshot | null>(null)
const loading = ref(false)
const loadFailed = ref(false)
const unavailable = ref(false)
const error = ref('')
const busy = ref<Record<string, boolean>>({})
const formError = ref('')

const showForm = ref(false)
const advanced = ref(false)
const paths = ref<string[]>([])
const loadingPaths = ref(false)
async function selectWorkspacePath () {
  if (loadingPaths.value) return
  loadingPaths.value = true
  try {
    const info = await window.electronAPI?.getBotWorkspaceInfo(props.goalId)
    if (!alive || info?.goalId !== props.goalId) return
    const available: string[] = []
    function collect (entries: BotWorkspaceInfo['entries']) {
      for (const entry of entries) {
        available.push(entry.path)
        if (entry.children) collect(entry.children)
      }
    }
    collect(info.entries)
    paths.value = available
    formError.value = paths.value.length ? '' : t('chatUi.botHistory.emptyFiles')
  } catch {
    formError.value = t(preferences + 'workspaceLoadFailed')
  } finally {
    loadingPaths.value = false
  }
}

const kind = ref<BotTriggerKind>('file_changed')
const title = ref('')
const filePath = ref('')
const filePattern = ref('')
const url = ref('')
const intervalMinutes = ref<string | number>(15)
const condition = ref<BotUrlTriggerCondition>('changed')
const urlPattern = ref('')
const selector = ref('')
const cooldownMinutes = ref<string | number>(5)
const copiedKey = ref('')

let copyTimer: ReturnType<typeof setTimeout> | null = null
let cleanupChanged: (() => void) | null = null
let alive = true

const triggers = computed<BotTrigger[]>(() => snapshot.value?.triggers || [])

function setKind (value: string): void {
  if (value === 'file_changed' || value === 'url_changed' || value === 'webhook') kind.value = value
}

function setCondition (value: string): void {
  if (value === 'changed' || value === 'match' || value === 'not_match') condition.value = value
}

function kindLabel (value: BotTriggerKind): string {
  return t(preferences + 'triggerKind_' + value)
}

function conditionLabel (value: BotUrlTriggerCondition): string {
  return t(preferences + 'triggerCondition_' + value)
}

function runtimeOf (triggerId: string) {
  return snapshot.value?.runtime?.[triggerId] || null
}

function formatTime (value?: string | null): string {
  if (!value) return ''
  const date = new Date(value)
  if (Number.isNaN(date.getTime())) return value
  return date.toLocaleString(locale.value)
}

function triggerSummary (trigger: BotTrigger): string {
  if (trigger.kind === 'file_changed') {
    return trigger.pattern ? `${trigger.path} · /${trigger.pattern}/` : trigger.path
  }
  if (trigger.kind === 'url_changed') {
    return `${trigger.url} · ${t(preferences + 'triggerEveryMinutes', { count: trigger.intervalMinutes })} · ${conditionLabel(trigger.condition)}`
  }
  return webhookUrl(trigger)
}

function webhookUrl (trigger: BotTrigger): string {
  const base = (snapshot.value?.webhookBaseUrl || '').replace(/\/+$/, '')
  return `${base}/hooks/bot/${encodeURIComponent(props.goalId)}/${encodeURIComponent(trigger.id)}`
}

function webhookToken (trigger: BotTrigger): string {
  return trigger.kind === 'webhook' ? trigger.token : ''
}

function applySnapshot (next: BotTriggerSnapshot | null | undefined): void {
  if (!alive || !next || typeof next !== 'object') return
  const goalId = props.goalId
  const rawTriggers = Array.isArray(next.triggers) ? next.triggers : []
  const filtered = rawTriggers.filter(item => !item.goalId || item.goalId === goalId)
  // A broadcast snapshot may only carry other Bots' triggers; ignore it.
  if (rawTriggers.length > 0 && filtered.length === 0) return
  snapshot.value = {
    triggers: filtered,
    events: Array.isArray(next.events) ? next.events.filter(item => !item.goalId || item.goalId === goalId) : [],
    runtime: next.runtime && typeof next.runtime === 'object' ? next.runtime : {},
    webhookBaseUrl: next.webhookBaseUrl ?? null,
    webhookError: next.webhookError ?? null
  }
}

async function load (): Promise<void> {
  const client = botApi()
  if (typeof client?.listBotTriggers !== 'function') {
    unavailable.value = true
    loading.value = false
    return
  }
  loading.value = true
  loadFailed.value = false
  try {
    const result = await client.listBotTriggers(props.goalId)
    if (!alive) return
    unavailable.value = false
    applySnapshot(result)
  } catch {
    if (!alive) return
    loadFailed.value = true
  } finally {
    if (alive) loading.value = false
  }
}

onMounted(() => {
  void load()
  const client = botApi()
  if (typeof client?.onBotTriggersChanged === 'function') {
    try {
      const cleanup = client.onBotTriggersChanged(next => applySnapshot(next))
      if (typeof cleanup === 'function') cleanupChanged = cleanup
    } catch {
      // An older preload may not expose the subscription; loading still works.
    }
  }
})

onBeforeUnmount(() => {
  alive = false
  if (copyTimer) {
    clearTimeout(copyTimer)
    copyTimer = null
  }
  const cleanup = cleanupChanged
  cleanupChanged = null
  if (typeof cleanup === 'function') {
    try { cleanup() } catch { /* ignore */ }
  }
})

function parseNumber (value: string | number): number | null {
  if (typeof value === 'number') return Number.isFinite(value) ? value : null
  const trimmed = String(value).trim()
  if (!trimmed) return null
  const parsed = Number(trimmed)
  return Number.isFinite(parsed) ? parsed : null
}

async function runAction (key: string, action: () => Promise<unknown>): Promise<boolean> {
  if (busy.value[key]) return false
  busy.value = { ...busy.value, [key]: true }
  error.value = ''
  try {
    await action()
    return true
  } catch (cause) {
    error.value = t(preferences + 'triggerActionFailed', { error: cause instanceof Error ? cause.message : String(cause) })
    return false
  } finally {
    const next = { ...busy.value }
    delete next[key]
    busy.value = next
  }
}

function resetForm (): void {
  formError.value = ''
  title.value = ''
  filePath.value = ''
  filePattern.value = ''
  url.value = ''
  intervalMinutes.value = 15
  condition.value = 'changed'
  urlPattern.value = ''
  selector.value = ''
  cooldownMinutes.value = 5
}

async function saveNew (): Promise<void> {
  formError.value = ''
  const client = botApi()
  if (typeof client?.saveBotTrigger !== 'function') return
  const cooldown = parseNumber(cooldownMinutes.value)
  if (cooldown === null) {
    advanced.value = true
    formError.value = t(preferences + 'triggerInvalidNumber')
    return
  }
  const trimmedTitle = title.value.trim() || undefined
  let input: BotTriggerInput
  if (kind.value === 'file_changed') {
    const path = filePath.value.trim()
    if (!path) {
      formError.value = t(preferences + 'triggerPathRequired')
      return
    }
    input = {
      goalId: props.goalId, kind: 'file_changed', title: trimmedTitle, cooldownMinutes: cooldown,
      path, pattern: filePattern.value.trim() || undefined
    }
  } else if (kind.value === 'url_changed') {
    const rawUrl = url.value.trim()
    if (!rawUrl) {
      formError.value = t(preferences + 'triggerUrlRequired')
      return
    }
    try {
      const parsed = new URL(rawUrl)
      if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') throw new Error('unsupported protocol')
    } catch {
      formError.value = t(preferences + 'triggerUrlRequired')
      return
    }
    const interval = parseNumber(intervalMinutes.value)
    if (interval === null) {
      advanced.value = true
      formError.value = t(preferences + 'triggerInvalidNumber')
      return
    }
    const pattern = urlPattern.value.trim()
    if (condition.value !== 'changed' && !pattern) {
      advanced.value = true
      formError.value = t(preferences + 'triggerPatternRequired')
      return
    }
    if (pattern) {
      try { new RegExp(pattern) } catch {
        advanced.value = true
        formError.value = t(preferences + 'triggerInvalidPattern')
        return
      }
    }
    input = {
      goalId: props.goalId, kind: 'url_changed', title: trimmedTitle, cooldownMinutes: cooldown,
      url: rawUrl, intervalMinutes: interval, condition: condition.value,
      pattern: pattern || undefined, selector: selector.value.trim() || undefined
    }
  } else {
    input = { goalId: props.goalId, kind: 'webhook', title: trimmedTitle, cooldownMinutes: cooldown }
  }
  const saved = await runAction('new', async () => {
    const result = await client.saveBotTrigger!(props.goalId, input)
    if (result && typeof result === 'object') applySnapshot(result)
    else await load()
  })
  if (saved) {
    resetForm()
    showForm.value = false
    advanced.value = false
    paths.value = []
  } else if (error.value) advanced.value = true
}

function triggerInputFor (trigger: BotTrigger, enabled: boolean): BotTriggerInput {
  const base: BotTriggerInput = {
    id: trigger.id, goalId: props.goalId, kind: trigger.kind, title: trigger.title, enabled,
    cooldownMinutes: trigger.cooldownMinutes
  }
  if (trigger.kind === 'file_changed') {
    return { ...base, path: trigger.path, ...(trigger.pattern ? { pattern: trigger.pattern } : {}) }
  }
  if (trigger.kind === 'url_changed') {
    return {
      ...base, url: trigger.url, intervalMinutes: trigger.intervalMinutes, condition: trigger.condition,
      ...(trigger.pattern ? { pattern: trigger.pattern } : {}),
      ...(trigger.selector ? { selector: trigger.selector } : {})
    }
  }
  return base
}

async function toggleEnabled (trigger: BotTrigger, enabled: boolean): Promise<void> {
  const client = botApi()
  if (typeof client?.saveBotTrigger !== 'function') return
  if (trigger.enabled === enabled) return
  await runAction(trigger.id, async () => {
    const result = await client.saveBotTrigger!(props.goalId, triggerInputFor(trigger, enabled))
    if (result && typeof result === 'object') applySnapshot(result)
    else await load()
  })
}

function onToggleEnabled (trigger: BotTrigger, value: unknown): void {
  void toggleEnabled(trigger, value === true)
}

async function removeTrigger (trigger: BotTrigger): Promise<void> {
  const client = botApi()
  if (typeof client?.deleteBotTrigger !== 'function') return
  await runAction(trigger.id, async () => {
    const result = await client.deleteBotTrigger!(props.goalId, trigger.id)
    if (result && typeof result === 'object') applySnapshot(result)
    else await load()
  })
}

async function copyText (text: string, key: string): Promise<void> {
  const nav = typeof navigator !== 'undefined' ? navigator as Navigator & { clipboard?: { writeText?: (value: string) => Promise<void> } } : undefined
  if (typeof nav?.clipboard?.writeText !== 'function') return
  try {
    await nav.clipboard.writeText(text)
    copiedKey.value = key
    if (copyTimer) clearTimeout(copyTimer)
    copyTimer = setTimeout(() => {
      copiedKey.value = ''
      copyTimer = null
    }, 1500)
  } catch {
    // Clipboard access can be denied; copying is a convenience only.
  }
}
</script>

<template>
  <div class="triggers">
    <p class="hint">{{ t('chatUi.botAutomation.eventHint') }}</p>
    <small v-if="snapshot?.events.length">{{ t('chatUi.botAutomation.pendingEvents', { count: snapshot.events.length }) }}</small>
    <small v-if="unavailable" role="status">{{ t(preferences + 'triggerUnavailable') }}</small>
    <template v-else>
      <small v-if="snapshot?.webhookError" class="warning" role="alert">{{ t(preferences + 'triggerWebhookError', { error: snapshot.webhookError }) }}</small>
      <small v-if="error" role="alert">{{ error }}</small>
      <div v-if="loading && !snapshot" class="empty" role="status">{{ t('common.loading') }}</div>
      <div v-else-if="loadFailed" class="empty" role="alert">
        <small>{{ t(preferences + 'triggerLoadFailed') }}</small>
        <UiButton type="button" size="xs" variant="outline" @click="load">{{ t('common.retry') }}</UiButton>
      </div>
      <small v-else-if="!triggers.length" class="empty">{{ t(preferences + 'triggerEmpty') }}</small>
      <ul v-else class="trigger-list">
        <li v-for="trigger in triggers" :key="trigger.id" class="trigger-row" :data-kind="trigger.kind">
          <div class="trigger-head">
            <UiSwitch :model-value="trigger.enabled" :disabled="!!busy[trigger.id]"
              :aria-label="t(preferences + 'triggerEnabled')"
              @update:model-value="onToggleEnabled(trigger, $event)" />
            <strong>{{ trigger.title }}</strong>
            <small class="kind">{{ kindLabel(trigger.kind) }}</small>
            <UiButton type="button" size="icon-xs" variant="ghost" :disabled="!!busy[trigger.id]"
              :aria-label="t(preferences + 'triggerDelete')" :title="t(preferences + 'triggerDelete')" @click="removeTrigger(trigger)">
              <UiIcon name="trash" />
            </UiButton>
          </div>
          <p class="summary">{{ triggerSummary(trigger) }}</p>
          <template v-if="trigger.kind === 'webhook'">
            <div class="webhook-line">
              <small>{{ t(preferences + 'triggerWebhookUrl') }}</small>
              <code :title="webhookUrl(trigger)">{{ webhookUrl(trigger) }}</code>
              <UiButton type="button" size="xs" variant="ghost" @click="copyText(webhookUrl(trigger), 'url:' + trigger.id)">
                {{ copiedKey === 'url:' + trigger.id ? t(preferences + 'triggerCopied') : t(preferences + 'triggerCopy') }}
              </UiButton>
            </div>
            <div class="webhook-line">
              <small>{{ t(preferences + 'triggerWebhookToken') }}</small>
              <code>••••••••</code>
              <UiButton type="button" size="xs" variant="ghost" @click="copyText(webhookToken(trigger), 'token:' + trigger.id)">
                {{ copiedKey === 'token:' + trigger.id ? t(preferences + 'triggerCopied') : t(preferences + 'triggerCopy') }}
              </UiButton>
            </div>
            <small class="hint">{{ t(preferences + 'triggerWebhookHint') }}</small>
          </template>
          <div class="trigger-meta">
            <small>{{ t(preferences + 'triggerLastFired') }}: {{ runtimeOf(trigger.id)?.lastFiredAt ? formatTime(runtimeOf(trigger.id)?.lastFiredAt) : t(preferences + 'triggerNeverFired') }}</small>
            <small v-if="runtimeOf(trigger.id)?.lastError" class="warning" role="alert">{{ t(preferences + 'triggerLastError') }}: {{ runtimeOf(trigger.id)?.lastError }}</small>
          </div>
        </li>
      </ul>

      <section class="trigger-form">
        <div class="kinds" role="group" :aria-label="t(preferences + 'triggerKind')">
          <UiButton v-for="key in (['file_changed', 'url_changed', 'webhook'] as const)" :key="key" variant="outline"
            type="button" size="sm" :disabled="!!busy.new" :aria-pressed="showForm && key === kind" :data-trigger-kind="key"
            @click="setKind(key); showForm = true; formError = ''">
            <UiIcon :name="showForm && key === kind ? 'check' : 'plus'" />{{ kindLabel(key) }}
          </UiButton>
        </div>
        <template v-if="showForm">
          <div class="form-grid">
            <template v-if="kind === 'file_changed'">
              <label class="field wide">
                <small>{{ t(preferences + 'triggerPath') }}</small>
                <UiInput as-child><input v-model="filePath" type="text" placeholder="notes/todo.md" :disabled="!!busy.new"></UiInput>
              </label>
              <UiButton v-if="!paths.length" type="button" size="xs" variant="link" :disabled="loadingPaths" @click="selectWorkspacePath">
                {{ t('chatUi.botAutomation.pathChoice') }}
              </UiButton>
              <UiNativeSelect v-else as-child>
                <select :value="filePath" :aria-label="t('chatUi.botAutomation.pathChoice')" @change="filePath = ($event.target as HTMLSelectElement).value">
                  <option value="">{{ t('chatUi.botAutomation.pathChoice') }}</option>
                  <option v-for="path in paths" :key="path" :value="path">{{ path }}</option>
                </select>
              </UiNativeSelect>
            </template>

            <template v-else-if="kind === 'url_changed'">
              <label class="field wide">
                <small>{{ t(preferences + 'triggerUrl') }}</small>
                <UiInput as-child><input v-model="url" type="url" placeholder="https://example.com/feed" :disabled="!!busy.new"></UiInput>
              </label>
              <label class="field">
                <small>{{ t(preferences + 'triggerInterval') }}</small>
                <UiInput as-child><input v-model="intervalMinutes" type="number" min="1" max="1440" :disabled="!!busy.new"></UiInput>
              </label>
            </template>
          </div>
          <details :open="advanced" @toggle="advanced = ($event.target as HTMLDetailsElement).open">
            <summary>{{ t('chatUi.botAutomation.advanced') }}</summary>
            <div class="form-grid">
              <label class="field">
                <small>{{ t(preferences + 'triggerTitle') }}</small>
                <UiInput as-child><input v-model="title" type="text" :disabled="!!busy.new"></UiInput>
              </label>

              <label class="field">
                <small>{{ t(preferences + 'triggerCooldown') }}</small>
                <UiInput as-child><input v-model="cooldownMinutes" type="number" min="0" max="1440" :disabled="!!busy.new"></UiInput>
              </label>
              <template v-if="kind === 'file_changed'">
                <label class="field wide">
                  <small>{{ t(preferences + 'triggerPattern') }}</small>
                  <UiInput as-child><input v-model="filePattern" type="text" placeholder="\.md$" :disabled="!!busy.new"></UiInput>
                </label>
              </template>
              <template v-else-if="kind === 'url_changed'">
                <label class="field">
                  <small>{{ t(preferences + 'triggerCondition') }}</small>
                  <UiNativeSelect as-child>
                    <select :value="condition" :disabled="!!busy.new"
                      @change="setCondition(($event.target as HTMLSelectElement).value)">
                      <option value="changed">{{ t(preferences + 'triggerCondition_changed') }}</option>
                      <option value="match">{{ t(preferences + 'triggerCondition_match') }}</option>
                      <option value="not_match">{{ t(preferences + 'triggerCondition_not_match') }}</option>
                    </select>
                  </UiNativeSelect>
                </label>
                <label class="field">
                  <small>{{ t(preferences + 'triggerPattern') }}</small>
                  <UiInput as-child><input v-model="urlPattern" type="text" :disabled="!!busy.new"></UiInput>
                </label>
                <label class="field">
                  <small>{{ t(preferences + 'triggerSelector') }}</small>
                  <UiInput as-child><input v-model="selector" type="text" placeholder="data.items[0].version" :disabled="!!busy.new"></UiInput>
                </label>
              </template>
            </div>
          </details>
          <small v-if="formError" role="alert">{{ formError }}</small>
          <div class="form-actions">
            <UiButton type="button" size="sm" variant="ghost" :disabled="!!busy.new" @click="resetForm(); showForm = false">{{ t('common.cancel') }}</UiButton>
            <UiButton type="button" size="sm" :disabled="!!busy.new" @click="saveNew">{{ t(preferences + 'triggerAdd') }}</UiButton>
          </div>
        </template>
      </section>
    </template>
  </div>
</template>

<style scoped>
@reference '../../../../tailwind.css';
.triggers { display: grid; gap: 10px; }
.hint { margin: 0; }
small { @apply text-ui-caption text-muted-foreground; line-height: 1.5; overflow-wrap: anywhere; }
small[role="alert"] { color: var(--app-danger); }
.warning { color: var(--app-warning); }
.empty { display: flex; align-items: center; gap: 8px; padding: 8px 0; }
.trigger-list { list-style: none; margin: 0; padding: 0; display: grid; gap: 8px; }
.trigger-row {
  display: grid;
  gap: 6px;
  padding: 10px 12px;
  border: 1px solid var(--app-border);
  border-radius: var(--ui-radius-control);
  background: var(--ui-content-surface);
}
.trigger-head { display: flex; align-items: center; gap: 8px; min-width: 0; }
.trigger-head strong { flex: 1; min-width: 0; overflow: hidden; white-space: nowrap; text-overflow: ellipsis; font-weight: 600; }
.kind { flex: none; padding: 1px 7px; border: 1px solid var(--app-border); border-radius: 999px; }
.summary { margin: 0; overflow-wrap: anywhere; @apply text-ui-caption; color: var(--app-text-soft); }
.webhook-line { display: flex; align-items: center; gap: 8px; min-width: 0; }
.webhook-line small { flex: none; }
.webhook-line code {
  flex: 1;
  min-width: 0;
  overflow: hidden;
  white-space: nowrap;
  text-overflow: ellipsis;
  padding: 2px 6px;
  border-radius: var(--ui-radius-xs);
  background: var(--app-panel-subtle);
  @apply text-ui-caption;
}
.trigger-meta { display: grid; gap: 2px; }
.trigger-form { display: grid; gap: 8px; margin-top: 6px; padding-top: 12px; border-top: 1px solid var(--app-border); }
.kinds { display: flex; flex-wrap: wrap; gap: 8px; }
.kinds button[aria-pressed="true"] { background: var(--app-accent-soft); color: var(--app-accent-strong); }
summary { margin: 4px 0 10px; cursor: pointer; color: var(--app-text-muted); font-size: 12px; }
.form-grid { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 8px 10px; }
.field { display: grid; gap: 4px; min-width: 0; }
.field.wide { grid-column: 1 / -1; }
.field select { width: 100%; height: 32px; }
.form-actions { display: flex; justify-content: flex-end; }
@media (max-width: 680px) {
  .form-grid { grid-template-columns: minmax(0, 1fr); }
  .webhook-line { flex-wrap: wrap; }
}
</style>
