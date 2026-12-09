import { randomBytes } from 'node:crypto'
import type { ImInboundRequest, ImReply } from '../../src/main/im/im-gateway-service.js'
import type { AgentDefinition } from '../../src/shared/agent-workspace-types.js'
import type { JsonRpcResult, RustRpcParams } from './rust-harness-client.js'

/**
 * The LAN side of the main process, as tables and plain functions.
 *
 * Nothing here listens on a port. Discovery, the channel between instances,
 * the online groups and the 19527 interface are in the harness
 * (`harness-rs/crates/lan`, `online-groups`, `lan-api`), which is reached over
 * RPC. What is left in Electron is translation, both ways: the calls the window
 * makes into RPC requests, and the requests the LAN services in the harness
 * make of their host into calls on what only the host has (the Agent store,
 * the engine, the IM bindings).
 *
 * No Electron, no `mainState`, no windows: `ipc.ts` and `services.ts` do the
 * wiring, and a plain Node test can run all of this against fakes.
 */

/** What the starter needs of the harness client. `RustHarnessClient` is one; a test brings an object of its own. */
export interface LanRpcClient {
  /** How many harness processes have become ready so far. It changes at every restart. */
  readonly processGeneration: number
  call (method: string, params?: RustRpcParams): Promise<JsonRpcResult>
}

/**
 * The parameters of `onlineGroups.start`, by the names the harness knows them
 * by. The harness refuses a name it does not know.
 *
 * A type and not an interface: it has to go on the wire as a JSON object, and
 * only the one kind of type is allowed where a JSON object is.
 */
export type OnlineGroupsStartParams = {
  /** Where the identity, the record of peer certificates and the groups are kept. */
  dataDir: string
  hostname?: string
  appVersion?: string
  channelPort?: number
  channelBind?: string
  lanApiPort?: number
  lanApiBind?: string
  /**
   * Admits a request from another machine on the 19527 interface. Left out,
   * the token the interface already has stays, which in a harness process
   * that is new is one the harness made itself. The host makes one for the
   * whole run instead (`createLanApiAuthToken`).
   */
  lanApiAuthToken?: string
}

/** How one of the two listeners fared. A port that could not be had is not a failure of the start: `listening` is false and `error` says why. */
export interface LanListenerStatus {
  listening: boolean
  port: number
  error?: string
}

/** What `onlineGroups.start` answers. */
export interface OnlineGroupsStartResult {
  instanceId: string
  /** The port the other instances reach this one on. */
  channel: LanListenerStatus
  /** The 19527 interface. `authToken` admits a request from another machine, so it does not belong in a log. */
  lanApi: LanListenerStatus & { authToken: string }
}

/** Keeps the online groups running in whichever harness process is the current one. */
export interface LanStarter {
  /**
   * Starts the online groups in the current harness process unless they
   * already are, and answers what `onlineGroups.start` said for it. Calls that
   * arrive while a start is in flight wait for that one.
   */
  ensure (): Promise<OnlineGroupsStartResult>
}

/** The one RPC the starter sends. Named here so the starter and its tests cannot drift apart. */
export const ONLINE_GROUPS_START_METHOD = 'onlineGroups.start'

/**
 * The token that admits a request from another machine on the 19527
 * interface, made by the host: the same for the whole run of the
 * application, whichever harness process it is given to.
 *
 * Left to the harness, each harness process makes one of its own, and it is
 * gone with the process. A phone keeps the token in a cookie from the first
 * time a project page (`/tool/<project>/`) is opened, and a token that has
 * changed since refuses that cookie until the page is opened again. A harness
 * process is replaced whenever it crashes, and it is started again by itself
 * after that, so a token per process would cost every phone its page at
 * every crash.
 *
 * The form is the one the harness makes: 24 random bytes as 48 lower-case
 * hexadecimal digits. It is kept in memory only, so the next run of the
 * application has another.
 *
 * @returns the token, made the first time it is asked for
 */
