import assert from 'node:assert/strict'

// Measure the visible cards relative to the space beside the navigation.
export async function assertWideSettingsLayout (evaluate, page, header, body) {
  const layout = await evaluate(`(() => {
    const root = document.querySelector('.settings-root')
    const content = root.querySelector('.cat-content[data-page="${page}"]')
    const start = root.querySelector('.cat-nav').getBoundingClientRect().right
    const end = root.getBoundingClientRect().right
    const heading = content.querySelector('${header}')
    const title = document.createRange()
    title.selectNodeContents(heading.querySelector('h2'))
    const gutters = el => {
      const rect = el.getBoundingClientRect()
      return { left: rect.left - start, right: end - rect.right, width: rect.width }
    }
    return {
      header: gutters(heading), body: gutters(content.querySelector('${body}')),
      title: gutters(title)
    }
  })()`)
  const { title } = layout
  for (const part of ['header', 'body']) {
    const { left, right, width } = layout[part]
    assert.ok(width > 0 && Math.min(left, right) > 48, `${page} ${part} needs visible wide-screen margins`)
    assert.ok(Math.abs(left - right) <= 1,
      `${page} ${part} off center: left ${left}, right ${right}`)
  }
  assert.ok(title.width > 0 && Math.abs(title.left - layout.body.left) <= 1,
    `${page} heading text should start at the content edge: ${title.left} vs ${layout.body.left}`)
}
