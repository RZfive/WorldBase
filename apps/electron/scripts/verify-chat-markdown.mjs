import assert from 'node:assert/strict'

export async function verifyChatMarkdown ({ evaluate, waitFor, capturePolish }) {
  const answer = (text, streaming = true) => evaluate(`window.__businessTest.updateStreamAnswer(${JSON.stringify(text)}, ${streaming})`)
  const md = "document.querySelector('.streaming-fixture .message-output.assistant .chat-markdown')"
  const block = [
    '### 会话验证',
    '- **能确定：**应用会对 WeKnora 发起额外扫描请求。\n- **合理推断：**若请求由 ES 支撑\n- **尚未证实：**这次扫描\n  1. 文本**“重点”**紧接下文\n  2. ==标记 *强调*== 和 ~~删除：~~内容',
    '> **提示：**查看 [说明][doc] 和脚注[^甲]、[^乙]。\n>\n> - [x] 完成\n>\n> - [ ] 下一步',
    '行内 \\(a_b + c_d\\) 和 $x * y * z$，原样 `**原文：**示例`。',
    '$$\nx_1 + x_2 = y\n$$',
    '| 列 | 值 |\n| --- | ---: |\n| **列名：**文字 | 12 |',
    '````md\n```mermaid\n示例\n```\n\n\n末行\n````',
    '> - 示意图\n>   ~~~mermaid\n>   flowchart LR\n>     A[开始] --> B[结束]'
  ].join('\n\n')
  await answer(block)
  await waitFor(`${md}?.querySelector('.md-diagram-pending')`)
  assert.equal(await evaluate(`!!${md}.querySelector('.mermaid-diagram')`), false)
  const closed = block + '\n>   ~~~\n\n下一段'
  await answer(closed)
  await waitFor(`${md}?.closest('.streaming') && ${md}.querySelector('blockquote li .mermaid-diagram-svg svg')`)
  await evaluate(`window.__stableHeader=${md}.querySelector('h3');window.__stableDiagram=${md}.querySelector('.mermaid-diagram-svg svg');void 0`)
  await answer(closed + '正在输出')
  await waitFor(`${md}.textContent.includes('正在输出')`)
  assert.ok(await evaluate(`window.__stableHeader===${md}.querySelector('h3') && window.__stableDiagram===${md}.querySelector('.mermaid-diagram-svg svg')`))
  const complete = closed + '已结束\n\n[doc]: https://example.com/docs\n\n[^甲]: 第一项\n[^乙]: 第二项'
  await answer(complete, false)
  await waitFor(`${md}.querySelector('.md-footnotes')`)
  assert.ok(await evaluate(`window.__stableDiagram===${md}.querySelector('.mermaid-diagram-svg svg')`), 'settling keeps the existing SVG')
  const results = await evaluate(`(()=>{const root=${md},all=s=>[...root.querySelectorAll(s)];return {
    labels:all('ul > li > strong').map(e=>e.textContent),
    nested:all('ol > li > strong, ol > li mark em, ol > li del').map(e=>e.textContent),
    tasks:all('input[type=checkbox]').map(e=>[e.checked,getComputedStyle(e.closest('li')).listStyleType]),
    table:root.querySelector('td strong')?.textContent,
    math:all('.katex').length,
    notes:all('.md-footnote-ref a').map(e=>document.getElementById(e.hash.slice(1))?.textContent.trim()),
    link:root.querySelector('blockquote a')?.href,
    literal:root.querySelector('p code')?.textContent,
    code:root.querySelector('pre code')?.textContent,
    diagrams:all('.mermaid-diagram').length
  }})()`)
  assert.deepEqual(results, {
    labels: ['能确定：', '合理推断：', '尚未证实：'], nested: ['“重点”', '强调', '删除：'],
    tasks: [[true, 'none'], [false, 'none']], table: '列名：', math: 3, notes: ['第一项', '第二项'],
    link: 'https://example.com/docs', literal: '**原文：**示例',
    code: '```mermaid\n示例\n```\n\n\n末行', diagrams: 1
  })
  await answer('前文\n\n</div>\n\n**后文：**可见\n\n<img onerror="alert(1)" src="javascript:alert(1)">',false)
  assert.ok(await evaluate(`${md}.querySelector('strong')?.textContent==='后文：' && !${md}.querySelector('[onerror], img[src]')`))
  // A chunk may end mid-list marker. It must still merge into the same
  // ordered list, with late reference definitions able to change the prefix.
  await answer('1. 第一点\n\n2')
  await answer('1. 第一点\n\n2. 第二点\n\n下一段')
  assert.equal(await evaluate(`${md}.querySelectorAll(':scope > ol:only-of-type > li').length`), 2)
  const largeCode = '```ts\n' + 'const result = 42;\n'.repeat(240)
  await answer(largeCode)
  assert.equal(await evaluate(`${md}.querySelector('pre code').textContent.trim()`), largeCode.slice(6).trim())
  await answer(largeCode + '```')
  assert.ok(await evaluate(`!!${md}.querySelector('pre .hljs-keyword')`))
  const display = '对话引用「第一行 第二行」\n**发送正文**'
  const quote = { id: 'quote', role: 'user', content: '【引用的对话片段】\n第一行\n第二行\n【引用片段结束】\n\n'+display,
    blocks: [{ id: 'quoted', kind: 'content', content: display }] }
  await answer(block.split('\n\n> **提示')[0], false)
  await evaluate(`window.__businessTest.setChatHistory(${JSON.stringify([quote])})`)
  const card = "document.querySelector('.message-bubble .message-selection-quote')"
  await waitFor(`${card}?.querySelector('summary')`)
  assert.ok(await evaluate(`parseFloat(getComputedStyle(${card}).borderLeftWidth)>0 && ${card}.parentElement.querySelector('strong')?.textContent==='发送正文'`))
  await capturePolish('chat-quote-and-markdown')
  await evaluate(`${card}.querySelector('summary').click()`)
  assert.equal(await evaluate(`${card}.querySelector('details[open] .selection')?.innerText`), '第一行\n第二行')
  await evaluate("window.__businessTest.setChatHistory([]);delete window.__stableHeader;delete window.__stableDiagram")
  console.log('Chat Markdown: streamed nested diagrams, stable nodes, CJK formatting, code, math, footnotes and sent quotes passed')
}

