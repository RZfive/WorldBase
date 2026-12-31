import assert from 'node:assert/strict'

export async function verifyDailySuggestions ({ call, evaluate, waitFor, clickElement, capturePolish }) {
  const el = selector => `document.querySelector(${JSON.stringify(selector)})`
  const resize = async (width, height = 880) => {
    await call('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: 1, mobile: false })
    await waitFor(`innerWidth === ${width}`)
  }
  const settle = () => evaluate(`(async () => {
    await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))
    await Promise.allSettled(document.getAnimations()
      .filter(a => a.effect.getComputedTiming().endTime < 1000).map(a => a.finished))
  })()`)
  const click = async selector => {
    const target = el(selector)
    await waitFor(`${target}?.offsetWidth && !${target}.disabled`)
    await settle()
    await evaluate(`${target}.scrollIntoView({ block: 'nearest', behavior: 'instant' })`)
    const point = await evaluate(`(() => {
      const r = ${target}.getBoundingClientRect()
      return { x: r.left + r.width / 2, y: r.top + r.height / 2 }
    })()`)
    await call('Input.dispatchMouseEvent', { type: 'mouseMoved', ...point })
    await waitFor(`${target}.contains(document.elementFromPoint(${point.x}, ${point.y}))`)
    await clickElement(target, false)
  }
  const press = async (key, windowsVirtualKeyCode) => {
    for (const type of ['keyDown', 'keyUp']) {
      await call('Input.dispatchKeyEvent', { type, key, code: key, windowsVirtualKeyCode })
    }
  }
  const capture = async (page, theme, width) => {
    await call('Input.dispatchMouseEvent', { type: 'mouseMoved', x: 1, y: 1 })
    await evaluate(`document.documentElement.dataset.theme = '${theme}'`)
    await settle()
    await capturePolish(`daily-${page}-${width || theme}`)
  }
  const fit = async selectors => {
    await settle()
    const overflow = await evaluate(`Array.from(document.querySelectorAll('${selectors}'))
      .filter(e => e.clientWidth && e.scrollWidth > e.clientWidth + 1)
      .map(e => [e.className, e.clientWidth, e.scrollWidth])`)
    assert.deepEqual(overflow, [], 'the page fits without horizontal scrolling')
  }

  // A disposable preferences store. No model or local account is connected.
  await resize(1280, 1000)
  await evaluate(`(() => {
    const snapshot = window.__businessTest.suggestionSnapshot()
    window.__dailyTest = { api: window.electronAPI, snapshot }
    window.electronAPI = {
      ...window.electronAPI,
      getDailySuggestionPreferences: async () => structuredClone(snapshot.preferences),
      getDailySuggestionSnapshot: async () => structuredClone(snapshot),
      saveDailySuggestionPreferences: async value => {
        snapshot.preferences = structuredClone(value)
        return structuredClone(value)
      }
    }
    window.__businessTest.category('daily-suggestions')
  })()`)
  const prefs = 'window.__dailyTest.snapshot.preferences'
  const daily = '.ds-daily [role=switch]'
  const knowledge = '.ds-knowledge [role=switch]'
  const automation = '.ds-type[data-type=automation]'
  const interest = '.ds-source[data-source=interest]'
  const shared = "document.querySelector('.ds-trigger')?.offsetWidth && document.querySelector('.ds-context')?.offsetWidth"
  const fields = "document.querySelector('.ds-interests input, .ds-profession input')"
  const settingsLayout = '.cat-content,.ds-root,.ds-daily,.ds-knowledge,.ds-trigger,.ds-context'
  await waitFor(`${el(daily)}?.getAttribute('aria-checked') === 'true' && ${el(interest)} && ${shared}`)
  assert.ok(!await evaluate(fields), 'random knowledge needs no profile')
  for (const theme of ['light', 'dark']) {
    await capture('settings', theme)
    await fit(settingsLayout)
  }
  await resize(320)
  await waitFor("document.querySelector('.settings-root.compact')")
  await capture('settings', 'light', 320)
  await fit(settingsLayout)
  await resize(1280, 1000)
  await click('.ds-trigger button:last-child')
  await waitFor(`${el('.ds-trigger input')}?.value === '09:00'`)
  await evaluate(`(() => {
    const time = ${el('.ds-trigger input')}
    time.value = '17:35'
    time.dispatchEvent(new Event('change', { bubbles: true }))
  })()`)
  await click('.ds-trigger button:first-child')
  await waitFor(`${prefs}.trigger.kind === 'first-open' && ${prefs}.trigger.timeOfDay === '17:35'`)
  await click(automation)
  await waitFor(`${prefs}.types.includes('automation')`)
  await click(daily)
  await waitFor(`!${prefs}.enabled && !(${shared})`)
  await click(interest)
  await waitFor(`${shared} && ${el('.ds-profession input')} && ${el('.ds-interests input')}`)
  await click('.ds-profession input')
  await call('Input.insertText', { text: '产品设计师' })
  await press('Enter', 13)
  await click('.ds-interests input')
  await call('Input.insertText', { text: '天文学' })
  await press('Enter', 13)
  await waitFor(`${prefs}.knowledge.interests.includes('天文学') && ${prefs}.knowledge.profession === '产品设计师'`)
  await click('.ds-context')
  await waitFor(`${el('.ds-context')}.getAttribute('aria-expanded') === 'true'`)
  await click('.ds-permission:nth-of-type(2) input')
  await waitFor(`!${prefs}.context.conversationTitles && ${el('.ds-permission:last-of-type input')}.disabled`)
  await click('.ds-model')
  await waitFor(`${el('.ds-model')}.getAttribute('aria-expanded') === 'true'`)
  await resize(320)
  await waitFor("document.querySelector('.settings-root.compact')")
  await fit(settingsLayout + ',.ds-interests,.ds-profession')
  await resize(1280, 1000)
  await click(knowledge)
  await waitFor(`!${prefs}.knowledge.enabled && !(${shared}) && !${fields}`)
  await evaluate("window.__businessTest.category('general')")
  await waitFor("!document.querySelector('.ds-root')")
  await evaluate("window.__businessTest.category('daily-suggestions')")
  await waitFor(`${el(knowledge)}?.getAttribute('aria-checked') === 'false'`)
  await click(daily)
  await waitFor(`${el(automation)}?.getAttribute('aria-pressed') === 'true'`)
  await click('.ds-trigger button:last-child')
  await waitFor(`${el('.ds-trigger input')}?.value === '17:35'`)
  await click(knowledge)
  await waitFor(`${el(interest)}?.getAttribute('aria-pressed') === 'true' &&
    ${el('.ds-profession input')}?.value === '产品设计师' && ${el('.ds-interests')}.textContent.includes('天文学')`)
  console.log('Daily settings: conditional fields, shared generation, profile and type retention after remount passed')

  await evaluate("window.electronAPI = window.__dailyTest.api; delete window.__dailyTest; window.__businessTest.suggestions()")
  await resize(1200, 800)
  const titles = "[...document.querySelectorAll('.ess-card .ess-card-title')].map(e => e.textContent.trim())"
  const events = 'window.__businessTest.suggestionEvents()'
  const assertCards = async (selector, expected) => {
    await settle()
    const cards = await evaluate(`(() => {
      const ctx = document.createElement('canvas').getContext('2d')
      return Array.from(document.querySelectorAll('${selector}'), card => {
        const r = card.getBoundingClientRect()
        ctx.clearRect(0, 0, 1, 1)
        ctx.fillStyle = getComputedStyle(card).backgroundColor
        ctx.fillRect(0, 0, 1, 1)
        return { left: r.left, right: r.right, width: r.width, alpha: ctx.getImageData(0, 0, 1, 1).data[3],
          opacity: getComputedStyle(card).opacity, fits: card.scrollHeight <= card.clientHeight + 1 }
      })
    })()`)
    assert.equal(cards.length, expected)
    for (const card of cards) {
      assert.ok(card.width > 0 && card.fits, `${selector} content fits`)
      assert.equal(card.alpha, 255, `${selector} has an opaque surface`)
      assert.equal(card.opacity, '1')
    }
    if (selector === '.ess-card') {
      for (let i = 1; i < cards.length; i++) assert.ok(cards[i - 1].right <= cards[i].left, 'cards do not overlap')
      assert.ok(await evaluate(`[...document.querySelectorAll('.ess-card')].every(c =>
        c.querySelector('.ess-card-title').getBoundingClientRect().bottom <= c.querySelector('.ess-card-desc').getBoundingClientRect().top + 1)`))
    }
  }
  const openAll = async () => {
    await click('.ess-view-all')
    await waitFor("document.querySelectorAll('[role=dialog] .ess-all-card').length === 19")
  }
  const closeAll = async () => {
    await press('Escape', 27)
    await waitFor("!document.querySelector('.ess-all-card')")
  }
  await waitFor(`${titles}.length === 3 && document.querySelector('.ess-swap')`)
  const firstPage = await evaluate(titles)
  assert.equal(firstPage[0], await evaluate('window.__businessTest.suggestionSnapshot().daily[0].title'))
  assert.ok(firstPage.some(title => title.includes('23 个人')), 'knowledge appears alongside work and explore cards')
  for (const theme of ['light', 'dark']) {
    await capture('cards', theme)
    await assertCards('.ess-card', 3)
    await openAll()
    await capture('all', theme)
    await assertCards('.ess-all-card', 19)
    assert.ok(await evaluate(`${el('[role=dialog]')}.innerText.includes(${JSON.stringify(firstPage[0])})`), 'all includes the first page')
    await click('.ess-filters [data-group=knowledge]')
    await waitFor("document.querySelectorAll('.ess-all-card').length === 1 && document.querySelector('.ess-all-panel .ess-swap')")
    await click('.ess-filters [data-group=explore]')
    await waitFor("document.querySelectorAll('.ess-all-card').length === 17 && document.querySelector('.ess-all-panel .ess-scene')")
    await closeAll()
    await waitFor("document.activeElement === document.querySelector('.ess-view-all')")
  }
  await click('.ess-next')
  await waitFor(`!${titles}.includes(${JSON.stringify(firstPage[0])})`)
  await click('.ess-prev')
  await waitFor(`${titles}[0] === ${JSON.stringify(firstPage[0])}`)
  assert.deepEqual(await evaluate(events), [], 'local paging does not regenerate cards')
  assert.ok(!await evaluate("document.querySelector('.ess-card .ess-dismiss, .ess-card .ess-swap')"))
  await click('.ess-swap')
  await click('.ess-dismiss')
  assert.deepEqual(await evaluate(events), ['swap:knowledge-random', 'dismiss:daily-idea'], 'tools never select a suggestion')
  await click('.ess-card')
  assert.equal(await evaluate(`${events}.at(-1)`), 'pick:daily-idea')
  await resize(320)
  await waitFor(`${titles}.length === 1`)
  await capture('cards', 'light', 320)
  await assertCards('.ess-card', 1)
  await fit('.suggestion-regression,.ess-root,.ess-card')
  await openAll()
  await capture('all', 'light', 320)
  await fit('[role=dialog],.ess-all-card')
  await closeAll()
  await call('Emulation.clearDeviceMetricsOverride')
  console.log('Daily cards: responsive layout, local paging, independent tools, pick, all 19 cards and Escape passed')
}
