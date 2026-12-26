import type { LightAppAction, LightAppSummary } from '../../../shared/lightapps'
import {
  botApplicationInstruction, builtinApplicationLabels, isBotApplicationId, type BotApplicationAction
} from '../../../shared/bot-application-actions.js'

type Translate = (key: string) => string
const templates = new Set(['balance', 'addexpense', 'checkduration', 'listpalettes', 'shootdays'])

export interface PickerAction extends Pick<LightAppAction, 'name' | 'description' | 'mutates'> {
  title?: string
  titleKey?: string
  toolName?: string
  risk?: ApplicationRisk
}

export interface PickerApp extends Pick<LightAppSummary, 'id' | 'name' | 'description' | 'format' | 'permissions'> {
  actions?: PickerAction[]
  sourceId?: string
  runtimeKind?: ApplicationRuntimeKind
}

export interface AppActionSelection extends BotApplicationAction {
  label: string
}

// The Rust registry normalizes punctuation in the two tool-name components.
// Keep exact matches for builtin actions, without guessing a dotted ID from
// an arbitrary third-party name.
const builtinToolLabels = new Map(Array.from(builtinApplicationLabels, ([id, key]) => [id.replace(/[.-]/g, '_'), key]))

function readableTitle (name: string) {
  const words = name.replace(/([a-z0-9])([A-Z])/g, '$1 $2').replace(/[-._]+/g, ' ').trim()
  return words.charAt(0).toUpperCase() + words.slice(1)
}

export function applicationToolTitle (name: string, t?: Translate) {
  const match = /^app__([a-z0-9][\w.-]*?)__([a-z0-9][\w.-]*)$/i.exec(name)
  if (!match) return name
  const [, app, action] = match
  const appKey = builtinToolLabels.get(app)
  const actionKey = builtinToolLabels.get(app + '/' + action)
  const title = t && appKey ? t(appKey) : readableTitle(app.replace(/^worldbase_(?:local_)?(?=[a-z0-9])/i, ''))
  return title + ' · ' + (t && actionKey ? t(actionKey) : readableTitle(action))
}

export function catalogActions (apps: ApplicationRecord[], t: Translate): PickerApp[] {
  return apps.flatMap(app => {
    if (!app.enabled || app.aiReady === false || !isBotApplicationId(app.appId)) return []
    const nameKey = app.sourceId === 'builtin' && builtinApplicationLabels.get(app.appId)
    const actions = (app.capabilities ?? [])
      .filter(cap => (!cap.appId || cap.appId === app.appId) && isBotApplicationId(cap.capabilityId) &&
        (!cap.availability || cap.availability === 'available'))
      .map(cap => ({
        name: cap.capabilityId, toolName: cap.toolName, description: cap.description || '',
        title: app.sourceId === 'lightapp' ? undefined : cap.title?.trim() || cap.capabilityId,
        titleKey: nameKey ? builtinApplicationLabels.get(app.appId + '/' + cap.capabilityId) : undefined,
        mutates: !!cap.sideEffects || (!!cap.risk && cap.risk !== 'read'), risk: cap.risk
      }))
    return actions.length ? [{
      id: app.appId, name: nameKey ? t(nameKey) : app.name || app.appId,
      sourceId: app.sourceId || 'app', runtimeKind: app.runtimeKind, actions
    }] : []
  })
}

export function actionTitle (name: string, t?: Translate) {
  const key = name.toLowerCase()
  if (!t) return name
  if (templates.has(key) || key === 'sum') return t('lightAppUi.actionPicker.' + key)
  return readableTitle(name)
}

// Imported apps can supply free text. Keep the original description searchable
// and available on hover, even when the visible row has a localized caption.
export function presentAction (action: PickerAction, t: Translate, zh: boolean) {
  if (action.titleKey) return { action, title: t(action.titleKey), description: '' }
  if (action.title) return { action, title: action.title, description: action.description }
  const key = action.name.toLowerCase()
  let title = actionTitle(action.name, t)
  let description = action.description?.trim() ?? ''
  const builtIn = templates.has(key) && /检查一组分镜|计算项目总预算|在项目预算中新增|取最近收藏|按可用余额/.test(description)
  if (builtIn) description = t('lightAppUi.actionPicker.' + key + 'Hint')
  else {
    const parts = description.match(/^(.+?。)\s*([A-Z][^\u4e00-\u9fff]+)$/)
    if (parts) description = parts[zh ? 1 : 2]
    const first = description.split(/[。，！\n]/)[0].trim()
    if (zh && /[\u4e00-\u9fff]/.test(first) && first.length <= 16 && !templates.has(key)) {
      title = first
      description = description.slice(first.length).replace(/^[。，！\s]+/, '')
    }
    if (description.toLowerCase().replace(/\.$/, '') === title.toLowerCase() || (zh && key === 'sum' && description === 'Sum')) description = ''
  }
  return { action, title, description }
}

// The label is presentation only. The application and capability are resolved
// by the Rust catalog under the current run policy, never by the renderer.
export const LIGHT_APP_ACTION = /\[\[action:([\w-]{1,64})\/([A-Za-z][\w.-]{0,31})\|([^\[\]\r\n]{1,128})\]\]/g

export function actionTag (app: PickerApp, name: string) {
  const label = app.name.replace(/[\[\]\r\n|]/g, ' ').trim().slice(0, 128) || app.id
  return '[[action:' + app.id + '/' + name + '|' + label + ']]'
}

export function actionInstruction (appId: string, name: string, zh = false) {
  return botApplicationInstruction('worldbase.lightapp.' + appId, name, zh)
}

export function actionReferences (draft: string, t?: Translate) {
  const tags = new Map<string, { id: string; label: string; raw: string; instruction: string }>()
  const normalizedText = draft.replace(LIGHT_APP_ACTION, (raw, appId, name, title) => {
    const id = 'action:' + appId + '/' + name
    const label = title + ' · ' + actionTitle(name, t)
    tags.set(id, { id, label, raw, instruction: actionInstruction(appId, name) })
    return '「' + label + '」'
  })
  return { tags: [...tags.values()], normalizedText }
}
