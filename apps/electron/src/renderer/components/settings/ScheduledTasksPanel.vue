<script setup lang="ts">
import { persistentSkillOptions, skillLabel } from '../../../shared/skill-types'
import { workspaceFoldersOverlap, workspacePathKey } from '../../../shared/workspace-folders'
import UiIcon from '../ui/icon/UiIcon.vue'
import UiCheckbox from '../ui/checkbox/Checkbox.vue'
import UiRadio from '../ui/radio/Radio.vue'
import UiButtonGroup from '../ui/button-group/ButtonGroup.vue'
import UiButton from '../ui/button/Button.vue'
import UiInput from '../ui/input/Input.vue'
import UiNativeSelect from '../ui/native-select/NativeSelect.vue'
import UiTextarea from '../ui/textarea/Textarea.vue'
import { providePageInteraction } from '../ui/page-interaction'
import { computed, nextTick, onActivated, onDeactivated, onMounted, onUnmounted, ref, watch } from 'vue'
import { useI18n } from 'vue-i18n'
import LightAppPicker from '../lightapps/LightAppPicker.vue'
import ScheduledTaskReportPanel from './ScheduledTaskReportPanel.vue'
import { renderMarkdown } from '../chat/markdown'

interface ScheduledTaskReportRequest {
  report: ScheduledTaskRunReport
  seq: number
}

type ScheduleKind = 'once' | 'interval' | 'daily' | 'weekly' | 'dates'
type ToolPolicy = 'standard' | 'autoApprove'

const props = defineProps<{
  reportRequest?: ScheduledTaskReportRequest | null
}>()

const emit = defineEmits<{
  (e: 'reportRequestConsumed'): void
}>()

const pageActive = ref(true)
providePageInteraction(pageActive)

interface ScheduledTaskDraft {
  id: string
  title: string
  enabled: boolean
  createdBy: 'manual' | 'ai'
  prompt: string
  scheduleKind: ScheduleKind
  runAtInput: string
  everyMinutes: number
  intervalPreset: string
  startAtInput: string
  timeOfDayInput: string
  weekdays: number[]
  dateInputs: string[]
  nextDateInput: string
  selectedSkillIds: string[]
  selectedMcpServerIds: string[]
  readOnlyWorkspaceRoots: string[]
  workspaceRoot: string | null
  toolPolicy: ToolPolicy
  /** '' = 跟随执行模型 / 默认；否则为任务级钉扎。 */
  providerId: string
  /** '' = 跟随供应商默认；否则为任务级钉扎。 */
  modelId: string
  maxRetries: number
  retryDelayMinutes: number
}

const tasks = ref<ScheduledTaskDefinition[]>([])
const reports = ref<ScheduledTaskRunReport[]>([])
const skills = ref<SkillInfo[]>([])
const mcpServers = ref<MCPServerConfig[]>([])
const providers = ref<AIProviderConfig[]>([])
const activeProviderId = ref('')
const selectedTaskId = ref('')
const editing = ref(false)
const draft = ref<ScheduledTaskDraft | null>(null)
function insertLightAppAction (text: string) {
  if (draft.value) draft.value.prompt = [draft.value.prompt.trim(), text].filter(Boolean).join('\n')
}
const saving = ref(false)
const pickingFolders = ref(false)
const aiGenerating = ref(false)
const statusMessage = ref('')
const aiDraftPrompt = ref('')
const activeReportId = ref<string | null>(null)
const permissionSettings = ref<HTMLElement | null>(null)
let pendingManualRun: { taskId: string; since: number } | null = null
const activeDetailTab = ref<'details' | 'logs'>('logs')
const searchQuery = ref('')
const statusFilter = ref<'all' | 'enabled' | 'disabled'>('all')
const { t, locale } = useI18n()

const scheduleModeOptions: Array<{ id: ScheduleKind; labelKey: string; detailKey: string }> = [
  { id: 'daily', labelKey: 'settings.scheduledTasks.modeDaily', detailKey: 'settings.scheduledTasks.modeDailyDetail' },
  { id: 'weekly', labelKey: 'settings.scheduledTasks.modeWeekly', detailKey: 'settings.scheduledTasks.modeWeeklyDetail' },
  { id: 'interval', labelKey: 'settings.scheduledTasks.modeInterval', detailKey: 'settings.scheduledTasks.modeIntervalDetail' },
  { id: 'once', labelKey: 'settings.scheduledTasks.modeOnce', detailKey: 'settings.scheduledTasks.modeOnceDetail' },
  { id: 'dates', labelKey: 'settings.scheduledTasks.modeDates', detailKey: 'settings.scheduledTasks.modeDatesDetail' }
]

const intervalPresetOptions = [
  { value: '15', labelKey: 'settings.scheduledTasks.interval15' },
  { value: '30', labelKey: 'settings.scheduledTasks.interval30' },
  { value: '60', labelKey: 'settings.scheduledTasks.interval60' },
  { value: '120', labelKey: 'settings.scheduledTasks.interval120' },
  { value: '360', labelKey: 'settings.scheduledTasks.interval360' },
  { value: '720', labelKey: 'settings.scheduledTasks.interval720' },
  { value: '1440', labelKey: 'settings.scheduledTasks.interval1440' },
  { value: 'custom', labelKey: 'settings.scheduledTasks.intervalCustom' }
]

const scheduleModeIcons: Record<ScheduleKind, string> = {
  daily: '<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.3" stroke-linecap="round"><circle cx="8" cy="8" r="2.7"/><path d="M8 1.4v1.3M8 13.3v1.3M1.4 8h1.3M13.3 8h1.3M3.3 3.3l.9.9M11.8 11.8l.9.9M12.7 3.3l-.9.9M4.2 11.8l-.9.9"/></svg>',
  weekly: '<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.3" stroke-linecap="round" stroke-linejoin="round"><path  d="M4.2000 3.2000L11.8000 3.2000L11.8000 3.2000L12.2740 3.2121L12.5691 3.2484L12.8140 3.3089L13.0251 3.3934L13.2080 3.5020L13.3653 3.6347L13.4980 3.7920L13.6066 3.9749L13.6911 4.1860L13.7516 4.4309L13.7879 4.7260L13.8000 5.2000L13.8000 11.8000L13.7879 12.2740L13.7516 12.5691L13.6911 12.8140L13.6066 13.0251L13.4980 13.2080L13.3653 13.3653L13.2080 13.4980L13.0251 13.6066L12.8140 13.6911L12.5691 13.7516L12.2740 13.7879L11.8000 13.8000L4.2000 13.8000L3.7260 13.7879L3.4309 13.7516L3.1860 13.6911L2.9749 13.6066L2.7920 13.4980L2.6347 13.3653L2.5020 13.2080L2.3934 13.0251L2.3089 12.8140L2.2484 12.5691L2.2121 12.2740L2.2000 11.8000L2.2000 5.2000L2.2121 4.7260L2.2484 4.4309L2.3089 4.1860L2.3934 3.9749L2.5020 3.7920L2.6347 3.6347L2.7920 3.5020L2.9749 3.3934L3.1860 3.3089L3.4309 3.2484L3.7260 3.2121L4.2000 3.2000Z" /><path d="M2.2 6.5h11.6M5.2 1.8v2.6M10.8 1.8v2.6"/><path d="M5.2 9.3h1.1M8 9.3h1.1M10.7 9.3h.1M5.2 11.6h1.1M8 11.6h1.1"/></svg>',
  interval: '<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.3" stroke-linecap="round" stroke-linejoin="round"><path d="M13.1 6.2A5.4 5.4 0 0 0 3.3 4.1L2.2 5.6"/><path d="M2.9 9.8a5.4 5.4 0 0 0 9.8 2.1l1.1-1.5"/><path d="M2.2 2.5v3.1h3.1M13.8 13.5v-3.1h-3.1"/></svg>',
  once: '<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.3" stroke-linecap="round" stroke-linejoin="round"><circle cx="8" cy="8.2" r="5.5"/><path d="M8 5.1v3.3l2.1 1.3"/><path d="M5.5 1.4h5"/></svg>',
  dates: '<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.3" stroke-linecap="round"><path d="M4 3.2h8M4 6.5h8M4 9.8h5.5M4 13.1h4"/><circle cx="11.9" cy="10.4" r="1.2" fill="currentColor" stroke="none"/><circle cx="11.9" cy="13.2" r="1.2" fill="currentColor" stroke="none"/></svg>'
}

const weekdayOptions = [
  { value: 1, labelKey: 'settings.scheduledTasks.weekdayMon' },
  { value: 2, labelKey: 'settings.scheduledTasks.weekdayTue' },
  { value: 3, labelKey: 'settings.scheduledTasks.weekdayWed' },
  { value: 4, labelKey: 'settings.scheduledTasks.weekdayThu' },
  { value: 5, labelKey: 'settings.scheduledTasks.weekdayFri' },
  { value: 6, labelKey: 'settings.scheduledTasks.weekdaySat' },
  { value: 7, labelKey: 'settings.scheduledTasks.weekdaySun' }
]

const toolPolicyOptions: Array<{ value: ToolPolicy; labelKey: string; detailKey: string }> = [
  { value: 'standard', labelKey: 'settings.scheduledTasks.toolPolicyStandard', detailKey: 'settings.scheduledTasks.toolPolicyStandardDetail' },
  { value: 'autoApprove', labelKey: 'settings.scheduledTasks.toolPolicyAutoApprove', detailKey: 'settings.scheduledTasks.toolPolicyAutoApproveDetail' }
]

let cleanupTasksChanged: (() => void) | null = null
let cleanupReportsChanged: (() => void) | null = null

const selectedTask = computed(() => {
  return tasks.value.find(task => task.id === selectedTaskId.value) || null
})

const selectedTaskReports = computed(() => {
  const taskId = selectedTask.value?.id
  if (!taskId) return []
  return reports.value
    .filter(report => report.taskId === taskId)
    .map(report => ({ report, preview: reportPreview(report.summary) }))
})

const statusFilterOptions = computed(() => [
  { id: 'all' as const, labelKey: 'settings.scheduledTasks.filterAll', count: tasks.value.length },
  { id: 'enabled' as const, labelKey: 'settings.scheduledTasks.filterEnabled', count: tasks.value.filter(task => task.enabled).length },
  { id: 'disabled' as const, labelKey: 'settings.scheduledTasks.filterDisabled', count: tasks.value.filter(task => !task.enabled).length }
])

const filteredTasks = computed(() => {
  const query = searchQuery.value.trim().toLowerCase()
  return tasks.value.filter(task => {
    if (statusFilter.value === 'enabled' && !task.enabled) return false
    if (statusFilter.value === 'disabled' && task.enabled) return false
    if (!query) return true
    return `${task.title}\n${task.prompt}`.toLowerCase().includes(query)
  })
})

const enabledTaskCount = computed(() => tasks.value.filter(task => task.enabled).length)

const runningTaskCount = computed(() => {
  return tasks.value.filter(task => task.lastStatus === 'running' || task.lastStatus === 'retrying').length
})

const todayRunCount = computed(() => {
  const now = new Date()
  const todayStart = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime()
  return reports.value.filter(report => {
    const startedAt = new Date(report.startedAt).getTime()
    return Number.isFinite(startedAt) && startedAt >= todayStart
  }).length
})

const successRate = computed<number | null>(() => {
  const finishedReports = reports.value.filter(report => report.status === 'completed' || report.status === 'failed')
  if (finishedReports.length === 0) return null
  const completed = finishedReports.filter(report => report.status === 'completed').length
  return Math.round((completed / finishedReports.length) * 100)
})

const editingExistingTask = computed(() => {
  return Boolean(draft.value && tasks.value.some(task => task.id === draft.value?.id))
})

const activeReport = computed(() => {
  if (!activeReportId.value) return null
  return reports.value.find(report => report.id === activeReportId.value) || null
})

const reportPanelOpen = computed(() => Boolean(activeReport.value))

const canCheckPermissions = computed(() => {
  const report = activeReport.value
  // A recovered tool error or a sentence in generated output is not a reason
  // to request access. Never discard an open draft for a notification.
  if (report?.status !== 'failed' || editing.value || saving.value) return false
  if (!tasks.value.some(task => task.id === report.taskId && !task.hidden)) return false
  return report.progress?.some(entry => entry.kind === 'tool_end' && entry.toolFailed &&
    (entry.failureCode === 'denied' || entry.failureCode === 'outsideWorkspace' ||
      entry.failureCode === 'unsupportedQuery' || entry.failureCode === 'protectedPath' ||
      entry.failureCode === 'workspaceChanged'))
})

// A KeepAlive panel can receive updates while another workspace is visible.
// Only acknowledge the report that has actually reached the foreground.
function acknowledgeReport () {
  const report = activeReport.value
  if (pageActive.value && report && document.visibilityState === 'visible' && document.hasFocus() &&
      (report.status === 'completed' || report.status === 'failed')) {
    window.electronAPI?.desktopNotifications?.viewed({ kind: 'report', id: report.taskId, reportId: report.id })
  }
}
watch([pageActive, activeReport], acknowledgeReport, { flush: 'post' })
onMounted(() => {
  window.addEventListener('focus', acknowledgeReport)
  document.addEventListener('visibilitychange', acknowledgeReport)
  acknowledgeReport()
})
onUnmounted(() => {
  window.removeEventListener('focus', acknowledgeReport)
  document.removeEventListener('visibilitychange', acknowledgeReport)
})

const skillNameMap = computed(() => {
  return new Map(skills.value.map(skill => [skill.id, skillLabel(skill)]))
})

const mcpNameMap = computed(() => {
  return new Map(mcpServers.value.map(server => [server.id, server.name]))
})

const providerNameMap = computed(() => {
  return new Map(providers.value.map(provider => [provider.id, provider.name]))
})

function providerDisplayName (id?: string | null): string {
  if (!id) return ''
  return providerNameMap.value.get(id) || id
}

const draftModelOptions = computed(() => {
  const providerId = draft.value?.providerId
  if (!providerId) return []
  return providers.value.find(provider => provider.id === providerId)?.models || []
})

function taskModelLabel (task: ScheduledTaskDefinition): string {
  const provider = providerDisplayName(task.providerId)
    || t('settings.scheduledTasks.followDefault')
  return task.modelId ? `${provider} / ${task.modelId}` : provider
}

function setStatus (message: string) {
  statusMessage.value = message
  window.setTimeout(() => {
    if (statusMessage.value === message) {
      statusMessage.value = ''
    }
  }, 2400)
}

function generateTaskId (): string {
  if (typeof globalThis.crypto?.randomUUID === 'function') {
    return `task_${globalThis.crypto.randomUUID()}`
  }
  return `task_${Date.now().toString(36)}`
}

function toLocalDateTimeInput (value?: string | null): string {
  if (!value) return ''
  const date = new Date(value)
  if (Number.isNaN(date.getTime())) return ''
  const localDate = new Date(date.getTime() - date.getTimezoneOffset() * 60000)
  return localDate.toISOString().slice(0, 16)
}

function fromLocalDateTimeInput (value: string): string | null {
  if (!value.trim()) return null
  const date = new Date(value)
  if (Number.isNaN(date.getTime())) return null
  return date.toISOString()
}

function normalizeTimeOfDayInput (value: string): string | null {
  const match = value.trim().match(/^(\d{1,2}):(\d{2})$/)
  if (!match) return null

  const hours = Number(match[1])
  const minutes = Number(match[2])
  if (!Number.isInteger(hours) || !Number.isInteger(minutes) || hours < 0 || hours > 23 || minutes < 0 || minutes > 59) {
    return null
  }

  return `${hours.toString().padStart(2, '0')}:${minutes.toString().padStart(2, '0')}`
}

function formatTimestamp (value?: string | null): string {
  if (!value) return t('settings.scheduledTasks.notScheduled')
  const date = new Date(value)
  if (Number.isNaN(date.getTime())) return value
  return date.toLocaleString(locale.value)
}

function statusLabel (status?: ScheduledTaskDefinition['lastStatus']): string {
  switch (status) {
    case 'completed': return t('settings.scheduledTasks.statusCompleted')
    case 'failed': return t('settings.scheduledTasks.statusFailed')
    case 'retrying': return t('settings.scheduledTasks.statusRetrying')
    case 'running': return t('settings.scheduledTasks.statusRunning')
    default: return t('settings.scheduledTasks.statusIdle')
  }
}

function statusClass (status?: ScheduledTaskDefinition['lastStatus']): string {
  switch (status) {
    case 'completed': return 'is-completed'
    case 'failed': return 'is-failed'
    case 'retrying': return 'is-retrying'
    case 'running': return 'is-running'
    default: return 'is-idle'
  }
}

function runStatusLabel (status: ScheduledTaskRunReport['status']): string {
  switch (status) {
    case 'completed': return t('settings.scheduledTasks.statusCompleted')
    case 'failed': return t('settings.scheduledTasks.statusFailed')
    case 'retrying': return t('settings.scheduledTasks.statusRetrying')
    default: return t('settings.scheduledTasks.statusRunning')
  }
}

const runStatusIcons: Record<ScheduledTaskRunReport['status'], string> = {
  completed: 'success',
  failed: 'error',
  retrying: 'refresh',
  running: 'clock'
}

