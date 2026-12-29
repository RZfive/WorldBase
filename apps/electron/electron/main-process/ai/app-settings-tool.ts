import type { CustomToolRegistration } from '../../../src/main/ai-harness/types.js'
import type { SettingsStore } from '../../../src/main/settings/settings-store.js'
import { CHAT_FONT_SIZE_MAX, CHAT_FONT_SIZE_MIN } from '../../../src/shared/chat-font-preferences.js'
import { MAX_SUBAGENT_PARALLELISM, SUBAGENT_MODES } from '../../../src/shared/subagents.js'
import { desktopPreferences } from '../desktop-policy.js'

export const APP_SETTINGS_PROMPT = `## Desktop settings
Use manage_app_settings to inspect desktop preferences or change only settings explicitly requested by the user. Execution preferences apply to future runs. Do not edit the settings file directly.`

const name = 'manage_app_settings'
const parallel = { type: 'integer', minimum: 1, maximum: MAX_SUBAGENT_PARALLELISM } as const
const properties = {
  theme: { type: 'string', enum: ['light', 'dark', 'system'] },
  language: { type: 'string', enum: ['zh-CN', 'en-US', 'system'] },
  fontFamily: { type: 'string', maxLength: 128, description: 'A single installed chat font family, or an empty string for the system default.' },
  fontSize: { type: 'integer', minimum: CHAT_FONT_SIZE_MIN, maximum: CHAT_FONT_SIZE_MAX, description: 'Chat font size in pixels.' },
  notifyOnTaskComplete: { type: 'boolean' },
  notifyWaiting: { type: 'boolean', description: 'Notify when user input is needed.' },
  notifyFailure: { type: 'boolean' },
  badge: { type: 'boolean', description: 'Show app icon badge.' },
  tray: { type: 'boolean', description: 'Show status icon in system tray or menu bar.' },
  quiet: { type: 'boolean', description: 'Pause desktop alerts for one hour, or resume now.' },
  subagentMode: { type: 'string', enum: SUBAGENT_MODES },
  maxParallel: { ...parallel, description: 'Per-run subagent concurrency limit.' },
  sharedMaxParallel: { anyOf: [parallel, { type: 'null' }], description: 'Desktop-wide subagent concurrency limit, or null to clear.' }
} as const

function readSettings (store: SettingsStore) {
  const execution = store.getAIExecutionPreferences()
  const desktop = desktopPreferences(store.read().desktopNotifications, execution.notifyOnTaskComplete, process.platform)
  const font = store.getChatFontPreferences()
  // Neither saved settings nor the full execution / notification objects may
  // cross the model boundary. Keep this projection explicit as the UI evolves.
  const settings = {
    theme: store.getThemePreference(),
    language: store.getLanguagePreference(),
    fontFamily: font.fontFamily,
    fontSize: font.fontSize,
    notifyOnTaskComplete: execution.notifyOnTaskComplete,
    notifyWaiting: desktop.notifyWaiting,
    notifyFailure: desktop.notifyFailure,
    badge: desktop.badge,
    tray: desktop.tray,
    quiet: desktop.quietUntil > Date.now(),
    subagentMode: execution.subagents.mode,
    maxParallel: execution.subagents.maxParallel,
    sharedMaxParallel: execution.subagents.sharedMaxParallel ?? null
  }
  return { execution, desktop, settings }
}

type Settings = ReturnType<typeof readSettings>['settings']

function validUpdates (input: unknown): input is Partial<Settings> {
  if (!input || typeof input !== 'object' || Array.isArray(input)) return false
  const entries = Object.entries(input)
  return entries.length > 0 && entries.every(([key, value]) => {
    if (!Object.hasOwn(properties, key)) return false
    const property = properties[key as keyof Settings]
    if ('anyOf' in property && value === null) return true
    const field = 'anyOf' in property ? property.anyOf[0] : property
    if ('enum' in field) return field.enum.some(option => option === value)
    if (field.type === 'integer') return Number.isInteger(value) && value >= field.minimum && value <= field.maximum
    if (field.type === 'string') {
      return typeof value === 'string' && value.length <= field.maxLength &&
        value === value.trim() && /^[\p{L}\p{N}\p{M} _.-]*$/u.test(value)
    }
    return typeof value === 'boolean'
  })
}

export function appSettingsTool (store: SettingsStore, signal: AbortSignal | undefined, publish: () => void): CustomToolRegistration {
  return {
    definition: {
      name,
      description: 'List or update desktop theme, language, chat font, notifications, tray, badge and subagent execution defaults. Use a partial updates object. Changes require approval.',
      parameters: {
        type: 'object', additionalProperties: false, required: ['action'],
        properties: {
          action: { type: 'string', enum: ['list', 'update'] },
          updates: { type: 'object', additionalProperties: false, minProperties: 1, properties }
        }
      }
    },
    handler: async args => {
      if (signal?.aborted) return { status: 'cancelled', changes: 0 }
      const { settings, execution, desktop } = readSettings(store)
      if (args.action === 'list' && Object.keys(args).length === 1) return { status: 'ok', settings }
      if (args.action !== 'update' || Object.keys(args).some(k => k !== 'action' && k !== 'updates') || !validUpdates(args.updates)) {
        return { status: 'invalid_arguments', changes: 0, message: 'Use list or update with a nonempty updates object containing only supported names and values.' }
      }
      const next = { ...settings, ...args.updates }
      const updated = (Object.keys(settings) as (keyof Settings)[]).filter(k => settings[k] !== next[k])
      if (!updated.length) return { status: 'no_changes', changes: 0, settings }
      const changed = (...keys: (keyof Settings)[]) => keys.some(key => updated.includes(key))
      // Merge a single synchronous write after validating the entire request.
      // Preserve the pre-existing notification defaults on legacy profiles.
      try {
        store.write({
          ...(changed('theme') && { themePreference: next.theme }),
          ...(changed('language') && { languagePreference: next.language }),
          ...(changed('fontFamily', 'fontSize') && {
            chatFontPreferences: { fontFamily: next.fontFamily, fontSize: next.fontSize }
          }),
          ...(changed('notifyOnTaskComplete', 'subagentMode', 'maxParallel', 'sharedMaxParallel') && {
            aiExecutionPreferences: {
              ...execution, notifyOnTaskComplete: next.notifyOnTaskComplete,
              subagents: { mode: next.subagentMode, maxParallel: next.maxParallel, sharedMaxParallel: next.sharedMaxParallel ?? undefined }
            }
          }),
          ...(changed('badge', 'tray', 'quiet', 'notifyWaiting', 'notifyFailure', 'notifyOnTaskComplete') && {
            desktopNotifications: {
              ...desktop, badge: next.badge, tray: next.tray, notifyWaiting: next.notifyWaiting, notifyFailure: next.notifyFailure,
              quietUntil: changed('quiet') ? (next.quiet ? Date.now() + 3_600_000 : 0) : desktop.quietUntil
            }
          })
        })
      } catch {
        return { status: 'save_failed', changes: 0, message: 'Could not save desktop preferences.' }
      }
      const result = { changes: updated.length, updated, settings: readSettings(store).settings }
      try {
        publish()
      } catch {
        return { ...result, status: 'refresh_failed', message: 'Settings saved. Reopen the app to refresh the display.' }
      }
      return { ...result, status: 'complete' }
    }
  }
}
