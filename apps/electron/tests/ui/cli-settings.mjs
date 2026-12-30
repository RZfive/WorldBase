import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { assertWideSettingsLayout } from './settings-layout.mjs'

// Exercise General settings and CLI installation. This isolated renderer
// has no preload and these fakes never touch the user's commands or PATH.
export async function verifyCliSettings ({ call, evaluate, waitFor, clickElement, capturePolish }) {
  const sections = ['appearance', 'font', 'language', 'privacy', 'execution', 'transfer', 'cli', 'about']
  const row = id => `document.querySelector('.gs-nav-item[data-section="${id}"]')`
  const search = "document.querySelector('.nav-search input')"
  const panel = "document.querySelector('.cli-panel')"
  const checkbox = "document.querySelector('.cli-panel [role=checkbox]')"
  const refresh = "document.querySelector('.cli-refresh')"
  const status = name => waitFor(`document.querySelector('[data-cli-status="${name}"]')`)
  const layout = () => evaluate('new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve(true))))')
  const press = async (key, windowsVirtualKeyCode) => {
    const event = { key, code: key, windowsVirtualKeyCode }
    await call('Input.dispatchKeyEvent', { type: 'keyDown', ...event, text: key === 'Enter' ? '\r' : undefined })
    await call('Input.dispatchKeyEvent', { type: 'keyUp', ...event })
  }
  const visible = target => `(() => {
    const el = ${target}
    const box = el.getBoundingClientRect()
    return el.contains(document.elementFromPoint(box.left + box.width / 2, box.top + box.height / 2))
  })()`
  const click = async target => {
    await waitFor(target)
    await evaluate(target + ".scrollIntoView({ block: 'nearest', inline: 'nearest', behavior: 'instant' })")
    await layout()
    await waitFor(visible(target))
    await clickElement(target, false)
  }
  const expanded = async id => {
    // Let Vue start transitions before measuring, including an interrupted close.
    await layout()
    await waitFor(`(() => {
      const list = document.querySelector('.gs-nav-list')
      if (list.getAnimations({ subtree: true }).some(animation =>
        (animation.pending || animation.playState === 'running') &&
        Number.isFinite(animation.effect?.getComputedTiming().endTime))) return false
      const rows = [...document.querySelectorAll('.gs-group .gs-nav-item')]
      const details = document.querySelectorAll('.gs-detail')
      const index = rows.findIndex(row => row.dataset.section === ${JSON.stringify(id || '')})
      if (rows.length !== ${sections.length} || details.length !== ${id ? 1 : 0}) return false
      if (!rows.every((row, i) => row.classList.contains('active') === (i === index)
        && row.getAttribute('aria-expanded') === String(i === index))) return false
      if (!details.length) return index === -1
      const detail = details[0]
      const region = detail.closest('[role="region"]')
      return index >= 0 && detail.offsetHeight > 0 && region && !region.hidden &&
        region.id === rows[index].getAttribute('aria-controls') &&
        region.getAttribute('aria-labelledby') === rows[index].id &&
        detail.getBoundingClientRect().top >= rows[index].getBoundingClientRect().bottom - 1 &&
        (!rows[index + 1] || detail.getBoundingClientRect().bottom <= rows[index + 1].getBoundingClientRect().top + 1)
    })()`)
    await layout()
  }
  const shot = async name => {
    await call('Input.dispatchMouseEvent', { type: 'mouseMoved', x: 2, y: 2 })
    await layout()
    await capturePolish(name)
  }
  const fit = async (width, height = 810, deviceScaleFactor = 1) => {
    await call('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor, mobile: false })
    await waitFor(`window.innerWidth === ${width} && window.innerHeight === ${height}`)
    await layout()
    const overflow = await evaluate(`[...document.querySelectorAll('.settings-root,.cat-content,.gs-root,.gs-nav-list,.gs-group,.gs-nav-item,.gs-nav-label,.gs-detail,.gs-palette-card,.gs-theme-card,.cli-panel,.cli-row')]
      .filter(el => el.scrollWidth > el.clientWidth + 1)
      .map(el => [el.className, el.scrollWidth, el.clientWidth])`)
    assert.deepEqual(overflow, [], 'General settings fit at ' + width + 'px')
  }
  await waitFor(row('cli'))
  const { version } = JSON.parse(await readFile(new URL('../../package.json', import.meta.url), 'utf8'))
  await evaluate(`(async () => {
    const { applyThemePalette } = await import('/src/renderer/utils/theme.ts')
    applyThemePalette('porcelain')
    const { appUpdateState } = await import('/src/renderer/utils/app-update-state.ts')
    const appState = { status: 'up_to_date', currentVersion: ${JSON.stringify(version)} }
    appUpdateState.state.value = appState
    window.electronAPI.getAboutInfo = async () => ({ productName: 'WorldBase', version: appState.currentVersion })
    window.electronAPI.getAppUpdateState = async () => appState
    window.electronAPI.onAppUpdateStateChanged = () => () => {}
    window.cliSnapshot = { installed: false, managed: false, available: true, pathReady: false,
      path: '/Users/demo/.worldbase/bin/worldbase' }
    window.cliWrites = []
    window.electronAPI.getCliInstallStatus = async () => structuredClone(window.cliSnapshot)
    window.electronAPI.setCliInstalled = async installed => {
      window.cliWrites.push(installed)
      Object.assign(window.cliSnapshot, { installed, managed: installed, pathReady: installed })
      return structuredClone(window.cliSnapshot)
    }
    window.dispatchEvent(new Event('focus'))
  })()`)
  await waitFor(row('cli') + ".innerText.includes('未安装')")
  await fit(1120, 712)
  assert.equal(await evaluate(row('about') + ".querySelector('.gs-nav-summary').innerText"), 'v' + version)
  await expanded(null)
  assert.equal(await evaluate("document.querySelectorAll('.gs-group').length"), 3)
  assert.deepEqual(await evaluate("[...document.querySelectorAll('.gs-group .gs-nav-item')].map(el => el.dataset.section)"), sections)
  assert.ok(await evaluate(`[...document.querySelectorAll('.gs-group .gs-nav-item')].every((button, i, list) =>
    button.querySelector('.gs-nav-label')?.textContent.trim() && button.querySelector('.gs-nav-summary')?.textContent.trim()
    && (!i || button.getBoundingClientRect().top >= list[i-1].getBoundingClientRect().bottom - 1))`))
  await shot('overview')
  await fit(1680, 940)
  await assertWideSettingsLayout(evaluate, 'general', '.gs-header', '.gs-group-body')
  await shot('general-wide')
  await fit(430, 720, 2)
  assert.equal(await evaluate("document.querySelector('.gs-header').offsetHeight"), 0)
  await shot('overview-compact')
  await fit(1120, 900)
  const motion = value => call('Emulation.setEmulatedMedia', {
    features: [{ name: 'prefers-reduced-motion', value }]
  })
  await motion('no-preference')
  await evaluate(`(() => {
    window.disclosures = []
    document.querySelector('.gs-nav-list').addEventListener('transitionrun', event => {
      if (event.propertyName === 'grid-template-rows' && event.target.matches('.gs-disclosure')) {
        window.disclosures.push(event.target.closest('[role=region]').inert ? 'close' : 'open')
      }
    })
  })()`)
  await click(row('appearance'))
  await expanded('appearance')
  await waitFor("document.querySelectorAll('.gs-theme-card').length === 3")
  const paletteButton = id => `document.querySelector('.gs-palette-card[data-palette-swatch="${id}"]')`
  assert.equal(await evaluate("document.querySelectorAll('.gs-palette-card').length"), 4)
  assert.equal(await evaluate(paletteButton('porcelain') + ".getAttribute('aria-pressed')"), 'true')
  await evaluate(`(() => {
    window.paletteWrites = []
    window.electronAPI.saveThemePalette = async value => { window.paletteWrites.push(value); return { success: true } }
  })()`)
  await shot('appearance')
  await fit(430, 720)
  await shot('appearance-compact')
  await fit(1120, 900)
  const choosePalette = async (palette, theme, canvas, accent) => {
    await click(paletteButton(palette))
    await waitFor(`document.documentElement.dataset.palette === '${palette}' && ${paletteButton(palette)}.getAttribute('aria-pressed') === 'true'`)
    const result = await evaluate(`(() => {
      const root = document.documentElement
      const style = getComputedStyle(root)
      return [root.dataset.theme, style.getPropertyValue('--ui-canvas').trim(), style.getPropertyValue('--ui-primary').trim(),
        document.querySelector('.gs-theme-grid').dataset.paletteSwatch, window.paletteWrites.at(-1)]
    })()`)
    assert.deepEqual(result, [theme, canvas, accent, palette, palette])
  }
  await choosePalette('tea', 'light', '#fffcf5', '#ac4b2c')
  await shot('appearance-tea')
  await click("document.querySelectorAll('.gs-theme-card')[2]")
  await waitFor("document.documentElement.dataset.theme === 'dark'")
  assert.equal(await evaluate("getComputedStyle(document.documentElement).getPropertyValue('--ui-canvas').trim()"), '#211c19')
  // Check both ends of the tint against a cool desktop material.
  const rail = await evaluate(`['top','bottom'].map(end => {
    const probe = document.createElement('span')
    probe.style.color = 'var(--app-rail-glass-' + end + ')'
    document.body.append(probe)
    const ctx = document.createElement('canvas').getContext('2d')
    ctx.fillStyle = getComputedStyle(probe).color
    probe.remove()
    ctx.fillRect(0, 0, 1, 1)
    const alpha = ctx.getImageData(0, 0, 1, 1).data[3]
    ctx.globalCompositeOperation = 'destination-over'
    ctx.fillStyle = '#243032'
    ctx.fillRect(0, 0, 1, 1)
    return [...ctx.getImageData(0, 0, 1, 1).data.slice(0, 3), alpha]
  })`)
  for (const [r, g, b] of rail) assert.ok(r > g && g > b, 'the tint stays warm on a cool backdrop')
  assert.deepEqual(rail.map(([, , , alpha]) => Math.round(alpha * 100 / 255)), [30, 22],
    'the Dock tint leaves 70–78% of the native material visible')
  await choosePalette('pine', 'dark', '#121c19', '#087963')
  await shot('appearance-pine')
  await choosePalette('classic', 'dark', '#0b1018', '#396ecf')
  await choosePalette('porcelain', 'dark', '#191a1c', '#396ecf')
  await shot('appearance-porcelain-dark')
  await click(row('appearance'))
  await expanded(null)
  assert.deepEqual(await evaluate('window.disclosures'), ['open', 'close'])
  await motion('reduce')
  await fit(1120, 712)
  await waitFor("!document.querySelector('.gs-feedback')")
  await shot('overview-dark')
  await click(row('appearance'))
  await expanded('appearance')
  await click("document.querySelectorAll('.gs-theme-card')[1]")
  await waitFor("document.documentElement.dataset.theme === 'light'")
  await fit(1120, 720)
  await click(row('appearance'))
  await expanded(null)
  assert.deepEqual(await evaluate('window.disclosures'), ['open', 'close'], 'reduced motion skips disclosure transitions')
  await call('Emulation.setEmulatedMedia', { features: [] })

  await evaluate(row('appearance') + '.focus()')
  await press('ArrowDown', 40)
  await waitFor('document.activeElement === ' + row('font'))
  await press('ArrowUp', 38)
  await waitFor('document.activeElement === ' + row('appearance'))
  await press('Enter', 13)
  await expanded('appearance')
  await press('ArrowRight', 39)
  await expanded('font')
  await press('ArrowLeft', 37)
  await expanded('appearance')
  // Reverse direction while the first switch is still in flight.
  await press('ArrowRight', 39)
  await layout()
  await press('ArrowLeft', 37)
  await expanded('appearance')
  await waitFor(visible(paletteButton('porcelain')))
  await evaluate(row('appearance') + '.focus()')
  await press('Escape', 27)
  await expanded(null)

  await click(search)
  await call('Input.insertText', { text: '安装 CLI' })
  await waitFor("document.querySelector('.cat-item.highlighted[data-category=general][data-section=cli]')")
  await press('Enter', 13)
  await expanded('cli')
  await waitFor(search + ".value === ''")
  await waitFor(visible(row('cli')))
  await status('absent')
  assert.deepEqual(await evaluate('window.cliWrites'), [])
  assert.match(await evaluate(panel + '.innerText'), /无需登录/)
  await click(checkbox)
  await status('installed')
  await waitFor(row('cli') + ".innerText.includes('已安装')")
  assert.equal(await evaluate(checkbox + ".getAttribute('aria-checked')"), 'true')
  assert.match(await evaluate(panel + '.innerText'), /worldbase status/)
  await evaluate(panel + ".scrollIntoView({ block: 'center', behavior: 'instant' })")
  await waitFor(visible(checkbox))
  await fit(1120, 994)
  await waitFor("document.querySelector('.gs-nav-list').scrollTop === 0 && !document.querySelector('.gs-feedback')")
  await shot('cli-installed')
  await fit(1120, 720)
  await evaluate('window.cliSnapshot.pathReady = false')
  await click(refresh)
  await status('pending')
  assert.match(await evaluate(panel + '.innerText'), /\.worldbase\/bin 加入 PATH/)
  await click(checkbox)
  await status('absent')
  assert.equal(await evaluate(checkbox + ".getAttribute('aria-checked')"), 'false')
  await evaluate("Object.assign(window.cliSnapshot, { installed: true, conflict: '/opt/local/bin/worldbase' })")
  await click(refresh)
  await status('external')
  assert.ok(await evaluate(checkbox + '.disabled'))
  assert.match(await evaluate(panel + '.innerText'), /\/opt\/local\/bin\/worldbase/)
  await shot('cli-conflict')
  await evaluate("window.cliSnapshot.conflict = '/usr/' + 'longpath'.repeat(20) + '/worldbase'")
  await click(refresh)
  await waitFor(panel + ".innerText.includes('longpath')")
  for (const width of [1200, 1080, 1024, 810, 430]) await fit(width)
  await evaluate("(async () => {const {i18n} = await import('/src/renderer/i18n.ts'); i18n.global.locale.value='en-US'})()")
  await waitFor(panel + ".innerText.includes('Install WorldBase CLI')")
  for (const width of [430, 620, 922, 1000, 1070, 1132, 1200]) await fit(width)
  await fit(430, 520)
  await click(row('execution'))
  await expanded('execution')
  await waitFor("document.querySelector('.gs-subagents')")
  assert.ok(await evaluate(row('cli') + ".getBoundingClientRect().top >= document.querySelector('.gs-nav-list').getBoundingClientRect().bottom"),
    'expanded task settings push later controls below the fold')
  await click(row('cli'))
  await expanded('cli')
  await status('external')
  await waitFor(visible(row('cli')))
  await click(row('cli'))
  await expanded(null)
  await evaluate("window.__businessTest.category('general-cli')")
  await expanded('cli')
  await waitFor(visible(row('cli')))
  await waitFor(panel + ".innerText.includes('Install WorldBase CLI')")
  assert.deepEqual(await evaluate('window.cliWrites'), [true, false])
  for (const id of sections) {
    await click(row(id))
    await expanded(id)
    await waitFor(visible(row(id)))
    await fit(430, 520)
    await fit(1120, 720)
    await fit(430, 520)
  }
  console.log('Grouped General settings, inline details, keyboard navigation, deep links, CLI ownership and responsive layouts passed')
}
