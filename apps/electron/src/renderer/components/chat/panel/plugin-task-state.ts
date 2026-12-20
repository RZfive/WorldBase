/**
 * Renderer-side store for "ask AI to author / edit a plugin" tasks.
 *
 * The settings page jumps back to chat with a `[[plugin:<id>|<label>]]` tag
 * in the composer draft. ChatInput renders the tag as a capsule chip, the
 * sender expands it into a prompt block telling the model which plugin to
 * touch (or to create a new one for the `new-plugin` placeholder id), and
 * entries are transient draft state: consumed on send, removed with their
 * chip, never persisted.
 */
export interface PluginTaskEntry {
  id: string
  name: string
}

/** Placeholder id used when the user asks AI to create a brand-new plugin. */
export const NEW_PLUGIN_ID = 'new-plugin'

export const PLUGIN_TASK_TAG_PATTERN = /\[\[plugin:([a-z][a-z0-9-]{1,40})(?:\|([^\]]*))?\]\]/g

const MAX_PLUGIN_TASKS = 256
const pluginTaskEntries = new Map<string, PluginTaskEntry>()

/** Registers a pending plugin task (id → name) and returns the tag for the composer draft. */
export function addPluginTask (entry: PluginTaskEntry): string {
  const name = entry.name || entry.id
  if (!pluginTaskEntries.has(entry.id)) {
    while (pluginTaskEntries.size >= MAX_PLUGIN_TASKS) {
      const oldest = pluginTaskEntries.keys().next().value
      if (oldest === undefined) break
      pluginTaskEntries.delete(oldest)
    }
  }
  pluginTaskEntries.set(entry.id, { id: entry.id, name })
  // A manifest name is free text; keep tag syntax intact so a `]` or newline
  // in the name cannot break chip parsing or split the draft.
  const label = name.replace(/[\]\r\n]/g, ' ').trim() || entry.id
  return `[[plugin:${entry.id}|${label}]]`
}

export function getPluginTask (id: string): PluginTaskEntry | undefined {
  return pluginTaskEntries.get(id)
}

export function removePluginTask (id: string): void {
  pluginTaskEntries.delete(id)
}

/** Drops task entries whose tag is no longer present in the draft. */
export function prunePluginTasks (presentIds: Iterable<string>): void {
  const alive = new Set(presentIds)
  for (const id of pluginTaskEntries.keys()) {
    if (!alive.has(id)) pluginTaskEntries.delete(id)
  }
}

/** Replaces plugin tags with readable text and collects the referenced ids (deduplicated). */
export function extractPluginTaskRefs (text: string, pattern: RegExp = PLUGIN_TASK_TAG_PATTERN): { pluginIds: string[]; normalizedText: string } {
  const pluginIds: string[] = []
  const normalizedText = text.replace(pattern, (_match, pluginId: string, rawLabel?: string) => {
    if (!pluginIds.includes(pluginId)) pluginIds.push(pluginId)
    const label = rawLabel?.trim() || getPluginTask(pluginId)?.name || '插件'
    return `插件「${label}」`
  }).replace(/\n{3,}/g, '\n\n')

  return { pluginIds, normalizedText }
}

/** Builds the prompt block that tells the model which plugins this conversation authoring session is about. */
export function buildPluginTasksPrompt (pluginIds: string[]): string {
  const blocks: string[] = []
  for (const id of pluginIds) {
    const entry = getPluginTask(id)
    if (id === NEW_PLUGIN_ID) {
      const name = entry?.name || '生成新插件'
      blocks.push([
        `【插件任务：${name}（id: ${id}）】`,
        '用户在此对话中要生成一个新插件；请先与用户确认或在未明确时自行起一个合适的插件 id，再用 manage_plugins 保存并接入供应商。',
        '【插件任务结束】'
      ].join('\n'))
      continue
    }
    const name = entry?.name || id
    blocks.push([
      `【插件任务：${name}（id: ${id}）】`,
      `用户在本对话中要新建/修改这个插件。请使用 manage_plugins 工具读取/校验/保存插件；如需接入供应商，再使用 manage_providers 或提示用户到「设置 → 模型服务」选择协议 plugin:${id}。`,
      '【插件任务结束】'
    ].join('\n'))
  }
  return blocks.join('\n\n')
}
