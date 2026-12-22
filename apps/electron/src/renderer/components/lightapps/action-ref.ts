import type { LightAppSummary } from '../../../shared/lightapps'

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

export function actionReferences (draft: string) {
  const tags = new Map<string, { id: string; label: string; raw: string; instruction: string }>()
  const normalizedText = draft.replace(LIGHT_APP_ACTION, (raw, appId, name, title) => {
    const id = 'action:' + appId + '/' + name
    const label = title + ' · ' + name
    tags.set(id, { id, label, raw, instruction: actionInstruction(appId, name) })
    return '「' + label + '」'
  })
  return { tags: [...tags.values()], normalizedText }
}
