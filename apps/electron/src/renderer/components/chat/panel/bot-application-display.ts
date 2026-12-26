import { inject, onUnmounted, provide, shallowRef, watch, type InjectionKey } from 'vue'
import { useI18n } from 'vue-i18n'
import { botApplicationLine, type BotApplicationAction } from '../../../../shared/bot-application-actions'
import { catalogActions, presentAction } from '../../lightapps/action-ref'

type Label = (action: BotApplicationAction) => string
const applicationLabelKey: InjectionKey<Label> = Symbol('Bot application labels')

// Share one lazy catalog per desk, refreshing after edits or locale changes.
// Keep labels out of the model input and approval intent.
export function useBotApplicationDisplay () {
  const { t, locale } = useI18n()
  const labels = shallowRef(new Map<string, string>())
  const inherited = inject(applicationLabelKey, null)
  let request = 0
  let subscribed: Window | undefined
  async function refresh () {
    if (!window.electronAPI?.applications?.list) return
    const current = ++request
    const values = new Map<string, string>()
    try {
      const { apps } = await window.electronAPI.applications.list({ availableOnly: true })
      for (const app of catalogActions(apps, t)) {
        for (const action of app.actions || []) {
          const { title } = presentAction(action, t, locale.value.startsWith('zh'))
          values.set(app.id + '/' + action.name, app.name + ' · ' + title)
        }
      }
    } catch { /* Keep the exact IDs if the catalog is unavailable. */ }
    if (current === request) labels.value = values
  }
  const label = inherited ?? (({ appId, capabilityId }: BotApplicationAction) => {
    if (!request && window.electronAPI?.applications?.list) {
      subscribed = window
      subscribed.addEventListener('worldbase:lightapps-changed', refresh)
      void refresh()
    }
    return labels.value.get(appId + '/' + capabilityId) || appId + ' · ' + capabilityId
  })
  if (!inherited) {
    provide(applicationLabelKey, label)
    watch(locale, () => { if (request) void refresh() })
    onUnmounted(() => subscribed?.removeEventListener('worldbase:lightapps-changed', refresh))
  }
  function userText (content: string) {
    if (!content.includes('search_tools')) return content
    return content.split('\n').map(line => {
      const action = botApplicationLine(line)
      return action ? '「' + label(action) + '」' : line
    }).join('\n')
  }
  return { label, userText }
}
