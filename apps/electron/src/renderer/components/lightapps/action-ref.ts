import type { LightAppAction, LightAppSummary } from '../../../shared/lightapps'

type Translate = (key: string) => string
const templates = new Set(['balance', 'addexpense', 'checkduration', 'listpalettes', 'shootdays'])

export function actionTitle (name: string, t?: Translate) {
  const key = name.toLowerCase()
  if (!t) return name
  if (templates.has(key) || key === 'sum') return t('lightAppUi.actionPicker.' + key)
  const words = name.replace(/([a-z0-9])([A-Z])/g, '$1 $2').replace(/[-._]+/g, ' ')
  return words.charAt(0).toUpperCase() + words.slice(1)
}

// Imported apps can supply free text. Keep the original description searchable
// and available on hover, even when the visible row has a localized caption.
export function presentAction (action: LightAppAction, t: Translate, zh: boolean) {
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

export function actionTag (app: LightAppSummary, name: string) {
  const label = app.name.replace(/[\[\]\r\n|]/g, ' ').trim().slice(0, 128) || app.id
  return '[[action:' + app.id + '/' + name + '|' + label + ']]'
}

export function actionInstruction (id: string, name: string, zh = false) {
  const params = JSON.stringify({ source: 'app', appId: 'worldbase.lightapp.' + id, query: name })
  return zh
    ? '用 search_tools ' + params + ' 查找并调用该应用操作，仅使用已授权的数据。'
    : 'Find and call this app action with search_tools ' + params + ' using only authorized data.'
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
