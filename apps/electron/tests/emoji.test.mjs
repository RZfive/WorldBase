import assert from 'node:assert/strict'
import test from 'node:test'
import { emojiOnlyCount, EMOJI_ENTRIES } from '../src/renderer/components/chat/emoji.ts'

test('counts emoji graphemes including joined families, skin tones, flags and keycaps', () => {
  for (const value of ['😀', '❤️', '👍🏽', '👨‍👩‍👧‍👦', '🇨🇳', '1️⃣']) assert.equal(emojiOnlyCount(value), 1, value)
  assert.equal(emojiOnlyCount('👨‍👩‍👧‍👦 👍🏽 🇨🇳'), 3)
  assert.equal(emojiOnlyCount('  ❤️\n💙 '), 2)
})
test('mixed text, mention syntax, plain digits and large runs retain normal typography', () => {
  for (const value of ['', ' ', '1', '#', '*', 'Hello 😀', '@marin 👍', '👍 123', '😀'.repeat(7), '🇨']) {
    assert.equal(emojiOnlyCount(value), 0, value)
  }
})
test('catalog entries are unique, searchable and valid emoji clusters', () => {
  assert.equal(new Set(EMOJI_ENTRIES.map(entry => entry.emoji)).size, EMOJI_ENTRIES.length)
  for (const entry of EMOJI_ENTRIES) assert.equal(emojiOnlyCount(entry.emoji), 1, entry.emoji)
  assert.ok(EMOJI_ENTRIES.some(entry => entry.keywords.includes('笑哭')))
  assert.ok(EMOJI_ENTRIES.some(entry => entry.keywords.includes('thumbs up')))
})