// Hard timing cutoffs vary across devices. Assert bounded DOM work, stable
// positions and actual visible rows for navigation and large scrollbar seeks.
export async function verifyLongHistory ({ evaluate, waitFor }) {
  await evaluate(`window.__businessTest.setChatHistory(Array.from({length:1200}, (_,i)=>({
    role:i%2===0?'user':'assistant',id:'scroll-'+i,
    content:i%2===0?'问题 '+i:'**回答：**'+i+'\\n\\n'+ '内容'.repeat(i%160) + (i%3?'':'\\n\\n- 一\\n- 二')
  })))`)
  const viewport = "document.querySelector('.streaming-fixture .chat-messages')"
  const bottom = `((e)=>Math.abs(e.scrollHeight-e.clientHeight-e.scrollTop)<2)(${viewport})`
  const last = "document.querySelector('[data-message-id=stream-regression]')"
  const rail = "document.querySelector('.streaming-fixture .question-outline-list')"
  await waitFor(`${last} && ${rail} && ${bottom}`)
  assert.ok(await evaluate(`${viewport}.querySelectorAll('.message-item').length < 80 && ${rail}.querySelectorAll('button').length < 70`))
  await evaluate(`((e)=>{e.dispatchEvent(new WheelEvent('wheel',{bubbles:true,deltaY:-400})); e.scrollTop=e.scrollHeight/2})(${viewport})`)
  const inView = `[...${viewport}.querySelectorAll('.message-item')].some(e=>{const r=e.getBoundingClientRect();return r.top<innerHeight/2 && r.bottom>=innerHeight/2})`
  await waitFor(`!${last} && ${inView}`)
  const twoFrames = 'new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(()=>resolve(true))))'
  await evaluate(twoFrames)
  const top = await evaluate(`${viewport}.scrollTop`)
  await evaluate("window.__businessTest.updateStreamAnswer('追加的内容', true)")
  await evaluate(twoFrames)
  assert.ok(Math.abs(await evaluate(`${viewport}.scrollTop`)-top)<2,'new tokens leave the reader in place')
  await evaluate(`${rail}.querySelector('button[data-question-index="0"]').click()`)
  await waitFor("document.querySelector('[data-message-index=\"0\"]')?.getBoundingClientRect().top < 50")
  await evaluate(`${rail}.scrollTop=${rail}.scrollHeight`)
  await waitFor(`${rail}.querySelector('button[data-question-index="599"]')`)
  await evaluate("document.querySelector('.streaming-fixture .return-bottom-button').click()")
  await waitFor(`${last}?.textContent.includes('追加的内容') && ${bottom}`)
  await evaluate("window.__businessTest.setChatHistory([]);window.__businessTest.updateStreamAnswer('已结束',false)")
  console.log('Long chat: bounded message and question counts, seeking, reading during streaming and bottom lock passed')
}
