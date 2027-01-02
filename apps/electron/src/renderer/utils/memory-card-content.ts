import type { MemoryEntry } from '../../shared/agent-workspace-types.js'

type MemoryCardText = Pick<MemoryEntry, 'summary' | 'details' | 'sourceText'>

/** Suppress duplicate legacy excerpts in the UI without changing stored text. */
export function hasAdditionalMemoryDetails (entry: MemoryCardText): boolean {
  const normalize = (value?: string) => (value || '').trim().replace(/\s+/g, ' ')
  const details = normalize(entry.details)
  return Boolean(details && details !== normalize(entry.summary) && details !== normalize(entry.sourceText))
}

export const memoryTypes = ['knowledge', 'user_trait', 'agent_skill', 'step'] as const
export const memoryScopes = ['user', 'agent', 'project', 'group', 'channel'] as const

// Internal evidence markers are maintained by the store. Do not
// present them as user-authored organizational tags.
const evidenceTags = new Set(['user-stated', 'ai-selected', 'standing-rule', 'workflow-edit', 'observed'])
export function visibleMemoryTags (entry: Pick<MemoryEntry, 'tags'>) {
  return entry.tags.filter(tag => !evidenceTags.has(tag))
}

export function editedMemoryTags (entry: Pick<MemoryEntry, 'tags'>, text: string) {
  if (text === visibleMemoryTags(entry).join(', ')) return [...entry.tags]
  const userTags = text.split(/[,，]/).map(tag => tag.trim()).filter(tag => tag && !evidenceTags.has(tag))
  return [...new Set([...entry.tags.filter(tag => evidenceTags.has(tag)), ...userTags])]
}

export function observationState (entry: MemoryEntry) {
  if (entry.memoryType !== 'step' || entry.origin !== 'automatic' || entry.pinned) return
  if (entry.tags.includes('tools')) return 'trace'
  if (entry.tags.includes('observed')) return (entry.evidenceCount || 1) < 2 ? 'learning' : 'verified'
}

export function memoryState (entry: Pick<MemoryEntry, 'status' | 'expiresAt' | 'needsRepair'>, now: number) {
  if (entry.status && entry.status !== 'active') return entry.status
  if (entry.expiresAt && Date.parse(entry.expiresAt) <= now) return 'expired'
  return entry.needsRepair ? 'needs_repair' : 'active'
}

// Translate only the finite vocabulary produced by the native trace.
// Keep the exact stored version for inspecting, editing and saving.
const generatedWords = new Map<string, string>([
  ['前端', 'Frontend'], ['发布', 'Release'], ['代码评审', 'Code review'], ['修复', 'Bug fix'],
  ['重构', 'Refactor'], ['构建', 'Build'], ['测试', 'Testing'], ['代码修改', 'Code changes'],
  ['定位相关代码', 'Find code'], ['阅读源码', 'Read source'], ['修改文件', 'Edit files'],
  ['安装依赖', 'Install dependencies'], ['项目验证', 'Verify project'], ['重新构建', 'Rebuild']
])
const localize = (word: string) => generatedWords.get(word) || word

export function memoryDisplay (entry: MemoryEntry, locale: string) {
  const { title, summary } = entry
  if (locale !== 'en-US' || entry.origin !== 'automatic' || entry.memoryType !== 'step' || !entry.tags.includes('observed')) {
    return { title, summary }
  }
  const match = /^(Rust|Flutter|前端|Python|Go)?(发布|代码评审|修复|重构|构建|测试|代码修改) · 验证记录$/.exec(title)
  if (!match) return { title, summary }
  const topic = [match[1], match[2]].filter(Boolean).map(localize).join(' · ')
  return { title: topic + ' · Checks', summary: summary.split(' → ').map(localize).join(' → ') }
}
