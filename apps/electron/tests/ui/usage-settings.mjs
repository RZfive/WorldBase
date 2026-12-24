import assert from 'node:assert/strict'

// A disposable renderer with synthetic counts. No production usage store or
// provider is connected, including when exercising the confirmation dialog.
export async function verifyUsageSettings ({ call, evaluate, waitFor, clickElement, capturePolish }) {
  const el = selector => 'document.querySelector(' + JSON.stringify(selector) + ')'
  const click = async selector => {
    const target = el(selector)
    await evaluate(target + ".scrollIntoView({ block: 'nearest', behavior: 'instant' })")
    await evaluate("new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve(true))))")
    await waitFor(`(() => {const el = ${target}; const r = el.getBoundingClientRect(); return el.contains(document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2))})()`)
    await clickElement(target, false)
  }
  const resize = async width => {
    await call('Emulation.setDeviceMetricsOverride', { width, height: 900, deviceScaleFactor: 1, mobile: false })
    await waitFor('window.innerWidth === ' + width)
  }
  await evaluate(`(() => {
    const rows = []
    const values = [95000, 155000, 81000, 220000, 168000, 106000, 205000]
    function record(day, hourBucket, providerName, model, total, ratio, write, output, callCount) {
      const d = new Date()
      d.setDate(d.getDate() + day - 6)
      const date = [d.getFullYear(), String(d.getMonth()+1).padStart(2,'0'), String(d.getDate()).padStart(2,'0')].join('-')
      const cacheReadTokens = Math.round(total * ratio)
      const inputIncludesCacheRead = !write
      const inputTokens = inputIncludesCacheRead ? total : total - cacheReadTokens - write
      rows.push({date, hourBucket, providerId:providerName, providerName, model, inputTokens, outputTokens:output,
        cacheReadTokens, cacheCreationTokens:write, inputIncludesCacheRead, callCount})
    }
    values.forEach((n, i) => {
      record(i, 9, 'OpenCode', 'deepseek-v4.1-flash', n*3, i === 6 ? .02 : .8, 0, 15000, i+7)
      record(i, 12, 'OpenCode', 'kimi-k3.1-pro', n, .8, 0, 7000, 2)
      record(i, 14, 'Anthropic', 'claude-test', n, .5, 13500, 6500, 3)
      record(i, 17, 'OpenAI', 'gpt-test', n, .9, 0, 4800, 5)
    })
    for (let i = -83; i < 0; i++) {
      if (i % 6 !== 0) record(i, 9, 'OpenCode', 'deepseek-v4.1-flash', (i*i*3515 % 670000) + 3200, .7, 0, 1850, 10)
    }
    window.__clearedUsage = 0
    window.electronAPI.getUsageDaily = async () => { if (window.__failUsage) throw Error('Offline'); return structuredClone(rows) }
    window.electronAPI.clearUsage = async () => { window.__clearedUsage++; rows.splice(0) }
    window.__businessTest.category('usage')
  })()`)
  await waitFor("document.querySelectorAll('.provider-name').length === 3")
  await resize(1200)
  await capturePolish('usage')
  assert.ok(await evaluate("Math.abs(document.querySelector('.provider-filter').getBoundingClientRect().y - document.querySelector('.filters [data-native-select-trigger]').getBoundingClientRect().y) < 4"))
  await click('.provider-name')
  await waitFor("document.querySelectorAll('.usage-row.model').length === 2")
  await click('[data-sort=cacheHitRate]')
  assert.equal(await evaluate(el('.provider-name') + '.innerText.includes("OpenAI")'), true)
  await click('.provider-filter')
  await waitFor("document.querySelector('.usage-provider-list input[value=OpenCode]')")
  await click('.usage-provider-list input[value=OpenCode]')
  await call('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 })
  await waitFor("!document.querySelector('.usage-provider-list') && document.querySelectorAll('.usage-row.provider').length === 1")
  const selectModel = model => evaluate(`(() => { const s=document.querySelector('select.model-filter');s.value='${model}';s.dispatchEvent(new Event('change',{bubbles:true})) })()`)
  await selectModel('deepseek-v4.1-flash')
  await waitFor("document.querySelectorAll('.usage-row.model').length === 1")
  await click('[data-view=cacheHitRate]')
  await click('.bucket:last-child')
  await waitFor("document.querySelectorAll('.bucket').length === 24")
  assert.deepEqual(await evaluate("[...document.querySelectorAll('.metric strong')].map(el=>el.innerText)"), ['2.0%', '615K', '15K', '13'])
  await waitFor("document.querySelector('.usage-back')?.offsetWidth > 0")
  await click('.usage-back')
  await waitFor("document.querySelectorAll('.bucket').length === 7")
  assert.equal(await evaluate("document.querySelectorAll('.usage-panel .day').length"), 90)
  await click('.usage-panel .day:last-child')
  await waitFor("document.querySelectorAll('.bucket').length === 24")
  await capturePolish('usage-day')
  await click('.usage-panel .reset')
  await click('[data-days="30"]')
  await waitFor("document.querySelectorAll('.bucket').length === 30")
  await click('[data-days="7"]')
  for (const lang of ['zh-CN', 'en-US']) {
    await evaluate("(async()=>{const { i18n } = await import('/src/renderer/i18n.ts'); i18n.global.locale.value = '" + lang + "'})()")
    await evaluate("document.documentElement.dataset.theme = '" + (lang === 'en-US' ? 'dark' : 'light') + "'")
    for (const width of [360, 675, 900, 1200]) {
      await resize(width)
      await evaluate("document.querySelector('.usage-panel').scrollTop = 0")
      await waitFor("[...document.querySelectorAll('.usage-panel, .usage-content, .overview, .trend, .usage-row, .filters')].every(e => !e.clientWidth || e.scrollWidth <= e.clientWidth + 1)")
      assert.ok(!await evaluate(el('.usage-panel') + ".innerText.includes('settings.usage.')"))
      if (width === 360 || (lang === 'en-US' && width === 1200)) await capturePolish('usage-' + width + '-' + lang)
    }
  }
  await evaluate("window.__failUsage = true")
  await click('.usage-panel .refresh')
  await waitFor("document.querySelector('.usage-panel [role=alert]')?.innerText.includes('Offline')")
  assert.equal(await evaluate("document.querySelectorAll('.usage-row.provider').length"), 3)
  await evaluate("window.__failUsage = false")
  await click('.usage-panel [role=alert] button')
  await waitFor("!document.querySelector('.usage-panel [role=alert]')")
  await click('.usage-panel .clear')
  await waitFor("document.querySelector('.clear-confirm')")
  assert.equal(await evaluate('window.__clearedUsage'), 0)
  await click('.clear-confirm')
  await waitFor("document.querySelector('.usage-panel .empty') && !document.querySelector('.overview')")
  assert.equal(await evaluate('window.__clearedUsage'), 1)
  console.log('Usage settings: provider/model filters, sort, hourly drilldown, narrow layouts, refresh and clear passed')
}
