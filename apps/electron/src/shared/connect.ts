import type { OnlineGroup, OnlineGroupState, OnlineGroupSendResult } from './online-group-types.js'
import type { TaskSharing } from './task-sharing.js'
import { CHAT_FONT_SIZE_MAX, CHAT_FONT_SIZE_MIN } from './chat-font-preferences.js'

export const connectOrigin = 'https://connect.worldbase.world'
// Only the account model catalog and its subscription UI are gated here.
// The local provider settings and opt-in key backup remain available.
export const showAccountModels = false
const loginPrefix = connectOrigin + '/oauth/authorize?state='
export function isConnectLoginUrl (url: string): boolean {
  return url.startsWith(loginPrefix) && /^[A-Za-z0-9_-]{43}$/.test(url.slice(loginPrefix.length))
}

const website = {
  home: { zh: 'https://worldbase.world/', en: 'https://worldbase.world/en' },
  plan: { zh: 'https://worldbase.world/account#plan', en: 'https://worldbase.world/en/account#plan' }
}
export function connectPageUrl (page: keyof typeof website, locale: string): string {
  return website[page][locale.startsWith('en') ? 'en' : 'zh']
}
export function isConnectExternalUrl (url: string): boolean {
  return isConnectLoginUrl(url) || website.home.zh === url || website.home.en === url ||
    (showAccountModels && (website.plan.zh === url || website.plan.en === url))
}

