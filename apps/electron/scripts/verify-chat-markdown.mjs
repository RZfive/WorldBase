import assert from 'node:assert/strict'

// Drive the mounted message list, chat panel and workspace. Only the system
// dialog and disk endpoints are stubbed to avoid launching programs in CI.
export async function verifyFileOutput ({ evaluate, waitFor, clickElement, closeActiveTab, capturePolish }) {
  const link = "document.querySelector('.chat-main .chat-messages .markdown-body a[href]')"
  const preview = "document.querySelector('.document-markdown-preview .read-pane a[href]')"
  await evaluate(`(() => {
    const events = window.__fileActions = []
    const api = window.electronAPI
    const original = { ...api }
    const endpoints = {
      resolveLocalFile: async ({ path, relativeTo, includeArchive }) => {
        const filePath = relativeTo ? relativeTo.slice(0, relativeTo.lastIndexOf('/') + 1) + path : path
        return { filePath, kind: 'file', size: 192, ...(includeArchive ? {
          archive: { count: 1, entries: [{ name: '记录/详情.csv', size: 150 }] }
        } : {}) }
      },
      localFileMenu: async file => { events.push(['menu', file.filePath]); return 'reveal' },
      localFileAction: async (path, action) => { events.push([action, path]) },
      listDocuments: async () => [],
      importDocument: async filePath => ({ artifact: { id: 'record', filePath, fileType: 'md',
        fileName: '清单.md', nodes: [], plainText: '', render: { kind: 'markdown', status: 'ready' } } }),
      getDocumentRenderData: async () => ({ bytes: new TextEncoder().encode('# 执行记录\\n\\n[完整记录包](全部.zip)') })
    }
    Object.assign(api, endpoints)
    window.__restoreFileApi = () => {
      for (const key of Object.keys(endpoints)) {
        if (key in original) api[key] = original[key]
        else delete api[key]
      }
    }
  })()`)
  await waitFor(link)
  await evaluate(`${link}.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true }))`)
  await waitFor('window.__fileActions.length === 2')
  assert.deepEqual(await evaluate('window.__fileActions'), [['menu', '/tmp/重跑 记录/清单.md'], ['reveal', '/tmp/重跑 记录/清单.md']])
  await clickElement(link)
  await waitFor(preview)
  await waitFor("document.querySelector('.chat-panel-workspace:not(.workspace-drawer-enter-active)')")
  await clickElement(preview)
  await waitFor("document.querySelector('.local-file-overview')?.textContent.includes('记录/详情.csv')")
  assert.equal(await evaluate("document.querySelector('.local-file-overview .path').textContent.trim()"), '/tmp/重跑 记录/全部.zip')
  await capturePolish('workspace-output-archive')
  await closeActiveTab()
  await waitFor(preview)
  await closeActiveTab()
  await waitFor("!document.querySelector('.chat-panel-workspace')")
  await evaluate("window.__restoreFileApi(); delete window.__restoreFileApi; delete window.__fileActions")
  console.log('Chat file output, native menu delegation, Markdown-relative links and archive preview passed')
}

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
  await answer('[执行清单](/tmp/重跑 记录/清单.md) · [数据](file:///tmp/结果%23A.csv#L3) · ![预览](sandbox:/mnt/data/报告.png) · `out/完整记录.zip`', false)
  await waitFor(`${md}.querySelectorAll('a').length === 4`)
  const outputs = ['/tmp/重跑 记录/清单.md', '/tmp/结果#A.csv', 'sandbox:/mnt/data/报告.png', 'out/完整记录.zip']
  for (const [i, path] of outputs.entries()) {
    assert.equal(await evaluate(`(()=>{const link=${md}.querySelectorAll('a')[${i}];link.click();return window.__businessTest.openedReportFile()})()`), path)
  }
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
  await verifyOutlineGutter({ evaluate, waitFor })
}

