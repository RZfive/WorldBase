export const MAX_PREVIEW_BYTES = 1024 * 1024

export interface SkillFile {
  relativePath: string
  type: 'markdown' | 'script' | 'config' | 'code' | 'other'
  size: number
}

export interface MCPSkillSummary {
  id: string
  name: string
  description: string
  uri: string
  dynamic: boolean
  revision: string
  files: Array<{ relativePath: string; size: number }>
}

export interface SkillInfo {
  mcp?: {
    serverId: string
    serverName: string
    uri: string
    dynamic: boolean
    revision: string
  }
  id: string
  name: string
  description: string
  entryFile?: string
  readOnly?: boolean
  fileCount: number
  files: SkillFile[]
  scripts: Array<{ relativePath: string; language: string }>
  tools: string[]
  createdAt: string
  updatedAt: string
}

export interface SkillImportResult {
  imported: Array<Pick<SkillInfo, 'id' | 'name' | 'description'>>
  errors: Array<{ source: string; message: string }>
}

export function mcpSkillIds (ids: readonly string[] = []): string[] {
  return ids.filter(id => typeof id === 'string' && id.startsWith('mcp-skill:'))
}

export function pinnedMcpSkillIds (ids: readonly string[] = []): string[] {
  return mcpSkillIds(ids).filter(id => /#sha256:[a-f0-9]{64}$/.test(id))
}

/** Keep server names visible in every picker, including same-named local skills. */
export function skillLabel (skill: Pick<SkillInfo, 'name' | 'mcp'>): string {
  if (!skill.mcp) return skill.name
  const path = skill.mcp.uri.replace(/^[^:]+:\/\//, '').replace(/\/SKILL\.md$/, '')
  return path + ' · MCP · ' + skill.mcp.serverName
}

// The URI is a stable catalog key. A saved selection additionally binds the
// exact manifest the user picked. A dynamic skill has no pinnable manifest.
export function skillSelectionId (skill: Pick<SkillInfo, 'id' | 'mcp'>): string {
  return skill.mcp?.revision ? skill.id + '#' + skill.mcp.revision : skill.id
}

export function persistentSkillOptions (skills: SkillInfo[]): SkillInfo[] {
  return skills.filter(skill => !skill.mcp || (!skill.mcp.dynamic && skill.mcp.revision))
    .map(skill => skill.mcp ? { ...skill, id: skillSelectionId(skill) } : skill)
}
