import fs from 'node:fs'
import path from 'node:path'
import { createHash, randomUUID } from 'node:crypto'
import type { LocalCliRunOptions } from '../../shared/local-agent-types.js'
import { localWorkerKindFromId } from '../../shared/local-agent-types.js'
import { normalizeLocalCliRunOptions } from './model-options.js'
import { localAgentKindFromId, type LocalAgentRegistry } from './registry.js'
import { runLocalAgent } from './runtime.js'

const BUSY_MESSAGE = 'This local Agent is already working in the room.'

/** Session key for a group's CLI runs. Keeps them apart from a room that shares the group id. */
export function onlineGroupCliSessionKey (groupId: string): string {
  return `online-group:${groupId}`
}

function safeSegment (value: string): string {
  return value.replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 160)
}

function scratchDirectory (userDataPath: string, groupId: string): string {
  return path.join(userDataPath, 'online-groups', 'cli-workspace', safeSegment(groupId))
}

function modelOptionsDirectory (userDataPath: string, groupId: string): string {
  const groupKey = createHash('sha256').update(groupId).digest('hex')
  return path.join(userDataPath, 'online-groups', 'cli-model-options', groupKey)
}

export function onlineGroupCliKind (agentId: string) {
  return localAgentKindFromId(agentId) || localWorkerKindFromId(agentId)
}

function modelOptionsFile (userDataPath: string, groupId: string, agentId: string, kind: NonNullable<ReturnType<typeof onlineGroupCliKind>>): string {
  return path.join(modelOptionsDirectory(userDataPath, groupId), `${localAgentKindFromId(agentId) ? kind : agentId}.json`)
}

export function readOnlineGroupCliOptions (userDataPath: string, groupId: string, agentId: string): LocalCliRunOptions {
  const kind = onlineGroupCliKind(agentId)
  if (!kind) return {}
  const file = modelOptionsFile(userDataPath, groupId, agentId, kind)
  try {
    return normalizeLocalCliRunOptions(kind, JSON.parse(fs.readFileSync(file, 'utf8')))
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
    return {}
  }
}

export function saveOnlineGroupCliOptions (userDataPath: string, groupId: string, agentId: string, input: unknown): void {
  const kind = onlineGroupCliKind(agentId)
  if (!kind) throw new Error('Invalid local CLI agent ID.')
  const options = normalizeLocalCliRunOptions(kind, input)
  const file = modelOptionsFile(userDataPath, groupId, agentId, kind)
  if (!options.modelId && !options.reasoningEffort) {
    fs.rmSync(file, { force: true })
    return
  }
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 })
  const temporary = `${file}.${randomUUID()}.tmp`
  try {
    fs.writeFileSync(temporary, JSON.stringify(options), { mode: 0o600 })
    fs.renameSync(temporary, file)
  } finally {
    fs.rmSync(temporary, { force: true })
  }
}

export interface OnlineGroupCliRunInput {
  groupId: string
  agentId: string
  task: string
  context: string
  abortSignal?: AbortSignal
}

export function onlineGroupCliPrompt (input: Pick<OnlineGroupCliRunInput, 'task' | 'context'>): string {
  return [
    input.context,
    [
      '## 你的运行方式',
      '你通过本机的命令行加入群聊，在一个空的临时目录里以只读方式运行：可以阅读和推理，不能创建或修改文件。',
      '下面这条消息点名了你。直接写出要发回群里的回复：只写结论、依据或方案，不要问候，也不要复述任务。',
      '需要另一位 Agent 接手时，在回复里用 @Agent名称 写明要它完成的具体任务、需要的上下文和期望的交付物。'
    ].join('\n'),
    '## 点名你的消息',
    input.task
  ].filter(Boolean).join('\n\n')
}

/**
 * Runs a local CLI platform for one message in an online group. A group has
 * no shared folder, so the CLI works in a scratch directory of its own and
 * read-only: whatever a message asks of it, it can never change files on its
 * owner's machine. Whoever in the group sent the message makes no difference.
 */
export async function runOnlineGroupLocalAgent (
  input: OnlineGroupCliRunInput,
  registry: LocalAgentRegistry,
  userDataPath: string
): Promise<string> {
  const workspaceRoot = path.join(scratchDirectory(userDataPath, input.groupId), safeSegment(input.agentId))
  fs.mkdirSync(workspaceRoot, { recursive: true })
  try {
    const result = await runLocalAgent({
      groupId: onlineGroupCliSessionKey(input.groupId),
      agentId: input.agentId,
      prompt: onlineGroupCliPrompt(input),
      workspaceRoot,
      ...readOnlineGroupCliOptions(userDataPath, input.groupId, input.agentId),
      allowWorkspaceWrites: false,
      abortSignal: input.abortSignal
    }, registry)
    return result.text
  } catch (error) {
    if (error instanceof Error && error.message === BUSY_MESSAGE) {
      throw new Error('这个 Agent 还在处理上一条消息，等它回复后再 @ 它。')
    }
    throw error
  }
}

/** Forgets a group's CLI sessions and scratch directory once the group is gone. */
export function releaseOnlineGroupCliRuntime (
  groupId: string,
  registry: LocalAgentRegistry | null | undefined,
  userDataPath: string
): void {
  if (!safeSegment(groupId)) return
  try {
    registry?.releaseRoomSessions(onlineGroupCliSessionKey(groupId))
  } catch (error) {
    // A CLI turn can still be running for a group that was just deleted.
    console.warn('[local-agents] Online-group CLI sessions were not released:', error)
  }
  try {
    fs.rmSync(scratchDirectory(userDataPath, groupId), { recursive: true, force: true })
    fs.rmSync(modelOptionsDirectory(userDataPath, groupId), { recursive: true, force: true })
  } catch (error) {
    console.warn('[local-agents] Online-group CLI directory was not removed:', error)
  }
}
