import type { ComposerTranslation } from 'vue-i18n'
import type { BotCapabilityRequest } from '../../../../shared/bot-capability-request-types.js'
import type { LongTermGoalSchedule } from '../../../../shared/long-term-goal-types.js'

function join (...parts: unknown[]): string {
  return parts.filter(value => value != null && value !== '').join(' · ')
}

export function describeBotSchedule (schedule: LongTermGoalSchedule | undefined, t: ComposerTranslation, locale: string): string {
  if (!schedule) return ''
  const date = (iso: string) => new Date(iso).toLocaleString(locale, { dateStyle: 'medium', timeStyle: 'short' })
  switch (schedule.kind) {
    case 'daily': return t('chatUi.longTermGoalScheduleDaily', { time: schedule.timeOfDay })
    case 'weekly': {
      const weekday = new Intl.DateTimeFormat(locale, { weekday: 'short', timeZone: 'UTC' })
      return t('chatUi.longTermGoalScheduleWeekly', {
        weekdays: schedule.weekdays.map(day => weekday.format(Date.UTC(2024, 0, day))).join(', '),
        time: schedule.timeOfDay
      })
    }
    case 'interval': return join(t('chatUi.longTermGoalScheduleInterval', { minutes: schedule.everyMinutes }), schedule.startAt && date(schedule.startAt))
    case 'once': return t('chatUi.longTermGoalScheduleOnce', { time: date(schedule.runAt) })
    case 'dates': return schedule.dates.map(date).join(' · ')
  }
}

// Show the host-validated values even if the model's prose omits a permission or target.
// Never dump arbitrary payload fields (particularly webhook credentials) into the UI.
export function describeBotRequest (request: BotCapabilityRequest, t: ComposerTranslation): string {
  const p = request.payload
  const pref = (name: string) => t('chatUi.bot.preferences.' + name)
  const kind = t('chatUi.bot.capabilityKinds.' + request.kind)
  const enabled = t(p.enabled === false ? 'chatUi.botDesk.disable' : 'chatUi.botDesk.enable')
  switch (request.kind) {
    case 'trigger':
      return join(p.id ? t('chatUi.botDesk.updateTrigger') : kind, pref('triggerKind_' + p.kind),
        p.id || p.enabled === false ? enabled : '', p.id ? p.title : '',
        p.kind === 'file_changed' ? join(pref('workspace'), p.path) : p.url,
        p.intervalMinutes && t('chatUi.bot.preferences.triggerEveryMinutes', { count: Number(p.intervalMinutes) }),
        p.selector, p.condition && pref('triggerCondition_' + p.condition), p.pattern,
        p.cooldownMinutes != null ? t('chatUi.botDesk.cooldown', { minutes: Number(p.cooldownMinutes) }) : '',
        p.kind === 'webhook' ? t('chatUi.botDesk.localWebhook') : '')
    case 'extra_folder':
      return join(kind, pref(p.mode === 'read-write' ? 'extraFolderModeReadWrite' : 'extraFolderModeRead'), p.path)
    case 'acceptance_check':
      return join(kind, p.description, pref('acceptanceKind_' + p.kind), p.path, p.pattern, p.flags, p.jsonPath,
        p.kind === 'json_equals' ? JSON.stringify(p.value) : '', p.method, p.url, p.expectStatus, p.bodyContains,
        p.timeoutSeconds && t('chatUi.botDesk.seconds', { n: Number(p.timeoutSeconds) }))
    case 'memory_scopes':
      return join(kind, Array.isArray(p.scopes) && p.scopes.length ? p.scopes.map(scope => pref('memoryScope_' + scope)).join(', ') : t('chatUi.botDesk.disable'))
    case 'keep_app_open':
    case 'browser_use':
    case 'computer_use':
    case 'workspace_write':
      return join(kind, enabled)
    case 'completion_policy':
      return join(kind, p.completionPolicy && t('chatUi.bot.' + p.completionPolicy), p.successCriteria)
    case 'auth_mode':
      return join(kind, p.authMode === 'strict' ? t('chatUi.authModeStrict') : pref(p.authMode === 'review' ? 'authModeReview' : 'authModeAuto'))
    case 'bind_project': return join(kind, p.title, p.projectId)
    case 'enable_local_agent': return join(kind, p.name, p.agentId)
    case 'enable_mcp_server': return join(kind, p.name, p.serverId)
    case 'enable_skill': return join(kind, p.name, p.skillId)
    case 'set_model': return join(kind, p.providerId, p.modelId, p.reasoningEffort, p.temperature)
    case 'other': return join(kind, request.title, p.details)
  }
}
