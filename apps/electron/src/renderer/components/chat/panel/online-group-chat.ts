import { computed, onBeforeUnmount, ref, watch, type ComputedRef, type Ref } from 'vue'
import type { ComposerTranslation } from 'vue-i18n'
import type { LocalAgentProfile } from '../../../../shared/local-agent-types.js'
import type {
  OnlineGroup,
  OnlineGroupDelegation,
  OnlineGroupFileInput,
  OnlineGroupIdentity,
  OnlineGroupInboxItem,
  OnlineGroupMessage,
  OnlineGroupState
} from '../../../../shared/online-group-types.js'
import { getMessageReplyText } from '../message-utils'
import {
  applyOnlineGroupCatalogState,
  onlineGroupCatalog,
  readOnlineGroupCatalog,
  rawOnlineGroupId
} from './online-group-catalog'
import type {
  AgentDefinition,
  AgentGroupDefinition,
  ChatMessage,
  PendingAttachment,
  PendingImage
} from './types'

interface OnlineGroupChatOptions {
  t: ComposerTranslation
  messages: Ref<ChatMessage[]>
  inputText: Ref<string>
  pendingImages: Ref<PendingImage[]>
  pendingFiles: Ref<PendingAttachment[]>
  uploadFeedback: Ref<string>
  currentConversationId: Ref<string | null>
  navigationVersion?: Ref<number>
  selectedGroupId: Ref<string>
  currentGroupDefinition: ComputedRef<AgentGroupDefinition | null>
  availableAgents: Ref<AgentDefinition[]>
  availableAgentGroups: Ref<AgentGroupDefinition[]>
  /** False while the app shell has this panel hidden; the open group is not being read then. */
  panelVisible?: Ref<boolean>
}

const ONLINE_GROUP_CATALOG_ACTIONS = new Set([
  'identity',
  'group-created',
  'group-updated',
  'group-joined',
  'group-left',
  'group-deleted',
  'invitation-received',
  'join-request-received',
  'join-request-decided',
  'member-added',
  'member-updated',
  'member-removed',
  'delegation-created',
  'delegation-received',
  'delegation-decided',
  'delegation-queued',
  'delegation-running',
  'delegation-completed',
  'delegation-failed',
  'group-synced',
  'mentioned',
  'mention-seen'
])

function dataUrlBase64 (dataUrl: string): string {
  const index = dataUrl.indexOf(',')
  return index >= 0 ? dataUrl.slice(index + 1) : dataUrl
}

function textBase64 (value: string): string {
  const bytes = new TextEncoder().encode(value)
  let binary = ''
  for (const byte of bytes) binary += String.fromCharCode(byte)
  return btoa(binary)
}

function imageExtension (mimeType: string): string {
  if (mimeType.includes('jpeg')) return 'jpg'
  if (mimeType.includes('webp')) return 'webp'
  if (mimeType.includes('gif')) return 'gif'
  if (mimeType.includes('svg')) return 'svg'
  return 'png'
}

function isAbsolutePath (value: string): boolean {
  return /^(?:[A-Za-z]:[\\/]|\/)/.test(value)
}

