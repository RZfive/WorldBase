import fs from 'node:fs'
import path from 'node:path'
import { createHash, randomUUID } from 'node:crypto'
import type { LocalCliRunOptions } from '../../shared/local-agent-types.js'
import { GROUP_IMAGE_TOOL_CLI_INSTRUCTIONS, parseGroupImageToolCall } from '../../shared/group-image-tool.js'
import { localWorkerKindFromId } from '../../shared/local-agent-types.js'
import { normalizeLocalCliRunOptions } from './model-options.js'
import { localAgentKindFromId, type LocalAgentRegistry } from './registry.js'
import { runLocalAgent } from './runtime.js'
import { isExplicitNewLocalAgentTask, localAgentSessionContinuityInstructions } from './session-continuity.js'

const BUSY_MESSAGE = 'This local Agent is already working in the room.'
const onlineGroupRunQueues = new Map<string, Promise<void>>()

/** Session key for a group's CLI runs. Keeps them apart from a room that shares the group id. */
export function onlineGroupCliSessionKey (groupId: string): string {
  return `online-group:${groupId}`
}

function safeSegment (value: string): string {
  return value.replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 160)
}

function managedPath (userDataPath: string, ...parts: string[]): string {
  let current = fs.realpathSync(userDataPath)
  for (const part of ['online-groups', ...parts]) {
    current = path.join(current, part)
    if (fs.existsSync(current) && fs.realpathSync(current) !== current) {
      throw new Error('Unsafe online group CLI directory.')
    }
  }
  return current
}

function scratchDirectory (userDataPath: string, groupId: string): string {
  if (!groupId.trim()) throw new Error('Missing online group ID.')
  const key = safeSegment(groupId) === groupId ? groupId : '.' + createHash('sha256').update(groupId).digest('hex')
  return managedPath(userDataPath, 'cli-workspace', key)
}

function modelOptionsDirectory (userDataPath: string, groupId: string): string {
  const groupKey = createHash('sha256').update(groupId).digest('hex')
  return managedPath(userDataPath, 'cli-model-options', groupKey)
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
  history?: Array<Record<string, unknown>>
  images?: Array<{ name: string; mimeType: string; dataBase64: string; attachmentId?: string; messageId?: string }>
  abortSignal?: AbortSignal
  generateGroupImage?: (args: Record<string, unknown>) => Promise<unknown>
}