function reportPreview (summary: string): string {
  return summary
    .replace(/!?\[([^\]\n]*)\]\([^\n)]*\)/g, '$1')
    .replace(/(^|\s)#{1,6}[ \t]+/g, '$1')
    .replace(/^[ \t]*(?:[-+*]|\d+[.)]|>)[ \t]+/gm, '')
    .replace(/(`+|\*\*|__|~~)([^\n]+?)\1/g, '$2')
    .replace(/(^|\s)\*([^*\n]+)\*/g, '$1$2')
    .replace(/^\s*(?:-{3,}|\*{3,}|_{3,})\s*$/gm, ' ')
    .replace(/\s+/g, ' ')
    .trim()
}

function formatWeekdays (weekdays: number[]): string {
  const labels = new Map(weekdayOptions.map(option => [option.value, t(option.labelKey)]))
  return weekdays.map(weekday => labels.get(weekday)).filter(Boolean).join(t('settings.scheduledTasks.listDelimiter'))
}

function scheduleSummary (task: ScheduledTaskDefinition): string {
  if (task.schedule.kind === 'once') {
    return t('settings.scheduledTasks.summaryOnce', { time: formatTimestamp(task.schedule.runAt) })
  }
  if (task.schedule.kind === 'daily') {
    return t('settings.scheduledTasks.summaryDaily', { time: task.schedule.timeOfDay })
  }
  if (task.schedule.kind === 'weekly') {
    return t('settings.scheduledTasks.summaryWeekly', { weekdays: formatWeekdays(task.schedule.weekdays), time: task.schedule.timeOfDay })
  }
  if (task.schedule.kind === 'dates') {
    return t('settings.scheduledTasks.summaryDates', { count: task.schedule.dates.length })
  }
  return t('settings.scheduledTasks.summaryInterval', { minutes: task.schedule.everyMinutes })
}

function taskNextRunAt (task: ScheduledTaskDefinition): string | null {
  return task.retryScheduledAt || task.nextRunAt || null
}

function formatRelativeRun (value?: string | null): string {
  if (!value) return t('settings.scheduledTasks.notScheduled')
  const timestamp = new Date(value).getTime()
  if (!Number.isFinite(timestamp)) return value

  const diff = timestamp - Date.now()
  if (diff <= 0) {
    return diff > -60_000 ? t('settings.scheduledTasks.relativeDueNow') : t('settings.scheduledTasks.relativeOverdue')
  }

  const minutes = Math.ceil(diff / 60_000)
  if (minutes < 60) return t('settings.scheduledTasks.relativeInMinutes', { count: minutes })

  const hours = Math.ceil(diff / 3_600_000)
  if (hours < 24) return t('settings.scheduledTasks.relativeInHours', { count: hours })

  return t('settings.scheduledTasks.relativeInDays', { count: Math.ceil(diff / 86_400_000) })
}

function reportStatusClass (status: ScheduledTaskRunReport['status']): string {
  switch (status) {
    case 'completed': return 'is-completed'
    case 'failed': return 'is-failed'
    case 'retrying': return 'is-retrying'
    default: return 'is-running'
  }
}

function intervalPresetFor (everyMinutes: number): string {
  const normalized = Math.floor(Number(everyMinutes))
  return intervalPresetOptions.some(option => option.value === String(normalized))
    ? String(normalized)
    : 'custom'
}

function isScheduleKind (value: unknown): value is ScheduleKind {
  return value === 'once' || value === 'interval' || value === 'daily' || value === 'weekly' || value === 'dates'
}

function buildEmptyDraft (): ScheduledTaskDraft {
  return {
    id: generateTaskId(),
    title: '',
    enabled: true,
    createdBy: 'manual',
    prompt: '',
    scheduleKind: 'daily',
    runAtInput: '',
    everyMinutes: 60,
    intervalPreset: '60',
    startAtInput: '',
    timeOfDayInput: '09:00',
    weekdays: [1, 2, 3, 4, 5],
    dateInputs: [],
    nextDateInput: '',
    selectedSkillIds: [],
    selectedMcpServerIds: [],
    readOnlyWorkspaceRoots: [],
    workspaceRoot: null,
    toolPolicy: 'standard',
    providerId: '',
    modelId: '',
    maxRetries: 0,
    retryDelayMinutes: 5
  }
}

function buildDraftFromTask (task: ScheduledTaskDefinition): ScheduledTaskDraft {
  return {
    id: task.id,
    title: task.title,
    enabled: task.enabled,
    createdBy: task.createdBy,
    prompt: task.prompt,
    scheduleKind: task.schedule.kind,
    runAtInput: task.schedule.kind === 'once' ? toLocalDateTimeInput(task.schedule.runAt) : '',
    everyMinutes: task.schedule.kind === 'interval' ? task.schedule.everyMinutes : 60,
    intervalPreset: task.schedule.kind === 'interval' ? intervalPresetFor(task.schedule.everyMinutes) : '60',
    startAtInput: task.schedule.kind === 'interval' ? toLocalDateTimeInput(task.schedule.startAt) : '',
    timeOfDayInput: task.schedule.kind === 'daily' || task.schedule.kind === 'weekly' ? task.schedule.timeOfDay : '09:00',
    weekdays: task.schedule.kind === 'weekly' ? [...task.schedule.weekdays] : [1, 2, 3, 4, 5],
    dateInputs: task.schedule.kind === 'dates' ? task.schedule.dates.map(value => toLocalDateTimeInput(value)).filter(Boolean) : [],
    nextDateInput: '',
    selectedSkillIds: [...task.selectedSkillIds],
    selectedMcpServerIds: [...task.selectedMcpServerIds],
    readOnlyWorkspaceRoots: [...(task.readOnlyWorkspaceRoots ?? [])],
    workspaceRoot: task.workspaceRoot ?? null,
    toolPolicy: task.toolPolicy === 'autoApprove' ? 'autoApprove' : 'standard',
    providerId: task.providerId || '',
    modelId: task.modelId || '',
    maxRetries: task.retryPolicy.maxRetries,
    retryDelayMinutes: task.retryPolicy.retryDelayMinutes
  }
}

function normalizeSelection (values: string[], allowedValues: Set<string>): string[] {
  return Array.from(new Set(values.filter(value => allowedValues.has(value))))
}

function materializeDraft (value: ScheduledTaskDraft): ScheduledTaskDefinition | null {
  const prompt = value.prompt.trim()
  if (!prompt) {
    setStatus(t('settings.scheduledTasks.requiredPrompt'))
    return null
  }

  let schedule: ScheduledTaskSchedule | null = null
  if (value.scheduleKind === 'once') {
    const runAt = fromLocalDateTimeInput(value.runAtInput)
    if (!runAt) {
      setStatus(t('settings.scheduledTasks.requiredOnceTime'))
      return null
    }
    schedule = { kind: 'once', runAt }
  } else if (value.scheduleKind === 'dates') {
    const dates = value.dateInputs
      .map(fromLocalDateTimeInput)
      .filter((date): date is string => Boolean(date))
      .sort((left, right) => left.localeCompare(right))
    if (dates.length === 0) {
      setStatus(t('settings.scheduledTasks.requiredDates'))
      return null
    }
    schedule = { kind: 'dates', dates }
  } else if (value.scheduleKind === 'daily') {
    const timeOfDay = normalizeTimeOfDayInput(value.timeOfDayInput)
    if (!timeOfDay) {
      setStatus(t('settings.scheduledTasks.requiredDailyTime'))
      return null
    }
    schedule = { kind: 'daily', timeOfDay }
  } else if (value.scheduleKind === 'weekly') {
    const timeOfDay = normalizeTimeOfDayInput(value.timeOfDayInput)
    const weekdays = Array.from(new Set(value.weekdays))
      .filter(weekday => Number.isInteger(weekday) && weekday >= 1 && weekday <= 7)
      .sort((left, right) => left - right)
    if (!timeOfDay) {
      setStatus(t('settings.scheduledTasks.requiredWeeklyTime'))
      return null
    }
    if (weekdays.length === 0) {
      setStatus(t('settings.scheduledTasks.requiredWeekday'))
      return null
    }
    schedule = { kind: 'weekly', weekdays, timeOfDay }
  } else {
    if (!Number.isFinite(Number(value.everyMinutes)) || Number(value.everyMinutes) <= 0) {
      setStatus(t('settings.scheduledTasks.requiredInterval'))
      return null
    }
    schedule = {
      kind: 'interval',
      everyMinutes: Math.floor(Number(value.everyMinutes)),
      startAt: fromLocalDateTimeInput(value.startAtInput) || undefined
    }
  }

  const allowedSkillIds = new Set(skills.value.map(skill => skill.id))
  const allowedServerIds = new Set(mcpServers.value.map(server => server.id))
  const existingTask = tasks.value.find(task => task.id === value.id)
  const blocked = skills.value.find(skill => skill.mcp && value.selectedSkillIds.includes(skill.id) &&
    value.selectedMcpServerIds.length > 0 && !value.selectedMcpServerIds.includes(skill.mcp.serverId))
  if (blocked?.mcp) {
    setStatus(t('chatUi.skillNeedsServer', { server: blocked.mcp.serverName }))
    return null
  }
  const now = new Date().toISOString()

  return {
    id: value.id,
    title: value.title.trim() || prompt.replace(/\s+/g, ' ').slice(0, 24) || t('settings.scheduledTasks.untitledTask'),
    enabled: value.enabled,
    createdBy: existingTask?.createdBy || value.createdBy,
    prompt,
    schedule,
    selectedSkillIds: normalizeSelection(value.selectedSkillIds, allowedSkillIds),
    selectedMcpServerIds: normalizeSelection(value.selectedMcpServerIds, allowedServerIds),
    readOnlyWorkspaceRoots: [...value.readOnlyWorkspaceRoots],
    workspaceRoot: value.workspaceRoot,
    toolPolicy: value.toolPolicy === 'autoApprove' ? 'autoApprove' : 'standard',
    providerId: value.providerId || null,
    modelId: value.modelId || null,
    retryPolicy: {
      maxRetries: Number.isFinite(Number(value.maxRetries)) && Number(value.maxRetries) >= 0
        ? Math.floor(Number(value.maxRetries))
        : 0,
      retryDelayMinutes: Number.isFinite(Number(value.retryDelayMinutes)) && Number(value.retryDelayMinutes) > 0
        ? Math.floor(Number(value.retryDelayMinutes))
        : 5
    },
    createdAt: existingTask?.createdAt || now,
    updatedAt: now,
    nextRunAt: existingTask?.nextRunAt || null,
    retryScheduledAt: existingTask?.retryScheduledAt || null,
    lastRunAt: existingTask?.lastRunAt || null,
    lastStatus: existingTask?.lastStatus || 'idle',
    lastReportId: existingTask?.lastReportId || null
  }
}

function extractAssistantText (content: string | Array<{ type: string; text?: string }>): string {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  return content
    .filter(part => part.type === 'text')
    .map(part => part.text || '')
    .join('\n')
}

function parseJsonPayload (value: string): Record<string, unknown> | null {
  const trimmed = value.trim()
  if (!trimmed) return null

  const codeFenceMatch = trimmed.match(/```(?:json)?\s*([\s\S]*?)```/i)
  const candidate = codeFenceMatch?.[1]?.trim() || trimmed
  const objectMatch = candidate.match(/\{[\s\S]*\}/)
  const jsonText = objectMatch?.[0] || candidate

  try {
    const parsed = JSON.parse(jsonText)
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? parsed as Record<string, unknown>
      : null
  } catch {
    return null
  }
}

function applyGeneratedDraft (payload: Record<string, unknown>) {
  const nextDraft = draft.value || buildEmptyDraft()
  const allowedSkillIds = new Set(skills.value.map(skill => skill.id))
  const allowedServerIds = new Set(mcpServers.value.map(server => server.id))

  nextDraft.title = typeof payload.title === 'string' ? payload.title.trim() : nextDraft.title
  nextDraft.prompt = typeof payload.prompt === 'string' ? payload.prompt.trim() : nextDraft.prompt
  nextDraft.enabled = typeof payload.enabled === 'boolean' ? payload.enabled : nextDraft.enabled
  nextDraft.createdBy = 'ai'

  nextDraft.scheduleKind = isScheduleKind(payload.schedule_kind)
    ? payload.schedule_kind
    : nextDraft.scheduleKind

  if (typeof payload.run_at === 'string') {
    nextDraft.runAtInput = toLocalDateTimeInput(payload.run_at)
  }
  if (Number.isFinite(Number(payload.every_minutes)) && Number(payload.every_minutes) > 0) {
    nextDraft.everyMinutes = Math.floor(Number(payload.every_minutes))
    nextDraft.intervalPreset = intervalPresetFor(nextDraft.everyMinutes)
  }
  if (typeof payload.start_at === 'string') {
    nextDraft.startAtInput = toLocalDateTimeInput(payload.start_at)
  }
  if (typeof payload.time_of_day === 'string') {
    nextDraft.timeOfDayInput = normalizeTimeOfDayInput(payload.time_of_day) || nextDraft.timeOfDayInput
  }
  if (Array.isArray(payload.weekdays)) {
    const weekdays = payload.weekdays
      .map(value => Number(value))
      .filter(weekday => Number.isInteger(weekday) && weekday >= 1 && weekday <= 7)
    if (weekdays.length > 0) {
      nextDraft.weekdays = Array.from(new Set(weekdays)).sort((left, right) => left - right)
    }
  }
  if (Array.isArray(payload.dates)) {
    nextDraft.dateInputs = payload.dates
      .filter((value): value is string => typeof value === 'string')
      .map(value => toLocalDateTimeInput(value))
      .filter(Boolean)
  }
  if (Array.isArray(payload.selected_skill_ids)) {
    nextDraft.selectedSkillIds = normalizeSelection(
      payload.selected_skill_ids.filter((value): value is string => typeof value === 'string'),
      allowedSkillIds
    )
  }
  if (Array.isArray(payload.selected_mcp_server_ids)) {
    nextDraft.selectedMcpServerIds = normalizeSelection(
      payload.selected_mcp_server_ids.filter((value): value is string => typeof value === 'string'),
      allowedServerIds
    )
  }
  if (payload.tool_policy === 'auto_approve' || payload.tool_policy === 'autoApprove' || payload.tool_policy === 'standard') {
    nextDraft.toolPolicy = payload.tool_policy === 'standard' ? 'standard' : 'autoApprove'
  }
  if (Number.isFinite(Number(payload.max_retries)) && Number(payload.max_retries) >= 0) {
    nextDraft.maxRetries = Math.floor(Number(payload.max_retries))
  }
  if (Number.isFinite(Number(payload.retry_delay_minutes)) && Number(payload.retry_delay_minutes) > 0) {
    nextDraft.retryDelayMinutes = Math.floor(Number(payload.retry_delay_minutes))
  }

  draft.value = nextDraft
  editing.value = true
}

async function loadData () {
  if (!window.electronAPI) return

  try {
    const [nextTasks, nextReports, nextSkills, nextServers] = await Promise.all([
      window.electronAPI.listScheduledTasks?.() || Promise.resolve([]),
      window.electronAPI.listScheduledTaskReports?.() || Promise.resolve([]),
      window.electronAPI.listSkills?.() || Promise.resolve([]),
      window.electronAPI.getMcpServers?.() || Promise.resolve([])
    ])

    tasks.value = nextTasks
    reports.value = nextReports
    skills.value = persistentSkillOptions(nextSkills)
    mcpServers.value = nextServers

    if (tasks.value.length > 0 && !tasks.value.some(task => task.id === selectedTaskId.value)) {
      selectedTaskId.value = tasks.value[0].id
    }
    if (tasks.value.length === 0) {
      selectedTaskId.value = ''
    }
  } catch (error) {
    setStatus(t('settings.scheduledTasks.loadFailed', { message: (error as Error).message }))
  }
}

function startAdd () {
  pendingManualRun = null
  activeReportId.value = null
  editing.value = true
  draft.value = buildEmptyDraft()
  selectedTaskId.value = draft.value.id
}

function startEdit () {
  if (!selectedTask.value) return
  pendingManualRun = null
  activeReportId.value = null
  editing.value = true
  draft.value = buildDraftFromTask(selectedTask.value)
}

function cancelEdit () {
  editing.value = false
  draft.value = null
  if (tasks.value.length > 0 && !tasks.value.some(task => task.id === selectedTaskId.value)) {
    selectedTaskId.value = tasks.value[0].id
  }
}

function selectTask (taskId: string) {
  if (editing.value) return
  pendingManualRun = null
  selectedTaskId.value = taskId
  activeDetailTab.value = 'logs'
  activeReportId.value = null
}

function addDateInput () {
  if (!draft.value || !draft.value.nextDateInput) return
  if (!draft.value.dateInputs.includes(draft.value.nextDateInput)) {
    draft.value.dateInputs = [...draft.value.dateInputs, draft.value.nextDateInput].sort()
  }
  draft.value.nextDateInput = ''
}

function removeDateInput (value: string) {
  if (!draft.value) return
  draft.value.dateInputs = draft.value.dateInputs.filter(item => item !== value)
}

function applyIntervalPreset () {
  if (!draft.value || draft.value.intervalPreset === 'custom') return
  const everyMinutes = Number(draft.value.intervalPreset)
  if (Number.isFinite(everyMinutes) && everyMinutes > 0) {
    draft.value.everyMinutes = Math.floor(everyMinutes)
  }
}

function markIntervalCustom () {
  if (!draft.value) return
  draft.value.intervalPreset = 'custom'
}

function toggleWeekday (weekday: number) {
  if (!draft.value) return

  const selected = new Set(draft.value.weekdays)
  if (selected.has(weekday)) {
    selected.delete(weekday)
  } else {
    selected.add(weekday)
  }
  draft.value.weekdays = Array.from(selected).sort((left, right) => left - right)
}

async function pickTaskFolders (mode: 'read' | 'work') {
  const current = draft.value
  if (!current || pickingFolders.value || saving.value) return
  pickingFolders.value = true
  try {
    const picked = await window.electronAPI?.pickFolderWorkspace({ multiple: mode === 'read' })
    if (current !== draft.value || picked?.canceled) return
    if (!picked) return setStatus(t('chatUi.workspacePickFailed'))
    if (mode === 'work') {
      const root = picked.rootPath
      if (!root) return setStatus(t('chatUi.workspacePickFailed'))
      if (current.readOnlyWorkspaceRoots.some(path => workspaceFoldersOverlap(root, path))) {
        return setStatus(t('settings.scheduledTasks.folderOverlap'))
      }
      current.workspaceRoot = root
      return
    }
    const paths = picked.rootPaths?.length ? picked.rootPaths : [picked.rootPath]
    const work = current.workspaceRoot
    if (work && paths.some(path => path && workspaceFoldersOverlap(work, path))) {
      return setStatus(t('settings.scheduledTasks.folderOverlap'))
    }
    const seen = new Set(current.readOnlyWorkspaceRoots.map(workspacePathKey))
    for (const path of paths) {
      if (!path || seen.has(workspacePathKey(path))) continue
      current.readOnlyWorkspaceRoots.push(path)
      seen.add(workspacePathKey(path))
    }
  } catch {
    if (current === draft.value) setStatus(t('chatUi.workspacePickFailed'))
  } finally {
    pickingFolders.value = false
  }
}

function addReadOnlyFolders () {
  return pickTaskFolders('read')
}

function removeReadOnlyFolder (path: string) {
  if (!draft.value || saving.value) return
  draft.value.readOnlyWorkspaceRoots = draft.value.readOnlyWorkspaceRoots.filter(root => root !== path)
}

async function saveDraft () {
  if (!draft.value || pickingFolders.value || !window.electronAPI?.saveScheduledTask) return
  const task = materializeDraft(draft.value)
  if (!task) return

  saving.value = true
  try {
    const savedTask = await window.electronAPI.saveScheduledTask(task)
    tasks.value = [savedTask, ...tasks.value.filter(item => item.id !== savedTask.id)]
      .sort((left, right) => left.title.localeCompare(right.title, locale.value))
    selectedTaskId.value = savedTask.id
    activeDetailTab.value = 'logs'
    editing.value = false
    draft.value = null
    setStatus(t('settings.scheduledTasks.saved'))
    await loadData()
  } catch (error) {
    setStatus(t('common.saveFailed', { message: (error as Error).message }))
  } finally {
    saving.value = false
  }
}

async function deleteSelectedTask () {
  const taskToDelete = selectedTask.value
  if (!taskToDelete || !window.electronAPI?.deleteScheduledTask) return
  if (!window.confirm(t('settings.scheduledTasks.deleteConfirm', { title: taskToDelete.title }))) return

  try {
    // Capture the primitive ID before the reactive selection can change. Passing a
    // Vue proxy through Electron's structured-clone IPC boundary throws
    // `An object could not be cloned.`
    await window.electronAPI.deleteScheduledTask(String(taskToDelete.id))
    activeReportId.value = null
    selectedTaskId.value = ''
    await loadData()
    setStatus(t('settings.scheduledTasks.deleted'))
  } catch (error) {
    setStatus(t('settings.scheduledTasks.deleteFailed', { message: (error as Error).message }))
  }
}

async function toggleSelectedTaskEnabled () {
  const taskToToggle = selectedTask.value
  if (!taskToToggle || !window.electronAPI?.saveScheduledTask) return

  try {
    // `selectedTask` is derived from a Vue reactive array. Spreading it only
    // removes the top-level proxy; nested schedule/retry/array values can still
    // cross the Electron IPC boundary as reactive proxies. Build a plain task
    // payload explicitly before invoking IPC.
    const taskPayload: ScheduledTaskDefinition = {
      id: String(taskToToggle.id),
      title: String(taskToToggle.title),
      enabled: !Boolean(taskToToggle.enabled),
      hidden: taskToToggle.hidden === true,
      createdBy: taskToToggle.createdBy === 'ai' ? 'ai' : 'manual',
      prompt: String(taskToToggle.prompt),
      schedule: JSON.parse(JSON.stringify(taskToToggle.schedule)) as ScheduledTaskDefinition['schedule'],
      providerId: taskToToggle.providerId == null ? null : String(taskToToggle.providerId),
      modelId: taskToToggle.modelId == null ? null : String(taskToToggle.modelId),
      selectedSkillIds: Array.from(taskToToggle.selectedSkillIds, String),
      selectedMcpServerIds: Array.from(taskToToggle.selectedMcpServerIds, String),
      readOnlyWorkspaceRoots: [...(taskToToggle.readOnlyWorkspaceRoots ?? [])],
      workspaceRoot: taskToToggle.workspaceRoot ?? null,
      toolPolicy: taskToToggle.toolPolicy === 'autoApprove' ? 'autoApprove' : 'standard',
      retryPolicy: {
        maxRetries: Number(taskToToggle.retryPolicy.maxRetries),
        retryDelayMinutes: Number(taskToToggle.retryPolicy.retryDelayMinutes)
      },
      createdAt: String(taskToToggle.createdAt),
      updatedAt: new Date().toISOString(),
      nextRunAt: taskToToggle.nextRunAt == null ? null : String(taskToToggle.nextRunAt),
      retryScheduledAt: taskToToggle.retryScheduledAt == null ? null : String(taskToToggle.retryScheduledAt),
      lastRunAt: taskToToggle.lastRunAt == null ? null : String(taskToToggle.lastRunAt),
      lastStatus: taskToToggle.lastStatus,
      lastReportId: taskToToggle.lastReportId == null ? null : String(taskToToggle.lastReportId)
    }
    const savedTask = await window.electronAPI.saveScheduledTask(taskPayload)
    selectedTaskId.value = savedTask.id
    await loadData()
    setStatus(savedTask.enabled ? t('settings.scheduledTasks.taskEnabled') : t('settings.scheduledTasks.taskDisabled'))
  } catch (error) {
    setStatus(t('settings.scheduledTasks.enableUpdateFailed', { message: (error as Error).message }))
  }
}

async function runSelectedTaskNow () {
  if (!selectedTask.value || !window.electronAPI?.runScheduledTaskNow) return

  const run = { taskId: selectedTask.value.id, since: Date.now() }
  pendingManualRun = run
  activeReportId.value = null
  activeDetailTab.value = 'logs'
  try {
    window.setTimeout(() => {
      if (pendingManualRun === run) pendingManualRun = null
    }, 120_000)
    const report = await window.electronAPI.runScheduledTaskNow(run.taskId)
    if (pendingManualRun !== run) return
    setStatus(t('settings.scheduledTasks.started'))
    await loadData()
    if (pendingManualRun === run) openPendingManualReport(report?.id)
  } catch (error) {
    if (pendingManualRun !== run) return
    pendingManualRun = null
    setStatus(t('settings.scheduledTasks.runNowFailed', { message: (error as Error).message }))
  }
}

function openPendingManualReport (reportId?: string) {
  const run = pendingManualRun
  if (!run || editing.value || selectedTaskId.value !== run.taskId || activeReportId.value) return
  // Rust returns a stream immediately and creates the report on first progress.
  // An earlier run or a concurrent scheduled occurrence is not this click.
  const candidate = reports.value.find(report => report.taskId === run.taskId &&
    (report.id === reportId || (report.trigger === 'manual' && Date.parse(report.startedAt) >= run.since)))
  if (candidate) openReport(candidate.id)
}

function openReport (reportId: string) {
  pendingManualRun = null
  activeReportId.value = reportId
  activeDetailTab.value = 'logs'
}

function closeReportPanel () {
  pendingManualRun = null
  activeReportId.value = null
}

async function checkTaskPermissions (reportId: string) {
  const report = activeReport.value
  if (!canCheckPermissions.value || !report || report.id !== reportId) return
  selectedTaskId.value = report.taskId
  startEdit()
  await nextTick()
  permissionSettings.value?.focus({ preventScroll: true })
  permissionSettings.value?.scrollIntoView({ block: 'center' })
}

function applyReportRequest (request: ScheduledTaskReportRequest | null | undefined) {
  if (!request) return
  reports.value = [
    request.report,
    ...reports.value.filter(report => report.id !== request.report.id)
  ]
  if (!editing.value) {
    selectedTaskId.value = request.report.taskId
    activeDetailTab.value = 'logs'
  }
  activeReportId.value = request.report.id
  emit('reportRequestConsumed')
}

watch(() => props.reportRequest, applyReportRequest, { immediate: true })
onActivated(() => {
  pageActive.value = true
  applyReportRequest(props.reportRequest)
})
onDeactivated(() => { pageActive.value = false })

async function generateDraftWithAi () {
  if (!window.electronAPI?.chat || !aiDraftPrompt.value.trim()) return

  aiGenerating.value = true
  try {
    const systemPrompt = [
      '你是一个定时任务配置生成器。',
      '根据用户描述，返回严格 JSON，不要输出 Markdown，不要解释，不要调用任何工具。',
      'JSON 字段仅允许使用：title, prompt, enabled, schedule_kind, run_at, every_minutes, start_at, time_of_day, weekdays, dates, selected_skill_ids, selected_mcp_server_ids, tool_policy, max_retries, retry_delay_minutes。',
      'schedule_kind 只能是 once、interval、daily、weekly、dates。',
      '每天或每周固定时间执行时优先使用 daily 或 weekly，time_of_day 用 HH:mm；weekly 的 weekdays 用 1-7 表示周一到周日。',
      'selected_skill_ids 和 selected_mcp_server_ids 必须只从提供的可用 ID 中选择。',
      'tool_policy 默认为 standard，支持安全的只读查询，包括 Git 提交记录。只有用户明确要求自动批准其他操作时才设为 auto_approve。保留用户提供的仓库绝对路径，不要自行添加路径。'
    ].join('\n')

    const availableSkills = skills.value.map(skill => `${skill.id}: ${skillLabel(skill)}`).join('\n') || '无'
    const availableServers = mcpServers.value.map(server => `${server.id}: ${server.name}${server.enabled ? '' : ' (disabled)'}`).join('\n') || '无'
    const userPrompt = [
      `当前时间: ${new Date().toISOString()}`,
      '可用 Skill:',
      availableSkills,
      '可用 MCP 服务:',
      availableServers,
      '用户需求:',
      aiDraftPrompt.value.trim()
    ].join('\n\n')

    const response = await window.electronAPI.chat([
      { role: 'system', content: systemPrompt },
      { role: 'user', content: userPrompt }
    ])
    const text = extractAssistantText(response.content as string | Array<{ type: string; text?: string }>)
    const payload = parseJsonPayload(text)
    if (!payload) {
      throw new Error(t('settings.scheduledTasks.invalidAiJson'))
    }

    applyGeneratedDraft(payload)
    setStatus(t('settings.scheduledTasks.aiDraftReady'))
  } catch (error) {
    setStatus(t('settings.scheduledTasks.aiGenerateFailed', { message: (error as Error).message }))
  } finally {
    aiGenerating.value = false
  }
}

onMounted(async () => {
  await loadData()
  void (async () => {
    if (!window.electronAPI) return
    try {
      const config = await window.electronAPI.getProviders?.()
      if (config) {
        providers.value = config.providers || []
        activeProviderId.value = config.activeProviderId || ''
      }

    } catch {
      // 供应商加载失败不阻塞面板；任务编辑器仍可使用默认模型。
    }
  })()
  if (window.electronAPI?.onScheduledTasksChanged) {
    cleanupTasksChanged = window.electronAPI.onScheduledTasksChanged((nextTasks) => {
      tasks.value = nextTasks
      if (tasks.value.length > 0 && !tasks.value.some(task => task.id === selectedTaskId.value)) {
        selectedTaskId.value = tasks.value[0].id
      }
      if (tasks.value.length === 0) {
        selectedTaskId.value = ''
      }
    })
  }
  if (window.electronAPI?.onScheduledTaskReportsChanged) {
    cleanupReportsChanged = window.electronAPI.onScheduledTaskReportsChanged((nextReports) => {
      reports.value = nextReports
      openPendingManualReport()
      if (activeReportId.value && !nextReports.some(report => report.id === activeReportId.value)) {
        activeReportId.value = null
      }
    })
  }
})

onUnmounted(() => {
  cleanupTasksChanged?.()
  cleanupReportsChanged?.()
})
</script>

<template>
  <div class="st-root">
    <div class="st-body" :class="{ 'is-editing': editing, 'has-report': reportPanelOpen }">
    <aside class="st-sidebar ui-window-drag">
      <header class="st-hero ui-window-drag">
        <div class="st-hero-copy">
          <h2>{{ $t('settings.scheduledTasks.heroTitle') }}</h2>
          <p class="st-hero-summary">
            {{ $t('settings.scheduledTasks.activeTasks') }} {{ enabledTaskCount }}/{{ tasks.length }}
            <span aria-hidden="true">·</span>
            {{ $t('settings.scheduledTasks.runningTasks') }} {{ runningTaskCount }}
            <span aria-hidden="true">·</span>
            {{ $t('settings.scheduledTasks.todayRuns') }} {{ todayRunCount }}
            <template v-if="successRate !== null">
              <span aria-hidden="true">·</span>
              {{ $t('settings.scheduledTasks.successRate') }} {{ successRate }}%
            </template>
          </p>
        </div>
      </header>

      <div class="st-sidebar-header">
        <div class="st-list-heading">
          <span class="st-list-kicker">QUEUE</span>
          <h3>{{ $t('settings.scheduledTasks.taskListTitle') }}</h3>
          <p>{{ $t('settings.scheduledTasks.taskListDescription') }}</p>
        </div>
        <div class="st-list-tools">
          <span class="st-list-count">{{ filteredTasks.length }}</span>
          <UiButton v-if="tasks.length > 0 && !editing" variant="ghost" size="icon-sm" type="button" :aria-label="$t('settings.scheduledTasks.createTask')" @click="startAdd"><UiIcon name="plus" /></UiButton>
        </div>
      </div>

      <UiInput variant="search" as-child class="st-search">
        <input v-model="searchQuery" type="search" :placeholder="$t('settings.scheduledTasks.searchPlaceholder')" />
        <template #trailing><UiButton variant="ghost" size="icon-sm" v-if="searchQuery" class="st-search-clear" type="button" :aria-label="$t('common.clear')" @click="searchQuery = ''">×</UiButton></template>
      </UiInput>

      <UiButtonGroup variant="segmented" size="sm" class="st-filter-row" :aria-label="$t('settings.scheduledTasks.title')">
        <UiButton variant="ghost" size="row"
          v-for="option in statusFilterOptions"
          :key="option.id"
          type="button"
          class="st-filter-chip"
          :class="{ active: statusFilter === option.id }" :aria-pressed="statusFilter === option.id"
          @click="statusFilter = option.id"
        >
          {{ $t(option.labelKey) }}<span>{{ option.count }}</span>
        </UiButton>
      </UiButtonGroup>

      <div class="st-task-list">
      <UiButton variant="ghost" size="row"
        v-for="task in filteredTasks"
        :key="task.id"
        type="button"
        class="st-task-card"
        :class="{ active: selectedTaskId === task.id }"
        @click="selectTask(task.id)"
      >
        <span class="st-task-rail" :class="statusClass(task.lastStatus)" aria-hidden="true"></span>
        <div class="st-task-card-top">
          <strong>{{ task.title }}</strong>
          <span class="st-task-status" :class="statusClass(task.lastStatus)">{{ statusLabel(task.lastStatus) }}</span>
        </div>
        <p class="st-task-schedule">
          <svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.2" stroke-linecap="round" aria-hidden="true">
            <circle cx="8" cy="8" r="5.4" />
            <path d="M8 4.9V8l2 1.2" />
          </svg>
          {{ scheduleSummary(task) }}
        </p>
        <div class="st-task-card-footer">
          <span class="st-task-next" :class="{ 'is-off': !task.enabled }">
            {{ task.enabled ? formatRelativeRun(taskNextRunAt(task)) : $t('settings.scheduledTasks.disabled') }}
          </span>
          <span class="st-task-origin">{{ task.createdBy === 'ai' ? 'AI' : 'MANUAL' }}</span>
        </div>
      </UiButton>
      </div>

      <div v-if="tasks.length > 0 && filteredTasks.length === 0" class="st-filtered-empty">
        {{ $t('settings.scheduledTasks.filteredEmptyDescription') }}
      </div>
    </aside>

    <section class="st-main">
      <div class="st-main-header ui-window-drag">
        <div class="st-main-heading">
          <span class="st-main-kicker">{{ editing ? 'TASK BUILDER' : 'TASK DETAIL' }}</span>
          <h3>
            {{ editing
              ? (editingExistingTask ? $t('settings.scheduledTasks.editTaskHeading') : $t('settings.scheduledTasks.newTaskHeading'))
              : (selectedTask?.title || $t('settings.scheduledTasks.manageTitle')) }}
          </h3>
          <p>
            {{ editing
              ? $t('settings.scheduledTasks.editDescription')
              : (selectedTask ? scheduleSummary(selectedTask) : $t('settings.scheduledTasks.detailDescription')) }}
          </p>
        </div>

        <div v-if="editing" class="st-main-actions">
          <UiButton variant="ghost" size="sm" class="st-ghost-btn" type="button" @click="cancelEdit">{{ $t('common.cancel') }}</UiButton>
          <UiButton variant="default" size="sm" class="st-primary-btn" type="button" @click="saveDraft" :disabled="saving">
            {{ saving ? $t('common.saving') : $t('settings.scheduledTasks.saveTask') }}
          </UiButton>
        </div>

        <div v-else-if="selectedTask" class="st-main-actions">
          <UiButton variant="ghost" size="row" class="st-ghost-btn st-task-toggle-btn" type="button" @click="toggleSelectedTaskEnabled">
            {{ selectedTask.enabled ? $t('settings.scheduledTasks.disable') : $t('settings.scheduledTasks.enable') }}
          </UiButton>
          <UiButton variant="default" size="sm" class="st-primary-btn st-task-run-btn" type="button" @click="runSelectedTaskNow"><UiIcon name="play" /> {{ $t('settings.scheduledTasks.runNow') }}</UiButton>
          <UiButton variant="ghost" size="sm" class="st-ghost-btn st-task-edit-btn" type="button" @click="startEdit">{{ $t('settings.scheduledTasks.edit') }}</UiButton>
          <UiButton variant="destructive" size="sm" class="st-danger-btn st-task-delete-btn" type="button" @click="deleteSelectedTask">{{ $t('common.delete') }}</UiButton>
        </div>
      </div>

      <p v-if="statusMessage" class="st-feedback">{{ statusMessage }}</p>

      <div v-if="editing && draft" class="st-editor-layout">
        <section class="st-editor-card ai-card">
          <div class="st-section-head">
            <h4>{{ $t('settings.scheduledTasks.aiDraftSection') }}</h4>
            <span>{{ $t('settings.scheduledTasks.aiDraftSectionHint') }}</span>
          </div>
          <UiTextarea as-child><textarea
            v-model="aiDraftPrompt"
            rows="5"
            class="st-textarea"
            :aria-label="$t('settings.scheduledTasks.aiDraftPromptLabel')"
            :placeholder="$t('settings.scheduledTasks.aiDraftPlaceholder')"
          /></UiTextarea>
          <div class="st-editor-actions">
            <UiButton variant="ghost" size="sm" class="st-ghost-btn" type="button" @click="aiDraftPrompt = ''">{{ $t('settings.scheduledTasks.clear') }}</UiButton>
            <UiButton variant="default" size="sm" class="st-primary-btn" type="button" @click="generateDraftWithAi" :disabled="aiGenerating">
              {{ aiGenerating ? $t('settings.scheduledTasks.generating') : $t('settings.scheduledTasks.generateDraft') }}
            </UiButton>
          </div>
        </section>

        <section class="st-editor-card">
          <div class="st-section-head">
            <h4>{{ $t('settings.scheduledTasks.configTitle') }}</h4>
            <span>{{ $t('settings.scheduledTasks.configSubtitle') }}</span>
          </div>

          <div class="st-form-grid">
            <label class="st-field">
              <span>{{ $t('settings.scheduledTasks.taskName') }}</span>
              <UiInput as-child><input v-model="draft.title" type="text" :placeholder="$t('settings.scheduledTasks.taskNamePlaceholder')" /></UiInput>
            </label>

            <label class="st-field checkbox-field">
              <UiCheckbox as-child><input v-model="draft.enabled" type="checkbox" /></UiCheckbox>
              <span>{{ $t('settings.scheduledTasks.enableAfterSave') }}</span>
            </label>

            <label class="st-field full-span">
              <span>{{ $t('settings.scheduledTasks.prompt') }}</span>
              <UiTextarea as-child><textarea v-model="draft.prompt" rows="7" class="st-textarea" :placeholder="$t('settings.scheduledTasks.promptPlaceholder')" /></UiTextarea>
              <small class="st-field-hint">{{ $t('settings.scheduledTasks.contentSectionHint') }}</small>
            </label>

            <div class="full-span"><LightAppPicker surface="automation" @insert="insertLightAppAction" /></div>
            <div class="st-schedule-block full-span">
              <span class="st-field-label">{{ $t('settings.scheduledTasks.scheduleMode') }}</span>
              <div class="st-mode-grid">
                <UiButton variant="ghost" size="row"
                  v-for="mode in scheduleModeOptions"
                  :key="mode.id"
                  type="button"
                  class="st-mode-option"
                  :class="{ active: draft.scheduleKind === mode.id }"
                  @click="draft.scheduleKind = mode.id"
                >
                  <span class="st-mode-icon" v-html="scheduleModeIcons[mode.id]"></span>
                  <strong>{{ $t(mode.labelKey) }}</strong>
                  <span>{{ $t(mode.detailKey) }}</span>
                </UiButton>
              </div>

              <div class="st-schedule-panel" :class="{ 'is-interval': draft.scheduleKind === 'interval' }">
                <template v-if="draft.scheduleKind === 'daily'">
                  <label class="st-field">
                    <span>{{ $t('settings.scheduledTasks.dailyTime') }}</span>
                    <UiInput as-child><input v-model="draft.timeOfDayInput" type="time" /></UiInput>
                  </label>
                </template>

                <template v-else-if="draft.scheduleKind === 'weekly'">
                  <div class="st-field full-span">
                    <span>{{ $t('settings.scheduledTasks.weekday') }}</span>
                    <div class="st-weekday-grid">
                      <UiButton variant="ghost" size="row"
                        v-for="weekday in weekdayOptions"
                        :key="weekday.value"
                        type="button"
                        class="st-weekday-chip"
                        :class="{ active: draft.weekdays.includes(weekday.value) }"
                        @click="toggleWeekday(weekday.value)"
                      >
                        {{ $t(weekday.labelKey) }}
                      </UiButton>
                    </div>
                  </div>
                  <label class="st-field">
                    <span>{{ $t('settings.scheduledTasks.runTime') }}</span>
                    <UiInput as-child><input v-model="draft.timeOfDayInput" type="time" /></UiInput>
                  </label>
                </template>

                <template v-else-if="draft.scheduleKind === 'interval'">
                  <div class="st-interval-fields full-span">
                    <div class="st-interval-row" :class="{ 'has-custom': draft.intervalPreset === 'custom' }">
                      <label class="st-field">
                        <span>{{ $t('settings.scheduledTasks.intervalTime') }}</span>
                        <UiNativeSelect as-child><select v-model="draft.intervalPreset" @change="applyIntervalPreset">
                          <option v-for="option in intervalPresetOptions" :key="option.value" :value="option.value">
                            {{ $t(option.labelKey) }}
                          </option>
                        </select></UiNativeSelect>
                      </label>
                      <label v-if="draft.intervalPreset === 'custom'" class="st-field">
                        <span>{{ $t('settings.scheduledTasks.minutes') }}</span>
                        <UiInput as-child><input v-model.number="draft.everyMinutes" type="number" min="1" step="1" @input="markIntervalCustom" /></UiInput>
                      </label>
                    </div>
                    <label class="st-field">
                      <span>{{ $t('settings.scheduledTasks.startTime') }}</span>
                      <UiInput as-child><input v-model="draft.startAtInput" type="datetime-local" /></UiInput>
                    </label>
                  </div>
                </template>

                <template v-else-if="draft.scheduleKind === 'once'">
                  <label class="st-field">
                    <span>{{ $t('settings.scheduledTasks.runTime') }}</span>
                    <UiInput as-child><input v-model="draft.runAtInput" type="datetime-local" /></UiInput>
                  </label>
                </template>

                <template v-else>
                  <div class="st-field full-span">
                    <span>{{ $t('settings.scheduledTasks.specificDates') }}</span>
                    <div class="st-date-row">
                      <UiInput as-child><input v-model="draft.nextDateInput" type="datetime-local" /></UiInput>
                      <UiButton variant="ghost" size="sm" class="st-ghost-btn" type="button" @click="addDateInput">{{ $t('settings.scheduledTasks.addDate') }}</UiButton>
                    </div>
                    <div v-if="draft.dateInputs.length > 0" class="st-tag-list compact">
                      <UiButton variant="ghost" size="row"
                        v-for="dateInput in draft.dateInputs"
                        :key="dateInput"
                        type="button"
                        class="st-tag removable"
                        @click="removeDateInput(dateInput)"
                      >
                        {{ dateInput.replace('T', ' ') }} ×
                      </UiButton>
                    </div>
                  </div>
                </template>
              </div>
            </div>

            <div class="st-retry-block full-span">
              <span class="st-field-label">{{ $t('settings.scheduledTasks.retryTitle') }}</span>
              <div class="st-retry-fields">
                <label class="st-field">
                  <span>{{ $t('settings.scheduledTasks.retryCount') }}</span>
                  <UiInput as-child><input v-model.number="draft.maxRetries" type="number" min="0" step="1" /></UiInput>
                </label>
                <label class="st-field">
                  <span>{{ $t('settings.scheduledTasks.retryDelay') }}</span>
                  <UiInput as-child><input v-model.number="draft.retryDelayMinutes" type="number" min="1" step="1" /></UiInput>
                </label>
              </div>
            </div>

            <div class="st-retry-block full-span">
              <span class="st-field-label">{{ $t('settings.scheduledTasks.taskModelTitle') }}</span>
              <div class="st-retry-fields">
                <label class="st-field">
                  <span>{{ $t('settings.scheduledTasks.taskProvider') }}</span>
                  <UiNativeSelect as-child><select v-model="draft.providerId" @change="draft.modelId = ''">
                    <option value="">{{ $t('settings.scheduledTasks.followExecutionModel') }}</option>
                    <option v-for="provider in providers" :key="provider.id" :value="provider.id">{{ provider.name }}</option>
                  </select></UiNativeSelect>
                </label>
                <label class="st-field">
                  <span>{{ $t('settings.scheduledTasks.taskModel') }}</span>
                  <UiNativeSelect as-child><select v-model="draft.modelId" :disabled="!draft.providerId">
                    <option value="">{{ $t('settings.scheduledTasks.followProviderDefault') }}</option>
                    <option v-for="model in draftModelOptions" :key="model" :value="model">{{ model }}</option>
                  </select></UiNativeSelect>
                </label>
              </div>
              <small class="st-model-hint">{{ $t('settings.scheduledTasks.taskModelHint') }}</small>
            </div>

            <div ref="permissionSettings" tabindex="-1" class="st-retry-block full-span">
              <div class="st-folder-heading">
                <span class="st-field-label">{{ $t('settings.scheduledTasks.workFolder') }}</span>
                <UiButton variant="ghost" size="xs" type="button" :disabled="pickingFolders || saving" @click="pickTaskFolders('work')">
                  <UiIcon name="folder" />{{ $t('settings.scheduledTasks.pickWorkFolder') }}
                </UiButton>
              </div>
              <div v-if="draft.workspaceRoot" class="st-folder-row">
                <UiIcon name="folder" />
                <bdi dir="ltr">{{ draft.workspaceRoot }}</bdi>
                <UiButton variant="ghost" size="icon-xs" type="button" :disabled="saving || pickingFolders"
                  :aria-label="$t('chatUi.workspaceRemoveFolder', { path: draft.workspaceRoot })" :title="$t('common.remove')" @click="draft.workspaceRoot = null">
                  <UiIcon name="x" />
                </UiButton>
              </div>
              <small class="st-model-hint">{{ $t('settings.scheduledTasks.workFolderHint') }}</small>
            </div>

            <div class="st-retry-block full-span">
              <div class="st-folder-heading">
                <span class="st-field-label">{{ $t('settings.scheduledTasks.readOnlyFolders') }}</span>
                <UiButton variant="ghost" size="xs" type="button" :disabled="pickingFolders || saving" @click="addReadOnlyFolders">
                  <UiIcon name="plus" />{{ $t('chatUi.workspaceAddFolders') }}
                </UiButton>
              </div>
              <div v-for="path in draft.readOnlyWorkspaceRoots" :key="path" class="st-folder-row">
                <UiIcon name="folder" />
                <bdi dir="ltr">{{ path }}</bdi>
                <UiButton variant="ghost" size="icon-xs" type="button" :disabled="saving"
                  :aria-label="$t('chatUi.workspaceRemoveFolder', { path })" :title="$t('common.remove')" @click="removeReadOnlyFolder(path)">
                  <UiIcon name="x" />
                </UiButton>
              </div>
              <small class="st-model-hint">{{ $t(draft.readOnlyWorkspaceRoots.length || draft.workspaceRoot ? 'settings.scheduledTasks.readOnlyFoldersHint' : 'settings.scheduledTasks.noReadOnlyFolders') }}</small>
            </div>

            <div class="st-retry-block full-span">
              <span class="st-field-label">{{ $t('settings.scheduledTasks.toolPolicy') }}</span>
              <div class="st-tool-policy-options">
                <label
                  v-for="option in toolPolicyOptions"
                  :key="option.value"
                  class="st-check-item"
                  :class="{ active: draft.toolPolicy === option.value }"
                >
                  <UiRadio as-child><input v-model="draft.toolPolicy" type="radio" :value="option.value" /></UiRadio>
                  <span>
                    <strong>{{ $t(option.labelKey) }}</strong>
                    <small>{{ $t(option.detailKey) }}</small>
                  </span>
                </label>
              </div>
            </div>
          </div>

          <div class="st-scope-grid">
            <section class="st-scope-card">
              <div class="st-section-head">
                <h4>{{ $t('settings.scheduledTasks.allowedSkills') }}</h4>
                <span>{{ $t('settings.scheduledTasks.itemCount', { count: draft.selectedSkillIds.length }) }}</span>
              </div>
              <div v-if="skills.length === 0" class="st-empty-inline">{{ $t('settings.scheduledTasks.noSkills') }}</div>
              <label v-for="skill in skills" :key="skill.id" class="st-check-item">
                <UiCheckbox as-child><input v-model="draft.selectedSkillIds" type="checkbox" :value="skill.id" /></UiCheckbox>
                <span>
                  <strong>{{ skillLabel(skill) }}</strong>
                  <small>{{ skill.description || skill.id }}</small>
                </span>
              </label>
            </section>

            <section class="st-scope-card">
              <div class="st-section-head">
                <h4>{{ $t('settings.scheduledTasks.allowedMcp') }}</h4>
                <span>{{ $t('settings.scheduledTasks.itemCount', { count: draft.selectedMcpServerIds.length }) }}</span>
              </div>
              <div v-if="mcpServers.length === 0" class="st-empty-inline">{{ $t('settings.scheduledTasks.noMcp') }}</div>
              <label v-for="server in mcpServers" :key="server.id" class="st-check-item">
                <UiCheckbox as-child><input v-model="draft.selectedMcpServerIds" type="checkbox" :value="server.id" /></UiCheckbox>
                <span>
                  <strong>{{ server.name }}</strong>
                  <small>{{ server.id }} · {{ server.enabled ? $t('settings.scheduledTasks.enabled') : $t('settings.scheduledTasks.disabled') }}</small>
                </span>
              </label>
            </section>
          </div>

          <div class="st-editor-actions">
            <UiButton variant="ghost" size="sm" class="st-ghost-btn" type="button" @click="cancelEdit">{{ $t('common.cancel') }}</UiButton>
            <UiButton variant="default" size="sm" class="st-primary-btn" type="button" @click="saveDraft" :disabled="saving || pickingFolders">
              {{ saving ? $t('common.saving') : $t('settings.scheduledTasks.saveTask') }}
            </UiButton>
          </div>
        </section>
      </div>

      <div v-else-if="selectedTask" class="st-detail">
        <div class="st-detail-tabs">
          <UiButton variant="secondary" size="sm"
            type="button"
            class="st-detail-tab"
            :class="{ active: activeDetailTab === 'details' }"
            @click="activeDetailTab = 'details'"
          >
            {{ $t('settings.scheduledTasks.detailsTab') }}
          </UiButton>
          <UiButton variant="secondary" size="sm"
            type="button"
            class="st-detail-tab"
            :class="{ active: activeDetailTab === 'logs' }"
            @click="activeDetailTab = 'logs'"
          >
            {{ $t('settings.scheduledTasks.logsTab') }}<span v-if="selectedTaskReports.length > 0" class="st-detail-tab-count">{{ selectedTaskReports.length }}</span>
          </UiButton>
        </div>

        <section v-show="activeDetailTab === 'details'" class="st-summary-card">
          <div class="st-detail-runway" :class="statusClass(selectedTask.lastStatus)">
            <div class="st-detail-runway-copy">
              <span>{{ $t('settings.scheduledTasks.nextRunTitle') }}</span>
              <strong>{{ formatRelativeRun(selectedTask.retryScheduledAt || selectedTask.nextRunAt) }}</strong>
              <small>{{ formatTimestamp(selectedTask.retryScheduledAt || selectedTask.nextRunAt) }}</small>
            </div>
            <span class="st-status-pill" :class="statusClass(selectedTask.lastStatus)">{{ statusLabel(selectedTask.lastStatus) }}</span>
          </div>
          <div class="st-section-head">
            <h4>{{ $t('settings.scheduledTasks.overview') }}</h4>
            <span>{{ selectedTask.createdBy === 'ai' ? $t('settings.scheduledTasks.createdByAi') : $t('settings.scheduledTasks.createdByManual') }}</span>
          </div>
          <div class="st-metrics-grid">
            <div class="st-metric">
              <span>{{ $t('settings.scheduledTasks.lastRunLabel') }}</span>
              <strong>{{ formatTimestamp(selectedTask.lastRunAt) }}</strong>
            </div>
            <div class="st-metric">
              <span>{{ $t('settings.scheduledTasks.retryPolicy') }}</span>
              <strong>{{ $t('settings.scheduledTasks.retryPolicyValue', { retries: selectedTask.retryPolicy.maxRetries, minutes: selectedTask.retryPolicy.retryDelayMinutes }) }}</strong>
            </div>
            <div class="st-metric">
              <span>{{ $t('settings.scheduledTasks.taskModelTitle') }}</span>
              <strong>{{ taskModelLabel(selectedTask) }}</strong>
            </div>
          </div>
          <div class="st-summary-block">
            <strong>{{ $t('settings.scheduledTasks.taskPromptTitle') }}</strong>
            <div class="st-prompt-md markdown-body" v-html="renderMarkdown(selectedTask.prompt)"></div>
          </div>
          <div class="st-section-head st-resources-head">
            <h4>{{ $t('settings.scheduledTasks.resourcesTitle') }}</h4>
            <span>{{ selectedTask.selectedSkillIds.length }} Skill · {{ selectedTask.selectedMcpServerIds.length }} MCP</span>
          </div>
          <div class="st-scope-summary-grid">
            <div class="st-summary-block">
              <strong>{{ $t('settings.scheduledTasks.skillLimit') }}</strong>
              <div class="st-tag-list">
                <span v-for="skillId in selectedTask.selectedSkillIds" :key="skillId" class="st-tag">{{ skillNameMap.get(skillId) || skillId }}</span>
                <span v-if="selectedTask.selectedSkillIds.length === 0" class="st-empty-inline">{{ $t('settings.scheduledTasks.unlimited') }}</span>
              </div>
            </div>
            <div class="st-summary-block">
              <strong>{{ $t('settings.scheduledTasks.mcpLimit') }}</strong>
              <div class="st-tag-list">
                <span v-for="serverId in selectedTask.selectedMcpServerIds" :key="serverId" class="st-tag">{{ mcpNameMap.get(serverId) || serverId }}</span>
                <span v-if="selectedTask.selectedMcpServerIds.length === 0" class="st-empty-inline">{{ $t('settings.scheduledTasks.unlimited') }}</span>
              </div>
            </div>
            <div class="st-summary-block">
              <strong>{{ $t('settings.scheduledTasks.toolPolicy') }}</strong>
              <p>{{ selectedTask.toolPolicy === 'autoApprove' ? $t('settings.scheduledTasks.toolPolicySummaryAutoApprove') : $t('settings.scheduledTasks.toolPolicySummaryStandard') }}</p>
            </div>
            <div class="st-summary-block full-span">
              <strong>{{ $t('settings.scheduledTasks.workFolder') }}</strong>
              <div v-if="selectedTask.workspaceRoot" class="st-folder-row">
                <UiIcon name="folder" /><bdi dir="ltr">{{ selectedTask.workspaceRoot }}</bdi>
              </div>
              <p v-else>{{ $t('settings.scheduledTasks.noWorkFolder') }}</p>
            </div>
            <div class="st-summary-block full-span">
              <strong>{{ $t('settings.scheduledTasks.readOnlyFolders') }}</strong>
              <div v-for="path in selectedTask.readOnlyWorkspaceRoots" :key="path" class="st-folder-row">
                <UiIcon name="folder" /><bdi dir="ltr">{{ path }}</bdi>
              </div>
              <p v-if="!selectedTask.readOnlyWorkspaceRoots?.length">{{ $t(selectedTask.workspaceRoot ? 'settings.scheduledTasks.noExtraFolders' : 'settings.scheduledTasks.noReadOnlyFolders') }}</p>
            </div>
          </div>
        </section>

        <section v-show="activeDetailTab === 'logs'" class="st-report-card">
          <div class="st-section-head">
            <h4>{{ $t('settings.scheduledTasks.logsTab') }}</h4>
            <span>{{ $t('settings.scheduledTasks.recordCount', { count: selectedTaskReports.length }) }}</span>
          </div>
          <div class="st-report-scroll">
            <div v-if="selectedTaskReports.length === 0" class="st-report-empty">
              <span>◷</span>
              <strong>{{ $t('settings.scheduledTasks.noReports') }}</strong>
              <p>{{ $t('settings.scheduledTasks.runHistoryEmpty') }}</p>
            </div>
            <UiButton variant="ghost" size="row"
              v-for="{ report, preview } in selectedTaskReports"
              :key="report.id"
              type="button"
              class="st-report-item"
              :class="[reportStatusClass(report.status), { 'is-selected': activeReportId === report.id }]"
              :aria-pressed="activeReportId === report.id"
              @click="openReport(report.id)"
            >
              <span class="st-report-status-icon"><UiIcon :name="runStatusIcons[report.status]" /></span>
              <span class="st-report-item-content">
                <span class="st-report-item-top">
                  <strong>{{ runStatusLabel(report.status) }}</strong>
                  <time :datetime="report.startedAt">{{ formatTimestamp(report.startedAt) }}</time>
                </span>
                <span v-if="preview" class="st-report-preview">{{ preview }}</span>
                <span class="st-report-item-meta">
                  <span class="st-report-run-meta">
                    <span>{{ report.trigger === 'manual' ? $t('settings.scheduledTasks.manualTrigger') : $t('settings.scheduledTasks.scheduledTrigger') }}</span>
                    <span aria-hidden="true">·</span>
                    <span>{{ $t('settings.scheduledTasks.attemptCount', { count: report.attempt }) }}</span>
                  </span>
                  <span class="st-report-open">{{ $t('settings.scheduledTasks.viewReport') }}<UiIcon name="arrow-right" /></span>
                </span>
              </span>
            </UiButton>
          </div>
        </section>
      </div>

      <div v-else class="st-onboarding">
        <div class="st-onboarding-art" aria-hidden="true">
          <span class="st-onboarding-ring ring-one"></span>
          <span class="st-onboarding-ring ring-two"></span>
          <span class="st-onboarding-core">
            <svg viewBox="0 0 32 32" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round">
              <circle cx="15" cy="16" r="8.5" />
              <path d="M15 10.5V16l3.6 2.2" />
              <path d="m25.2 4.2.8 2.3 2.3.8-2.3.8-.8 2.3-.8-2.3-2.3-.8 2.3-.8.8-2.3Z" fill="currentColor" stroke="none" />
            </svg>
          </span>
        </div>
        <span class="st-onboarding-kicker">{{ $t('settings.scheduledTasks.heroEyebrow') }}</span>
        <h3>{{ tasks.length === 0 ? $t('settings.scheduledTasks.emptyPageTitle') : $t('settings.scheduledTasks.emptySelectionTitle') }}</h3>
        <p>{{ tasks.length === 0 ? $t('settings.scheduledTasks.emptyPageDescription') : $t('settings.scheduledTasks.emptySelectionDescription') }}</p>
        <div class="st-onboarding-points">
          <span>{{ $t('settings.scheduledTasks.modeDaily') }}</span>
          <span>{{ $t('settings.scheduledTasks.retryTitle') }}</span>
          <span>{{ $t('settings.scheduledTasks.logsTab') }}</span>
        </div>
        <UiButton variant="default" size="sm" v-if="tasks.length === 0" class="st-primary-btn st-onboarding-cta" type="button" @click="startAdd">
          ＋ {{ $t('settings.scheduledTasks.createTask') }}
        </UiButton>
        <small v-if="tasks.length === 0">{{ $t('settings.scheduledTasks.emptyPageHint') }}</small>
      </div>
    </section>

    <ScheduledTaskReportPanel
      v-if="activeReport"
      :key="activeReport.id"
      :report="activeReport"
      :can-check-permissions="canCheckPermissions"
      @check-permissions="checkTaskPermissions"
      @close="closeReportPanel"
    />
    </div>
  </div>
</template>

<style scoped>
@reference '../../../tailwind.css';

.st-root {
  --app-main-surface: var(--ui-content-surface);
  --ui-surface: var(--ui-content-surface);
  --app-panel: var(--ui-content-surface);
  --app-panel-strong: var(--ui-content-surface);
  display: grid;
  grid-template-columns: minmax(248px, 284px) minmax(0, 1fr);
  height: 100%;
  min-height: 0;
  overflow: hidden;
  @apply [background:var(--app-main-surface)];
}

.st-root * {
  box-sizing: border-box;
  min-width: 0;
}

.st-sidebar {
  display: flex;
  flex-direction: column;
  gap: 10px;
  padding: 14px;
  border-right: 0;
  overflow-y: auto;
}

.st-main {
  flex: 1;
  min-width: 0;
  min-height: 0;
  display: flex;
  flex-direction: column;
  gap: 12px;
  padding: 16px 18px;
  overflow-y: auto;
  container-type: inline-size;
}

.st-sidebar-header,
.st-main-header,
.st-section-head,
.st-task-card-top {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: 12px;
  flex-wrap: wrap;
}

.st-main-actions {
  display: flex;
  flex-wrap: wrap;
  justify-content: flex-end;
  gap: 7px;
}

.st-sidebar-header .st-primary-btn {
  flex: 0 0 auto;
}

.st-sidebar-header h3,
.st-main-header h3,
.st-section-head h4,
.st-task-card strong,
.st-metric strong {
  margin: 0;
  @apply text-foreground;
}

/* 分类头：accent 竖条锚点 + 标题/说明基线对齐 */
.st-section-head {
  align-items: center;
}

.st-section-head h4 {
  display: flex;
  align-items: center;
  gap: 8px;
  @apply text-ui-caption font-semibold;
  letter-spacing: normal;
}

.st-section-head h4::before {
  content: '';
  flex: 0 0 auto;
  width: 3px;
  height: 14px;
  @apply rounded-[var(--ui-radius-xs)];
  background: linear-gradient(180deg, #0284c7, #38bdf8);
}

.st-sidebar-header p,
.st-main-header p,
.st-task-card p,
.st-empty-list,
.st-empty-main,
.st-empty-inline,
.st-check-item small,
.st-task-card-meta,
.st-metric span,
.st-summary-block p {
  margin: 0;
  @apply text-(--app-text-soft) text-ui-caption;
  line-height: 1.55;
}

.st-primary-btn,
.st-ghost-btn,
.st-danger-btn,
.st-task-card,
.st-tag.removable {
  transition: border-color 0.12s ease, background 0.12s ease, color 0.12s ease;
}

.st-primary-btn,
.st-ghost-btn,
.st-danger-btn {
  display: inline-flex;
  @apply cursor-pointer whitespace-nowrap;
}

.st-feedback,
.st-empty-main,
.st-empty-list,
.st-editor-card,
.st-summary-card,
.st-report-card {
  @apply rounded-sm;
  border: 0;
  background: rgba(255, 255, 255, 0.04);
  backdrop-filter: none;
}

.st-feedback,
.st-empty-main,
.st-empty-list {
  padding: 12px 14px;
}

.st-feedback {
  margin: 0;
  @apply text-[#075985];
  background: rgba(14, 165, 233, 0.12);
  border-color: rgba(14, 165, 233, 0.24);
}

.st-task-card {
  width: 100%;
  padding: 11px 12px;
  @apply cursor-pointer;
}

.st-status-pill,
.st-tag {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  padding: 4px 10px;
}

.st-status-pill.is-completed {
  @apply text-[#166534];
  background: rgba(34, 197, 94, 0.12);
}

.st-status-pill.is-failed {
  @apply text-[#b91c1c];
  background: rgba(239, 68, 68, 0.12);
}

.st-status-pill.is-retrying {
  @apply text-[#92400e];
  background: rgba(250, 204, 21, 0.16);
}

.st-status-pill.is-running {
  @apply text-[#155e75];
  background: rgba(45, 212, 191, 0.15);
}

.st-status-pill.is-idle {
  @apply text-(--app-text-soft);
}

.st-task-card-meta {
  display: flex;
  flex-wrap: wrap;
  gap: 10px;
  margin-top: 10px;
}

.st-task-card-meta.muted {
  margin-top: 8px;
}

.st-editor-layout,
.st-scope-grid,
.st-scope-summary-grid,
.st-metrics-grid,
.st-form-grid {
  display: grid;
  gap: 12px;
}

.st-editor-layout {
  grid-template-columns: minmax(0, 1fr);
  align-items: start;
}

.st-detail {
  display: flex;
  flex-direction: column;
  gap: 12px;
  min-height: 0;
}

.st-detail-tabs {
  display: flex;
  gap: 6px;
  padding: 4px;
  @apply rounded-[var(--ui-radius-control)];
  border: 0;
  background: rgba(255, 255, 255, 0.03);
}

.st-detail-tab {
  position: relative;
  flex: 1 1 0;
  display: inline-flex;
  @apply cursor-pointer;
  transition: border-color 0.12s ease, background 0.12s ease, color 0.12s ease;
}

.st-detail-tab:hover {
  @apply text-foreground;
}

.st-detail-tab.active {
  @apply text-[#f8fbff];
}

.st-detail-tab-count {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  min-width: 18px;
  height: 18px;
  padding: 0 5px;
  @apply rounded-[999px]; corner-shape: round;
  background: rgba(255, 255, 255, 0.18);
  @apply text-ui-caption;
  line-height: 1;
}

.st-form-grid,
.st-metrics-grid {
  grid-template-columns: repeat(auto-fit, minmax(220px, 1fr));
}

.st-scope-grid,
.st-scope-summary-grid {
  grid-template-columns: repeat(auto-fit, minmax(240px, 1fr));
}

.st-editor-card,
.st-summary-card,
.st-report-card,
.st-scope-card {
  padding: 14px;
}

.st-editor-card,
.st-summary-card,
.st-report-card {
  display: flex;
  flex-direction: column;
  gap: 12px;
}

.st-editor-card.ai-card {
  position: static;
}

.st-section-head span {
  @apply text-(--app-text-faint) text-ui-caption;
  line-height: 1.4;
  @apply text-right;
}

.full-span {
  grid-column: 1 / -1;
}

.st-field {
  display: flex;
  flex-direction: column;
  gap: 8px;
  @apply text-ui-caption text-foreground;
}

.st-field-label {
  display: flex;
  align-items: center;
  gap: 7px;
  margin-bottom: 10px;
  @apply text-ui-caption font-semibold;
  letter-spacing: normal;
  @apply text-foreground;
}

.st-field-label::before {
  content: '';
  flex: 0 0 auto;
  width: 3px;
  height: 12px;
  @apply rounded-[var(--ui-radius-xs)];
  background: linear-gradient(180deg, #0284c7, #38bdf8);
}

.st-field.checkbox-field {
  flex-direction: row;
  align-items: center;
  gap: 10px;
  align-self: end;
}

.st-field.checkbox-field input,
.st-check-item input {
  flex: 0 0 auto;
  width: 16px;
  margin-top: 2px;
}

.st-field input,
.st-field select,
.st-textarea {
  width: 100%;
  box-sizing: border-box;
}

.st-textarea {
  resize: vertical;
}

.st-date-row,
.st-editor-actions {
  display: flex;
  align-items: center;
  gap: 10px;
  flex-wrap: wrap;
}

.st-date-row {
  margin-top: 8px;
}

.st-date-row input {
  flex: 1 1 220px;
}

.st-schedule-block {
  min-width: 0;
}

.st-interval-fields,
.st-retry-fields {
  display: grid;
  grid-template-columns: minmax(0, 1fr);
  gap: 10px;
}

.st-interval-row {
  display: grid;
  grid-template-columns: minmax(0, 1fr);
  gap: 10px;
  align-items: end;
}

.st-interval-row.has-custom {
  grid-template-columns: minmax(0, 1fr) minmax(96px, 132px);
}

.st-retry-block {
  padding: 12px;
  @apply rounded-sm;
  border: 0;
  background: rgba(255, 255, 255, 0.025);
}

.st-model-bar {
  display: flex;
  gap: 6px;
  align-items: center;
}

.st-model-bar .st-model-picker {
  flex: 1 1 auto;
  min-width: 0;
}

/* 触发器占满剩余宽度，与上下任务卡片对齐；高度与新建按钮一致。 */
.st-model-bar :deep(.provider-model-trigger) {
  width: 100%;
  max-width: none;
  height: 30px;
  padding: 0 10px;
}

.st-add-btn {
  flex: 0 0 auto;
  padding: 5px 10px;
  @apply text-ui-caption whitespace-nowrap;
}

.st-model-hint {
  display: block;
  @apply text-ui-caption;
  opacity: 0.65;
  line-height: 1.5;
}

.st-mode-grid,
.st-schedule-panel,
.st-weekday-grid {
  display: grid;
  gap: 10px;
}

.st-mode-grid {
  grid-template-columns: repeat(auto-fit, minmax(104px, 1fr));
}

.st-mode-option,
.st-weekday-chip {
  @apply cursor-pointer;
  transition: border-color 0.12s ease, background 0.12s ease, color 0.12s ease;
}

.st-mode-option {
  min-height: 56px;
  padding: 9px 10px;
}

.st-mode-option strong,
.st-mode-option span {
  display: block;
}

.st-mode-option strong {
  margin-bottom: 4px;
  @apply text-ui-caption;
}

.st-mode-option span {
  @apply text-(--app-text-faint) text-ui-caption;
  line-height: 1.35;
}

.st-mode-option.active,
.st-weekday-chip.active {
  @apply text-ui-accent;
}

.st-schedule-panel {
  grid-template-columns: repeat(auto-fit, minmax(220px, 1fr));
  align-items: end;
  margin-top: 10px;
  padding: 12px;
  @apply rounded-sm;
  border: 0;
  background: rgba(255, 255, 255, 0.025);
}

.st-schedule-panel.is-interval {
  grid-template-columns: minmax(0, 1fr);
}

.st-weekday-grid {
  grid-template-columns: repeat(auto-fit, minmax(64px, 1fr));
}

.st-weekday-chip {
  min-height: 34px;
  padding: 7px 8px;
}

.st-check-item {
  display: flex;
  align-items: flex-start;
  gap: 10px;
  padding: 10px 0;
  border-bottom: 0;
}

.st-tool-policy-options {
  display: grid;
  gap: 8px;
  margin-top: 10px;
}

.st-tool-policy-options .st-check-item {
  padding: 10px;
  border: 0;
  @apply rounded-sm;
  background: rgba(255, 255, 255, 0.03);
  @apply cursor-pointer;
}

.st-tool-policy-options .st-check-item.active {
  border-color: rgba(14, 165, 233, 0.55);
  background: rgba(14, 165, 233, 0.08);
}

.st-check-item:last-child {
  border-bottom: 0;
}

.st-check-item span {
  display: flex;
  flex-direction: column;
  gap: 4px;
  overflow-wrap: anywhere;
}

.st-tag-list {
  display: flex;
  flex-wrap: wrap;
  gap: 8px;
  margin-top: 10px;
}

.st-tag.removable {
  @apply cursor-pointer;
}

.st-summary-block,
.st-metric,
.st-scope-card {
  @apply rounded-sm;
  border: 0;
  background: rgba(255, 255, 255, 0.03);
}

.st-scope-card {
  max-height: 260px;
  overflow-y: auto;
}

.st-summary-block,
.st-metric {
  padding: 12px;
}

.st-summary-block pre {
  margin: 10px 0 0;
  white-space: pre-wrap;
  word-break: break-word;
  @apply text-foreground text-ui-caption;
  line-height: 1.6;
}

.st-prompt-md {
  margin-top: 10px;
  padding: 12px 14px;
  @apply rounded-sm;
  border: 0;
  background: rgba(255, 255, 255, 0.025);
  @apply text-foreground text-ui-caption;
  line-height: 1.6;
  overflow-x: auto;
}

@container (min-width: 1080px) {
  .st-editor-layout {
    grid-template-columns: minmax(0, 0.9fr) minmax(480px, 1fr);
  }
}

@media (max-width: 880px) {
  .st-root {
    grid-template-columns: 1fr;
  }

  .st-sidebar {
    border-right: 0;
    border-bottom: 0;
    max-height: 240px;
  }

  .st-form-grid,
  .st-metrics-grid,
  .st-scope-grid,
  .st-scope-summary-grid,
  .st-interval-row {
    grid-template-columns: 1fr;
  }
}

.st-root .st-filter-row[data-slot="button-group"] { display:flex; width:100%; gap:2px; }
.st-root .st-filter-row[data-slot="button-group"] > button { flex:1 1 0; padding:0 6px; }
/* The workbench reads as one inset surface with breathing room. */
.st-root .st-main {
  margin: 12px;
  padding: 18px;
  border-radius: var(--ui-radius-card);
  background: var(--ui-content-inset);
}
.st-root .st-main .st-onboarding {
  background: transparent;
  border-radius: 0;
}
</style>

<style scoped>
@reference '../../../tailwind.css';

/* Final cascade: keep the compact workspace authoritative. */
.st-root .st-hero {
  align-items: center;
  gap: 14px;
  padding: 10px 18px;
  @apply [background:var(--app-panel)];
}

.st-root .st-hero-copy {
  flex: 1;
  flex-direction: row;
  align-items: center;
  flex-wrap: wrap;
  gap: 8px 14px;
  max-width: none;
}

.st-root .st-hero h2 {
  margin: 0;
  @apply text-ui-body;
  font-weight: 650;
  letter-spacing: normal;
  line-height: 1.2;
}

.st-root .st-hero-copy > p {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 5px;
  max-width: none;
  margin: 0;
  @apply text-(--app-text-faint) text-ui-caption;
  line-height: 1.3;
}

.st-root .st-hero-meta {
  gap: 7px;
  margin: 0 0 0 auto;
  flex-wrap: nowrap;
}

.st-root .st-hero-actions {
  padding: 0;
}

.st-root .st-body {
  grid-template-columns: minmax(300px, 340px) minmax(0, 1fr);
  gap: 0;
  padding: 0;
}

.st-root .st-sidebar {
  gap: 8px;
  padding: 10px 12px;
  border: 0;
  border-right: 0;
  border-radius: 0;
  @apply [background:var(--app-panel)];
  box-shadow: none;
}

.st-root .st-sidebar-header {
  align-items: center;
  padding: 2px 2px 4px;
}

.st-root .st-sidebar-header h3 {
  margin: 0;
  @apply text-ui-caption;
}

.st-root .st-sidebar-header p {
  display: none;
}

.st-root .st-filter-row {
  gap: 2px;
  padding: 0;
  border: 0;
  background: transparent;
}

.st-root .st-filter-chip {
  min-height: 24px;
  padding: 2px 5px;
}

.st-root .st-task-list {
  gap: 1px;
  margin: 0 -4px;
  padding: 0 4px 4px;
}

.st-root .st-task-card {
  padding: 9px 9px 8px 13px;
}

.st-root .st-task-card strong {
  @apply text-ui-caption;
}

.st-root .st-task-schedule {
  margin-top: 4px;
  @apply text-ui-caption;
}

.st-root .st-main {
  padding: 13px 18px;
  border: 0;
  border-radius: 0;
  @apply [background:var(--app-main-surface)];
}

.st-root .st-main-header {
  gap: 12px;
  padding-bottom: 9px;
}

.st-root .st-main-header h3 {
  margin-top: 0;
  @apply text-ui-section;
  font-weight: 650;
  line-height: 1.25;
}

.st-root .st-main-header p {
  margin-top: 2px;
  @apply text-ui-caption;
  line-height: 1.4;
}

.st-root .st-main-actions {
  gap: 5px;
}

.st-root .st-detail {
  gap: 8px;
}

.st-root .st-detail-tabs {
  padding: 2px;
  @apply rounded-sm;
}

.st-root .st-summary-card,
.st-root .st-report-card {
  gap: 9px;
  padding: 12px;
  @apply rounded-[var(--ui-radius-control)];
}

.st-root .st-detail-runway {
  padding: 9px 12px;
  @apply rounded-[var(--ui-radius-control)];
}

.st-root .st-detail-runway-copy {
  flex-direction: row;
  align-items: baseline;
  gap: 8px;
}

.st-root .st-detail-runway-copy span {
  @apply text-ui-caption;
}

.st-root .st-detail-runway-copy strong {
  @apply text-ui-body;
  letter-spacing: normal;
}

.st-root .st-detail-runway-copy small {
  @apply text-ui-caption;
}

.st-root .st-status-pill {
  padding: 3px 8px;
  @apply text-ui-caption;
}

.st-root .st-metrics-grid {
  grid-template-columns: repeat(3, minmax(0, 1fr));
  gap: 0;
  overflow: hidden;
  border: 0;
  @apply rounded-[var(--ui-radius-control)];
}

.st-root .st-metric {
  gap: 2px;
  padding: 7px 9px;
  border: 0;
  border-right: 0;
  border-radius: 0;
  background: transparent;
}

.st-root .st-metric:last-child {
  border-right: 0;
}

.st-root .st-section-head h4 {
  @apply text-ui-caption;
}

.st-root .st-section-head > span {
  @apply text-ui-caption;
}

.st-root .st-summary-block {
  padding: 8px 10px;
  @apply rounded-sm;
}

.st-root .st-summary-block > strong {
  margin-bottom: 3px;
  @apply text-ui-caption;
}

.st-root .st-prompt-md {
  padding: 8px 10px;
  @apply text-ui-caption;
  line-height: 1.55;
}

.st-root .st-scope-summary-grid {
  gap: 6px;
}

.st-root .st-editor-layout {
  grid-template-columns: minmax(0, 1fr);
  gap: 10px;
}

.st-root .st-editor-card {
  gap: 11px;
  padding: 13px;
  @apply rounded-[var(--ui-radius-control)];
}

.st-root .st-form-grid {
  gap: 10px;
}

.st-root .st-mode-option {
  min-height: 62px;
  padding: 8px;
}

.st-root .st-schedule-panel,
.st-root .st-retry-block {
  padding: 9px;
}

.st-root .st-scope-card {
  max-height: 196px;
  padding: 9px;
}

.st-root .st-body.is-editing {
  display: block;
}

.st-root .st-body.is-editing .st-sidebar {
  display: none;
}

.st-root .st-body.is-editing .st-main {
  height: 100%;
}

.st-root .st-body.is-editing .st-editor-layout {
  grid-template-columns: minmax(0, 1fr);
  width: 100%;
  max-width: 1240px;
  margin: 0 auto;
}

.st-root .st-body.is-editing .st-editor-layout > .st-editor-card.ai-card {
  position: static;
  order: -1;
}

@media (max-width: 1080px) {
  .st-root .st-hero-meta {
    flex-wrap: wrap;
    margin-left: 0;
  }

  .st-root .st-hero-copy {
    flex-direction: column;
    align-items: flex-start;
  }

  .st-root .st-hero {
    align-items: flex-start;
  }
}

@media (max-width: 980px) {
  .st-root .st-body {
    grid-template-columns: 1fr;
    overflow-y: auto;
  }

  .st-root .st-sidebar {
    max-height: 250px;
    border-right: 0;
    border-bottom: 0;
  }

  .st-root .st-main {
    min-height: 420px;
  }

  .st-root .st-metrics-grid {
    grid-template-columns: repeat(auto-fit, minmax(120px, 1fr));
  }
}

@media (max-width: 760px) {
  .st-root .st-hero {
    padding: 9px 12px;
  }

  .st-root .st-main {
    padding: 11px 12px;
  }

  .st-root .st-form-grid,
  .st-root .st-scope-grid,
  .st-root .st-interval-fields,
  .st-root .st-retry-fields,
  .st-root .st-mode-grid {
    grid-template-columns: 1fr;
  }
}
/* The workbench reads as one inset surface with breathing room. */
.st-root .st-main {
  margin: 12px;
  padding: 18px;
  border-radius: var(--ui-radius-card);
  background: var(--ui-content-inset);
}
.st-root .st-main .st-onboarding {
  background: transparent;
  border-radius: 0;
}
</style>

<style scoped>
@reference '../../../tailwind.css';

/* ── Compact workspace pass (ZCode-like density) ────────────────────── */
.st-root .st-hero {
  align-items: center;
  gap: 14px;
  padding: 10px 18px;
  @apply [background:var(--app-panel)];
}

.st-root .st-hero::after,
.st-root .st-hero-orb,
.st-root .st-hero-kicker {
  display: none;
}

.st-root .st-hero-copy {
  flex: 1;
  flex-direction: row;
  align-items: center;
  flex-wrap: wrap;
  gap: 8px 14px;
  max-width: none;
}

.st-root .st-hero h2 {
  margin: 0;
  @apply text-ui-body;
  font-weight: 650;
  letter-spacing: normal;
  line-height: 1.2;
}

.st-root .st-hero-copy > p {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 5px;
  max-width: none;
  margin: 0;
  @apply text-(--app-text-faint) text-ui-caption;
  line-height: 1.3;
}

.st-hero-copy > p span {
  opacity: 0.5;
}

.st-root .st-hero-meta {
  gap: 7px;
  margin: 0 0 0 auto;
  flex-wrap: nowrap;
}

.st-root .st-hero-model-label {
  @apply text-ui-caption;
}

.st-root .st-hero-next {
  min-height: 27px;
  padding: 0 10px;
  @apply text-ui-caption whitespace-nowrap;
}

.st-root .st-hero-actions {
  padding: 0;
}

.st-root .st-stats {
  display: none;
}

.st-root .st-body {
  grid-template-columns: minmax(300px, 340px) minmax(0, 1fr);
  gap: 0;
  padding: 0;
}

.st-root .st-sidebar {
  gap: 8px;
  padding: 10px 12px;
  border: 0;
  border-right: 0;
  border-radius: 0;
  @apply [background:var(--app-panel)];
  box-shadow: none;
}

.st-root .st-sidebar-header {
  align-items: center;
  padding: 2px 2px 4px;
}

.st-root .st-list-kicker {
  display: none;
}

.st-root .st-sidebar-header h3 {
  margin: 0;
  @apply text-ui-caption;
}

.st-root .st-sidebar-header p {
  display: none;
}

.st-root .st-filter-row {
  gap: 2px;
  padding: 0;
  border: 0;
  background: transparent;
}

.st-root .st-filter-chip {
  min-height: 24px;
  padding: 2px 5px;
}

.st-root .st-filter-chip span {
  background: transparent;
}

.st-root .st-task-list {
  gap: 1px;
  margin: 0 -4px;
  padding: 0 4px 4px;
}

.st-root .st-task-card {
  padding: 9px 9px 8px 13px;
}

.st-root .st-task-card strong {
  @apply text-ui-caption;
}

.st-root .st-task-schedule {
  margin-top: 4px;
  @apply text-ui-caption;
}

.st-task-card-footer {
  margin-top: 5px;
}

.st-root .st-main {
  padding: 13px 18px;
  border: 0;
  border-radius: 0;
  @apply [background:var(--app-main-surface)];
}

.st-root .st-main-header {
  gap: 12px;
  padding-bottom: 9px;
}

.st-root .st-main-kicker {
  display: none;
}

.st-root .st-main-header h3 {
  margin-top: 0;
  @apply text-ui-section;
  font-weight: 650;
  line-height: 1.25;
}

.st-root .st-main-header p {
  margin-top: 2px;
  @apply text-ui-caption;
  line-height: 1.4;
}

.st-root .st-main-actions {
  gap: 5px;
}

.st-root .st-detail {
  gap: 8px;
}

.st-root .st-detail-tabs {
  padding: 2px;
  @apply rounded-sm;
}

.st-root .st-summary-card,
.st-root .st-report-card {
  gap: 9px;
  padding: 12px;
  @apply rounded-[var(--ui-radius-control)];
}

.st-root .st-detail-runway {
  padding: 9px 12px;
  @apply rounded-[var(--ui-radius-control)];
}

.st-detail-runway-copy {
  flex-direction: row;
  align-items: baseline;
  gap: 8px;
}

.st-detail-runway-copy span {
  @apply text-ui-caption;
}

.st-detail-runway-copy strong {
  @apply text-ui-body;
  letter-spacing: normal;
}

.st-detail-runway-copy small {
  @apply text-ui-caption;
}

.st-root .st-status-pill {
  padding: 3px 8px;
  @apply text-ui-caption;
}

.st-root .st-metrics-grid {
  grid-template-columns: repeat(3, minmax(0, 1fr));
  gap: 0;
  overflow: hidden;
  border: 0;
  @apply rounded-[var(--ui-radius-control)];
}

.st-root .st-metric {
  gap: 2px;
  padding: 7px 9px;
  border: 0;
  border-right: 0;
  border-radius: 0;
  background: transparent;
}

.st-root .st-metric:last-child {
  border-right: 0;
}

.st-root .st-metric span {
  @apply text-ui-caption;
}

.st-root .st-metric strong {
  @apply text-ui-caption;
}

.st-root .st-section-head h4 {
  @apply text-ui-caption;
}

.st-root .st-section-head > span {
  @apply text-ui-caption;
}

.st-root .st-summary-block {
  padding: 8px 10px;
  @apply rounded-sm;
}

.st-root .st-summary-block > strong {
  margin-bottom: 3px;
  @apply text-ui-caption;
}

.st-root .st-prompt-md {
  padding: 8px 10px;
  @apply text-ui-caption;
  line-height: 1.55;
}

.st-root .st-scope-summary-grid {
  gap: 6px;
}

.st-root .st-resources-head {
  margin-top: 0;
}

.st-root .st-resources-head h4 {
  @apply text-ui-caption;
}

.st-root .st-editor-layout {
  grid-template-columns: minmax(0, 1fr);
  gap: 10px;
}

.st-body.is-editing {
  display: block;
}

.st-root .st-body.is-editing .st-sidebar {
  display: none;
}

.st-root .st-body.is-editing .st-main {
  height: 100%;
}

.st-root .st-body.is-editing .st-main-header {
  width: 100%;
  max-width: 1240px;
  margin: 0 auto;
}

.st-root .st-body.is-editing .st-editor-layout {
  grid-template-columns: minmax(0, 1fr);
  width: 100%;
  max-width: 1240px;
  margin: 0 auto;
}

.st-root .st-body.is-editing .st-editor-layout > .st-editor-card.ai-card {
  position: static;
  order: -1;
}

.st-root .st-editor-card {
  gap: 11px;
  padding: 13px;
  @apply rounded-[var(--ui-radius-control)];
}

.st-root .st-form-grid {
  gap: 10px;
}

.st-root .st-mode-option {
  min-height: 62px;
  padding: 8px;
}

.st-root .st-schedule-panel,
.st-root .st-retry-block {
  padding: 9px;
}

.st-root .st-scope-card {
  max-height: 196px;
  padding: 9px;
}

@media (max-width: 1080px) {
  .st-root .st-hero-meta {
    flex-wrap: wrap;
    margin-left: 0;
  }

  .st-root .st-hero-copy {
    flex-direction: column;
    align-items: flex-start;
  }

  .st-root .st-hero {
    align-items: flex-start;
  }
}

@media (max-width: 980px) {
  .st-root .st-body {
    grid-template-columns: 1fr;
    overflow-y: auto;
  }

  .st-root .st-sidebar {
    max-height: 250px;
    border-right: 0;
    border-bottom: 0;
  }

  .st-root .st-main {
    min-height: 420px;
  }

  .st-root .st-metrics-grid {
    grid-template-columns: repeat(auto-fit, minmax(120px, 1fr));
  }
}

@media (max-width: 760px) {
  .st-root .st-hero {
    padding: 9px 12px;
  }

  .st-root .st-hero-actions {
    width: auto;
  }

  .st-root .st-hero-create {
    width: auto;
  }

  .st-root .st-main {
    padding: 11px 12px;
  }

  .st-root .st-form-grid,
  .st-root .st-scope-grid,
  .st-root .st-interval-fields,
  .st-root .st-retry-fields,
  .st-root .st-mode-grid {
    grid-template-columns: 1fr;
  }
}
/* The workbench reads as one inset surface with breathing room. */
.st-root .st-main {
  margin: 12px;
  padding: 18px;
  border-radius: var(--ui-radius-card);
  background: var(--ui-content-inset);
}
.st-root .st-main .st-onboarding {
  background: transparent;
  border-radius: 0;
}
</style>

<style scoped>
@reference '../../../tailwind.css';

/* ── Automation workbench ───────────────────────────────────────────── */
.st-root {
  display: flex;
  flex-direction: column;
  height: 100%;
  min-height: 0;
  overflow: hidden;
  @apply text-foreground;
  background:
    var(--ui-surface);
}

.st-root :focus-visible {
  outline: 2px solid color-mix(in srgb, var(--app-accent) 72%, transparent);
  outline-offset: 2px;
}

.st-root .st-hero {
  position: relative;
  flex: 0 0 auto;
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: 24px;
  padding: 22px 26px 34px;
  overflow: hidden;
  border-bottom: 0;
  background:
    var(--ui-surface);
}

.st-hero::after {
  content: '';
  position: absolute;
  inset: 0;
  pointer-events: none;
  background-image:
    linear-gradient(color-mix(in srgb, var(--app-border) 66%, transparent) 1px, transparent 1px),
    linear-gradient(90deg, color-mix(in srgb, var(--app-border) 66%, transparent) 1px, transparent 1px);
  background-size: 30px 30px;
  mask-image: linear-gradient(180deg, rgba(0, 0, 0, 0.55), transparent 86%);
}

.st-hero-orb {
  position: absolute;
  top: -170px;
  right: 4%;
  width: 390px;
  height: 390px;
  @apply rounded-[50%]; corner-shape: round;
  pointer-events: none;
  background: radial-gradient(circle, var(--app-accent-glow), transparent 66%);
  filter: blur(8px);
}

.st-hero-copy {
  position: relative;
  z-index: 1;
  display: flex;
  flex-direction: column;
  align-items: flex-start;
  max-width: 760px;
}

.st-hero-kicker {
  display: inline-flex;
  align-items: center;
  gap: 7px;
  @apply text-(--app-accent-strong);
  font-family: var(--font-ui);
  @apply text-ui-caption font-bold;
  letter-spacing: normal;
  font-variant-numeric: tabular-nums;
}

.st-hero-spark {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 18px;
  height: 18px;
  @apply rounded-[var(--ui-radius-sm)] text-(--app-text-strong) [background:var(--app-sig)];
  box-shadow: none;
  @apply text-ui-caption;
}

.st-hero h2 {
  margin: 9px 0 0;
  @apply text-(--app-text-strong);
  font-size: clamp(1.55rem, 2.4vw, 2rem);
  font-weight: 650;
  letter-spacing: normal;
  line-height: 1.1;
}

.st-hero-copy > p {
  max-width: 640px;
  margin: 8px 0 0;
  @apply text-muted-foreground text-ui-caption;
  line-height: 1.6;
}

.st-hero-meta {
  display: flex;
  align-items: center;
  gap: 10px;
  flex-wrap: wrap;
  margin-top: 14px;
}

.st-hero-model-label {
  @apply text-(--app-text-faint) text-ui-caption font-semibold;
  letter-spacing: normal;
}

.st-hero-next {
  display: inline-flex;
  align-items: center;
  gap: 7px;
  min-height: 30px;
  padding: 0 12px;
  border: 0;
  @apply rounded-[999px] text-(--app-text-soft); corner-shape: round;
  background: color-mix(in srgb, var(--app-success-soft) 58%, transparent);
  @apply text-ui-caption;
}

.st-hero-next.is-muted {
  @apply text-(--app-text-faint);
  border-color: var(--app-border);
  @apply [background:var(--app-panel-muted)];
}

.st-hero-next-dot {
  width: 6px;
  height: 6px;
  @apply rounded-[50%] [background:var(--app-success)]; corner-shape: round;
  box-shadow: none;
}

.st-hero-actions {
  position: relative;
  z-index: 1;
  flex: 0 0 auto;
  padding-top: 4px;
}

.st-root .st-primary-btn,
.st-root .st-ghost-btn,
.st-root .st-danger-btn {
  display: inline-flex;
  @apply whitespace-nowrap cursor-pointer;
  transition: transform 0.14s ease, border-color 0.14s ease, background 0.14s ease, color 0.14s ease, box-shadow 0.14s ease;
}

.st-root .st-primary-btn:hover:not(:disabled) {
  transform: translateY(-1px);
}

.st-root .st-primary-btn:disabled {
  @apply cursor-default;
  opacity: 0.55;
}

.st-root .st-ghost-btn:hover {
  @apply text-(--app-text-strong);
}

.st-root .st-danger-btn:hover {
  @apply text-(--app-text-strong);
}

.st-hero-create-plus {
  @apply text-ui-body font-normal;
  line-height: 1;
}

.st-root .st-stats {
  position: relative;
  z-index: 2;
  display: grid;
  grid-template-columns: repeat(4, minmax(0, 1fr));
  gap: 10px;
  margin: -17px 24px 0;
}

.st-root .st-stat-card {
  display: flex;
  align-items: flex-start;
  gap: 11px;
  min-height: 86px;
  padding: 14px 15px;
  border: 0;
  @apply rounded-[var(--ui-radius-card)];
  background: color-mix(in srgb, var(--app-panel-strong) 82%, transparent);
  backdrop-filter: none;
}

.st-stat-icon {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  flex: 0 0 auto;
  width: 33px;
  height: 33px;
  @apply rounded-[var(--ui-radius-control)] text-(--app-accent-strong) [background:var(--app-accent-soft)];
}

.st-stat-icon :deep(svg) {
  width: 18px;
  height: 18px;
}

.st-stat-icon.is-running {
  @apply text-[#2dd4bf];
  background: rgba(45, 212, 191, 0.12);
}

.st-stat-icon.is-today {
  @apply text-[#fbbf24];
  background: rgba(251, 191, 36, 0.12);
}

.st-stat-icon.is-success {
  @apply text-(--app-success) [background:var(--app-success-soft)];
}

.st-stat-body {
  display: flex;
  flex-direction: column;
  min-width: 0;
  flex: 1;
}

.st-stat-label {
  @apply text-muted-foreground text-ui-caption font-semibold;
  letter-spacing: normal;
}

.st-stat-value {
  display: flex;
  align-items: baseline;
  gap: 3px;
  margin-top: 3px;
  @apply text-(--app-text-strong) text-ui-dialog;
  font-weight: 650;
  letter-spacing: normal;
  line-height: 1.2;
}

.st-stat-value small {
  @apply text-(--app-text-faint) text-ui-caption font-medium;
}

.st-stat-note {
  margin-top: 3px;
  @apply text-(--app-text-faint) text-ui-caption;
}

.st-stat-track {
  display: block;
  width: 100%;
  height: 3px;
  margin-top: 7px;
  overflow: hidden;
  @apply rounded-[999px] [background:var(--app-border)]; corner-shape: round;
}

.st-stat-track i {
  display: block;
  height: 100%;
  border-radius: inherit;
  @apply [background:var(--app-sig)];
  transition: width 0.35s ease;
}

.st-root .st-body {
  flex: 1;
  min-height: 0;
  display: grid;
  grid-template-columns: minmax(286px, 330px) minmax(0, 1fr);
  gap: 14px;
  padding: 14px 24px 22px;
  overflow: hidden;
}

.st-root .st-sidebar {
  display: flex;
  flex-direction: column;
  gap: 9px;
  min-height: 0;
  padding: 14px;
  overflow: hidden;
  border: 0;
  @apply rounded-lg [background:var(--app-panel)];
  box-shadow: none;
}

.st-root .st-sidebar-header {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: 12px;
  padding: 1px 2px 4px;
}

.st-list-heading {
  display: flex;
  flex-direction: column;
  align-items: flex-start;
}

.st-list-kicker {
  @apply text-(--app-text-faint);
  font-family: var(--font-ui);
  @apply text-ui-caption font-bold;
  letter-spacing: normal;
  font-variant-numeric: tabular-nums;
}

.st-root .st-sidebar-header h3 {
  margin-top: 4px;
  @apply text-(--app-text-strong) text-ui-body;
  font-weight: 650;
  letter-spacing: normal;
}

.st-root .st-sidebar-header p {
  display: -webkit-box;
  margin-top: 3px;
  overflow: hidden;
  @apply text-(--app-text-faint) text-ui-caption;
  line-height: 1.45;
  -webkit-box-orient: vertical;
  -webkit-line-clamp: 2;
}

.st-list-count {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  min-width: 23px;
  height: 23px;
  padding: 0 7px;
  border: 0;
  @apply rounded-[999px] text-muted-foreground [background:var(--app-panel-muted)]; corner-shape: round;
  font-family: var(--font-ui);
  @apply text-ui-caption;
  font-variant-numeric: tabular-nums;
  font-variant-numeric: tabular-nums;
}

.st-search-clear {
  width: 18px;
  @apply cursor-pointer;
}

.st-search-clear:hover {
  @apply text-foreground;
}

.st-root .st-filter-row {
  display: flex;
  gap: 3px;
  padding: 3px;
  border: 0;
  @apply rounded-[var(--ui-radius-control)] [background:var(--app-panel-subtle)];
}

.st-filter-chip {
  flex: 1;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 5px;
  min-height: 26px;
  padding: 3px 6px;
  @apply whitespace-nowrap cursor-pointer;
  transition: background 0.13s ease, color 0.13s ease, border-color 0.13s ease;
}

.st-filter-chip span {
  min-width: 15px;
  padding: 0 4px;
  @apply rounded-[999px] text-(--app-text-faint) [background:var(--app-panel-muted)]; corner-shape: round;
  font-family: var(--font-ui);
  @apply text-ui-caption;
  line-height: 15px;
  @apply text-center;
  font-variant-numeric: tabular-nums;
  font-variant-numeric: tabular-nums;
}

.st-filter-chip:hover {
  @apply text-foreground;
}

.st-filter-chip.active {
  @apply text-(--app-accent-strong);
}

.st-filter-chip.active span {
  @apply text-(--app-accent-strong);
  background: color-mix(in srgb, var(--app-accent) 14%, transparent);
}

.st-root .st-task-list {
  flex: 1;
  min-height: 0;
  display: flex;
  flex-direction: column;
  gap: 3px;
  margin: 0 -5px;
  padding: 3px 5px 6px;
  overflow-y: auto;
}

.st-root .st-task-card {
  position: relative;
  display: block;
  width: 100%;
  padding: 10px 10px 9px 14px;
  @apply cursor-pointer;
  transition: background 0.14s ease, border-color 0.14s ease, transform 0.14s ease;
}

.st-task-rail {
  position: absolute;
  top: 11px;
  bottom: 11px;
  left: 3px;
  width: 2px;
  @apply rounded-[var(--ui-radius-xs)];
  background: transparent;
}

.st-task-rail.is-running,
.st-task-rail.is-retrying {
  background: #2dd4bf;
  box-shadow: none;
}

.st-task-rail.is-completed {
  @apply [background:var(--app-success)];
}

.st-task-rail.is-failed {
  @apply [background:var(--app-danger)];
}

.st-root .st-task-card-top {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  flex-wrap: nowrap;
}

.st-root .st-task-card strong {
  overflow: hidden;
  @apply text-(--app-text-strong) text-ui-caption font-semibold;
  line-height: 1.35;
  @apply text-ellipsis whitespace-nowrap;
}

.st-task-status {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  flex: 0 0 auto;
  @apply text-(--app-text-faint) text-ui-caption font-semibold;
}

.st-task-status::before {
  content: '';
  width: 5px;
  height: 5px;
  @apply rounded-[50%]; corner-shape: round;
  background: currentColor;
}

.st-task-status.is-running,
.st-task-status.is-retrying {
  @apply text-[#2dd4bf];
}

.st-task-status.is-completed {
  @apply text-(--app-success);
}

.st-task-status.is-failed {
  @apply text-(--app-danger);
}

.st-root .st-task-schedule {
  display: flex;
  align-items: center;
  gap: 5px;
  margin-top: 5px;
  overflow: hidden;
  @apply text-muted-foreground text-ui-caption;
  line-height: 1.4;
  @apply text-ellipsis whitespace-nowrap;
}

.st-task-schedule svg {
  width: 12px;
  height: 12px;
  flex: 0 0 auto;
  @apply text-(--app-text-faint);
}

.st-task-card-footer {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  margin-top: 7px;
}

.st-task-next {
  @apply text-(--app-text-faint) text-ui-caption;
}

.st-task-next.is-off {
  opacity: 0.65;
}

.st-task-origin {
  padding: 1px 4px;
  border: 0;
  @apply rounded-[var(--ui-radius-xs)] text-(--app-text-faint);
  font-family: var(--font-ui);
  @apply text-ui-caption font-semibold;
  letter-spacing: normal;
  font-variant-numeric: tabular-nums;
}

.st-list-empty {
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: 5px;
  margin-top: 8px;
  padding: 20px 12px;
  border: 0;
  @apply rounded-md text-center;
}

.st-list-empty-mark {
  @apply text-(--app-accent-strong) text-ui-dialog;
}

.st-list-empty strong {
  @apply text-foreground text-ui-caption;
}

.st-list-empty p {
  margin: 0;
  @apply text-(--app-text-faint) text-ui-caption;
  line-height: 1.5;
}

.st-list-empty .st-primary-btn {
  margin-top: 6px;
}

.st-root .st-main {
  display: flex;
  flex-direction: column;
  gap: 12px;
  min-height: 0;
  padding: 18px 20px;
  overflow-y: auto;
  border: 0;
  @apply rounded-lg;
  background: var(--ui-surface);
  container-type: inline-size;
}

.st-root .st-main-header {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: 18px;
  padding-bottom: 13px;
  border-bottom: 0;
}

.st-main-heading {
  display: flex;
  flex-direction: column;
  align-items: flex-start;
}

.st-main-kicker {
  @apply text-(--app-text-faint);
  font-family: var(--font-ui);
  @apply text-ui-caption font-bold;
  letter-spacing: normal;
  font-variant-numeric: tabular-nums;
}

.st-root .st-main-header h3 {
  margin-top: 4px;
  @apply text-(--app-text-strong) text-ui-dialog;
  font-weight: 650;
  letter-spacing: normal;
  line-height: 1.25;
}

.st-root .st-main-header p {
  max-width: 620px;
  margin-top: 4px;
  @apply text-muted-foreground text-ui-caption;
  line-height: 1.55;
}

.st-root .st-main-actions {
  display: flex;
  align-items: center;
  justify-content: flex-end;
  gap: 6px;
  flex-wrap: wrap;
}

.st-root .st-feedback {
  align-self: flex-start;
  margin: 0;
  padding: 8px 12px;
  border: 0;
  @apply rounded-[var(--ui-radius-control)] text-(--app-text-soft) [background:var(--app-accent-soft)] text-ui-caption;
  line-height: 1.45;
}

.st-root .st-editor-layout {
  display: grid;
  grid-template-columns: minmax(0, 1fr) 322px;
  gap: 12px;
  align-items: start;
}

.st-root .st-editor-layout > .st-editor-card {
  order: 1;
}

.st-root .st-editor-layout > .st-editor-card.ai-card {
  order: 2;
  position: sticky;
  top: 0;
}

.st-root .st-editor-card {
  display: flex;
  flex-direction: column;
  gap: 14px;
  padding: 17px;
  border: 0;
  @apply rounded-[var(--ui-radius-card)] [background:var(--app-panel-subtle)];
  backdrop-filter: none;
}

.st-root .st-editor-card.ai-card {
  border-color: color-mix(in srgb, var(--app-accent) 24%, var(--app-border));
  background:
    var(--ui-surface);
}

.st-root .st-section-head {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: 12px;
}

.st-root .st-section-head h4 {
  display: flex;
  align-items: center;
  gap: 7px;
  @apply text-(--app-text-strong) text-ui-caption;
  font-weight: 650;
  letter-spacing: normal;
}

.st-root .st-section-head h4::before {
  width: 2px;
  height: 12px;
  @apply [background:var(--app-sig)];
}

.st-root .st-section-head > span {
  max-width: 56%;
  @apply text-(--app-text-faint) text-ui-caption;
  line-height: 1.4;
  @apply text-right;
}

.st-root .st-form-grid {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: 12px;
}

.st-root .st-field {
  display: flex;
  flex-direction: column;
  gap: 8px;
  @apply text-(--app-text-soft) text-ui-caption font-medium;
}

.st-root .st-field-full,
.st-root .full-span {
  grid-column: 1 / -1;
}

.st-root .st-field input,
.st-root .st-field select,
.st-root .st-field textarea,
.st-root .st-textarea {
  width: 100%;
  transition: border-color 0.14s ease, box-shadow 0.14s ease, background 0.14s ease;
}

.st-root .st-field textarea,
.st-root .st-textarea {
  resize: vertical;
}

.st-field-hint {
  @apply text-(--app-text-faint) text-ui-caption font-normal;
  line-height: 1.45;
}

.st-root .st-field.checkbox-field {
  flex-direction: row;
  align-items: center;
  align-self: stretch;
  gap: 8px;
  min-height: 35px;
  margin-top: 19px;
  padding: 7px 10px;
  border: 0;
  @apply rounded-[var(--ui-radius-control)] text-(--app-text-soft) [background:var(--app-panel-subtle)] text-ui-caption cursor-pointer;
}

.st-root .st-field.checkbox-field input,
.st-root .st-check-item input {
  width: 14px;
  flex: 0 0 auto;
  margin: 0;
  accent-color: var(--app-accent);
}

.st-root .st-field-label {
  display: flex;
  align-items: center;
  gap: 7px;
  margin: 0 0 8px;
  @apply text-(--app-text-soft) text-ui-caption font-semibold;
}

.st-root .st-field-label::before {
  width: 2px;
  height: 11px;
  @apply [background:var(--app-sig)];
}

.st-root .st-mode-grid {
  display: grid;
  grid-template-columns: repeat(5, minmax(0, 1fr));
  gap: 7px;
}

.st-root .st-mode-option {
  display: flex;
  flex-direction: column;
  align-items: flex-start;
  gap: 2px;
  min-height: 74px;
  padding: 9px;
  @apply cursor-pointer;
  transition: border-color 0.14s ease, background 0.14s ease, color 0.14s ease;
}

.st-root .st-mode-option.active {
  @apply text-(--app-accent-strong);
}

.st-root .st-mode-option .st-mode-icon {
  display: inline-flex;
  width: 16px;
  height: 16px;
  margin-bottom: 3px;
  @apply text-muted-foreground;
}

.st-root .st-mode-option.active .st-mode-icon {
  @apply text-(--app-accent-strong);
}

.st-mode-icon :deep(svg) {
  width: 100%;
  height: 100%;
}

.st-root .st-mode-option strong {
  display: block;
  margin: 0;
  @apply text-inherit text-ui-caption font-semibold;
}

.st-root .st-mode-option > span:not(.st-mode-icon) {
  display: block;
  overflow: hidden;
  @apply text-(--app-text-faint) text-[length:0.59rem];
  line-height: 1.3;
  @apply text-ellipsis whitespace-nowrap;
}

.st-root .st-schedule-panel {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(180px, 1fr));
  align-items: end;
  gap: 10px;
  margin-top: 9px;
  padding: 11px;
  border: 0;
  @apply rounded-[var(--ui-radius-control)];
  background: color-mix(in srgb, var(--app-panel-strong) 42%, transparent);
}

.st-root .st-schedule-panel.is-interval {
  grid-template-columns: minmax(0, 1fr);
}

.st-root .st-weekday-grid {
  display: grid;
  grid-template-columns: repeat(7, minmax(0, 1fr));
  gap: 5px;
}

.st-root .st-weekday-chip {
  min-height: 31px;
  padding: 5px 4px;
  @apply cursor-pointer;
  transition: border-color 0.14s ease, background 0.14s ease, color 0.14s ease;
}

.st-root .st-weekday-chip.active {
  @apply text-(--app-accent-strong);
}

.st-root .st-interval-fields,
.st-root .st-retry-fields {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: 9px;
}

.st-root .st-interval-row {
  display: grid;
  grid-template-columns: minmax(0, 1fr);
  gap: 9px;
  align-items: end;
}

.st-root .st-interval-row.has-custom {
  grid-template-columns: minmax(0, 1fr) minmax(90px, 120px);
}

.st-root .st-retry-block {
  padding: 11px;
  border: 0;
  @apply rounded-[var(--ui-radius-control)] [background:var(--app-panel-subtle)];
}

.st-root .st-scope-grid {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: 10px;
}

.st-root .st-scope-card {
  max-height: 238px;
  padding: 12px;
  overflow-y: auto;
  border: 0;
  @apply rounded-[var(--ui-radius-control)] [background:var(--app-panel-subtle)];
}

.st-root .st-check-item {
  display: flex;
  align-items: flex-start;
  gap: 9px;
  padding: 8px 0;
  border-bottom: 0;
  @apply cursor-pointer;
}

.st-root .st-check-item span {
  display: flex;
  flex-direction: column;
  gap: 2px;
}

.st-root .st-check-item strong {
  @apply text-(--app-text-soft) text-ui-caption font-semibold;
}

.st-root .st-check-item small {
  @apply text-(--app-text-faint) text-ui-caption;
  line-height: 1.45;
}

.st-root .st-tool-policy-options {
  display: grid;
  gap: 7px;
}

.st-folder-heading,
.st-folder-row {
  display: flex;
  align-items: center;
  gap: 8px;
  margin-bottom: 6px;
}

.st-folder-heading {
  justify-content: space-between;
  flex-wrap: wrap;
}

.st-root .st-folder-heading .st-field-label {
  margin: 0;
}

.st-folder-row {
  @apply text-(--app-text-soft) text-ui-caption;
}

.st-folder-row bdi {
  flex: 1;
  min-width: 0;
  overflow-wrap: anywhere;
}

.st-root .st-tool-policy-options .st-check-item {
  padding: 9px 10px;
  border: 0;
  @apply rounded-[var(--ui-radius-control)] [background:var(--app-panel-subtle)];
}

.st-root .st-tool-policy-options .st-check-item.active {
  border-color: color-mix(in srgb, var(--app-accent) 48%, var(--app-border));
  @apply [background:var(--app-accent-soft)];
}

.st-root .st-model-hint {
  @apply text-(--app-text-faint) text-ui-caption;
  line-height: 1.5;
}

.st-root .st-date-row {
  display: flex;
  align-items: center;
  gap: 8px;
  margin-top: 6px;
}

.st-root .st-date-row input {
  flex: 1;
}

.st-root .st-editor-actions {
  display: flex;
  justify-content: flex-end;
  gap: 7px;
  flex-wrap: wrap;
  padding-top: 2px;
}

.st-root .st-editor-card.ai-card .st-editor-actions {
  justify-content: space-between;
}

.st-root .st-tag-list {
  display: flex;
  flex-wrap: wrap;
  gap: 5px;
  margin-top: 7px;
}

.st-root .st-tag {
  padding: 3px 8px;
}

.st-root .st-detail {
  display: flex;
  flex-direction: column;
  gap: 11px;
  min-height: 0;
}

.st-root .st-detail-tabs {
  display: inline-flex;
  align-self: flex-start;
  gap: 2px;
  padding: 3px;
  border: 0;
  @apply rounded-[var(--ui-radius-control)] [background:var(--app-panel-muted)];
}

.st-root .st-detail-tab {
  flex: none;
  display: inline-flex;
  @apply cursor-pointer;
  transition: background 0.14s ease, color 0.14s ease, border-color 0.14s ease;
}

.st-root .st-detail-tab:hover {
  @apply text-foreground;
}

.st-root .st-detail-tab.active {
  @apply text-(--app-text-strong);
}

.st-root .st-detail-tab-count {
  min-width: 16px;
  height: 16px;
  padding: 0 4px;
  @apply rounded-[999px] text-(--app-accent-strong) [background:var(--app-accent-soft)] text-ui-caption; corner-shape: round;
  line-height: 16px;
}

.st-root .st-summary-card,
.st-root .st-report-card {
  display: flex;
  flex-direction: column;
  gap: 13px;
  padding: 16px;
  border: 0;
  @apply rounded-[var(--ui-radius-card)] [background:var(--app-panel-subtle)];
  backdrop-filter: none;
}

.st-root .st-detail-runway {
  position: relative;
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 16px;
  overflow: hidden;
  padding: 17px 18px;
  border: 0;
  @apply rounded-[var(--ui-radius-card)];
  background:
    var(--ui-surface);
}

.st-detail-runway::after {
  content: '';
  position: absolute;
  right: -40px;
  bottom: -75px;
  width: 200px;
  height: 200px;
  @apply rounded-[50%]; corner-shape: round;
  pointer-events: none;
  background: radial-gradient(circle, var(--app-accent-glow), transparent 66%);
}

.st-detail-runway-copy {
  position: relative;
  z-index: 1;
  display: flex;
  flex-direction: column;
  gap: 3px;
}

.st-detail-runway-copy span {
  @apply text-muted-foreground text-ui-caption font-semibold;
  letter-spacing: normal;
}

.st-detail-runway-copy strong {
  @apply text-(--app-text-strong) text-ui-dialog;
  font-weight: 650;
  letter-spacing: normal;
  line-height: 1.2;
}

.st-detail-runway-copy small {
  @apply text-(--app-text-faint) text-ui-caption;
}

.st-root .st-status-pill {
  position: relative;
  z-index: 1;
  display: inline-flex;
  align-items: center;
  gap: 5px;
  padding: 4px 9px;
  border: 0;
  @apply rounded-[999px] text-muted-foreground [background:var(--app-panel-muted)] text-ui-caption font-semibold; corner-shape: round;
}

.st-root .st-status-pill::before {
  content: '';
  width: 5px;
  height: 5px;
  @apply rounded-[50%]; corner-shape: round;
  background: currentColor;
}

.st-root .st-status-pill.is-completed {
  @apply text-(--app-success);
  border-color: color-mix(in srgb, var(--app-success) 24%, var(--app-border));
  @apply [background:var(--app-success-soft)];
}

.st-root .st-status-pill.is-failed {
  @apply text-(--app-danger);
  border-color: color-mix(in srgb, var(--app-danger) 24%, var(--app-border));
  @apply [background:var(--app-danger-soft)];
}

.st-root .st-status-pill.is-retrying {
  @apply text-(--app-warning);
  border-color: color-mix(in srgb, var(--app-warning) 24%, var(--app-border));
  @apply [background:var(--app-warning-soft)];
}

.st-root .st-status-pill.is-running {
  @apply text-[#2dd4bf];
  border-color: rgba(45, 212, 191, 0.26);
  background: rgba(45, 212, 191, 0.12);
}

.st-root .st-metrics-grid {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(138px, 1fr));
  gap: 8px;
}

.st-root .st-metric {
  display: flex;
  flex-direction: column;
  gap: 5px;
  padding: 10px 11px;
  border: 0;
  @apply rounded-[var(--ui-radius-control)] [background:var(--app-panel-strong)];
}

.st-root .st-metric span {
  @apply text-(--app-text-faint) text-ui-caption;
  line-height: 1.35;
}

.st-root .st-metric strong {
  overflow: hidden;
  @apply text-(--app-text-strong) text-ui-caption font-semibold;
  line-height: 1.4;
  @apply text-ellipsis;
}

.st-root .st-summary-block {
  padding: 11px 12px;
  border: 0;
  @apply rounded-[var(--ui-radius-control)] [background:var(--app-panel-strong)];
}

.st-root .st-summary-block > strong {
  display: block;
  margin-bottom: 5px;
  @apply text-(--app-text-soft) text-ui-caption font-semibold;
}

.st-root .st-summary-block p {
  margin: 0;
  @apply text-muted-foreground text-ui-caption;
  line-height: 1.55;
}

.st-root .st-prompt-md {
  margin-top: 2px;
  padding: 10px 12px;
  border: 0;
  @apply rounded-[var(--ui-radius-control)] text-foreground [background:var(--app-panel-subtle)] text-ui-caption;
  line-height: 1.65;
  overflow-x: auto;
}

.st-root .st-prompt-md :deep(> :first-child) {
  margin-top: 0;
}

.st-root .st-prompt-md :deep(> :last-child) {
  margin-bottom: 0;
}

.st-root .st-scope-summary-grid {
  display: grid;
  grid-template-columns: repeat(3, minmax(0, 1fr));
  gap: 8px;
}

.st-root .st-resources-head {
  margin-top: 2px;
}

.st-root .st-resources-head h4 {
  @apply text-ui-caption;
}

.st-root .st-report-card {
  gap: 9px;
}

.st-root .st-report-item {
  --st-report-status: var(--app-accent-strong);
  display: grid;
  grid-template-columns: auto minmax(0, 1fr);
  align-items: start;
  gap: 10px;
  width: 100%;
  padding: 11px 10px;
  border: 1px solid transparent;
  border-radius: var(--ui-radius-sm);
  text-align: start;
}

.st-root .st-report-item:hover,
.st-root .st-report-item:focus-visible {
  background: var(--ui-field-hover);
}

.st-root .st-report-item.is-selected {
  border-color: color-mix(in srgb, var(--ui-primary) 30%, transparent);
  background: color-mix(in srgb, var(--ui-primary) 10%, var(--ui-field));
}

.st-root .st-report-item.is-completed {
  --st-report-status: var(--app-success);
}

.st-root .st-report-item.is-failed {
  --st-report-status: var(--app-danger);
}

.st-root .st-report-item.is-retrying {
  --st-report-status: var(--app-warning);
}

.st-report-status-icon {
  display: grid;
  place-items: center;
  width: 28px;
  height: 28px;
  border-radius: var(--ui-radius-xs);
  background: color-mix(in srgb, var(--st-report-status) 12%, transparent);
  color: var(--st-report-status);
}

.st-report-item-content {
  display: grid;
  gap: 4px;
  min-width: 0;
}

.st-report-item-top {
  display: flex;
  align-items: baseline;
  flex-wrap: wrap;
  gap: 2px 10px;
  line-height: 1.5;
}

.st-report-item-top strong {
  @apply text-foreground text-ui-body font-semibold;
}

.st-report-item-top time {
  @apply text-muted-foreground text-ui-caption;
  font-variant-numeric: tabular-nums;
}

.st-report-preview {
  display: -webkit-box;
  overflow: hidden;
  overflow-wrap: anywhere;
  @apply text-foreground text-ui-caption;
  line-height: 1.5;
  -webkit-box-orient: vertical;
  -webkit-line-clamp: 2;
}

.st-report-item-meta,
.st-report-run-meta {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 4px 6px;
  @apply text-muted-foreground text-ui-caption;
}

.st-report-open {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  margin-inline-start: auto;
  @apply text-ui-accent font-medium whitespace-nowrap;
}

.st-report-open :deep(svg) {
  width: 12px;
  min-width: 12px;
  height: 12px;
}

.st-report-empty {
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: 4px;
  padding: 22px 16px;
  border: 0;
  @apply rounded-md text-center;
}

.st-report-empty span {
  @apply text-(--app-accent-strong) text-ui-dialog;
}

.st-report-empty strong {
  @apply text-foreground text-ui-caption font-semibold;
}

.st-report-empty p {
  margin: 0;
  @apply text-(--app-text-faint) text-ui-caption;
}

.st-root .st-onboarding {
  flex: 1;
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  gap: 6px;
  min-height: 380px;
  padding: 34px 24px;
  overflow: hidden;
  border: 0;
  @apply rounded-[var(--ui-radius-card)];
  background:
    var(--ui-surface);
  @apply text-center;
}

.st-onboarding-art {
  position: relative;
  display: flex;
  align-items: center;
  justify-content: center;
  width: 118px;
  height: 118px;
  margin-bottom: 5px;
}

.st-onboarding-ring {
  position: absolute;
  border: 0;
  @apply rounded-[50%]; corner-shape: round;
}

.ring-one {
  inset: 4px;
  animation: st-orbit 9s linear infinite;
}

.ring-two {
  inset: 20px;
  border-style: dashed;
  border-color: color-mix(in srgb, var(--app-accent) 32%, transparent);
  animation: st-orbit-reverse 14s linear infinite;
}

@keyframes st-orbit {
  to { transform: rotate(360deg); }
}

@keyframes st-orbit-reverse {
  to { transform: rotate(-360deg); }
}

.st-onboarding-core {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 58px;
  height: 58px;
  border: 0;
  @apply rounded-[var(--ui-radius-dialog)] text-(--app-accent-strong);
  background: color-mix(in srgb, var(--app-panel-strong) 74%, transparent);
  box-shadow: none;
  backdrop-filter: none;
}

.st-onboarding-core svg {
  width: 30px;
  height: 30px;
}

.st-onboarding-kicker {
  @apply text-(--app-text-faint);
  font-family: var(--font-ui);
  @apply text-ui-caption font-bold;
  letter-spacing: normal;
  font-variant-numeric: tabular-nums;
}

.st-root .st-onboarding h3 {
  margin: 4px 0 0;
  @apply text-(--app-text-strong) text-ui-dialog;
  font-weight: 650;
  letter-spacing: normal;
}

.st-root .st-onboarding p {
  max-width: 460px;
  margin: 2px 0 0;
  @apply text-muted-foreground text-ui-caption;
  line-height: 1.6;
}

.st-onboarding-points {
  display: flex;
  flex-wrap: wrap;
  justify-content: center;
  gap: 5px;
  margin-top: 8px;
}

.st-onboarding-points span {
  padding: 3px 9px;
  border: 0;
  @apply rounded-[999px] text-muted-foreground [background:var(--app-panel-muted)] text-ui-caption; corner-shape: round;
}

.st-root .st-onboarding-cta {
  margin-top: 9px;
}

.st-onboarding small {
  margin-top: 1px;
  @apply text-(--app-text-faint) text-ui-caption;
}

.st-root .st-task-list::-webkit-scrollbar,
.st-root .st-main::-webkit-scrollbar,
.st-root .st-scope-card::-webkit-scrollbar {
  width: 7px;
}

.st-root .st-task-list::-webkit-scrollbar-thumb,
.st-root .st-main::-webkit-scrollbar-thumb,
.st-root .st-scope-card::-webkit-scrollbar-thumb {
  @apply rounded-[999px] [background:var(--app-scrollbar)]; corner-shape: round;
}

@media (max-width: 1220px) {
  .st-root .st-stats {
    grid-template-columns: repeat(2, minmax(0, 1fr));
  }

  .st-root .st-editor-layout {
    grid-template-columns: minmax(0, 1fr);
  }

  .st-root .st-editor-layout > .st-editor-card.ai-card {
    position: static;
    order: -1;
  }

  .st-root .st-mode-grid {
    grid-template-columns: repeat(3, minmax(0, 1fr));
  }
}

@media (max-width: 980px) {
  .st-root .st-hero {
    padding: 18px 20px 30px;
  }

  .st-root .st-stats {
    margin-right: 20px;
    margin-left: 20px;
  }

  .st-root .st-body {
    grid-template-columns: 1fr;
    grid-template-rows: auto auto;
    align-content: start;
    padding: 12px 20px 18px;
    overflow-y: auto;
  }

  .st-root .st-sidebar {
    max-height: 290px;
    border-bottom: 0;
  }

  .st-root .st-main {
    min-height: 440px;
  }

  .st-root .st-metrics-grid {
    grid-template-columns: repeat(2, minmax(0, 1fr));
  }

  .st-root .st-scope-summary-grid {
    grid-template-columns: 1fr;
  }
}

@media (max-width: 760px) {
  .st-root .st-hero {
    flex-direction: column;
    gap: 14px;
    padding: 18px 18px 28px;
  }

  .st-root .st-hero-actions {
    width: 100%;
  }

  .st-root .st-hero-create {
    width: 100%;
  }

  .st-root .st-stats,
  .st-root .st-body {
    margin-right: 14px;
    margin-left: 14px;
  }

  .st-root .st-body {
    padding: 12px 0 14px;
  }

  .st-root .st-main {
    padding: 14px;
  }

  .st-root .st-main-header {
    flex-direction: column;
  }

  .st-root .st-main-actions {
    justify-content: flex-start;
  }

  .st-root .st-form-grid,
  .st-root .st-scope-grid,
  .st-root .st-interval-fields,
  .st-root .st-retry-fields,
  .st-root .st-mode-grid {
    grid-template-columns: 1fr;
  }

  .st-root .st-field.checkbox-field {
    margin-top: 0;
  }

  .st-root .st-weekday-grid {
    grid-template-columns: repeat(4, minmax(0, 1fr));
  }

  .st-root .st-metrics-grid {
    grid-template-columns: 1fr;
  }
}

@media (max-height: 760px) {
  .st-root .st-hero {
    padding-top: 16px;
    padding-bottom: 27px;
  }

  .st-root .st-stat-card {
    min-height: 76px;
    padding: 11px 13px;
  }

  .st-root .st-body {
    padding-top: 11px;
  }
}
/* The workbench reads as one inset surface with breathing room. */
.st-root .st-main {
  margin: 12px;
  padding: 18px;
  border-radius: var(--ui-radius-card);
  background: var(--ui-content-inset);
}
.st-root .st-main .st-onboarding {
  background: transparent;
  border-radius: 0;
}
</style>

<style scoped>
@reference '../../../tailwind.css';

/* Authoritative compact layout. Keep this block last. */
.st-root .st-detail-runway-copy {
  flex-direction: row;
  align-items: baseline;
  gap: 8px;
}

.st-root .st-detail-runway-copy span {
  @apply text-ui-caption;
}

.st-root .st-detail-runway-copy strong {
  @apply text-ui-body;
  letter-spacing: normal;
}

.st-root .st-detail-runway-copy small {
  @apply text-ui-caption;
}

.st-root .st-status-pill {
  padding: 3px 8px;
  @apply text-ui-caption;
}

.st-root .st-section-head h4 {
  @apply text-ui-caption;
}

.st-root .st-section-head > span {
  @apply text-ui-caption;
}

.st-root .st-summary-block {
  padding: 8px 10px;
  @apply rounded-sm;
}

.st-root .st-summary-block > strong {
  margin-bottom: 3px;
  @apply text-ui-caption;
}

.st-root .st-prompt-md {
  padding: 8px 10px;
  @apply text-ui-caption;
  line-height: 1.55;
}

.st-root .st-scope-summary-grid {
  gap: 6px;
}

.st-root .st-form-grid {
  gap: 10px;
}

.st-root .st-mode-option {
  min-height: 62px;
  padding: 8px;
}

.st-root .st-schedule-panel,
.st-root .st-retry-block {
  padding: 9px;
}

.st-root .st-scope-card {
  max-height: 196px;
  padding: 9px;
}

.st-root .st-hero {
  align-items: center;
  gap: 14px;
  padding: 10px 18px;
  @apply [background:var(--app-panel)];
}

.st-root .st-hero-copy {
  flex: 1;
  flex-direction: row;
  align-items: center;
  flex-wrap: wrap;
  gap: 8px 14px;
  max-width: none;
}

.st-root .st-hero h2 {
  margin: 0;
  @apply text-ui-body;
  font-weight: 650;
  letter-spacing: normal;
  line-height: 1.2;
}

.st-root .st-hero-copy > p {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 5px;
  max-width: none;
  margin: 0;
  @apply text-(--app-text-faint) text-ui-caption;
  line-height: 1.3;
}

.st-root .st-hero-meta {
  gap: 7px;
  margin: 0 0 0 auto;
  flex-wrap: nowrap;
}

.st-root .st-hero-actions {
  padding: 0;
}

.st-root .st-body {
  display: grid;
  grid-template-columns: minmax(300px, 340px) minmax(0, 1fr);
  gap: 0;
  padding: 0;
}

.st-root .st-sidebar {
  gap: 8px;
  padding: 10px 12px;
  border: 0;
  border-right: 0;
  border-radius: 0;
  @apply [background:var(--app-panel)];
  box-shadow: none;
}

.st-root .st-sidebar-header {
  align-items: center;
  padding: 2px 2px 4px;
}

.st-root .st-sidebar-header h3 {
  margin: 0;
  @apply text-ui-caption;
}

.st-root .st-sidebar-header p {
  display: none;
}

.st-root .st-filter-row {
  gap: 2px;
  padding: 0;
  border: 0;
  background: transparent;
}

.st-root .st-filter-chip {
  min-height: 24px;
  padding: 2px 5px;
}

.st-root .st-task-list {
  gap: 1px;
  margin: 0 -4px;
  padding: 0 4px 4px;
}

.st-root .st-task-card {
  padding: 9px 9px 8px 13px;
}

.st-root .st-task-card strong {
  @apply text-ui-caption;
}

.st-root .st-task-schedule {
  margin-top: 4px;
  @apply text-ui-caption;
}

.st-root .st-main {
  padding: 13px 18px;
  border: 0;
  border-radius: 0;
  @apply [background:var(--app-main-surface)];
}

.st-root .st-main-header {
  gap: 12px;
  padding-bottom: 9px;
}

.st-root .st-main-header h3 {
  margin-top: 0;
  @apply text-ui-section;
  font-weight: 650;
  line-height: 1.25;
}

.st-root .st-main-header p {
  margin-top: 2px;
  @apply text-ui-caption;
  line-height: 1.4;
}

.st-root .st-main-actions {
  gap: 5px;
}

.st-root .st-detail {
  gap: 8px;
}

.st-root .st-detail-tabs {
  padding: 2px;
  @apply rounded-sm;
}

.st-root .st-summary-card,
.st-root .st-report-card {
  gap: 9px;
  padding: 12px;
  @apply rounded-[var(--ui-radius-control)];
}

.st-root .st-detail-runway {
  padding: 9px 12px;
  @apply rounded-[var(--ui-radius-control)];
}

.st-root .st-metrics-grid {
  grid-template-columns: repeat(3, minmax(0, 1fr));
  gap: 0;
  overflow: hidden;
  border: 0;
  @apply rounded-[var(--ui-radius-control)];
}

.st-root .st-metric {
  gap: 2px;
  padding: 7px 9px;
  border: 0;
  border-right: 0;
  border-radius: 0;
  background: transparent;
}

.st-root .st-metric:last-child {
  border-right: 0;
}

.st-root .st-editor-layout {
  grid-template-columns: minmax(0, 1fr);
  gap: 10px;
}

.st-root .st-editor-card {
  gap: 11px;
  padding: 13px;
  @apply rounded-[var(--ui-radius-control)];
}

.st-root .st-body.is-editing {
  display: block;
}

.st-root .st-body.is-editing .st-sidebar {
  display: none;
}

.st-root .st-body.is-editing .st-main {
  height: 100%;
}

.st-root .st-body.is-editing .st-editor-layout {
  grid-template-columns: minmax(0, 1fr);
  width: 100%;
  max-width: 1240px;
  margin: 0 auto;
}

.st-root .st-body.is-editing .st-editor-layout > .st-editor-card.ai-card {
  position: static;
  order: -1;
}

@media (max-width: 1080px) {
  .st-root .st-hero-meta {
    flex-wrap: wrap;
    margin-left: 0;
  }

  .st-root .st-hero-copy {
    flex-direction: column;
    align-items: flex-start;
  }

  .st-root .st-hero {
    align-items: flex-start;
  }
}

@media (max-width: 980px) {
  .st-root .st-body {
    grid-template-columns: 1fr;
    overflow-y: auto;
    padding: 0;
  }

  .st-root .st-sidebar {
    max-height: 250px;
    border-right: 0;
    border-bottom: 0;
  }

  .st-root .st-main {
    min-height: 420px;
  }

  .st-root .st-metrics-grid {
    grid-template-columns: repeat(auto-fit, minmax(120px, 1fr));
  }
}

@media (max-width: 760px) {
  .st-root .st-hero {
    padding: 9px 12px;
  }

  .st-root .st-main {
    padding: 11px 12px;
  }

  .st-root .st-form-grid,
  .st-root .st-scope-grid,
  .st-root .st-interval-fields,
  .st-root .st-retry-fields,
  .st-root .st-mode-grid {
    grid-template-columns: 1fr;
  }
}

@media (max-height: 760px) {
  .st-root .st-hero {
    padding: 10px 18px;
  }

  .st-root .st-body {
    padding: 0;
  }
}
/* The workbench reads as one inset surface with breathing room. */
.st-root .st-main {
  margin: 12px;
  padding: 18px;
  border-radius: var(--ui-radius-card);
  background: var(--ui-content-inset);
}
.st-root .st-main .st-onboarding {
  background: transparent;
  border-radius: 0;
}
</style>

<style scoped>
@reference '../../../tailwind.css';

/* Report panel opens as a third column: the task list and run history stay
   visible, so switching between runs never drops the user into a modal. */
.st-root .st-body.has-report {
  --st-pane-head-height: 64px;
  grid-template-columns: minmax(220px, 250px) minmax(390px, 0.9fr) minmax(400px, 1.1fr);
}

.st-root .st-body.has-report .st-main-header {
  min-height: var(--st-pane-head-height);
}

.st-root .st-body.has-report .st-main-heading {
  flex: 1 1 auto;
  min-width: 0;
}

.st-root .st-body.has-report .st-main-header h3 {
  overflow: hidden;
  @apply text-ellipsis whitespace-nowrap;
}

.st-root .st-body.has-report .st-main-header p {
  overflow: hidden;
  @apply text-ellipsis whitespace-nowrap;
}

.st-root .st-body.has-report .st-main-actions {
  flex: 0 0 auto;
  flex-wrap: nowrap;
  justify-content: flex-end;
}

/* Keep the pane header and tab strip fixed. Only the selected tab's body
   scrolls, matching the report panel's fixed header + scrolling body. */
.st-root .st-main {
  overflow: hidden;
}

.st-root .st-detail {
  flex: 1 1 auto;
  min-height: 0;
  overflow: hidden;
}

.st-root .st-detail-tabs {
  flex: 0 0 auto;
}

.st-root .st-detail > .st-summary-card {
  flex: 1 1 auto;
  min-height: 0;
  overflow-y: auto;
}

.st-root .st-detail > .st-report-card {
  flex: 1 1 auto;
  min-height: 0;
  overflow: hidden;
}

.st-root .st-report-scroll {
  flex: 1 1 auto;
  min-height: 0;
  display: flex;
  flex-direction: column;
  gap: 2px;
  margin-right: -3px;
  padding: 2px 3px;
  overflow-y: auto;
  overscroll-behavior: contain;
}

.st-root .st-onboarding {
  flex: 1 1 auto;
  min-height: 0;
  overflow-y: auto;
}

.st-root .st-body.has-report .task-report-panel {
  min-width: 0;
  min-height: 0;
}

.st-root .st-body.has-report .st-report-card {
  padding: 10px;
}

/* While editing, the report may still be requested from a notification. Keep
   the unsaved draft mounted and show the report beside it rather than throwing
   the draft away for a modal. */
.st-root .st-body.is-editing .st-main {
  overflow-y: auto;
}

.st-root .st-body.is-editing.has-report {
  display: grid;
  grid-template-columns: minmax(0, 1fr) minmax(440px, 0.92fr);
  gap: 0;
  overflow: hidden;
}

.st-root .st-body.is-editing.has-report .st-main {
  height: auto;
  min-height: 0;
  padding: 13px 18px;
  overflow-y: auto;
  border-right: 0;
}

.st-root .st-body.is-editing.has-report .st-editor-layout {
  max-width: none;
}

@media (min-width: 981px) and (max-width: 1240px) {
  .st-root .st-body.has-report:not(.is-editing) {
    grid-template-columns: minmax(176px, 200px) minmax(360px, 0.9fr) minmax(380px, 1.1fr);
  }

  .st-root .st-body.has-report .st-sidebar {
    gap: 6px;
    padding: 8px 9px;
  }

  .st-root .st-body.has-report .st-filter-row {
    display: none;
  }

  .st-root .st-body.has-report .st-task-schedule,
  .st-root .st-body.has-report .st-task-card-footer {
    display: none;
  }

  .st-root .st-body.has-report .st-task-card {
    padding: 8px 8px 8px 11px;
  }

  .st-root .st-body.has-report .st-task-card strong {
    @apply text-ui-caption;
    line-height: 1.35;
  }

  .st-root .st-body.has-report .st-task-status {
    padding: 2px 6px;
    @apply text-ui-caption;
  }

  .st-root .st-body.has-report .st-main-header p {
    display: none;
  }

  .st-root .st-body.has-report .st-main-actions {
    gap: 4px;
  }
}

@media (max-width: 980px) {
  .st-root .st-body.has-report {
    grid-template-columns: minmax(0, 1fr);
    grid-template-rows: minmax(176px, 210px) minmax(360px, auto) minmax(460px, auto);
    overflow-y: auto;
  }

  .st-root .st-body.is-editing.has-report {
    grid-template-columns: minmax(0, 1fr);
    grid-template-rows: minmax(360px, auto) minmax(460px, auto);
    overflow-y: auto;
  }

  .st-root .st-body.has-report .st-sidebar {
    display: flex;
    max-height: 210px;
    border-right: 0;
    border-bottom: 0;
  }

  .st-root .st-body.has-report .st-main {
    min-height: 360px;
    border-right: 0;
    border-bottom: 0;
  }

  .st-root .st-body.has-report .task-report-panel {
    min-height: 460px;
    border-left: 0;
  }
}

@media (max-width: 760px) {
  .st-root .st-body.has-report {
    grid-template-rows: minmax(164px, 196px) minmax(320px, auto) minmax(440px, auto);
  }

  .st-root .st-body.is-editing.has-report {
    grid-template-rows: minmax(320px, auto) minmax(440px, auto);
  }

  .st-root .st-body.has-report .task-report-panel {
    min-height: 440px;
  }
}

.st-root .st-hero-model { display:flex; align-items:center; gap:8px; height:36px; padding:0 0 0 12px; border:0; border-radius: var(--ui-radius-control); background:var(--ui-field); }
.st-root .st-hero-model :deep(.provider-model-trigger) { height:36px; max-width:250px; border:0; border-radius: var(--ui-radius-control); padding:0 12px 0 4px; background:transparent; font-size:13px; color:var(--ui-ink); }
.st-root .st-hero-model:hover { background:var(--ui-field-hover); }
.st-root .st-search { flex-shrink:0; width:100%; }
.st-root .st-search input { min-width:0; }
.st-root .st-onboarding, .st-root .st-sidebar-onboarding { border:0; background:var(--ui-surface); }
.st-root .st-task-card { border:0; background:var(--ui-field); }
.st-root .st-task-card.active { background:color-mix(in srgb,var(--ui-primary) 9%,var(--ui-surface)); }
.st-root .st-list-count, .st-root .st-filter-chip span { border:0; font-family:var(--font-ui); font-variant-numeric:tabular-nums; font-variant-numeric: tabular-nums; }
/* The workbench reads as one inset surface with breathing room. */
.st-root .st-main {
  margin: 12px;
  padding: 18px;
  border-radius: var(--ui-radius-card);
  background: var(--ui-content-inset);
}
.st-root .st-main .st-onboarding {
  background: transparent;
  border-radius: 0;
}

/* Two full-height bento cells; the overview belongs to the task list. */
.st-root { background: var(--ui-canvas); }
.st-root .st-body { padding: 16px; gap: 12px; }
.st-root .st-sidebar {
  padding: 16px 12px;
  border-radius: var(--ui-radius-card);
  background: var(--ui-content-inset);
}
.st-root .st-sidebar .st-hero {
  flex: 0 0 auto;
  min-height: 0;
  margin: 0 0 16px;
  padding: 0;
  background: transparent;
  border: 0;
}
.st-root .st-sidebar .st-hero-copy { display: flex; flex-direction: column; align-items: flex-start; gap: 6px; }
.st-root .st-sidebar .st-hero-summary { margin: 0; white-space: normal; line-height: 1.5; }
.st-root .st-main { margin: 0; }
.st-list-tools { display: flex; align-items: center; gap: 6px; }
.st-filtered-empty { padding: 20px 8px; color: var(--ui-muted); font-size: 13px; }
</style>