export const regions = ['apac', 'wnam', 'enam', 'weur', 'eeur', 'oc', 'sam', 'afr', 'me'] as const
export type Region = typeof regions[number]
// A routing hint only. Do not send the device's timezone or request its location.
export function regionForTimeZone (zone: string): Region {
  const [area, place] = zone.split('/')
  if (area === 'Africa') return 'afr'
  if (area === 'Australia' || area === 'Pacific') return place === 'Honolulu' ? 'wnam' : 'oc'
  if (area === 'America') {
    if (/^(Argentina|Araguaina|Asuncion|Bahia|Belem|Boa_Vista|Bogota|Buenos_Aires|Campo_Grande|Caracas|Catamarca|Cayenne|Cordoba|Coyhaique|Cuiaba|Eirunepe|Fortaleza|Guayaquil|Guyana|Jujuy|La_Paz|Lima|Maceio|Manaus|Mendoza|Montevideo|Noronha|Paramaribo|Porto_Velho|Punta_Arenas|Recife|Rio_Branco|Santarem|Santiago|Sao_Paulo)$/.test(place)) return 'sam'
    return /^(Adak|Anchorage|Boise|Cambridge_Bay|Creston|Dawson|Dawson_Creek|Denver|Edmonton|Fort_Nelson|Hermosillo|Inuvik|Juneau|Los_Angeles|Mazatlan|Metlakatla|Nome|Phoenix|Sitka|Tijuana|Vancouver|Whitehorse|Yakutat|Yellowknife)$/.test(place) ? 'wnam' : 'enam'
  }
  if (area === 'Europe') {
    return /^(Athens|Bucharest|Chisinau|Helsinki|Istanbul|Kaliningrad|Kiev|Kirov|Kyiv|Minsk|Moscow|Riga|Samara|Saratov|Sofia|Tallinn|Ulyanovsk|Vilnius|Volgograd)$/.test(place) ? 'eeur' : 'weur'
  }
  if (area === 'Atlantic') return 'weur'
  if (area === 'Asia' && /^(Aden|Amman|Baghdad|Bahrain|Beirut|Damascus|Dubai|Gaza|Hebron|Jerusalem|Kuwait|Muscat|Nicosia|Qatar|Riyadh|Tehran)$/.test(place)) return 'me'
  return 'apac'
}
export type Purpose = 'device' | 'group' | 'host'
export type Device = {
  id: string
  name: string
  kind: 'mobile' | 'desktop'
  safetyCode: string
  accountId: string
  relayRegion: Region
  routeEpoch: number
}
export type PhoneTrust = Pick<TaskSharing, 'control' | 'shareTeam' | 'shareRooms'> & {
  /** Set locally by the computer that approved history access. */
  shareChats?: boolean
  version: string
  phone: string
  host: string
  project: string | null
}
export type Grant = PhoneTrust & {
  expiresAt: number
  trustVersion?: string
}
export type Binding = {
  spaceId: string
  account: { id: string, name: string, dataRegion: Region }
  device: Device
}
export function isAccountName (value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= 60 &&
    value === value.trim() && !/[\p{Cc}\p{Cf}]/u.test(value)
}
export type Pending = {
  spaceId: string
  pending: true
  browserLogin?: boolean
  loginUrl?: string
  expiresAt: number
  safetyCode: string
}
export type GroupInvite = {
  id: string
  groupId: string
  purpose: 'group'
  expiresAt: number
  maxUses: number
  used: number
  pendingCount?: number
  approvalRequired: boolean
  audience?: string | null
}
export type Link = { code: string } & (GroupInvite | { id: string, expiresAt: number, purpose: 'device' | 'host' })
export type GroupPerson = {
  accountId: string
  accountName: string
  role: 'owner' | 'member'
  devices: Array<{ peerId: string, name: string, safetyCode: string }>
}
export type OfficialGroup = {
  groupId: string
  name: string
  ownerPeerId: string
  ownerAccountId: string
  role: GroupPerson['role']
  createdAt: number
  members: GroupPerson[]
}
export type Project = { project: string, title: string }
export type Member = {
  groupId: string
  owner: string
  peerId: string
  accountId: string
  accountName: string
  safetyCode: string
  name: string
}
export type LinkRequest = Omit<Member, 'owner' | 'groupId' | 'accountId' | 'accountName'> & {
  id: string
  expiresAt: number
  kind: Device['kind'] | 'browser'
  purpose: Purpose | 'web'
  groupId: string | null
  groupName?: string
  accountId: string | null
  accountName: string | null
}
export type WebControl = { id: string, safetyCode: string, expiresAt: number, approved: boolean, renewable?: boolean }
export type Directory = Binding & {
  officialGroups?: OfficialGroup[]
  groupWaitlist?: Array<{ groupId: string, name: string, reason: 'device_capacity' }>
  groupQuota?: { used: number, limit: number }
  groupInvites?: GroupInvite[]
  webControls?: WebControl[]
  connected: boolean
  webSessions?: number
  requests: LinkRequest[]
  members: Member[]
  devices: Array<Device & { online: boolean, grant?: Grant | null, trust?: PhoneTrust | null }>
  activeGrant?: (TaskSharing & Pick<Grant, 'version' | 'project'>) | null
}
export type Policy = {
  revision: number
  mode: 'local' | 'byok' | 'worldbase_cloud'
  modelId: string | null
  dailyTokens: number
  perRunTokens: number
  allowedHostIds: string[]
}
export type Catalog = {
  profile: Policy
  models: Array<{ id: string, label: string, provider: string }>
  entitlements: {
    label: string
    plan: string
    validUntil: number | null
    deviceLimit: number
    groupLimit: number
    dailyTokens: number
    tokenBalance?: number
    cloud: boolean
    gatewayEnabled: boolean
  }
}
export type VaultEntry = {
  id: string
  name: string
  baseUrl: string
  activeModel: string
  apiProtocol: string
}
export type VaultResult = {
  enabled?: boolean
  revision?: number
  updatedAt?: number | null
  code?: string
  sources?: VaultEntry[]
  entries?: VaultEntry[]
  saved?: boolean
}
export type ConnectEvent = { spaceId: string, directory?: boolean, groupId?: string }
export type AccountPreferences = {
  revision: number
  theme: 'system' | 'light' | 'dark'
  chatFontSize: number
  updatedAt: number | null
}
export type PreferenceUpdate = Omit<AccountPreferences, 'updatedAt'>
export function isPreferenceUpdate (value: unknown): value is PreferenceUpdate {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false
  const item = value as Partial<PreferenceUpdate>
  return typeof item.revision === 'number' && Number.isSafeInteger(item.revision) && item.revision >= 0 &&
    (item.theme === 'system' || item.theme === 'light' || item.theme === 'dark') &&
    typeof item.chatFontSize === 'number' && Number.isInteger(item.chatFontSize) &&
    item.chatFontSize >= CHAT_FONT_SIZE_MIN && item.chatFontSize <= CHAT_FONT_SIZE_MAX
}
type Delivery = { invited: number, errors?: string[] }
type OpResults = {
  accounts: { accounts: Binding[], origin: string, pending?: Pending }
  register: Binding
  login: Pending
  pair: Pending
  finish: Pending | Binding
  cancel: { ok: boolean }
  logout: { ok: boolean, revoked: boolean }
  signOutWeb: { ok: boolean }
  webControl: { ok: boolean, expiresAt: number }
  directory: Directory
  renameAccount: Binding['account']
  projects: Project[]
  models: Catalog
  preferences: AccountPreferences
  savePreferences: AccountPreferences
  vault: VaultResult
  saveProfile: Policy
  link: Link
  claim: { pending: boolean, groupId?: string, name?: string, alreadyMember?: boolean, accountMembership?: boolean }
  revokeGroupLink: { ok: boolean }
  decide: { approved: boolean, accountMembership?: boolean, delivery?: Delivery }
  invite: Delivery
  unshare: { ok: boolean }
  grant: TaskSharing
  trustPhone: PhoneTrust
  revoke: { ok: boolean }
  removeMember: { ok: boolean }
  groups: OnlineGroupState | OnlineGroup | OnlineGroupSendResult | unknown
}
export type ConnectOp = keyof OpResults
export type ConnectRequest = { op: ConnectOp, spaceId?: string } & Record<string, unknown>
export type ConnectCall = <O extends ConnectOp>(request: ConnectRequest & { op: O }) => Promise<OpResults[O]>
export type OnConnectChanged = (callback: (event: ConnectEvent) => void) => () => void
