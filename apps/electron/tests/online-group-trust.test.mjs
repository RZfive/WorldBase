import assert from 'node:assert/strict'
import test from 'node:test'
import { createI18n } from 'vue-i18n'
import { DEFAULT_LOCALE, SUPPORTED_LOCALES, messages } from '../src/locales/index.ts'
import {
  bannerAfterRead,
  describeTrustOutcome,
  freshnessLabel,
  freshnessTone
} from '../src/renderer/components/chat/layout/online-group-trust.ts'
import {
  forwarderLabel,
  trustBadges,
  trustHint,
  trustLine,
  trustLineText
} from '../src/renderer/components/chat/layout/online-group-trust.ts'

// What the window says of how well a device is known: the marker it carries,
// what “信任新身份” did, and what a reading of the state may clear from the
// banner. Pure functions, translated here with the real catalog of both locales.

const translator = locale => createI18n({ legacy: false, locale, fallbackLocale: DEFAULT_LOCALE, messages }).global.t
const words = messages[DEFAULT_LOCALE].onlineGroups
const t = translator(DEFAULT_LOCALE)

test('the marker says which kind of unfamiliar device it is, and only a changed identity warns', () => {
  for (const locale of SUPPORTED_LOCALES) {
    const catalog = messages[locale].onlineGroups
    assert.equal(freshnessLabel('newDevice', translator(locale)), catalog.freshnessNewDevice)
    assert.equal(freshnessLabel('identityChanged', translator(locale)), catalog.freshnessIdentityChanged)
  }
  // A new device is pointed out; a changed identity is to be watched.
  assert.equal(freshnessTone('newDevice'), 'neutral')
  assert.equal(freshnessTone('identityChanged'), 'warning')
  // A device the person knows carries no marker, and nothing to warn of.
  assert.equal(freshnessLabel(undefined, t), '')
  assert.equal(freshnessTone(undefined), 'neutral')
})

const CODE = '7F3A 91C2 05BD'
const OLD_CODE = '1111 2222 3333'
const OTHER_CODE = 'AAAA AAAA AAAA'
/** The device's card as it was before the press. */
const card = { instanceId: 'worldbase-peer', displayName: 'Mac B', safetyCode: OLD_CODE }
/** The state the call returned: what it says it did, and the device as it is now. */
function returned (outcome, peer = {}) {
  return {
    trustOutcome: outcome,
    discovery: {
      peers: [
        { instanceId: 'worldbase-other', displayName: 'Mac C', safetyCode: OTHER_CODE },
        { instanceId: 'worldbase-peer', displayName: 'Mac B', ...peer }
      ]
    }
  }
}

test('what “信任新身份” says follows what the call reports it did', () => {
  // Kept: the device still answers with the recorded certificate. Nothing was replaced.
  const kept = describeTrustOutcome(returned('kept'), card, t)
  assert.equal(kept.outcome, 'kept')
  assert.equal(kept.message, words.peerTrustKept.replace('{name}', 'Mac B'))
  assert.equal(kept.banner, false)
  assert.equal(kept.safetyCode, undefined)

  // Replaced at an address this instance already knew for it.
  const replaced = describeTrustOutcome(returned('replaced', { safetyCode: CODE }), card, t)
  assert.equal(replaced.outcome, 'replaced')
  assert.equal(replaced.message, words.peerTrusted.replace('{name}', 'Mac B'))
  assert.equal(replaced.banner, false)
  assert.equal(replaced.safetyCode, undefined)

  // Replaced at some other address, a member row's or the announcement's: a warning that stays up, naming the code to compare.
  const elsewhere = describeTrustOutcome(returned('replaced-elsewhere', { safetyCode: CODE }), card, t)
  assert.equal(elsewhere.outcome, 'replaced-elsewhere')
  assert.equal(elsewhere.banner, true)
  assert.equal(elsewhere.safetyCode, CODE)
  assert.equal(elsewhere.message, words.peerTrustElsewhere.replace('{name}', 'Mac B').replace('{code}', CODE))
})

test('the three outcomes never read the same, and the warning names the device and its code', () => {
  for (const locale of SUPPORTED_LOCALES) {
    const translate = translator(locale)
    const said = [
      describeTrustOutcome(returned('kept'), card, translate).message,
      describeTrustOutcome(returned('replaced', { safetyCode: CODE }), card, translate).message,
      describeTrustOutcome(returned('replaced-elsewhere', { safetyCode: CODE }), card, translate).message
    ]
    // A failure of the switch above would have two of them said alike: the window
    // would then announce a success where nothing was replaced, or where an impostor may stand.
    assert.equal(new Set(said).size, 3, said.join(' | '))
    // Only the clean replacement is the catalog's one sentence for it.
    assert.equal(said[1], messages[locale].onlineGroups.peerTrusted.replace('{name}', 'Mac B'))
    assert.ok(said[2].includes(CODE), said[2])
    assert.ok(said[2].includes('Mac B'), said[2])
    // The warning is the only one that puts a code in the person's hands.
    assert.equal(said[0].includes(CODE), false)
    assert.equal(said[1].includes(CODE), false)
    // Kept leaves the device untrusted until the announcement stops, so that
    // note does not send the person to refresh, as if another look would settle it.
    assert.doesNotMatch(said[0], /刷新|refresh/i)
    // Elsewhere is any address other than the recorded one, not only the announced one.
    assert.doesNotMatch(said[2], /只在通告|only at the address it announced/)
  }
})