export function onlineGroupCliPrompt (input: Pick<OnlineGroupCliRunInput, 'task' | 'context' | 'generateGroupImage'> & { previousTask?: string; historyPath?: string; imagePaths?: Array<{ name: string; path: string; attachmentId?: string; messageId?: string }> }): string {
  return [
    input.context,
    [
      '## 你的运行方式',
      '你通过本机的命令行加入群聊，在只读临时目录里运行：目录仅包含群聊历史档案和本次任务的图片，可以阅读和推理，不能创建或修改文件。',
      '下面这条消息点名了你。直接写出要发回群里的回复：只写结论、依据或方案，不要问候，也不要复述任务。',
      ...localAgentSessionContinuityInstructions(input.previousTask),
      ...(input.previousTask ? [`## 上一轮相关任务\n${input.previousTask}\n当前消息是在此基础上补充或调整目标；继承已完成成果，冲突时以当前消息为准。`] : []),
      ...(input.generateGroupImage ? [GROUP_IMAGE_TOOL_CLI_INSTRUCTIONS] : []),
      '需要另一位 Agent 接手时，在回复里用 @Agent名称 写明要它完成的具体任务、需要的上下文和期望的交付物。',
      ...(input.historyPath ? [`完整群聊文字历史保存在只读文件 ${input.historyPath}。最近消息之外的上下文需要时再搜索这个文件，不要把整份历史都读进当前任务。`] : []),
      ...(input.imagePaths?.length ? [
        '可读取的群聊图片已保存为只读文件；需要视觉判断时请逐张查看，不要仅凭文件名推断图片内容。',
        ...input.imagePaths.map(image => `图片「${image.name}」（附件ID：${image.attachmentId || '未知'}；消息ID：${image.messageId || '未知'}）：${image.path}`)
      ] : [])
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
  const queueKey = `${onlineGroupCliSessionKey(input.groupId)}\u001f${input.agentId}`
  return await queueOnlineGroupAgentRun(queueKey, input.abortSignal, async () =>
    await runOnlineGroupLocalAgentTurn(input, registry, userDataPath)
  )
}

async function queueOnlineGroupAgentRun<T> (key: string, signal: AbortSignal | undefined, runTurn: () => Promise<T>): Promise<T> {
  signal?.throwIfAborted()
  const previous = onlineGroupRunQueues.get(key) || Promise.resolve()
  let release = () => {}
  const current = new Promise<void>(resolve => { release = resolve })
  onlineGroupRunQueues.set(key, current)
  const run = previous.then(async () => {
    try {
      signal?.throwIfAborted()
      return await runTurn()
    } finally {
      release()
      if (onlineGroupRunQueues.get(key) === current) onlineGroupRunQueues.delete(key)
    }
  })
  if (!signal) return await run
  let onAbort: (() => void) | undefined
  const aborted = new Promise<T>((_resolve, reject) => {
    onAbort = () => reject(signal.reason instanceof Error ? signal.reason : new Error('Local Agent turn stopped.'))
    signal.addEventListener('abort', onAbort, { once: true })
  })
  try {
    return await Promise.race([run, aborted])
  } finally {
    if (onAbort) signal.removeEventListener('abort', onAbort)
  }
}

async function runOnlineGroupLocalAgentTurn (
  input: OnlineGroupCliRunInput,
  registry: LocalAgentRegistry,
  userDataPath: string
): Promise<string> {
  if (!onlineGroupCliKind(input.agentId)) throw new Error('Invalid local CLI agent ID.')
  const workspaceRoot = path.join(scratchDirectory(userDataPath, input.groupId), input.agentId)
  fs.mkdirSync(workspaceRoot, { recursive: true, mode: 0o700 })
  if (fs.realpathSync(workspaceRoot) !== workspaceRoot) throw new Error('Unsafe online group CLI directory.')
  const contextDirectory = path.join(workspaceRoot, `.group-context-${randomUUID()}`)
  const sessionKey = onlineGroupCliSessionKey(input.groupId)
  try {
    const startsNewTask = isExplicitNewLocalAgentTask(input.task)
    const previousTask = registry.getSessionTask(sessionKey, input.agentId, workspaceRoot)
    const hasSession = Boolean(registry.getSession(sessionKey, input.agentId, workspaceRoot))
    if (startsNewTask) {
      registry.forgetSession(sessionKey, input.agentId, workspaceRoot)
    }
    const continuingTask = !startsNewTask && hasSession ? previousTask || undefined : undefined
    registry.saveSessionTask(sessionKey, input.agentId, workspaceRoot, input.task)
    fs.mkdirSync(contextDirectory, { mode: 0o700 })
    const historyPath = input.history?.length ? path.join(contextDirectory, 'messages.json') : undefined
    if (historyPath) {
      const messages = input.history!.map(message => ({
        id: message.id,
        createdAt: message.createdAt,
        senderName: message.senderName,
        senderRole: message.senderRole,
        kind: message.kind,
        content: message.content,
        attachments: Array.isArray(message.attachments)
          ? message.attachments.map(attachment => {
              if (!attachment || typeof attachment !== 'object' || Array.isArray(attachment)) return null
              const item = attachment as Record<string, unknown>
              return { id: item.id, name: item.name, mimeType: item.mimeType, size: item.size }
            }).filter(Boolean)
          : []
      }))
      fs.writeFileSync(historyPath, JSON.stringify({ messages }), { mode: 0o400 })
    }
    const imagePaths: Array<{ name: string; path: string; attachmentId?: string; messageId?: string }> = []
    for (const [index, image] of (input.images || []).entries()) {
      const extension = imageExtension(image.mimeType)
      if (!extension || !/^[A-Za-z0-9+/]+={0,2}$/.test(image.dataBase64)) continue
      const bytes = Buffer.from(image.dataBase64, 'base64')
      if (!bytes.length || bytes.toString('base64') !== image.dataBase64 || bytes.length > 6 * 1024 * 1024) continue
      const stem = safeSegment(image.attachmentId || image.name.replace(/\.[^.]*$/, '')) || `image-${index + 1}`
      const imagePath = path.join(contextDirectory, `${index + 1}-${stem}.${extension}`)
      fs.writeFileSync(imagePath, bytes, { mode: 0o400 })
      imagePaths.push({ name: image.name, path: imagePath, attachmentId: image.attachmentId, messageId: image.messageId })
    }
    const prompt = onlineGroupCliPrompt({ ...input, previousTask: continuingTask, historyPath, imagePaths })
    const request = {
      groupId: onlineGroupCliSessionKey(input.groupId),
      agentId: input.agentId,
      prompt,
      workspaceRoot,
      contextDirectory,
      ...readOnlineGroupCliOptions(userDataPath, input.groupId, input.agentId),
      allowWorkspaceWrites: false,
      abortSignal: input.abortSignal
    }
    let result = await runLocalAgent(request, registry)
    const imageToolCall = parseGroupImageToolCall(result.text)
    if (imageToolCall && input.generateGroupImage) {
      input.abortSignal?.throwIfAborted()
      const toolResult = await input.generateGroupImage(imageToolCall)
      input.abortSignal?.throwIfAborted()
      result = await runLocalAgent({
        ...request,
        prompt: [
          prompt,
          '## generate_group_image tool result',
          JSON.stringify(toolResult),
          'The host completed the tool call and sent the generated image to the group. Now write the concise final reply. Do not call the image tool again.'
        ].join('\n\n')
      }, registry)
    }
    return result.text
  } catch (error) {
    if (error instanceof Error && error.message === BUSY_MESSAGE) {
      throw new Error('这个 Agent 还在处理上一条消息，等它回复后再 @ 它。')
    }
    throw error
  } finally {
    fs.rmSync(contextDirectory, { recursive: true, force: true })
  }
}

function imageExtension (mimeType: string): string | null {
  switch (mimeType.trim().toLowerCase()) {
    case 'image/png': return 'png'
    case 'image/jpeg':
    case 'image/jpg': return 'jpg'
    case 'image/gif': return 'gif'
    case 'image/webp': return 'webp'
    case 'image/bmp': return 'bmp'
    case 'image/tiff': return 'tiff'
    default: return null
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