async function verifyOutlineGutter ({ evaluate, waitFor }) {
  // Opening the workspace narrows the conversation without resizing the window.
  await evaluate(`window.__businessTest.setChatHistory([
    { id:'long', role:'user', content:'较长的问题'.repeat(24) },
    { id:'noted', role:'user', content:'有批注的问题'.repeat(20) },
    { id:'answer', role:'assistant', content:'正文', annotations:['正','文'].map(text => ({id:text, text, turns:[], createdAt:1})) }
  ])`)
  await waitFor("document.querySelector('.streaming-fixture .question-outline-annotation')")
  const measure = `(async () => {
    const fixture = document.querySelector('.streaming-fixture')
    const line = fixture.querySelector('.question-outline-line')
    await Promise.all(line.getAnimations().map(animation => animation.finished))
    const edge = fixture.querySelector('.message-item').getBoundingClientRect().right
    const marks = fixture.querySelectorAll('.question-outline-item, .question-outline-line, .question-outline-annotation')
    return {
      gap: Math.min(...Array.from(marks, e => e.getBoundingClientRect().left - edge)),
      width: line.getBoundingClientRect().width
    }
  })()`
  for (const width of [740, 360]) {
    await evaluate(`(() => {
      const fixture = document.querySelector('.streaming-fixture')
      fixture.style.width = '${width}px'
      fixture.style.setProperty('--chat-message-gutter', '${width * 0.04}px')
    })()`)
    const resting = await evaluate(measure)
    const button = "document.querySelector('.streaming-fixture .question-outline-item')"
    await evaluate(`${button}.focus()`)
    const active = await evaluate(measure)
    assert.ok(active.width > resting.width, `outline grows on focus at ${width}px`)
    assert.ok(resting.gap > 0 && active.gap > 0, `outline leaves text selectable at ${width}px`)
    await evaluate(`${button}.blur()`)
  }
  await evaluate(`(() => {
    const fixture = document.querySelector('.streaming-fixture')
    fixture.style.removeProperty('width')
    fixture.style.removeProperty('--chat-message-gutter')
    window.__businessTest.setChatHistory([])
  })()`)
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

// pnpm test:ui --chat-memory. Keep the same real MessageList mounted, swapping
// out all history IDs on each pass. GC is requested only by this test.
export async function verifyChatMemory ({ call, evaluate, waitFor }) {
  await evaluate("window.__businessTest.polish('streaming')")
  await waitFor("Boolean(document.querySelector('.streaming-fixture .chat-messages'))")
  await verifyLongHistory({ evaluate, waitFor })
  const twoFrames = 'new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(()=>resolve(true))))'
  const samples = []
  for (let cycle = 1; cycle <= 150; cycle++) {
    await evaluate(`window.__businessTest.setChatHistory(Array.from({ length: 1200 }, (_,i) => ({
      role: i % 2 === 0 ? 'user' : 'assistant',
      id: 'soak:${cycle}:' + i,
      content: '消息 ${cycle} ' + i + ' ' + 'x'.repeat(i === 1 ? 262144 : 1024)
    })))`)
    await evaluate(twoFrames)
    await evaluate('window.__businessTest.setChatHistory([])')
    await evaluate(twoFrames)
    if (cycle % 10) continue
    await new Promise(resolve => setTimeout(resolve, 750))
    await call('HeapProfiler.collectGarbage')
    const { usedSize } = await call('Runtime.getHeapUsage')
    const { nodes, jsEventListeners } = await call('Memory.getDOMCounters')
    const sample = { cycle, heapMiB: usedSize / 1048576, nodes, jsEventListeners }
    samples.push(sample)
    console.log(JSON.stringify(sample))
  }
  // Ignore initial module loading and transient animation/GC noise.
  const median = (start, key) => samples.slice(start, start + 3).map(s => s[key]).sort((a, b) => a - b)[1]
  for (const [key, tolerance] of [['heapMiB', 2], ['nodes', 100], ['jsEventListeners', 20]]) {
    const growth = median(12, key) - median(3, key)
    assert.ok(growth <= tolerance, `Retained ${key} grew by ${growth} across 90 history replacements`)
  }
}

// Exercise the actual disclosure, including pointer hit targets at phone widths.
export async function verifyCommandDetails ({ call, evaluate, waitFor, clickElement, capturePolish }) {
  await evaluate("window.__businessTest.polish('report-output'); window.__businessTest.commandActivity()")
  const root = "document.querySelector('[data-message-id=command-activity]')"
  const group = `${root}?.querySelector('.tool-group')`
  const header = `${group}?.querySelector(':scope > .execution-summary')`
  const poll = `${group}.querySelector('.tool-group-action-row:last-child .tool-run')`
  await waitFor(`${header}?.getAttribute('aria-expanded') === 'false'`)
  await clickElement(header)
  await waitFor(`${poll}?.textContent.includes('查看命令状态')`)
  const body = await evaluate(`${group}.innerText`)
  for (const label of ['第 1–48 行', '3 个匹配', '已转后台', '已完成', '退出码: 0', '28 毫秒']) assert.ok(body.includes(label), label)
  assert.ok(!body.includes('18 files'))
  await clickElement(`${poll}.querySelector('.execution-summary')`)
  await waitFor(`${poll}.querySelector('.command-stdout')`)
  const details = await evaluate(`${poll}.querySelector('.command-details').innerText`)
  for (const value of ['node scripts/check-output.js', '/workspace/dashboard', 'command-9ad1f880', '18 files', 'Warning: <layout />']) assert.ok(details.includes(value), value)
  await call('Input.dispatchMouseEvent', { type: 'mouseMoved', x: 1, y: 1 })
  for (const width of [840, 325]) {
    await call('Emulation.setDeviceMetricsOverride', { width, height: width < 400 ? 870 : 760, deviceScaleFactor: 1, mobile: false })
    await capturePolish?.('command-' + width)
    const overflow = await evaluate(`Array.from(${group}.querySelectorAll('.execution-summary, .command-details, .tool-run-details, .run-status'))
      .filter(el => el.scrollWidth > el.clientWidth + 1).map(el => [el.className, el.scrollWidth, el.clientWidth])`)
    assert.deepEqual(overflow, [], 'command UI fits at ' + width + 'px')
  }
  await evaluate("window.__savedWriteText = navigator.clipboard.writeText; navigator.clipboard.writeText = async text => {window.__commandCopy = text}")
  await clickElement(`${poll}.querySelector('.command-copy')`)
  await waitFor("window.__commandCopy?.includes('\\nnode scripts/check-output.js')")
  await evaluate('navigator.clipboard.writeText = window.__savedWriteText')
  await call('Emulation.clearDeviceMetricsOverride')
  await clickElement(header)
  await waitFor(`!${group}.querySelector('.command-details')`)
  console.log('Command details: group hints, background execution, status receipt, copy and narrow layout passed')
}
