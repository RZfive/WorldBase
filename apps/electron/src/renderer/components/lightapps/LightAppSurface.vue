<script setup lang="ts">
import { computed, onMounted, onBeforeUnmount, ref, shallowRef, watch } from 'vue'
import { useI18n } from 'vue-i18n'
import type { LightAppDefinition, LightAppSummary } from '../../../shared/lightapps'
import { currentHtmlPreviewTheme, readHtmlPreviewThemeVariables } from '../chat/html-preview'
import { Dialog, DialogContent, DialogTitle, DialogDescription } from '../ui/dialog'
import UiButton from '../ui/button/Button.vue'
import UiIcon from '../ui/icon/UiIcon.vue'
import UiInput from '../ui/input/Input.vue'
import UiTextarea from '../ui/textarea/Textarea.vue'
import { connectLightApp } from './bridge'
import { lightAppDocument } from './runtime'

const props = defineProps<{ appId: string; inline?: boolean; context?: unknown }>()
const { locale, t } = useI18n()
const zh = computed(() => locale.value.startsWith('zh'))
const api = window.electronAPI!.lightapps
const definition = shallowRef<LightAppDefinition>()
const frame = ref<HTMLIFrameElement>()
const source = ref('')
const error = ref('')
const stream = ref('')
const run = ref('')
const pending = shallowRef<{ method: string; details: string; resolve: () => void; reject: (e: Error) => void }>()
const selection = shallowRef<{ apps: LightAppSummary[]; action: string; resolve: (id: string) => void; reject: (e: Error) => void }>()
const inputText = ref('{}')
const actionIndex = ref(0)
const action = computed(() => definition.value?.actions?.[actionIndex.value])
const output = ref('')
const executing = ref(false)
// A pending write may still commit after the user switches action or edits
// its JSON. Invalidate the displayed result, not the request or its busy lock.
let draftRevision = 0
watch([actionIndex, inputText], () => {
  ++draftRevision
  output.value = ''
}, { flush: 'sync' })
const filePicker = ref<HTMLInputElement>()
let port: MessagePort | undefined
let sequence = 0
let nonce = ''
let offProgress: (() => void) | undefined
let observer: MutationObserver | undefined
let cancelTimer: number | undefined
const prompts: Record<string, [string, string]> = {
  'agent.run': ['将以下内容交给当前模型处理，可能产生费用。', 'Send this request to your current model. Charges may apply.'],
  'media.generate': ['用已启用的图片模型生成一张图，保存到素材库。可能产生费用。', 'Generate one image with an enabled model and save it to your library. Charges may apply.'],
  'network.fetch': ['向以下网址发送请求，不携带浏览器登录信息。', 'Read this URL without browser credentials.'],
  'apps.call': ['调用另一个应用的操作。请核对目标与输入。', 'Call an action in another app. Review its target and input.'],
  'context.read': ['将这些选中内容提供给应用。', 'Share this selection with the app.'],
  'files.read': ['选择一个文本文件。应用只能读取这次所选文件的名称和内容。', 'Choose one text file. Only its name and text will be shared.']
}

function answer (allow: boolean) {
  const request = pending.value
  pending.value = undefined
  clearTimeout(cancelTimer)
  if (allow) request?.resolve()
  else request?.reject(new Error('Request declined'))
}

function choose (apps: LightAppSummary[], action: string) {
  return new Promise<string>((resolve, reject) => {
    if (selection.value || pending.value || run.value) return reject(new Error('Another request is pending'))
    selection.value = { apps, action, resolve, reject }
    cancelTimer = window.setTimeout(() => selectTarget(), 90000)
  })
}

function selectTarget (id?: string) {
  const current = selection.value
  if (!current) return
  selection.value = undefined
  clearTimeout(cancelTimer)
  if (id) current.resolve(id)
  else current.reject(new Error('Request declined'))
}

function confirm (method: string, data: unknown) {
  return new Promise<void>((resolve, reject) => {
    if (!prompts[method] || pending.value || selection.value || run.value) return reject(new Error('Another request is pending'))
    pending.value = { method, details: typeof data === 'string' ? data : data === null ? '' : JSON.stringify(data, null, 2), resolve, reject }
    cancelTimer = window.setTimeout(() => answer(false), 90000)
  })
}

function stop () {
  if (run.value) void api.cancel(run.value).catch(() => {})
  run.value = ''
  stream.value = ''
}
async function agent (task: string, input: unknown) {
  const runId = crypto.randomUUID()
  run.value = runId
  try {
    return (await api.agent({ id: props.appId, runId, task, input })).text
  } finally {
    if (run.value === runId) { run.value = ''; stream.value = '' }
  }
}

