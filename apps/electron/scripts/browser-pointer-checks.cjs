// Called by bot-webview-smoke.cjs while the actual WebView is in watch mode.
// No remote URLs or operating-system pointer input are used.
const assert = require('node:assert/strict')

module.exports = async function checkPointer ({ page, act, run, read, invoke }) {
  const execute = async action => {
    const response = await act(action)
    assert.ok(response.ok && response.result.ok, JSON.stringify({ action, response }))
    return response.result
  }
  const pointer = () => run(`(() => {
    const p = document.querySelector('.bot-page-visible .browser-automation-pointer')
    if (!p) return null
    const view = document.querySelector('.bot-page-visible webview')
    return { phase: p.dataset.phase, transform: p.style.transform, x: view.offsetLeft, y: view.offsetTop }
  })()`)
  const install = async () => {
    const section = document.createElement('section')
    section.id = 'pointer-check'
    section.style.cssText = 'position:fixed;top:10px;left:10px;width:min(420px,calc(100vw - 20px));height:232px;background:white;z-index:100'
    document.body.append(section)
    section.innerHTML = `<iframe id="nested" style="box-sizing:border-box;width:100%;height:108px;border:3px solid;padding:4px"></iframe>
      <div id="track" style="display:flex;gap:40px;user-select:none">
        <div id="origin" style="width:50px;height:40px">Start</div>
        <div id="dest" style="width:50px;height:40px">End</div>
      </div><input type="password" id="password" size="10"><button id="xy">Point</button>
      <iframe id="unavailable" sandbox style="display:block;width:100px;height:36px"></iframe>`
    const frame = section.querySelector('#nested')
    const opaque = section.querySelector('#unavailable')
    const setBody = (frame, markup) => new Promise(resolve => {
      frame.onload = () => resolve()
      frame.srcdoc = markup
    })
    await Promise.all([
      setBody(frame, '<div id="inside"></div>'),
      setBody(opaque, '<button>Opaque</button>')
    ])
    const root = frame.contentDocument.querySelector('#inside').attachShadow({ mode: 'open' })
    root.innerHTML = '<label>Town <input id="town" size="9"></label><button id="apply">Apply</button><br><input type="password" size="10" value="do-not-return" id="private">'
    window.pointerFixture = { clicks: [], drags: [], moves: 0, events: [] }
    for (const type of ['beforeinput', 'input', 'change']) {
      root.querySelector('#town').addEventListener(type, event => {
        const view = frame.contentWindow
        window.pointerFixture.events.push([type, event instanceof (type === 'change' ? view.Event : view.InputEvent)])
        if (type === 'beforeinput' && event.data === 'blocked') event.preventDefault()
      })
    }
    root.querySelector('#apply').onclick = e => window.pointerFixture.clicks.push([e.isTrusted, root.querySelector('#town').value])
    section.querySelector('#xy').onclick = e => window.pointerFixture.clicks.push([e.isTrusted, 'xy'])
    const track = section.querySelector('#track')
    track.onpointermove = e => { if (e.isTrusted && e.buttons === 1) window.pointerFixture.moves++ }
    track.onpointerdown = e => window.pointerFixture.drags.push(['down', e.target.id, e.isTrusted])
    track.onpointerup = e => window.pointerFixture.drags.push(['up', e.target.id, e.isTrusted])
    const center = selector => {
      const rect = section.querySelector(selector).getBoundingClientRect()
      if (rect.right > innerWidth || rect.bottom > innerHeight) throw new Error('Pointer fixture outside guest viewport: ' + selector)
      return { x: Math.floor(rect.x + rect.width / 2), y: Math.floor(rect.y + rect.height / 2) }
    }
    return { button: center('#xy'), start: center('#origin'), end: center('#dest'), secret: center('#password'), opaque: center('#unavailable') }
  }
  try {
    assert.equal(await run(`(() => {
      const host = document.querySelector('.bot-page-visible .browser-view-shell')
      const view = host.querySelector('webview')
      const address = host.querySelector('.browser-view-url-input')
      const reload = host.querySelector('.browser-view-reload')
      const box = view.getBoundingClientRect()
      address.focus()
      return host.inert && view.inert && address.readOnly && reload.disabled &&
        document.activeElement !== address && getComputedStyle(view).pointerEvents === 'none' &&
        document.elementFromPoint(box.x + 20, box.y + 20) !== view
    })()`), true, 'watching a guest must not give the user control of the page or its address bar')
    const points = await page.executeJavaScript(`(${install})()`)
    const snapshot = JSON.parse(await read('first'))
    assert.doesNotMatch(JSON.stringify(snapshot), /do-not-return/)
    const sensitive = await invoke('first', 'page', { type: 'screenshot' })
    assert.equal(sensitive.ok, false)
    assert.match(sensitive.error, /protected fields/i)
    const town = snapshot.formFields.find(field => field.selector === '#town')
    const apply = snapshot.interactiveElements.find(el => el.selector === '#apply')
    assert.equal(town?.frame, '#nested')
    assert.equal(apply?.frame, '#nested')
    assert.ok(apply.bounds.x > 10 && apply.bounds.y > 10)
    await execute({ type: 'wait_for', frame: '#nested', selector: '#apply', text: 'Apply', timeoutMs: 750 })
    const controls = await execute({ type: 'find', frame: '#nested', role: 'textbox', name: 'Town' })
    assert.equal(controls.matches[0]?.ref, town.ref)
    await execute({ type: 'input', frame: '#nested', ref: town.ref, text: 'Shanghai' })
    assert.equal((await pointer())?.phase, 'type')
    await execute({ type: 'click', frame: '#nested', name: 'Apply' })
    await execute({ type: 'click', ...points.button })
    const cursor = await pointer()
    assert.equal(cursor?.phase, 'click')
    assert.equal(cursor.transform, `translate3d(${points.button.x + cursor.x}px, ${points.button.y + cursor.y}px, 0px)`)
    await execute({ type: 'drag', selector: '#origin', toSelector: '#dest', durationMs: 100 })
    await execute({ type: 'drag', ...points.start, toX: points.end.x, toY: points.end.y, durationMs: 100 })
    const effects = await page.executeJavaScript('window.pointerFixture')
    assert.deepEqual(effects.clicks, [[true, 'Shanghai'], [true, 'xy']])
    assert.deepEqual(effects.drags, [
      ['down', 'origin', true], ['up', 'dest', true],
      ['down', 'origin', true], ['up', 'dest', true]
    ])
    assert.ok(effects.moves >= 2, 'Native drag must hold the left button during movement')
    assert.deepEqual(effects.events, [['beforeinput', true], ['input', true], ['change', true]])
    for (const target of [points.secret, points.opaque, { x: 100000, y: 0 }]) {
      const blocked = await act({ type: 'click', ...target })
      assert.equal(blocked.ok, false, JSON.stringify(blocked))
      assert.match(blocked.error, /protected|cross-origin|viewport/i)
    }
    const nested = { frame: '#nested' }
    const refused = await act({ type: 'input', ...nested, ref: town.ref, text: 'blocked' })
    assert.equal(refused.ok, false)
    assert.match(refused.error, /prevented this edit/)
    await page.executeJavaScript(`(() => {
      const doc = document.querySelector('#nested').contentDocument
      const root = doc.querySelector('#inside').shadowRoot
      const editor = doc.createElement('div')
      editor.id = 'editor'
      editor.contentEditable = 'true'
      editor.innerHTML = '<strong>Draft</strong>'
      const scroll = doc.createElement('div')
      scroll.id = 'scroller'
      scroll.style.cssText = 'width:140px;height:45px;overflow:auto;scroll-behavior:smooth'
      scroll.innerHTML = '<div style="width:1000px;height:800px"></div>'
      const tall = doc.createElement('div')
      tall.style.height = '900px'
      root.append(editor, scroll, tall)
      const town = root.querySelector('#town')
      town.replaceWith(town.cloneNode(true))
      const redirect = doc.createElement('input')
      redirect.id = 'redirect'
      redirect.onfocus = () => root.querySelector('#town').focus()
      root.prepend(redirect)
    })()`)
    const stale = await act({ type: 'input', ...nested, ref: town.ref, text: 'stale' })
    assert.equal(stale.ok, false)
    assert.match(stale.error, /not found for ref/i)
    const diverted = await act({ type: 'input', ...nested, selector: '#redirect', text: 'wrong' })
    assert.equal(diverted.ok, false)
    assert.match(diverted.error, /field changed/)
    await execute({ type: 'input', ...nested, selector: '#editor', text: ' ready', append: true })
    const scroll = { type: 'scroll', ...nested, selector: '#scroller' }
    await execute({ ...scroll, left: 73, top: 12 })
    const actual = await execute({ ...scroll, top: 188 })
    assert.deepEqual([actual.left, actual.top], [73, 188])
    const frameScroll = await execute({ type: 'scroll', ...nested, top: 90 })
    assert.equal(frameScroll.top, 90)
    assert.deepEqual(await page.executeJavaScript(`(() => {
      const doc = document.querySelector('#nested').contentDocument
      const root = doc.querySelector('#inside').shadowRoot
      const scroller = root.querySelector('#scroller')
      return [root.querySelector('#town').value, root.querySelector('#redirect').value,
        root.querySelector('#editor').textContent.replaceAll('\u00a0', ' '), root.querySelector('#editor strong')?.textContent.startsWith('Draft'),
        scroller.scrollLeft, scroller.scrollTop, doc.defaultView.scrollY]
    })()`), ['Shanghai', '', 'Draft ready', true, 73, 188, 90])
    console.log('Verified native coordinate clicks and drags, visible pointer, iframe and shadow DOM input, scoped scrolling, cancelled edits, stale refs and protected targets.')
  } finally {
    await page.executeJavaScript("document.querySelector('#pointer-check')?.remove(); delete window.pointerFixture")
  }
}
