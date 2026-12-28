import type { Directory, GroupPerson } from './connect.js'

const groupPrefix = 'https://worldbase.world/account#group='

// Do not navigate to a scanned URL or follow a redirect. Only the opaque code
// goes to Connect and only through the group-specific claim path.
export function parseGroupCode (input: string): string | undefined {
  const value = input.trim()
  if (value.length > 128) return
  const payload = value.startsWith(groupPrefix) ? value.slice(groupPrefix.length) : value
  const digits = payload.replace(/[\s-]/g, '')
  if (!/^[0-9a-f]{20}$/i.test(digits)) return
  return digits.toUpperCase().match(/.{4}/g)!.join('-')
}

export function groupUrl (code: string): string | undefined {
  const normalized = parseGroupCode(code)
  return normalized ? groupPrefix + normalized : undefined
}

export function groupRoster (directory: Directory, groupId: string): GroupPerson[] {
  if (directory.officialGroups) {
    return directory.officialGroups.find(group => group.groupId === groupId)?.members ?? []
  }
  // Compatibility with an earlier service which had only per-device rows.
  const accounts = new Map<string, GroupPerson>()
  for (const member of directory.members) {
    if (member.groupId !== groupId) continue
    const { accountId, accountName, peerId, name, safetyCode } = member
    const person: GroupPerson = accounts.get(accountId) ?? { accountId, accountName, role: 'member', devices: [] }
    if (member.owner === peerId) person.role = 'owner'
    person.devices.push({ peerId, name, safetyCode })
    accounts.set(accountId, person)
  }
  return [...accounts.values()]
}

export function quotaFull (directory: Pick<Directory, 'groupQuota'>): boolean {
  const quota = directory.groupQuota
  return !!quota && quota.used >= quota.limit
}
