/// <reference lib="dom" />
// These functions run in a Chromium isolated world. Keep this module free
// of host APIs. The main build bundles it for the browser, separately from
// the Electron process and its optional bytecode compilation.
export { visibleWorks } from './material-public-cards.js'

// Only target a visible search box. Never guess a private API or pass
// user-controlled code into a remote web page.
export function focusChannelsSearch () {
  const field = Array.from(document.querySelectorAll<HTMLInputElement>(
    'input[type=search], input[placeholder*="搜索"], input[aria-label*="搜索"]'
  )).find(el => el.offsetWidth > 0 && el.offsetHeight > 0 && !el.disabled && !el.readOnly && ['text', 'search'].includes(el.type))
  if (!field) return false
  field.focus()
  field.select()
  return document.activeElement === field
}

// A hidden window does not own keyboard focus. Submit from the search
// control itself, without taking focus away from the user's main window.
export function submitChannelsSearch () {
  const field = document.activeElement
  if (!(field instanceof HTMLInputElement) || !['text', 'search'].includes(field.type) || !field.value.trim() ||
    !field.matches('input[type=search], input[placeholder*="搜索"], input[aria-label*="搜索"]')) return false
  const scope = field.closest('form, [role=search], .search-bar, .search-box') ?? field.parentElement
  const submit = Array.from(scope?.querySelectorAll<HTMLElement>('button, [role=button], input[type=submit]') ?? [])
    .find(el => el.offsetWidth > 0 && el.offsetHeight > 0 && !el.matches(':disabled') &&
      (el.getAttribute('aria-label') || el.innerText || el.getAttribute('value') || '').trim() === '搜索')
  if (submit) submit.click()
  else if (field.form && field.form.getAttribute('role') === 'search') field.form.requestSubmit()
  else for (const type of ['keydown', 'keyup']) {
    field.dispatchEvent(new KeyboardEvent(type, { key: 'Enter', code: 'Enter', bubbles: true, cancelable: true }))
  }
  return true
}

export function openChannelsSearch () {
  const button = Array.from(document.querySelectorAll<HTMLElement>('button, [role=button], a[href*="search"]'))
    .find(el => el.offsetWidth > 0 && el.offsetHeight > 0 && (el.getAttribute('aria-label') || el.innerText).trim() === '搜索')
  button?.click()
  return !!button
}

export function channelsResults () {
  return /search/i.test(location.pathname) || !!document.querySelector('[role=search] ~ [role=list], .search-result, .search-list, [class*="search-result"]')
}

export function moreResults () {
  const first = document.querySelector<HTMLElement>('section.note-item, [data-e2e="search-result-video"], .bili-video-card, .feed-card, a[href*="/video/"]')
  let holder = first?.parentElement
  while (holder && holder.scrollHeight <= holder.clientHeight + 20) holder = holder.parentElement
  if (holder) holder.scrollTop = holder.scrollHeight
  else window.scrollTo(0, document.body.scrollHeight)
}