export function createLanApiAuthToken (): () => string {
  let token: string | null = null
  return () => {
    if (token === null) token = randomBytes(24).toString('hex')
    return token
  }
}

/**
 * Starts the online groups once per harness process.
 *
 * The listeners live in the harness process, so they are gone each time that
 * process is replaced (a crash, a restart in place). Which process answered a
 * start is what tells a later call whether its listeners are still there: the
 * count of processes that have become ready changes at every restart, and on
 * seeing it change the next call starts again.
 *
 * A start that fails is not kept. The next call tries again, since by then the
 * port may be free or the harness may be up.
 *
 * The parameters are asked of `startParams` at every start and not kept from
 * the first, so that is where anything that is one for the whole run (the
 * token of the interface) is given the same to every harness process.
 */
export function createLanStarter (client: () => LanRpcClient | null, startParams: () => OnlineGroupsStartParams): LanStarter {
  // The process the groups were started in, and what starting them answered.
  let started: { generation: number; answer: OnlineGroupsStartResult } | null = null
  // The start in flight.
  let starting: Promise<OnlineGroupsStartResult> | null = null

  const start = (current: LanRpcClient): Promise<OnlineGroupsStartResult> => {
    const promise = current.call(ONLINE_GROUPS_START_METHOD, startParams())
      .then(answer => {
        // The process that answered, not the one that was asked: the call
        // itself brings a harness up when none is running.
        const result = answer as unknown as OnlineGroupsStartResult
        started = { generation: current.processGeneration, answer: result }
        return result
      })
    starting = promise
    // Let go of it as soon as it settles, either way.
    const settled = (): void => {
      if (starting === promise) starting = null
    }
    void promise.then(settled, settled)
    return promise
  }

  return {
    async ensure (): Promise<OnlineGroupsStartResult> {
      const current = client()
      if (!current) throw new Error('Online group service is not initialized.')
      const generation = current.processGeneration
      if (started?.generation === generation) return started.answer
      // A start in flight is waited for, by whoever asks while it is. One
      // that was asked of a process since replaced is not still in flight: it
      // failed with that process, before its successor could be counted.
      if (starting) return await starting
      return await start(current)
    }
  }
}

/**
 * What is to be said of a start whose listeners are not both up: one line for
 * each port that is not listening, and nothing when both are.
 *
 * A port that could not be had does not fail the start, so it is said only
 * where somebody reads the answer. The answer is read each time the groups are
 * started: once as the application starts, and once at every harness process
 * that becomes ready, since the listeners live in that process and are started
 * again in the one that replaces it. On the second path nothing else would say
 * anything, and a listener that has not come back is how the LAN side stays
 * down after a crash.
 *
 * The lines say the port and the reason, and nothing else: the token that
 * admits requests from other machines is not something for a log.
 */
export function lanStartProblems (answer: OnlineGroupsStartResult): string[] {
  const listeners: ReadonlyArray<readonly [string, LanListenerStatus]> = [
    ['The online-group channel', answer.channel],
    ['The LAN API', answer.lanApi]
  ]
  const problems: string[] = []
  for (const [name, status] of listeners) {
    if (status.listening !== false) continue
    // A port that is down without the harness saying why is still down.
    const reason = status.error?.trim() || 'no reason was given'
    problems.push(`[main] ${name} is not listening on port ${status.port}: ${reason}`)
  }
  return problems
}

/** One call the window makes to the online groups. */
export interface OnlineGroupIpcRoute {
  /** The IPC channel, as `preload.ts` invokes it. */
  readonly channel: string
  /** The RPC action. The method is `onlineGroups.` and this. */
  readonly action: string
  /**
   * Positions at which the window passes nothing where the harness wants an
   * empty array. They were default parameters of the hand-written handlers;
   * `ipcRenderer.invoke` delivers an argument that was left out as `undefined`.
   */
  readonly emptyArrayDefaults?: readonly number[]
  /** The old handler answered nothing where the RPC answers `null`. */
  readonly answersVoid?: boolean
}