test('a state that does not say what it did is spoken of as a replacement, as the one to assume', () => {
  const expected = words.peerTrusted.replace('{name}', 'Mac B')
  for (const state of [undefined, null, returned(undefined, { safetyCode: CODE }), { discovery: returned().discovery }]) {
    const report = describeTrustOutcome(state, card, t)
    assert.equal(report.outcome, 'replaced', 'assumed replaced')
    assert.equal(report.message, expected)
    assert.equal(report.banner, false)
    assert.equal(report.safetyCode, undefined)
  }
})

test('the code in the warning is the one the device has now, and failing that the one its card showed', () => {
  // It is that device's code in the returned state, not another one's in the same list.
  assert.equal(describeTrustOutcome(returned('replaced-elsewhere', { safetyCode: CODE }), card, t).safetyCode, CODE)
  // The returned state has none for it: the card's code is named, rather than none.
  const fromCard = describeTrustOutcome(returned('replaced-elsewhere', { safetyCode: undefined }), card, t)
  assert.equal(fromCard.safetyCode, OLD_CODE)
  assert.equal(fromCard.message, words.peerTrustElsewhere.replace('{name}', 'Mac B').replace('{code}', OLD_CODE))
  // Nowhere at all: still a warning that stays up, saying to compare the code without naming an empty one.
  const none = describeTrustOutcome(returned('replaced-elsewhere'), { ...card, safetyCode: undefined }, t)
  assert.equal(none.banner, true)
  assert.equal(none.safetyCode, undefined)
  assert.equal(none.message, words.peerTrustElsewhereNoCode.replace('{name}', 'Mac B'))
  assert.equal(none.message.includes('undefined'), false)
})

const advice = /mac/i.test(navigator.platform) ? words.localNetworkAdviceMac : words.localNetworkAdviceFirewall
const sendFailed = words.discoverySendFailed.replace('{advice}', advice)
const receiveFailed = words.discoveryReceiveFailed.replace('{advice}', advice)
const actionFailed = 'Mac B 没有响应。'
const quiet = (failureBefore, failureAfter) => ({ quiet: true, failureBefore, failureAfter })

test('a quiet reading of the state leaves the banner as an action left it', () => {
  // One the person asked for, as on opening the window: cleared, as it always was.
  assert.equal(bannerAfterRead(actionFailed, { quiet: false, failureBefore: '', failureAfter: '' }), '')
  // Quiet, as the poll and the change event are: whatever is there stays, discovery failing or not.
  assert.equal(bannerAfterRead(actionFailed, quiet('', '')), actionFailed)
  assert.equal(bannerAfterRead(actionFailed, quiet(sendFailed, sendFailed)), actionFailed)
  assert.equal(bannerAfterRead(actionFailed, quiet(sendFailed, receiveFailed)), actionFailed)
  assert.equal(bannerAfterRead(actionFailed, quiet(sendFailed, '')), actionFailed)
  assert.equal(bannerAfterRead('', quiet(sendFailed, '')), '')
})

test('the explanation of a failing discovery follows the discovery, and only that', () => {
  // Read as such by its saying exactly what discovery was failing of before the reading.
  assert.equal(bannerAfterRead(sendFailed, quiet(sendFailed, sendFailed)), sendFailed)
  // The reason changed: the banner says the new one.
  assert.equal(bannerAfterRead(sendFailed, quiet(sendFailed, receiveFailed)), receiveFailed)
  // Discovery works again: nothing left to explain.
  assert.equal(bannerAfterRead(sendFailed, quiet(sendFailed, '')), '')
  // A text that reads like the new explanation but was put up when discovery was not failing:
  // the reading cannot know it for one, so it is left alone.
  assert.equal(bannerAfterRead(receiveFailed, quiet('', receiveFailed)), receiveFailed)
  assert.equal(bannerAfterRead(receiveFailed, quiet('', sendFailed)), receiveFailed)
})

// ---- A request that a member passed on ------------------------------------------------
//
// A request that lands on a member with no say in it is passed on to whoever
// has, with the requester's own code as that member verified it on its
// connection. So the code on the card is the member's word, and not one this
// device saw on a connection of its own: the line says who passed it on, and
// the hover says what that means.

const FORWARDER = 'worldbase-b'
const GONE = 'worldbase-gone'
/** The roster as a group lists it: people, and Agents under their owners. */
const members = [
  { kind: 'human', peerId: 'worldbase-self', peerName: 'Mac A' },
  // Listed before its owner, and carrying the owner's peer id: not the one to be named.
  { kind: 'agent', peerId: FORWARDER, peerName: 'Somebody Else' },
  { kind: 'human', peerId: FORWARDER, peerName: 'Mac B' }
]