function mapOnlineMessages (
  group: OnlineGroup,
  state: OnlineGroupState,
  t: ComposerTranslation
): ChatMessage[] {
  const selfPeerId = state.identity.instanceId
  // Index the snapshot once. Preserve the first match when peers share an
  // agent name or a sync temporarily supplies duplicate rows.
  type Member = OnlineGroup['members'][number]
  const membersById = new Map<string, Member>()
  const humansByPeer = new Map<string, Member>()
  const agentsByPeer = new Map<string, Map<string, Member>>()
  for (const member of group.members) {
    if (!membersById.has(member.id)) membersById.set(member.id, member)
    if (member.kind === 'human') {
      if (!humansByPeer.has(member.peerId)) humansByPeer.set(member.peerId, member)
    } else if (member.kind === 'agent') {
      let agents = agentsByPeer.get(member.peerId)
      if (!agents) {
        agents = new Map()
        agentsByPeer.set(member.peerId, agents)
      }
      const name = member.agentName || member.role
      if (!agents.has(name)) agents.set(name, member)
    }
  }
  const messagesById = new Map<string, OnlineGroupMessage>()
  const representedDelegations = new Set<string>()
  for (const message of group.messages) {
    if (!messagesById.has(message.id)) messagesById.set(message.id, message)
    if (message.delegationId) representedDelegations.add(message.delegationId)
  }
  const messageEntries = group.messages.map(message => {
    const human = humansByPeer.get(message.senderPeerId)
    const agent = message.kind === 'agent'
      ? agentsByPeer.get(message.senderPeerId)?.get(message.senderName)
      : undefined
    const original = message.replyTo ? messagesById.get(message.replyTo) : undefined
    const isSelfHuman = message.kind === 'human' && message.senderPeerId === selfPeerId
    const blocks = []
    if (message.content.trim()) {
      blocks.push({ id: `online-content:${message.id}`, kind: 'content' as const, content: message.content })
    }
    for (const attachment of message.attachments) {
      blocks.push({
        id: `online-attachment:${message.id}:${attachment.id}`,
        kind: 'online_group_attachment' as const,
        groupId: group.id,
        attachment
      })
    }
    return {
      at: message.createdAt,
      message: {
        role: isSelfHuman ? 'user' : 'assistant',
        speakerKind:message.kind,
        online: {
          groupId: group.id, messageId: message.id, senderPeerId: message.senderPeerId,
          senderMemberId: agent?.id || human?.id,
          selfPeerId,
          reactions: (message.reactions || []).filter(r => r.active).map(r => ({
            ...r, name: humansByPeer.get(r.peerId)?.peerName || r.peerId
          })),
          receipts: isSelfHuman ? (message.receipts || []).map(receipt => ({
            ...receipt, name: humansByPeer.get(receipt.peerId)?.peerName || receipt.peerId
          })) : [],
          reply: message.replyTo ? {
            messageId: message.replyTo,
            author: original?.senderName || '',
            image: original?.attachments.find(file => /^image\/(png|jpeg|webp|gif|avif|bmp|svg\+xml)$/i.test(file.mimeType)),
            text: original?.content || original?.attachments.map(file => file.name).join(', ') || t('onlineGroups.replyUnavailable')
          } : undefined,
        },
        id: `online:${message.id}`,
        content: message.content,
        speakerName: message.kind === 'agent'
          ? (agent?.agentName || message.senderName)
          : (human?.peerName || message.senderName),
        speakerIcon: message.kind === 'agent'
          ? (agent?.agentIcon || message.senderAvatar || '🤖')
          : (human?.avatar || message.senderAvatar || '👤'),
        modelLabel: message.kind === 'agent'
          ? [t('onlineGroups.agentBadge'), human?.peerName].filter(Boolean).join(' · ')
          : t('onlineGroups.humanMemberBadge'),
        blocks
      } satisfies ChatMessage
    }
  })
  const delegationEntries = group.delegations.flatMap(delegation => {
    if (delegation.status === 'completed' && representedDelegations.has(delegation.id)) return []
    const target = membersById.get(delegation.toAgentMemberId)
    const owner = humansByPeer.get(delegation.toOwnerPeerId)
    return [{
      at: delegation.createdAt,
      message: {
        role: 'assistant',
        id: `online-delegation:${delegation.id}`,
        speakerKind: 'agent',
        content: '',
        speakerName: target?.agentName || delegation.toAgentName,
        speakerIcon: target?.agentIcon || '🤖',
        modelLabel: [t('onlineGroups.agentBadge'), owner?.peerName].filter(Boolean).join(' · '),
        blocks: [{
          id: `online-delegation-status:${delegation.id}`,
          kind: 'online_group_delegation' as const,
          delegation,
          ownerName: owner?.peerName,
          targetIcon: target?.agentIcon || '🤖'
        }]
      } satisfies ChatMessage
    }]
  })

  return [...messageEntries, ...delegationEntries]
    .sort((left, right) => (
      left.at.localeCompare(right.at)
      || (left.message.id || '').localeCompare(right.message.id || '')
    ))
    .map(entry => entry.message)
}

