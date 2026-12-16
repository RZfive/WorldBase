import assert from 'node:assert/strict'
import test from 'node:test'
import { buildSelectionQuotesPrompt, extractSelectionQuoteRefs, releaseDraftQuotes } from '../src/renderer/components/chat/panel/message-sender.ts'
import { addSelectionQuote, SELECTION_QUOTE_TAG_PATTERN, splitSentSelectionQuotes } from '../src/renderer/components/chat/panel/selection-quote-state.ts'

function send (draft) {
  const { quoteIds, normalizedText } = extractSelectionQuoteRefs(draft, SELECTION_QUOTE_TAG_PATTERN)
  const content = [buildSelectionQuotesPrompt(quoteIds), normalizedText].filter(Boolean).join('\n\n')
  releaseDraftQuotes(draft)
  return { display: normalizedText, content }
}

test('sent selection previews recover the full selection after the draft store is cleared', () => {
  const selection = '不过，我认为更根本的问题不是缓存放在本地。\n另一个问题是持久化。'
  const body = '**正文**\n\n    indented code'
  const { display, content } = send(`${addSelectionQuote(selection)}\n${body}`)
  assert.equal(display, `对话引用「不过，我认为更根本的问题不是缓存放在…」\n${body}`)
  assert.equal(content, `【引用的对话片段】\n${selection}\n【引用片段结束】\n\n${display}`)
  const expected = { quotes: [{ preview: '不过，我认为更根本的问题不是缓存放在…', text: selection }], text: body }
  assert.deepEqual(splitSentSelectionQuotes(display, content), expected)
  assert.deepEqual(splitSentSelectionQuotes(content, content), expected, 'edited or legacy message without a compact block')
})

test('a quote alone, a quote appended to a draft, and multiple quotes keep the intended body', () => {
  const a = '含有「引号」'
  const b = '第二段'
  const tag = addSelectionQuote(a)
  const quoteOnly = send(tag)
  assert.deepEqual(splitSentSelectionQuotes(quoteOnly.display, quoteOnly.content), {
    quotes: [{ preview: a, text: a }], text: ''
  })
  const body = '请解释 `对话引用「第二段」`'
  const appended = send(`${body} ${addSelectionQuote(b)}`)
  assert.equal(splitSentSelectionQuotes(appended.display, appended.content).text, body)
  const mixed = send(`${addSelectionQuote(a)} ${addSelectionQuote(b)} 网页引用「页面」\n    code`)
  assert.deepEqual(splitSentSelectionQuotes(mixed.display, mixed.content), {
    quotes: [{ preview: a, text: a }, { preview: b, text: b }],
    text: '网页引用「页面」\n    code'
  })
})

test('Markdown, tags and emoji in a selection stay intact as quoted text', () => {
  const a = '[1] **标题** [[tag]]\n<script>'
  const b = '12345678912345678🙂'
  const { display, content } = send(`${addSelectionQuote(a)} ${addSelectionQuote(b)}\n    code`)
  assert.ok(!display.includes('[[sel:'))
  assert.ok(display.isWellFormed())
  const result = splitSentSelectionQuotes(display, content)
  assert.deepEqual(result.quotes.map(quote => quote.text), [a, b])
  assert.ok(result.quotes[0].preview.startsWith('[1] **标题**'))
  assert.equal(result.text, '    code')
})

test('compact history is recognized only on a standalone header line', () => {
  const compact = '对话引用「节选…」 对话引用「另一段」\r\n正文'
  assert.deepEqual(splitSentSelectionQuotes(compact, compact), {
    quotes: [{ preview: '节选…', text: '节选…' }, { preview: '另一段', text: '另一段' }], text: '正文'
  })
  for (const literal of [
    '普通对话引用「不要变」', '对话引用「示例」是什么意思？', '对话引用「未闭合', '网页引用「页面」',
    '`对话引用「示例」`', '~~~\n对话引用「示例」\n~~~'
  ]) {
    assert.equal(splitSentSelectionQuotes(literal, literal), null)
  }
})
