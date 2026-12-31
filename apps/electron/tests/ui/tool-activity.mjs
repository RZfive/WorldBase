import assert from 'node:assert/strict'

import { verifyCommandDetails } from '../../scripts/verify-chat-markdown.mjs'

async function verifyToolTrace ({ call, evaluate, waitFor, clickElement, capturePolish }) {
  const start = Date.now() - 2000
  const tool = (id, name, props) => ({
    id, kind: 'tool', toolRun: {
      id, name, startedAt: start, endedAt: start + 165, status: 'completed', progress: [], ...props
    }
  })
  const caption = (id, content) => ({ id, kind: 'content', content })
  const blocks = [
    caption('intro', '我先找出上次讨论的口径，再核对表格和网页来源。'),
    tool('memory', 'search_conversations', {
      callId: 'call_recall_02', input: [{ key: 'query', value: '季度营收统计口径' }, { key: 'limit', value: 5 }],
      output: [{ key: 'matches', value: 3 }], progress: [{ stage: '检索记录', detail: '最近 30 天' }]
    }),
    caption('check', '找到上次的统计范围了。接下来检查数据。'),
    tool('doc', 'doc_parse', {
      summary: '财务/2026年季度营收明细.xlsx',
      input: [{ key: 'sheet', value: '第四季度' }],
      output: [{ key: 'rows', value: 84 }, { key: 'columns', value: 12 }]
    }),
    tool('grep', 'grep_workspace', {
      summary: '合计 · reports', stats: { kind: 'matches', count: 4 },
      output: [{ key: 'files', value: 2 }, { key: 'path', value: 'reports/Q3.md' }, { key: 'path', value: 'reports/Q4.md' }]
    }),
    tool('fetch-call', 'web_fetch', { callId: 'call_fetch_77', summary: 'example.org' }),
    tool('search-call', 'web_search', { callId: 'call_search_13', summary: '2026 年报' }),
    { id: 'search', kind: 'web_search', callId: 'call_search_13', engine: 'Search', query: '2026 年报', results: [
      { rank: 1, title: '年度报告', url: 'https://www.example.org/report', source: 'Example', snippet: '经营数据' }
    ] },
    { id: 'fetch', kind: 'web_fetch', callId: 'call_fetch_77', query: '营业收入', result: {
      ok: true, url: 'https://www.example.org/report', title: '年度报告', content_type: 'text/html',
      status: 200, fetched_at: '2026-12-26T04:00:00Z', description: '经营数据', content: '完整的网页摘录', query_match_count: 4, truncated: true
    } },
    tool('error', 'call_project_api', {
      status: 'failed', summary: 'GET · /reports', progress: [{ stage: 'error', detail: 'HTTP 503 Service unavailable' }]
    }),
    caption('result', '已核对季度营收明细。报表接口暂时不可用，第四季度的合计还需复核。'),
    { id: 'incomplete', kind: 'error', message: '任务未完成。请查看已交付的内容和仍需核验的部分。' }
  ]
  await evaluate('window.__businessTest.toolTrace(' + JSON.stringify(blocks) + ')')
  const root = "document.querySelector('[data-message-id=trace-activity]')"
  const single = root + "?.querySelector('.tool-run.tool-group')"
  const group = root + "?.querySelector('.tool-batch')"
  const row = selector => selector + "?.querySelector(':scope > .execution-summary')"
  await waitFor(row(single) + "?.textContent.includes('季度营收统计口径')")
  assert.match(await evaluate(row(single) + '.innerText'), /3 个匹配/)
  assert.match(await evaluate(row(group) + '.innerText'), /GET · \/reports.*HTTP 503/)
  assert.equal(await evaluate(root + ".querySelectorAll('.execution-body').length"), 0)
  const size = (width, height = 860) => call('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: 1, mobile: false })
  await size(840, 480)
  await call('Input.dispatchMouseEvent', { type: 'mouseMoved', x: 1, y: 1 })
  const bars = root + ".querySelectorAll('.message-export-bar')"
  const barStates = `Array.from(${bars}, el => {
    const style = getComputedStyle(el)
    if (style.pointerEvents === 'none') return style.opacity === '0' ? 'hidden' : 'fading'
    return style.opacity > 0 ? 'visible' : 'fading'
  }).join(' ')`
  await waitFor(`${barStates} === 'hidden hidden visible'`)
  assert.deepEqual(await evaluate(`Array.from(${bars}, el => el.querySelectorAll('button').length)`), [3, 3, 3])
  const alert = root + ".querySelector('[role=alert]')"
  assert.match(await evaluate(alert + '.textContent'), /执行出错.*任务未完成/)
  const top = await evaluate(alert + '.getBoundingClientRect().top')
  await capturePolish('tools-collapsed')
  const hover = async selector => {
    const point = await evaluate(`(() => {
      const rect = ${root}.querySelector('${selector}').getBoundingClientRect()
      return { x: rect.left + 12, y: rect.top + rect.height / 2 }
    })()`)
    await call('Input.dispatchMouseEvent', { type: 'mouseMoved', ...point })
  }
  await hover('.message-content-body')
  await waitFor(`${barStates} === 'visible hidden visible'`)
  assert.equal(await evaluate(alert + '.getBoundingClientRect().top'), top, 'hover leaves the conversation in place')
  await hover('.message-export-action')
  await waitFor(`${bars}[0].querySelector('button:hover')`)
  await capturePolish('chat-actions-hover')
  await call('Input.dispatchMouseEvent', { type: 'mouseMoved', x: 1, y: 1 })
  await waitFor(`getComputedStyle(${bars}[0]).opacity === '0'`)
  await evaluate(`${bars}[0].querySelector('button').focus()`)
  for (const type of ['keyDown', 'keyUp']) {
    await call('Input.dispatchKeyEvent', { type, key: 'Tab', code: 'Tab', windowsVirtualKeyCode: 9 })
  }
  await waitFor(`${bars}[0].contains(document.activeElement) && ${barStates} === 'visible hidden visible'`)
  await evaluate("document.activeElement.blur(); document.documentElement.dataset.theme = 'dark'")
  await size(325, 640)
  await waitFor(`${alert}.scrollWidth <= ${alert}.clientWidth + 1`)
  await capturePolish('chat-error-narrow-dark')
  await evaluate("document.documentElement.dataset.theme = 'light'")
  await size(840)
  await clickElement(row(single))
  await waitFor(single + ".querySelector('.tool-call-id')?.textContent.includes('call_recall_02')")
  for (const text of ['季度营收统计口径', '上限 5', '3 个匹配', '最近 30 天', 'search_conversations']) {
    assert.ok((await evaluate(single + '.innerText')).includes(text), text)
  }
  await clickElement(row(group))
  await waitFor(group + ".querySelectorAll('.tool-run').length === 3")
  const body = await evaluate(group + '.innerText')
  for (const text of ['84 行 · 12 列', '4 个匹配', 'reports/Q3.md', 'example.org', '营业收入', 'HTTP 503']) {
    assert.ok(body.includes(text), text)
  }
  await call('Input.dispatchMouseEvent', { type: 'mouseMoved', x: 2, y: 2 })
  for (const width of [840, 325]) {
    await size(width)
    await capturePolish('tools-expanded-' + width)
    const overflow = await evaluate(`[...${root}.querySelectorAll('.tool-batch, .execution-summary, .tool-run-details, .run-status')]
      .filter(el => el.scrollWidth > el.clientWidth + 1).map(el => [el.className, el.scrollWidth, el.clientWidth])`)
    assert.deepEqual(overflow, [], 'trace fits at ' + width)
  }
  await size(840)
  await clickElement(group + ".querySelector('.work-failures')")
  await waitFor(group + ".querySelectorAll('.tool-run').length === 1")
  const failure = group + ".querySelector('.tool-run.failed')"
  await clickElement(row(failure))
  await waitFor(failure + ".querySelector('.tool-failure')?.textContent.includes('HTTP 503')")
  await clickElement(group + ".querySelector('.work-failures')")
  await waitFor(group + ".querySelectorAll('.tool-run').length === 3")
  assert.ok(await evaluate(failure + ".classList.contains('expanded')"))
  await clickElement(group + ".querySelector('.tool-group-body > .execution-disclosure:nth-child(4) > .execution-summary')")
  await waitFor(group + ".querySelector('.web-fetch-content')")
  assert.match(await evaluate(group + ".querySelector('.web-identity').innerText"), /call_fetch_77/)
  assert.match(await evaluate(group + ".querySelector('.web-fetch-topline').innerText"), /抓取于/)
  assert.equal(await evaluate(group + ".querySelector('.web-fetch-content pre')"), null)
  await clickElement(group + ".querySelector('.web-fetch-content summary')")
  await waitFor(group + ".querySelector('.web-fetch-content pre')?.textContent.includes('完整的网页摘录')")
  await capturePolish('tools-web')
  const special = [
    tool('image-task', 'generate_image', {
      summary: '季度营收图表', callId: 'call_media_09', input: [{ key: 'format', value: '1024 × 1024' }],
      media: [{ kind: 'image', id: 'media_25', status: 'error', error: '生成任务已过期' }], status: 'failed'
    }),
    tool('app', 'create_lightweight_app', {
      callId: 'call_app_42', summary: '报表预览',
      progress: [{ stage: '已完成', detail: JSON.stringify({ app: { id: 'report_app', name: '报表预览', format: 'tsx' } }) }]
    }),
    tool('delegate', 'spawn_subagents', {
      status: 'failed', summary: '核对报告', subagents: [], progress: [{ stage: 'error', detail: '没有可用成员' }]
    }),
    { id: 'team', kind: 'group_progress', snapshot: {
      groupName: '数据小组', status: 'completed', items: [], completedCount: 3, failedCount: 0, runningCount: 0, queuedCount: 0
    } }
  ]
  await evaluate('window.__businessTest.toolTrace(' + JSON.stringify(special) + ')')
  const media = root + ".querySelector('.generated-media')"
  await waitFor(media + "?.innerText.includes('季度营收图表')")
  assert.match(await evaluate(root + '.innerText'), /数据小组 · 完成 3/)
  await size(325)
  await clickElement(media + ".querySelector('.execution-summary')")
  await waitFor(media + ".querySelector('.tool-identity')?.innerText.includes('call_media_09')")
  for (const text of ['媒体 ID media_25', '1024 × 1024', '生成任务已过期']) assert.ok((await evaluate(media + '.innerText')).includes(text), text)
  assert.equal(await evaluate(media + '.scrollWidth <= ' + media + '.clientWidth + 1'), true)
  await clickElement(root + ".querySelector('.app-trace-toggle')")
  await waitFor(root + ".querySelector('.app-trace')?.innerText.includes('call_app_42')")
  assert.equal(await evaluate(root + ".querySelector('.lightapp-card iframe')"), null)
  assert.match(await evaluate(root + '.innerText'), /没有可用成员/)
  assert.ok(await evaluate(`[...${root}.querySelectorAll('.app-actions button')].every(el => el.offsetTop === ${root}.querySelector('.app-actions button').offsetTop)`))
  await call('Input.dispatchMouseEvent', { type: 'mouseMoved', x: 1, y: 1 })
  await capturePolish('tools-media')
  await call('Emulation.clearDeviceMetricsOverride')
  console.log('Tool trace: single and mixed rows, details, failure filtering, web content and narrow layouts passed')
}

export async function verifyToolActivity ({ call, evaluate, waitFor, clickElement: clickAtTarget, capturePolish }) {
  // Resizing the viewport and expanding tool rows can both trigger a pending
  // scroll adjustment. Verify a stable hit target before sending pointer events.
  const clickElement = async selector => {
    await waitFor(`(async () => {
      const row = ${selector}
      row.scrollIntoView({ block: 'center', behavior: 'instant' })
      const before = row.getBoundingClientRect()
      await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))
      const after = row.getBoundingClientRect()
      return before.top === after.top && before.left === after.left &&
        row.contains(document.elementFromPoint(after.x + after.width/2, after.y + after.height/2))
    })()`)
    await clickAtTarget(selector, false)
  }
  await evaluate('window.__businessTest.toolActivity()')
  const activity = "document.querySelector('[data-message-id=activity-message] .tool-group')"
  const activityHeader = `${activity}?.querySelector(':scope > .execution-summary')`
  const failures = `${activity}.querySelector('.work-failures')`
  await waitFor(`${activity}?.matches('.running') && ${activityHeader}.textContent.includes('pnpm run build')`)
  assert.equal(await evaluate("document.querySelectorAll('[data-message-id=activity-message] .tool-group, [data-message-id=activity-message] .message-export-bar').length"), 1)
  await evaluate('window.__businessTest.failToolActivity()')
  await waitFor(`${failures}?.textContent.includes('1 项失败')`)
  assert.equal(await evaluate(`${activityHeader}.getAttribute('aria-expanded')`), 'false')
  await clickElement(failures)
  await waitFor(`${failures}.getAttribute('aria-pressed') === 'true' && ${activity}.querySelectorAll('.tool-run').length === 1`)
  assert.equal(await evaluate(`${activity}.querySelector('.tool-run .execution-body')`), null)
  await clickElement(`${activity}.querySelector('.tool-run.failed .execution-summary')`)
  await waitFor(`${activity}.querySelector('.tool-failure')?.textContent.includes('Cannot find module')`)
  await clickElement(failures)
  await waitFor(`${activity}.querySelectorAll('.tool-run').length === 6 && ${activity}.querySelector('.tool-failure')`)
  await clickElement(`${activity}.querySelector('.execution-file-link')`)
  assert.equal(await evaluate('window.__businessTest.openedReportFile()'), 'app/components/disk-controls.tsx')
  assert.equal(await evaluate(`${activity}.querySelectorAll('.tool-run.expanded').length`), 1)
  await clickElement(activityHeader)
  await waitFor(`${activityHeader}.getAttribute('aria-expanded') === 'false'`)
  console.log('Tool activity: blank gaps, live failures, manual disclosure, failure filter and file links passed')
  await verifyCommandDetails({ call, evaluate, waitFor, clickElement, capturePolish })
  await verifyToolTrace({ call, evaluate, waitFor, clickElement, capturePolish })
  await evaluate("document.documentElement.dataset.theme = 'light'; window.__businessTest.mixedToolActivity()")
  const mixed = "document.querySelector('[data-message-id=mixed-activity] .message-flow')"
  const firstGroup = `${mixed}.querySelector('.tool-group')`
  const fileFilter = `${firstGroup}.querySelector('.work-files')`
  const errorFilter = `${firstGroup}.querySelector('.work-failures')`
  await waitFor(`${mixed}?.querySelector('h2')`)
  assert.deepEqual(await evaluate(`Array.from(${mixed}.children, row => row.matches('.tool-group')
    ? [row.querySelector('.execution-title').textContent.trim(), row.querySelector('.work-failures').textContent.trim(),
       row.querySelector('.execution-summary').getAttribute('aria-expanded')]
    : row.querySelector('h2, p')?.textContent)`), [
    ['35 项操作', '3 项失败', 'false'], '补丁插错了位置，我重写这个文件。',
    ['58 项操作', '11 项失败', 'false'], '任务小结',
  ])
  await call('Input.dispatchMouseEvent', { type: 'mouseMoved', x: 1, y: 1 })
  for (const width of [840, 380, 325]) {
    await call('Emulation.setDeviceMetricsOverride', { width, height: 430, deviceScaleFactor: 1, mobile: false })
    await capturePolish('mixed-activity-' + width)
    const overflow = await evaluate(`Array.from(${mixed}.querySelectorAll('.tool-batch, .execution-summary, .execution-title, .execution-hint, .work-shortcuts, .work-failures'))
      .filter(el => el.scrollWidth > el.clientWidth + 1).map(el => [el.className, el.scrollWidth, el.clientWidth])`)
    assert.deepEqual(overflow, [], 'mixed activity controls fit at ' + width + 'px')
  }
  await call('Emulation.setDeviceMetricsOverride', { width: 840, height: 510, deviceScaleFactor: 1, mobile: false })
  await clickElement(fileFilter)
  await waitFor(`${firstGroup}.querySelectorAll('.file-preview-row').length === 2 && !${firstGroup}.querySelector('.tool-run')`)
  assert.equal(await evaluate(`${firstGroup}.querySelector('.file-preview-row:last-child .fp-meta').textContent`), '+3 -1')
  await capturePolish('mixed-activity-files')
  await clickElement(`${firstGroup}.querySelector('.file-preview-row:last-child')`)
  assert.equal(await evaluate('window.__businessTest.openedReportFile()'), '/src/app/print/page.tsx')
  await clickElement(errorFilter)
  await waitFor(`${firstGroup}.querySelectorAll('.tool-run.failed').length === 3 && !${firstGroup}.querySelector('.file-preview-row')`)
  await clickElement(errorFilter)
  await waitFor(`${firstGroup}.querySelectorAll('.tool-run').length === 35 && ${firstGroup}.querySelector('.tool-group-body.long-list')`)
  await clickElement(`${firstGroup}.querySelector('.execution-summary')`)
  await waitFor(`!${mixed}.querySelector('.execution-body')`)
  await call('Emulation.clearDeviceMetricsOverride')
  console.log('Mixed tool activity: one row per span, latest file links, separate failures and visible answers passed')
}