/**
 * Every call the window makes to the online groups, in the order of
 * `preload.ts`. The arguments of each are passed on as they came, in order, as
 * the positional parameters of the RPC.
 */
export const ONLINE_GROUP_IPC_ROUTES: readonly OnlineGroupIpcRoute[] = [
  { channel: 'onlineGroups:state', action: 'state' },
  { channel: 'onlineGroups:getGroup', action: 'getGroup' },
  { channel: 'onlineGroups:saveIdentity', action: 'saveIdentity' },
  { channel: 'onlineGroups:refresh', action: 'refresh' },
  { channel: 'onlineGroups:trustPeer', action: 'trustPeer' },
  { channel: 'onlineGroups:acknowledge-peer', action: 'acknowledgePeer' },
  { channel: 'onlineGroups:create', action: 'create' },
  { channel: 'onlineGroups:update', action: 'update' },
  { channel: 'onlineGroups:invite', action: 'invite' },
  { channel: 'onlineGroups:requestJoin', action: 'requestJoin' },
  { channel: 'onlineGroups:setMemberAccessRole', action: 'setMemberAccessRole' },
  { channel: 'onlineGroups:acceptInvitation', action: 'acceptInvitation' },
  { channel: 'onlineGroups:declineInvitation', action: 'declineInvitation' },
  { channel: 'onlineGroups:decideJoinRequest', action: 'decideJoinRequest' },
  { channel: 'onlineGroups:addAgent', action: 'addAgent' },
  { channel: 'onlineGroups:getAgentSettings', action: 'getAgentSettings' },
  { channel: 'onlineGroups:updateAgent', action: 'updateAgent' },
  { channel: 'onlineGroups:setAgentGrants', action: 'setAgentGrants' },
  { channel: 'onlineGroups:setViewedGroup', action: 'setViewedGroup', answersVoid: true },
  { channel: 'onlineGroups:removeAgent', action: 'removeAgent' },
  { channel: 'onlineGroups:setMessageReaction', action: 'setMessageReaction' },
  { channel: 'onlineGroups:markMessagesRead', action: 'markMessagesRead', emptyArrayDefaults: [1] },
  { channel: 'onlineGroups:sendMessage', action: 'sendMessage', emptyArrayDefaults: [2] },
  { channel: 'onlineGroups:sync', action: 'sync' },
  { channel: 'onlineGroups:decideDelegation', action: 'decideDelegation' },
  { channel: 'onlineGroups:runAgentMessage', action: 'runAgentMessage' },
  { channel: 'onlineGroups:readAttachment', action: 'readAttachment' },
  { channel: 'onlineGroups:readFile', action: 'readFile' },
  { channel: 'onlineGroups:leave', action: 'leave' },
  { channel: 'onlineGroups:delete', action: 'delete' }
]

/** The row of the table for an IPC channel, or `null` when the window has no such call. */
export function onlineGroupIpcRoute (channel: string): OnlineGroupIpcRoute | null {
  return ONLINE_GROUP_IPC_ROUTES.find(route => route.channel === channel) ?? null
}

/** The RPC name of an action: `sendMessage` is `onlineGroups.sendMessage`. */
export function onlineGroupsMethod (action: string): string {
  return `onlineGroups.${action}`
}

/**
 * The arguments of one window call as the harness takes them. Nothing in them
 * is copied or checked: what the window passed is what goes on the wire.
 */
export function onlineGroupsParams (route: OnlineGroupIpcRoute, args: readonly unknown[]): unknown[] {
  const defaults = route.emptyArrayDefaults
  if (!defaults?.some(index => args[index] === undefined)) return [...args]
  const params = [...args]
  for (const index of defaults) {
    if (params[index] === undefined) params[index] = []
  }
  return params
}

/** What the window gets back for what the harness answered. */
export function onlineGroupsIpcResult (route: OnlineGroupIpcRoute, result: JsonRpcResult): unknown {
  return route.answersVoid ? undefined : result
}