function file () {
  return new Promise<{ name: string; text: string }>((resolve, reject) => {
    const picker = filePicker.value
    if (!picker) return reject(new Error('View closed'))
    picker.value = ''
    picker.oncancel = () => reject(new Error('No file selected'))
    picker.onchange = () => {
      const selected = picker.files?.[0]
      if (!selected || selected.size > 1024 * 1024) return reject(new Error('Choose a text file up to 1 MiB'))
      selected.text().then(text => resolve({ name: selected.name, text }), reject)
    }
    picker.click()
  })
}

function close () {
  ++sequence
  selectTarget()
  answer(false)
  stop()
  port?.close()
  port = undefined
  nonce = ''
  source.value = ''
  definition.value = undefined
}

async function load () {
  close()
  const token = sequence
  error.value = ''
  executing.value = false
  output.value = ''
  inputText.value = '{}'
  actionIndex.value = 0
  try {
    const { app } = await api.get(props.appId)
    if (token !== sequence) return
    if (app.enabled === false) throw new Error(zh.value ? '此应用已停用，可在设置中的「应用」重新启用。' : 'Disabled. Enable this app in Settings → Applications.')
    definition.value = app
    if (app.html || app.tsx) {
      nonce = crypto.randomUUID()
      const documentSource = await lightAppDocument(app, nonce, locale.value)
      if (token === sequence) source.value = documentSource
    }
  } catch (e) {
    if (token === sequence) error.value = String(e).slice(0, 500)
  }
}

async function refresh () {
  const token = sequence
  try {
    const { apps } = await api.list()
    const now = apps.find(x => x.id === props.appId)
    if (token === sequence && (!now || now.version !== definition.value?.version || now.enabled === false)) void load()
  } catch { /* keep a working view until a successful refresh */ }
}

function theme () {
  const value = currentHtmlPreviewTheme()
  port?.postMessage({ theme: value, vars: readHtmlPreviewThemeVariables(value) })
}
function ready (event: MessageEvent) {
  const app = definition.value
  if (!app || !frame.value || event.source !== frame.value.contentWindow || event.origin !== 'null' ||
    port || !nonce || event.data?.type !== 'wb-lightapp-ready' || event.data.nonce !== nonce || event.ports.length !== 1) return
  const token = sequence
  port = event.ports[0]
  connectLightApp(port, app, { api, context: props.context, file, agent, choose, confirm, alive: () => token === sequence },
    text => { error.value = text })
  theme()
}

async function invoke () {
  const current = action.value
  if (!current || executing.value) return
  const token = sequence
  const revision = draftRevision
  executing.value = true
  output.value = ''
  try {
    const { result } = await api.invoke(props.appId, current.name, JSON.parse(inputText.value), definition.value?.version)
    if (token === sequence && revision === draftRevision) output.value = JSON.stringify(result, null, 2)
  } catch (e) {
    if (token === sequence && revision === draftRevision) output.value = String(e)
  } finally { if (token === sequence) executing.value = false }
}
watch(() => props.appId, load)
onMounted(() => {
  window.addEventListener('message', ready)
  window.addEventListener('worldbase:lightapps-changed', refresh)
  offProgress = api.onProgress(e => { if (e.runId === run.value && e.text !== undefined) stream.value = e.text })
  observer = new MutationObserver(theme)
  observer.observe(document.documentElement, { attributes: true, attributeFilter: ['data-theme', 'data-palette'] })
  void load()
})
onBeforeUnmount(() => {
  close()
  observer?.disconnect()
  offProgress?.()
  window.removeEventListener('message', ready)
  window.removeEventListener('worldbase:lightapps-changed', refresh)
})
</script>