test('a member who passed a request on is called by the name the group lists, and by their instance id once no row does', () => {
  assert.equal(forwarderLabel(FORWARDER, members), 'Mac B')
  // Left the group since, or a roster not read yet: the id as it is, so that it was passed on is still said.
  assert.equal(forwarderLabel(GONE, members), GONE)
  assert.equal(forwarderLabel(GONE, undefined), GONE)
  // A row that carries no name is no name.
  assert.equal(forwarderLabel(FORWARDER, [{ kind: 'human', peerId: FORWARDER, peerName: '' }]), FORWARDER)
  // A request that came straight from the requester has nobody to name.
  assert.equal(forwarderLabel(undefined, members), '')
  assert.equal(forwarderLabel('', members), '')
})

test('the line reads the marker, then “转述” as a badge, then the code, then who passed the request on', () => {
  for (const locale of SUPPORTED_LOCALES) {
    const translate = translator(locale)
    const catalog = messages[locale].onlineGroups
    const passedBy = catalog.relayedBy.replace('{name}', 'Mac B')
    const passedOn = trustLine({ freshness: 'newDevice', safetyCode: CODE, relayedBy: 'Mac B' }, translate)
    assert.deepEqual(trustBadges(passedOn), [catalog.freshnessNewDevice, catalog.relayedBadge])
    // Read whole, as on hover, the line says who passed it on and not the badge that says only that someone did.
    assert.equal(trustLineText(passedOn), [catalog.freshnessNewDevice, `${catalog.safetyCodeLabel} ${CODE}`, passedBy].join(' · '))
    // A requester this device knows carries no marker: being passed on is then the one badge.
    const known = trustLine({ safetyCode: CODE, relayedBy: 'Mac B' }, translate)
    assert.deepEqual(trustBadges(known), [catalog.relayedBadge])
    assert.equal(trustLineText(known), `${catalog.safetyCodeLabel} ${CODE} · ${passedBy}`)
    // From a member on an older version, which sends no code with what it passes on: no code is spoken of, and it is still said who passed it on.
    const noCode = trustLine({ relayedBy: 'Mac B' }, translate)
    assert.deepEqual(noCode, { marker: '', relayed: catalog.relayedBadge, label: '', code: '', relayedBy: passedBy })
    assert.equal(trustLineText(noCode), passedBy)
    // The name is an instance id when the group has no row for the member.
    assert.equal(trustLine({ relayedBy: GONE }, translate).relayedBy, catalog.relayedBy.replace('{name}', GONE))
  }
  // With nobody having passed it on, the line is as it was: the marker and the code, and nothing after.
  const straight = trustLine({ freshness: 'identityChanged', safetyCode: CODE }, t)
  assert.deepEqual(straight, { marker: words.freshnessIdentityChanged, relayed: '', label: words.safetyCodeLabel, code: CODE, relayedBy: '' })
  assert.deepEqual(trustBadges(straight), [words.freshnessIdentityChanged])
  assert.equal(trustLineText(straight), `${words.freshnessIdentityChanged} · ${words.safetyCodeLabel} ${CODE}`)
  // This machine's own code is called what it is.
  assert.equal(trustLine({ safetyCode: CODE, own: true }, t).label, words.localSafetyCodeLabel)
  // Nothing to say reads as nothing, and not as a line of separators.
  assert.deepEqual(trustLine({}, t), { marker: '', relayed: '', label: '', code: '', relayedBy: '' })
  assert.deepEqual(trustBadges(trustLine({}, t)), [])
  assert.equal(trustLineText(trustLine({}, t)), '')
})

test('the hover of a passed-on code says whose word it is, whatever else the line is; of any other code, what that line is', () => {
  // Passed on: that sentence before any other. On a card in the inbox it would otherwise still say the code was the requester's when it arrived.
  for (const line of [{ relayed: true }, { relayed: true, atDelivery: true }, { relayed: true, own: true }, { relayed: true, atDelivery: true, own: true }]) {
    assert.equal(trustHint(line), 'onlineGroups.relayedSafetyCodeHint')
  }
  // Nobody passed it on: by what the line is.
  assert.equal(trustHint({}), 'onlineGroups.safetyCodeHint')
  assert.equal(trustHint({ atDelivery: true }), 'onlineGroups.inboxSafetyCodeHint')
  assert.equal(trustHint({ own: true }), 'onlineGroups.localSafetyCodeHint')
  assert.equal(trustHint({ own: true, atDelivery: true }), 'onlineGroups.localSafetyCodeHint')
  for (const locale of SUPPORTED_LOCALES) {
    const translate = translator(locale)
    const said = translate(trustHint({ relayed: true }), { name: 'Mac B' })
    assert.equal(said, messages[locale].onlineGroups.relayedSafetyCodeHint.replace('{name}', 'Mac B'))
    // It names who passed it on, and is none of the other sentences: a code gone
    // through a member's hands is not to read like one compared with the requester's own screen.
    assert.ok(said.includes('Mac B'), said)
    for (const other of ['onlineGroups.safetyCodeHint', 'onlineGroups.localSafetyCodeHint', 'onlineGroups.inboxSafetyCodeHint']) {
      assert.notEqual(said, translate(other))
    }
  }
})