/** Sends one window call to the harness. The harness is up and the online groups are started in it by whoever supplies this. */
export type OnlineGroupsCaller = (method: string, params: unknown[]) => Promise<JsonRpcResult>

/** A listener as `ipcMain.handle` takes it: the IPC event, then the arguments the window passed. */
export type IpcInvokeListener = (event: unknown, ...args: unknown[]) => Promise<unknown>

/** One listener per row of the table, each passing the window's call on and answering what comes back. */
export function onlineGroupIpcListeners (call: OnlineGroupsCaller): Array<{ channel: string; listener: IpcInvokeListener }> {
  return ONLINE_GROUP_IPC_ROUTES.map(route => ({
    channel: route.channel,
    listener: async (_event: unknown, ...args: unknown[]) => {
      const result = await call(onlineGroupsMethod(route.action), onlineGroupsParams(route, args))
      return onlineGroupsIpcResult(route, result)
    }
  }))
}

/**
 * The RPC by which the window says which group's chat it has open and is
 * reading, `null` for none. Named here so that what keeps the call and what
 * sends it again cannot drift apart.
 */
export const ONLINE_GROUPS_SET_VIEWED_GROUP_METHOD = 'onlineGroups.setViewedGroup'

/**
 * Which group the window is reading, as it last said so to the harness and the
 * harness answered.
 *
 * The harness keeps that in its process: it is how a group that is open is not
 * marked "@-named, not opened yet" when somebody names this machine there. The
 * window says it when its focus changes and at no other time, so after the
 * harness process is replaced (a crash, and the restart that brings it back)
 * the process that comes up knows nothing of it until the focus changes again,
 * and until then a name in the group that is open is marked unread.
 *
 * So every call of the window to the online groups goes through here, and the
 * last one the harness answered is what a harness process that becomes ready
 * is told of again. It is the only call that is sent again: the others are
 * actions taken once, and what they changed is in the files of the groups.
 */
export interface ViewedGroupMemory {
  /**
   * The arguments of the last call the harness answered, as they were; `null`
   * until there is one. The window saying it reads no group is a call like any
   * other, kept as `[null]`.
   */
  params (): unknown[] | null
  /**
   * One call of the window on its way to the harness and back, answered as the
   * harness answered it. A call the harness did not answer is not kept, and
   * what was kept stays: what the window asked is not what the process was
   * told. No other call is kept.
   */
  pass<T> (method: string, params: readonly unknown[], answer: Promise<T>): Promise<T>
}

export function createViewedGroupMemory (): ViewedGroupMemory {
  let last: unknown[] | null = null
  return {
    params: () => last,
    async pass<T> (method: string, params: readonly unknown[], answer: Promise<T>): Promise<T> {
      const result = await answer
      // A copy, and the elements as they are: what goes on the wire again is what went before.
      if (method === ONLINE_GROUPS_SET_VIEWED_GROUP_METHOD) last = [...params]
      return result
    }
  }
}

/** The names of the requests the LAN services in the harness make of this host. */
export const LAN_HOST_REQUESTS = {
  runAgent: 'onlineGroups.runAgent',
  resolveAgent: 'onlineGroups.resolveAgent',
  aiChat: 'lanApi.ai.chat',
  aiTools: 'lanApi.ai.tools',
  aiConfigure: 'lanApi.ai.configure',
  aiSettingsGet: 'lanApi.ai.settings.get',
  aiSettingsSave: 'lanApi.ai.settings.save',
  systemStatus: 'lanApi.system.status',
  imHandle: 'lanApi.im.handle'
} as const

/** Whether a host request is one the LAN services in the harness made, and so is answered from here. */
export function isLanHostRequest (kind: string): boolean {
  return kind === LAN_HOST_REQUESTS.runAgent
    || kind === LAN_HOST_REQUESTS.resolveAgent
    || kind.startsWith('lanApi.')
}

