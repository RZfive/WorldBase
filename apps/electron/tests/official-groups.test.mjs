import test from 'node:test'
import assert from 'node:assert/strict'
import { create } from 'qrcode'
import jsQR from 'jsqr'
import { groupRoster, groupUrl, parseGroupCode, quotaFull } from '../src/shared/official-groups.ts'
import { connectHandler } from '../electron/main-process/connect.ts'

const code = '0123-4567-89AB-CDEF-ABCD'
const url = 'https://worldbase.world/account#group=' + code

test('group links carry only the code and reject unrelated credentials and forged origins', () => {
  assert.equal(groupUrl('0123 456789ab-cdef abcd'), url)
  assert.equal(parseGroupCode(url), code)
  assert.equal(parseGroupCode(code), code)
  for (const value of [
    url.replace('https:', 'http:'), url.replace('worldbase.world', 'worldbase.world.example'),
    url.replace('#', '?'), url + '&action=grant', url.slice(0, -1), url.replace('#group', '#host'),
    'WBPQ1-' + 'B'.repeat(86), 'data:text/html,' + url, '0'.repeat(130), '%23group=' + code
  ]) assert.equal(parseGroupCode(value), undefined)
})

test('generated QR codes can be read locally by the desktop decoder', () => {
  const modules = create(url, { errorCorrectionLevel: 'M' }).modules
  const side = (modules.size + 8) * 5
  const rgba = new Uint8ClampedArray(side * side * 4).fill(255)
  for (let row = 0; row < modules.size; ++row) {
    for (let col = 0; col < modules.size; ++col) {
      if (!modules.get(row, col)) continue
      for (let y = 0; y < 5; ++y) for (let x = 0; x < 5; ++x) {
        const i = (((row + 4) * 5 + y) * side + (col + 4) * 5 + x) * 4
        rgba.fill(0, i, i + 3)
      }
    }
  }
  assert.equal(parseGroupCode(jsQR(rgba, side, side).data), code)
})

const owner = { accountId: 'owner', role: 'owner', accountName: 'Owner', devices: [{ peerId: 'old' }, { peerId: 'new' }] }
const member = { accountId: 'guest', role: 'member', accountName: 'Guest', devices: [] }
const group = { groupId: 'room', ownerPeerId: 'old', name: 'Room', role: 'owner', members: [owner, member] }
const directory = { account: { id: 'owner' }, spaceId: 'A', device: { id: 'new' }, officialGroups: [group], members: [] }

test('account roster survives a device change and preserves accounts with no linked devices', () => {
  assert.deepEqual(groupRoster(directory, group.groupId), [owner, member])
  assert.deepEqual(groupRoster(directory, 'different-group'), [])
  const old = { members: [{ groupId: 'room', accountId: 'owner', peerId: 'old', owner: 'old' }] }
  assert.equal(groupRoster(old, 'room')[0].role, 'owner')
  assert.deepEqual(groupRoster({ ...old, officialGroups: [] }, 'room'), [])
  for (const used of [0, 1, 2, 3, 4]) assert.equal(quotaFull({ groupQuota: { used, limit: 3 } }), used >= 3)
  assert.equal(quotaFull({ groupQuota: { used: 0, limit: 0 } }), true)
})

test('account-wide removal is owner-only, checked against the fresh roster and natively confirmed', async () => {
  const calls = []
  const invoke = connectHandler(async req => req.op === 'directory' ? directory : calls.push(req), key => key)
  const ok = () => true
  const agree = async opts => {
    assert.equal(opts.defaultId, 0)
    assert.ok(opts.detail.includes('guest'))
    return { response: 1 }
  }
  const req = { op: 'removeMember', spaceId: 'A', groupId: 'room', accountId: 'guest' }
  await assert.rejects(invoke(req, ok, async () => ({ response: 0 })), /cancelled/)
  for (const bad of [{ accountId: 'owner' }, { accountId: 'other' }, { groupId: 'other' }]) {
    await assert.rejects(invoke({ ...req, ...bad }, ok, agree), /Invalid/)
  }
  await invoke({ ...req, peerId: 'old' }, ok, agree)
  assert.deepEqual(calls, [req])
  await assert.rejects(invoke({ op: 'groups', spaceId: 'A', action: 'leave', args: ['room'] }, ok, agree), /Invalid/)
  const nonOwner = connectHandler(async () => ({ ...directory, officialGroups: [{ ...group, role: 'member' }] }), key => key)
  await assert.rejects(nonOwner(req, ok, agree), /Invalid/)
})