<template>
  <section class="lightapp-surface" :class="{ inline }">
    <UiInput as-child><input ref="filePicker" type="file" hidden accept="text/*,.md,.json,.csv,.log,.srt" /></UiInput>
    <div v-if="error" class="notice" role="alert">
      <span>{{ error }}</span>
      <UiButton variant="secondary" size="sm" @click="load">{{ zh ? '重新加载' : 'Reload' }}</UiButton>
      <UiButton v-if="source" variant="ghost" size="sm" @click="error = ''">{{ zh ? '收起' : 'Dismiss' }}</UiButton>
    </div>
    <iframe v-if="source" :key="nonce" ref="frame" :title="definition?.name" sandbox="allow-scripts"
      allow="camera 'none'; microphone 'none'; geolocation 'none'; clipboard-read 'none'; clipboard-write 'none'"
      referrerpolicy="no-referrer" :srcdoc="source" />
    <div v-else-if="definition?.format === 'headless' && action" class="tools">
      <h3>{{ zh ? '可直接调用的操作' : 'Available actions' }}</h3>
      <div class="row">
        <UiButton v-for="(item, i) in definition.actions" :key="item.name" size="sm"
          :variant="actionIndex === i ? 'default' : 'secondary'" @click="actionIndex = i; output = ''; inputText = '{}'">
          {{ item.name }}
        </UiButton>
      </div>
      <p>{{ action.description }}</p>
      <details><summary>{{ zh ? '查看输入格式' : 'Input schema' }}</summary><pre>{{ JSON.stringify(action.inputSchema, null, 2) }}</pre></details>
      <UiTextarea v-model="inputText" aria-label="JSON" rows="5" spellcheck="false" />
      <UiButton :disabled="executing" @click="invoke">{{ action.mutates ? (zh ? '执行并保存' : 'Run and save') : (zh ? '运行' : 'Run') }}</UiButton>
      <pre v-if="output" aria-live="polite">{{ output }}</pre>
    </div>
    <div v-else-if="!error" class="notice" role="status">{{ zh ? '正在载入…' : 'Loading…' }}</div>
    <div v-if="run" class="notice">
      <UiIcon name="wand" /><span>{{ stream.slice(-160) || (zh ? 'Agent 正在处理…' : 'Agent is working…') }}</span>
      <UiButton size="sm" variant="secondary" @click="stop">{{ zh ? '停止' : 'Stop' }}</UiButton>
    </div>
    <Dialog :open="!!selection" @update:open="v => { if (!v) selectTarget() }">
      <DialogContent v-if="selection" class="lightapp-target max-h-[80vh] overflow-y-auto">
        <DialogTitle>{{ zh ? '选择提供操作的应用' : 'Choose an app' }}</DialogTitle>
        <DialogDescription>{{ definition?.name }} → {{ selection.action }}</DialogDescription>
        <p v-if="!selection.apps.length" class="text-ui-muted">{{ zh ? '还没有已启用的应用提供这个操作。请先从启动台添加。' : 'No enabled app provides this action. Add one in Launchpad first.' }}</p>
        <UiButton v-for="item in selection.apps" :key="item.id" size="row" variant="secondary"
          class="target-app h-auto flex-col items-start py-3 text-left" @click="selectTarget(item.id)">
          <strong>{{ item.name }}</strong>
          <span class="text-ui-caption text-ui-muted">{{ item.actions?.find(a => a.name === selection?.action)?.description }}</span>
        </UiButton>
        <UiButton variant="ghost" @click="selectTarget()">{{ t('common.cancel') }}</UiButton>
      </DialogContent>
    </Dialog>
    <Dialog :open="!!pending" @update:open="v => { if (!v) answer(false) }">
      <DialogContent v-if="pending" class="max-h-[86vh] overflow-y-auto">
        <DialogTitle class="flex items-center gap-2 pr-6"><UiIcon name="shield" />{{ definition?.name }}</DialogTitle>
        <DialogDescription>{{ prompts[pending.method][zh ? 0 : 1] }}</DialogDescription>
        <pre v-if="pending.details" dir="auto">{{ pending.details }}</pre>
        <div class="row justify-end">
          <UiButton variant="secondary" @click="answer(false)">{{ t('common.cancel') }}</UiButton>
          <UiButton @click="answer(true)">{{ zh ? '仅允许这次' : 'Allow once' }}</UiButton>
        </div>
      </DialogContent>
    </Dialog>
  </section>
</template>
<style scoped>
@reference '../../../tailwind.css';
.lightapp-surface { @apply relative flex h-full min-w-0 flex-col; min-height: 260px; }
.inline { height: clamp(330px, 54vh, 525px); overflow: auto; }
iframe { @apply block min-h-0 w-full flex-1 border-0; color-scheme: normal; }
.notice { @apply flex shrink-0 items-center gap-2 bg-ui-field px-4 py-3 text-ui-body text-ui-ink; }
.notice span { @apply min-w-0 flex-1; overflow-wrap: anywhere; max-height: 100px; overflow: auto; }
.row { @apply flex flex-wrap items-center gap-2; }
.tools { @apply mx-auto flex w-full max-w-2xl flex-col items-start gap-4 p-6 text-ui-body text-ui-ink; }
.tools details { @apply max-w-full cursor-pointer text-ui-muted; }
pre { @apply m-0 w-full max-w-full overflow-auto rounded-lg bg-ui-field p-3 text-ui-caption text-ui-ink; max-height: 40vh; white-space: pre-wrap; overflow-wrap: anywhere; }
</style>