/** An Agent of this machine as a group is told of it. */
export interface LanAgent {
  id: string
  name: string
  icon?: string
  description?: string
  /** `local-cli` for a command-line platform, which is how the harness tells one from an Agent the engine runs. */
  providerId?: string
}

/** What the harness asks when an Agent of this machine is to work in a group. */
export interface LanRunAgentInput {
  agentId: string
  task: string
  context?: string
  images?: Array<{ name: string; mimeType: string; dataBase64: string; attachmentId?: string; messageId?: string }>
  groupName?: string
  groupId: string
  standingGrant?: boolean
}

export interface LanRunAgentAttachment {
  name: string
  mimeType: string
  dataBase64: string
}

export interface LanRunAgentResult {
  text: string
  attachments?: LanRunAgentAttachment[]
}

/** The three AI settings the 19527 interface reads and writes. Each is there only when the request had it. */
export interface LanAiSettings {
  apiKey?: string
  baseUrl?: string
  model?: string
}

/**
 * What the LAN services need of this host. Each is a thing only the host has;
 * the harness sends the request and takes the answer.
 */
export interface LanHostOperations {
  /** Runs one of this machine's Agents for a group and answers what it said. A throw, or nothing said, is the Agent not having run. */
  runGroupAgent (input: LanRunAgentInput): Promise<string | LanRunAgentResult>
  /** Which Agent of this machine an id is; `null` when there is none. */
  resolveAgent (agentId: string): Promise<LanAgent | null>
  aiChat (messages: unknown): Promise<unknown>
  aiTools (): Promise<unknown[]>
  aiConfigure (config: LanAiSettings): void
  aiSettingsGet (): unknown
  /** Saves the settings first; the engine is told only once they are saved. */
  aiSettingsSave (config: LanAiSettings): void
  systemStatus (): Promise<unknown>
  imHandle (request: ImInboundRequest): Promise<ImReply>
}

/**
 * Answers one request of the LAN services in the harness by picking the
 * operation it names and putting its result in the shape the harness expects.
 * An operation that throws is left to: the caller has the one place that
 * turns a failure into the answer `{ error }`.
 *
 * @param kind the `requestKind` of the host request
 * @param payload what came with it
 */
export async function answerLanHostRequest (kind: string, payload: unknown, operations: LanHostOperations): Promise<JsonRpcResult> {
  const input = recordOf(payload)
  switch (kind) {
    case LAN_HOST_REQUESTS.runAgent:
      {
        const result = await operations.runGroupAgent(runAgentInputOf(input))
        if (typeof result === 'string') return { text: result }
        let totalImageChars = 0
        const attachments = (result.attachments || []).slice(0, 5).filter(attachment => {
          if (
            !attachment
            || typeof attachment.name !== 'string'
            || typeof attachment.mimeType !== 'string'
            || !/^image\/(png|jpeg|gif|webp|svg\+xml)$/i.test(attachment.mimeType)
            || typeof attachment.dataBase64 !== 'string'
            || !/^[A-Za-z0-9+/]+={0,2}$/.test(attachment.dataBase64)
            || attachment.dataBase64.length > 8_400_000
            || totalImageChars + attachment.dataBase64.length > 10_000_000
          ) return false
          totalImageChars += attachment.dataBase64.length
          return true
        }).map(attachment => ({ ...attachment, name: attachment.name.slice(0, 240) }))
        return {
          text: typeof result.text === 'string' ? result.text : '',
          ...(attachments.length ? { attachments } : {})
        }
      }
    case LAN_HOST_REQUESTS.resolveAgent:
      // `null` included: it is how the harness is told this machine has no such Agent.
      return { agent: await operations.resolveAgent(textOf(input.agentId)) ?? null }
    case LAN_HOST_REQUESTS.aiChat:
      return jsonResultOf(await operations.aiChat(input.messages))
    case LAN_HOST_REQUESTS.aiTools:
      return jsonResultOf(await operations.aiTools())
    case LAN_HOST_REQUESTS.aiConfigure:
      operations.aiConfigure(aiSettingsIn(input, false))
      return { success: true }
    case LAN_HOST_REQUESTS.aiSettingsGet:
      return jsonResultOf(operations.aiSettingsGet())
    case LAN_HOST_REQUESTS.aiSettingsSave:
      operations.aiSettingsSave(aiSettingsIn(input, true))
      return { success: true }
    case LAN_HOST_REQUESTS.systemStatus:
      return jsonResultOf(await operations.systemStatus())
    case LAN_HOST_REQUESTS.imHandle:
      return jsonResultOf(await operations.imHandle(input as unknown as ImInboundRequest))
    default:
      throw new Error(`Unsupported LAN host request: ${kind}`)
  }
}

