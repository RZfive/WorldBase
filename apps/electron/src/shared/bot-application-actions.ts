/** A routing hint, never a grant. Only store stable catalog IDs. */
export interface BotApplicationAction {
  appId: string
  capabilityId: string
}

// Only localize known first-party IDs. Keep manifest names and descriptions
// searchable, including when the UI is in another language.
export const builtinApplicationLabels = new Map([
  ['worldbase.documents', 'lightAppUi.actionPicker.documents'],
  ['worldbase.documents/doc.list', 'chatUi.toolActions.listDocuments'],
  ['worldbase.documents/doc.read', 'chatUi.toolActions.readDocument'],
  ['worldbase.documents/doc.draft', 'lightAppUi.actionPicker.draftDocument'],
  ['worldbase.projects', 'lightAppUi.actionPicker.projects'],
  ['worldbase.projects/project.list', 'chatUi.toolActions.listProjects'],
  ['worldbase.projects/project.status', 'chatUi.toolActions.projectStatus'],
  ['worldbase.data', 'lightAppUi.actionPicker.projectData'],
  ['worldbase.data/project.query', 'chatUi.toolActions.queryDatabase'],
  ['worldbase.host', 'lightAppUi.actionPicker.host'],
  ['worldbase.host/host.pick_file', 'lightAppUi.actionPicker.pickFile'],
  ['worldbase.host/host.open_external', 'lightAppUi.actionPicker.openExternal'],
  ['worldbase.host/host.notify', 'lightAppUi.actionPicker.notify']
])

const identifier = /^[A-Za-z0-9][\w.-]{0,127}$/

export function isBotApplicationId (id: unknown): id is string {
  return typeof id === 'string' && identifier.test(id)
}

export function normalizeBotApplicationActions (value: unknown): BotApplicationAction[] {
  if (!Array.isArray(value)) return []
  const actions = new Map<string, BotApplicationAction>()
  for (const item of value) {
    if (!item || typeof item !== 'object') continue
    const { appId, capabilityId } = item
    if (!isBotApplicationId(appId) || !isBotApplicationId(capabilityId)) continue
    actions.set(appId + '/' + capabilityId, { appId, capabilityId })
  }
  return [...actions.values()]
}

export function botApplicationInstruction (appId: string, capabilityId: string, zh = false): string {
  const params = JSON.stringify({ source: 'app', appId, query: capabilityId })
  return zh
    ? '用 search_tools ' + params + ' 查找并调用该应用操作，仅使用已授权的数据。'
    : 'Find and call this app action with search_tools ' + params + ' using only authorized data.'
}

export function botApplicationLine (line: string): BotApplicationAction | undefined {
  const match = line.match(/search_tools \{"source":"app","appId":"([\w.-]+)","query":"([\w.-]+)"\}/)
  if (!match) return
  const [, appId, capabilityId] = match
  if (!isBotApplicationId(appId) || !isBotApplicationId(capabilityId)) return
  if (line.trim() === botApplicationInstruction(appId, capabilityId, line.trimStart().startsWith('用'))) {
    return { appId, capabilityId }
  }
}

/** Only match whole picker lines from the editable part of a user turn. */
export function botApplicationSelections (userText: string): BotApplicationAction[] {
  if (!userText.includes('search_tools')) return []
  return normalizeBotApplicationActions(userText.split('\n').map(botApplicationLine))
}