function blockSignature (block: NonNullable<ChatMessage['blocks']>[number]): string {
  if (block.kind === 'online_group_delegation') {
    return `${block.kind}:${block.delegation.id}:${block.delegation.status}:${block.delegation.updatedAt}`
  }
  if (block.kind === 'online_group_attachment') {
    return `${block.kind}:${block.attachment.id}`
  }
  return block.kind
}

function messageSignature (messages: ChatMessage[]): string {
  return messages.map(message => {
    const text = typeof message.content === 'string'
      ? message.content
      : message.content.map(part => part.text || '').join('')
    const blockKinds = (message.blocks || []).map(blockSignature).join(',')
    return `${message.id || ''}:${text}:${blockKinds}:${message.modelLabel || ''}:${message.speakerName || ''}:${message.speakerIcon || ''}:${JSON.stringify(message.online || {})}`
  }).join('|')
}

export function createOnlineGroupChatState (options: OnlineGroupChatOptions) {
  const {
    t,
    messages,
    inputText,
    pendingImages,
    pendingFiles,
    uploadFeedback,
    currentConversationId,
    selectedGroupId,
    currentGroupDefinition,
    availableAgents,
    availableAgentGroups,
    panelVisible
  } = options
  const api = window.electronAPI!

  // A network request belongs to its message, never to the current draft.
  const outbox = ref<Record<string, {groupId: string; message: OnlineGroupMessage; previews: Record<string,string>; knownIds: string[]; done?: boolean; error?: string}>>({})
  const onlineReply = ref<{messageId: string; author: string; text: string} | null>(null)
  const sending = ref(false)
  const busy = ref(false)
  let activeRefresh: Promise<void> | null = null
  let pollTimer: ReturnType<typeof setInterval> | null = null
  let changeCleanup: (() => void) | null = null
  let refreshScheduled: ReturnType<typeof setTimeout> | null = null
  let lastMessageSignature = ''

  const activeOnlineGroupId = computed(() => (
    currentGroupDefinition.value?.online?.groupId
    || rawOnlineGroupId(selectedGroupId.value)
  ))
  const isOnlineGroupConversation = computed(() => Boolean(activeOnlineGroupId.value))
  const activeOnlineGroup = computed<OnlineGroup | null>(() => {
    if (!activeOnlineGroupId.value) return null
    return onlineGroupCatalog.state.value?.groups.find(group => group.id === activeOnlineGroupId.value) || null
  })
  const onlineGroupIdentity = computed<OnlineGroupIdentity | null>(() => onlineGroupCatalog.state.value?.identity || null)
  const selfPeerId = computed(() => onlineGroupIdentity.value?.instanceId || '')
  const isOnlineGroupOwner = computed(() => Boolean(
    activeOnlineGroup.value && selfPeerId.value && activeOnlineGroup.value.ownerPeerId === selfPeerId.value
  ))
  /** Owners and admins are the ones who deal with join requests and invitations. */
  const canManageJoin = computed(() => isOnlineGroupOwner.value || activeOnlineGroup.value?.accessRole === 'admin')
  const pendingJoinRequests = computed<OnlineGroupInboxItem[]>(() => {
    const group = activeOnlineGroup.value
    if (!group || !canManageJoin.value) return []
    return (onlineGroupCatalog.state.value?.inbox || []).filter(item => (
      item.type === 'join-request'
      && item.direction === 'incoming'
      && item.groupId === group.id
      && item.status === 'pending'
    ))
  })

  // Installed platforms belong to this machine. Probe once across rooms and
  // check again when opening the "add agent" dialog.
  const localCliProfiles = ref<LocalAgentProfile[]>([])
  const localCliChecked = ref(false)
  let checkingCli = false

  async function refreshLocalCliProfiles (): Promise<void> {
    if (checkingCli) return
    checkingCli = true
    try {
      localCliProfiles.value = await api.discoverLocalAgents()
      localCliChecked.value = true
    } catch {
      // The dialog offers no CLI platforms until the next check.
    } finally {
      checkingCli = false
    }
  }

  /** CLI platforms the "add agent" dialog offers for this group. */
  const addableCliProfiles = computed<LocalAgentProfile[]>(() => {
    if (!activeOnlineGroup.value || !selfPeerId.value) return []
    return localCliProfiles.value.filter(profile => profile.available)
  })
  /** Tells "nothing installed" apart from "everything installed is already in the group". */
  const localCliInstalled = computed(() => localCliProfiles.value.some(profile => profile.available))
  const pendingApprovals = computed<OnlineGroupDelegation[]>(() => {
    const group = activeOnlineGroup.value
    const selfPeerId = onlineGroupIdentity.value?.instanceId
    if (!group || !selfPeerId) return []
    return group.delegations.filter(delegation => (
      delegation.status === 'pending_owner_approval'
      && delegation.toOwnerPeerId === selfPeerId
    ))
  })

  function applyState (state: OnlineGroupState): void {
    applyOnlineGroupCatalogState(state, availableAgentGroups)
  }

  function renderGroup(group: OnlineGroup, state: OnlineGroupState): void {
    // Older harnesses do not echo client message ids. Match each optimistic
    // entry to one newly persisted row, so polling never renders both copies.
    const claimed = new Set<string>()
    for (const [key, entry] of Object.entries(outbox.value)) {
      if(entry.groupId!==group.id) continue
      let saved=group.messages.find(message=>message.id===entry.message.id)
      if(!saved) saved=group.messages.find(message=>!claimed.has(message.id) && !entry.knownIds.includes(message.id)
        && message.senderPeerId===entry.message.senderPeerId && message.kind==='human'
        && message.content===entry.message.content && message.attachments.length===entry.message.attachments.length)
      if(saved) {
        claimed.add(saved.id)
        entry.message={...entry.message,...saved}
        if((entry.done && saved.receipts !== undefined) || (entry.error && saved.receipts?.some(r=>r.status==='delivered'||r.status==='read'))) delete outbox.value[key]
      }
    }
    const entries = Object.values(outbox.value).filter(entry => entry.groupId === group.id)
    let combined = group
    if (entries.length) {
      const persisted = group.messages.map(message => {
        const local = entries.find(entry => entry.message.id === message.id)
        return message.receipts || !local ? message : { ...message, receipts: local.message.receipts }
      })
      const unsaved = entries.filter(entry => !group.messages.some(message => message.id === entry.message.id))
      combined = { ...group, messages: [...persisted, ...unsaved.map(entry => entry.message)] }
    }
    const mapped = mapOnlineMessages(combined, state, t)
    for (const message of entries.length ? mapped : []) {
      const local = message.online && entries.find(entry=>entry.message.id===message.online!.messageId)
      if (!local || !message.online) continue
      message.online.error = local.error
      for (const block of message.blocks || []) {
        if (block.kind === 'online_group_attachment') block.previewUrl = local.previews[block.attachment.id]
      }
    }
    const signature = `${group.id}:${messageSignature(mapped)}`
    if (signature !== lastMessageSignature) {
      messages.value = mapped
      lastMessageSignature = signature
    }
  }

  function renderActive(): void {
    const state = onlineGroupCatalog.state.value
    const group = activeOnlineGroup.value
    if (state && group) renderGroup(group, state)
  }

  function replyToOnlineMessage(message: ChatMessage): void {
    if (!message.online) return
    onlineReply.value = {messageId:message.online.messageId, author:message.speakerName || t('chatUi.you'),
      text: getMessageReplyText(message)}
  }
  const reactionInFlight = new Set<string>()
  async function reactToOnlineMessage(payload: {message: ChatMessage; emoji: string; active: boolean}): Promise<void> {
    const online = payload.message.online
    if (!online || !api.setOnlineGroupMessageReaction) return
    const key = `${online.groupId}:${online.messageId}:${payload.emoji}`
    if (reactionInFlight.has(key)) return
    reactionInFlight.add(key)
    uploadFeedback.value = ''
    try {
      const result = await api.setOnlineGroupMessageReaction(online.groupId, online.messageId, payload.emoji, payload.active)
      if (!result.ok) throw new Error('Reaction was not saved')
      await refreshCatalog()
    } catch (error) {
      uploadFeedback.value = t('onlineGroups.reactionFailed')
    } finally { reactionInFlight.delete(key) }
  }
  const readInFlight = new Set<string>()
  async function markOnlineMessagesRead(messageIds: string[]): Promise<void> {
    if (panelVisible?.value === false || !readWindowFocus() || !activeOnlineGroupId.value || !api.markOnlineGroupMessagesRead) return
    const groupId=activeOnlineGroupId.value
    if(readInFlight.has(groupId)) return
    readInFlight.add(groupId)
    try { await api.markOnlineGroupMessagesRead(groupId, messageIds) } catch { /* retry on next visible read pass */ }
    finally { readInFlight.delete(groupId) }
  }

  async function refreshActiveOnlineGroup (): Promise<void> {
    if (!currentConversationId.value || !activeOnlineGroupId.value) return
    // Only polling waits for a pending read. Switching rooms or committing a
    // change always starts a fresh read, even while the old room is slow.
    const request = refreshCatalog()
    activeRefresh = request
    await request
    if (activeRefresh === request) activeRefresh = null
  }

  function scheduleRefresh (): void {
    if (refreshScheduled) return
    refreshScheduled = setTimeout(() => {
      refreshScheduled = null
      void refreshActiveOnlineGroup()
    }, 120)
  }

  function refreshCatalog (): Promise<void> {
    return readOnlineGroupCatalog(availableAgentGroups)
  }

  function stopPolling (): void {
    if (pollTimer) clearInterval(pollTimer)
    pollTimer = null
    if (refreshScheduled) clearTimeout(refreshScheduled)
    refreshScheduled = null
  }

  function startPolling (): void {
    stopPolling()
    if (!isOnlineGroupConversation.value) return
    pollTimer = setInterval(() => {
      if (!activeRefresh) void refreshActiveOnlineGroup()
    }, 3500)
  }

  watch(
    [activeOnlineGroupId, currentConversationId, activeOnlineGroup, () => options.navigationVersion?.value],
    ([groupId, conversationId, group, version], [previousGroupId, previousConversationId, , previousVersion]) => {
      if (!groupId || !conversationId) {
        stopPolling()
        return
      }
      // Navigation can leave and return to the same room in one Vue tick.
      const opening = groupId !== previousGroupId || conversationId !== previousConversationId || version !== previousVersion
      if (opening) {
        lastMessageSignature = ''
        onlineReply.value = null
      }
      // Paint the catalog snapshot in the same Vue update as navigation.
      // Subsequent snapshots always render the currently selected group.
      if (group) renderActive()
      else {
        messages.value = []
        lastMessageSignature = ''
      }
      if (!opening) return
      void refreshActiveOnlineGroup()
      if (!localCliChecked.value) void refreshLocalCliProfiles()
      startPolling()
    },
    { immediate: true }
  )

  changeCleanup = api.onOnlineGroupsChanged?.((event) => {
    if (ONLINE_GROUP_CATALOG_ACTIONS.has(event.action)) {
      void refreshCatalog()
      return
    }
    if (!isOnlineGroupConversation.value) return
    if (!event.groupId || event.groupId === activeOnlineGroupId.value) scheduleRefresh()
  }) || null

  // Which group is being read. The main process keeps the "@-named, not opened
  // yet" marks and drops a group's mark once it is the one open here, so this
  // reports that whenever it changes: another group opened, the window losing
  // or regaining focus, or the app shell hiding or showing the chat.
  function readWindowFocus (): boolean {
    return typeof document.hasFocus === 'function' ? document.hasFocus() : true
  }
  const windowFocused = ref(readWindowFocus())
  function syncWindowFocus (): void {
    windowFocused.value = readWindowFocus()
  }
  window.addEventListener('focus', syncWindowFocus)
  window.addEventListener('blur', syncWindowFocus)

  watch(
    [activeOnlineGroupId, windowFocused, computed(() => panelVisible?.value !== false)],
    ([groupId, focused, visible]) => {
      void Promise.resolve(api.setOnlineGroupViewed(focused && visible ? groupId || null : null))
        .catch(() => undefined)
    },
    { immediate: true }
  )

  onBeforeUnmount(() => {
    stopPolling()
    changeCleanup?.()
    changeCleanup = null
    window.removeEventListener('focus', syncWindowFocus)
    window.removeEventListener('blur', syncWindowFocus)
  })

  async function buildFiles (images: PendingImage[], attachments: PendingAttachment[]): Promise<OnlineGroupFileInput[]> {
    const files: OnlineGroupFileInput[] = []
    images.forEach((image, index) => {
      files.push({
        name: `image-${index + 1}.${imageExtension(image.mimeType)}`,
        mimeType: image.mimeType || 'image/png',
        dataBase64: dataUrlBase64(image.base64)
      })
    })
    for (const file of attachments) {
      if (files.length >= 5) break
      if (isAbsolutePath(file.filePath) && api.readOnlineGroupFile) {
        const read = await api.readOnlineGroupFile(file.filePath, file.name, file.fileType)
        files.push({
          name: read.name || file.name,
          mimeType: read.mimeType || 'application/octet-stream',
          dataBase64: read.dataBase64
        })
      } else if (file.promptContent) {
        files.push({
          name: file.name || 'attachment.txt',
          mimeType: 'text/plain',
          dataBase64: textBase64(file.promptContent)
        })
      }
    }
    return files.slice(0, 5)
  }

  async function sendOnlineGroupMessage (): Promise<boolean> {
    const group = activeOnlineGroup.value
    const identity = onlineGroupIdentity.value
    if (!group || !identity) return false
    const text = inputText.value.trim()
    const images = pendingImages.value.map(image => ({...image}))
    const attachments = pendingFiles.value.map(file => ({...file}))
    if (!text && !images.length && !attachments.length) return false
    // Peer chat must transfer actual bytes. Never expose local reference paths
    // or send a text excerpt in place of the original binary attachment.
    if (images.length + attachments.length > 5 || attachments.some(file => file.mode === 'reference')) {
      uploadFeedback.value = t('onlineGroups.fileLimit')
      return false
    }
    if (attachments.some(file => file.mode === 'excerpt' && !isAbsolutePath(file.filePath))) {
      uploadFeedback.value = t('mainDialog.attachmentUseLocalFile')
      return false
    }
    const id = crypto.randomUUID()
    const reply = onlineReply.value
    const now = new Date().toISOString()
    const previews: Record<string,string> = {}
    const files = [...images.map((image,index) => ({id:`${id}-image-${index}`, name:`image-${index+1}.${imageExtension(image.mimeType)}`,
      mimeType:image.mimeType, size:0, sha256:'', sourcePeerId:identity.instanceId})),
      ...attachments.map((file,index)=>({id:`${id}-file-${index}`, name:file.name, mimeType:'application/octet-stream',size:0,sha256:'',sourcePeerId:identity.instanceId}))]
    images.forEach((image,index)=>{previews[files[index].id]=image.base64.startsWith('data:') ? image.base64 : `data:${image.mimeType};base64,${image.base64}`})
    outbox.value[id] = {groupId:group.id, previews, knownIds:group.messages.map(message=>message.id), message:{id,groupId:group.id,senderPeerId:identity.instanceId,
      senderName:identity.displayName,senderRole:'',kind:'human',content:text,attachments:files,createdAt:now,
      replyTo:reply?.messageId, receipts:group.members.filter(m=>m.kind==='human'&&m.peerId!==identity.instanceId)
        .map(m=>({peerId:m.peerId,status:'pending',updatedAt:now}))}}
    inputText.value = ''; pendingImages.value = []; pendingFiles.value = []; onlineReply.value = null
    uploadFeedback.value = ''
    renderActive()
    // Start independently. Later completion must never clear the next draft,
    // its attachments, or another group's composer.
    void (async () => {
      try {
        const payload = await buildFiles(images, attachments)
        const result=await api.sendOnlineGroupMessage(group.id, text, payload, {messageId:id, replyTo:reply?.messageId})
        const entry=outbox.value[id]
        if(entry) {
          const saved=result.group.messages.find(m=>m.id===(result.messageId || id))
            || [...result.group.messages].reverse().find(m=>!entry.knownIds.includes(m.id) && m.senderPeerId===identity.instanceId && m.content===text)
          if(saved) entry.message={...entry.message,...saved}
          if(saved && saved.receipts===undefined) {
            entry.message.receipts=(entry.message.receipts || []).map(receipt=>{
              const error=result.deliveryErrors.find(error=>error.startsWith(`${receipt.peerId}:`))
              return {...receipt,status:error?'failed':'delivered',error,updatedAt:new Date().toISOString()}
            })
          }
          entry.done=true
        }
        await refreshActiveOnlineGroup()
        const saved = onlineGroupCatalog.state.value?.groups.find(g=>g.id===group.id)?.messages.some(m=>m.id===id)
        if (saved) delete outbox.value[id]
      } catch (error) {
        const entry = outbox.value[id]
        if (entry) entry.error = error instanceof Error ? error.message : String(error)
      }
      renderActive()
    })()
    return true
  }

  async function decideDelegation (groupId: string, delegationId: string, approved: boolean): Promise<void> {
    if (busy.value) return
    busy.value = true
    try {
      await api.decideOnlineGroupDelegation(groupId, delegationId, approved)
      await refreshActiveOnlineGroup()
    } catch (error) {
      uploadFeedback.value = error instanceof Error ? error.message : String(error)
    } finally {
      busy.value = false
    }
  }

  async function addAgent (groupId: string, agentId: string): Promise<void> {
    if (busy.value || !agentId) return
    busy.value = true
    try {
      const group = await api.addOnlineGroupAgent(groupId, agentId)
      await refreshActiveOnlineGroup()
      const missed = group.deliveryErrors?.length || 0
      if (missed > 0) {
        uploadFeedback.value = t('onlineGroups.deliveryPartial', { count: missed })
      }
    } catch (error) {
      uploadFeedback.value = error instanceof Error ? error.message : String(error)
    } finally {
      busy.value = false
    }
  }

  async function removeAgent (groupId: string, memberId: string): Promise<void> {
    if (busy.value) return
    busy.value = true
    try {
      await api.removeOnlineGroupAgent(groupId, memberId)
      await refreshActiveOnlineGroup()
    } catch (error) {
      uploadFeedback.value = error instanceof Error ? error.message : String(error)
    } finally {
      busy.value = false
    }
  }

  async function deleteGroup (groupId: string): Promise<void> {
    if (busy.value) return
    busy.value = true
    try {
      await api.deleteOnlineGroup(groupId)
      await refreshCatalog()
    } catch (error) {
      uploadFeedback.value = error instanceof Error ? error.message : String(error)
    } finally {
      busy.value = false
    }
  }

  async function leaveGroup (groupId: string): Promise<void> {
    if (busy.value) return
    busy.value = true
    try {
      await api.leaveOnlineGroup(groupId)
      await refreshCatalog()
    } catch (error) {
      uploadFeedback.value = error instanceof Error ? error.message : String(error)
    } finally {
      busy.value = false
    }
  }

  /**
   * Approves or rejects a join request. Owners and admins each hold a copy of
   * one, and deciding here closes the others; the reason comes back if this
   * instance may not decide it.
   */
  async function decideJoinRequest (requestId: string, approved: boolean): Promise<void> {
    if (busy.value) return
    busy.value = true
    try {
      const result = await api.decideOnlineGroupJoinRequest(requestId, approved)
      applyState(result)
      await refreshActiveOnlineGroup()
      const missed = result.deliveryErrors?.length || 0
      if (missed > 0) {
        uploadFeedback.value = t('onlineGroups.deliveryPartial', { count: missed })
      }
    } finally {
      busy.value = false
    }
  }

  return {
    onlineReply,
    applyOnlineGroupSnapshot: applyState,
    replyToOnlineMessage,
    reactToOnlineMessage,
    markOnlineMessagesRead,
    activeOnlineGroup,
    activeOnlineGroupId,
    addableCliProfiles,
    busy,
    canManageJoin,
    decideDelegation,
    decideJoinRequest,
    deleteGroup,
    isOnlineGroupConversation,
    isOnlineGroupOwner,
    leaveGroup,
    localCliChecked,
    localCliInstalled,
    onlineGroupIdentity,
    pendingApprovals,
    pendingJoinRequests,
    refreshActiveOnlineGroup,
    refreshLocalCliProfiles,
    removeAgent,
    sendOnlineGroupMessage,
    sending,
    addAgent
  }
}

export { mapOnlineMessages }