/** One Agent of the store as the groups are told of it: the five fields they read, and nothing else of the store's record. */
export function lanAgentOf (agent: AgentDefinition): LanAgent {
  const { id, name, icon, description, providerId } = agent
  return { id, name, icon, description, providerId }
}

const AI_SETTING_KEYS: readonly string[] = ['apiKey', 'baseUrl', 'model']

function recordOf (value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {}
}

function textOf (value: unknown): string {
  return typeof value === 'string' ? value : ''
}

function runAgentInputOf (input: Record<string, unknown>): LanRunAgentInput {
  const images: NonNullable<LanRunAgentInput['images']> = []
  let totalImageChars = 0
  if (Array.isArray(input.images)) {
    for (const item of input.images.slice(0, 8)) {
      if (!item || typeof item !== 'object' || Array.isArray(item)) continue
      const image = item as Record<string, unknown>
      if (typeof image.name !== 'string' || typeof image.mimeType !== 'string' || typeof image.dataBase64 !== 'string') continue
      const rawMimeType = image.mimeType.trim().toLowerCase()
      const mimeType = rawMimeType === 'image/jpg' ? 'image/jpeg' : rawMimeType
      const dataBase64 = image.dataBase64.trim()
      if (!/^image\/(png|jpeg|gif|webp)$/.test(mimeType) || !/^[A-Za-z0-9+/]+={0,2}$/.test(dataBase64)) continue
      if (dataBase64.length > 9_000_000 || totalImageChars + dataBase64.length > 10_000_000) continue
      totalImageChars += dataBase64.length
      images.push({
        name: image.name.trim().slice(0, 240) || 'group-image',
        mimeType,
        dataBase64,
        ...(typeof image.attachmentId === 'string' ? { attachmentId: image.attachmentId.slice(0, 160) } : {}),
        ...(typeof image.messageId === 'string' ? { messageId: image.messageId.slice(0, 160) } : {})
      })
    }
  }
  return {
    agentId: textOf(input.agentId),
    task: textOf(input.task),
    context: typeof input.context === 'string' ? input.context : undefined,
    ...(images.length > 0 ? { images } : {}),
    groupName: typeof input.groupName === 'string' ? input.groupName : undefined,
    groupId: textOf(input.groupId),
    ...(input.standingGrant === true ? { standingGrant: true } : {})
  }
}

/**
 * The AI settings a request carries: of the three keys, only the ones it has.
 * `stringsOnly` keeps a key only when its value is a string, which is all a
 * saved setting can be.
 */
function aiSettingsIn (input: Record<string, unknown>, stringsOnly: boolean): LanAiSettings {
  const config: Record<string, string> = {}
  for (const key of AI_SETTING_KEYS) {
    if (!Object.hasOwn(input, key)) continue
    const value = input[key]
    if (stringsOnly ? typeof value === 'string' : value !== undefined) config[key] = value as string
  }
  return config
}

/** What an operation answered, as it goes on the wire. JSON has no `undefined`: nothing is sent as `null`, so that the answer is a result and not a reply without one. */
function jsonResultOf (value: unknown): JsonRpcResult {
  return (value ?? null) as JsonRpcResult
}
