import { BrowserWindow, type WebContents, type Session } from 'electron'
import { setTimeout as pause } from 'node:timers/promises'
import {
  canBrowseSource, COLLECTION_PARTITION, collectionSite, platformFor, materialKey, matchesSearchPage,
  type MaterialHit, type MaterialSite, type VideoSearchFilters,
} from '@worldbase/creative-canvas/contracts/material-collection'
import type * as actions from '../../src/shared/material-page-actions.js'
import { checkedWorks, type SiteSnapshot } from '../../src/shared/material-public-cards.js'
import { CollectionError } from './material-network.js'
import { handleMaterialDownload } from './material-downloads.js'

const prepared = new WeakSet<Session>()

// The search view and the user-visible site view share one in-memory
// partition. Authentication stays inside Chromium, separate from the
// workspace browser and the anonymous media downloader.
export function protectMaterialPage (page: WebContents, automatic?: MaterialSite) {
  const isolated = page.session
  if (!prepared.has(isolated)) {
    isolated.setPermissionCheckHandler(() => false)
    isolated.setPermissionRequestHandler((_contents, _permission, respond) => respond(false))
    isolated.on('will-download', handleMaterialDownload)
    prepared.add(isolated)
  }
  const allowed = (url: string) => canBrowseSource(url) && (!automatic || platformFor(url) === automatic)
  page.on('will-navigate', (event, url) => { if (!allowed(url)) event.preventDefault() })
  page.on('will-redirect', (event, url, _inPlace, main) => { if (main && !allowed(url)) event.preventDefault() })
  page.setWindowOpenHandler(({ url }) => {
    if (!automatic && allowed(url)) void page.loadURL(url).catch(() => {})
    return { action: 'deny' }
  })
}

// Bytecode builds strip function source. The browser bundle is embedded
// as data by the main build, including for non-bytecode releases.
declare const __MATERIAL_PAGE_ACTIONS__: string

async function read<K extends keyof typeof actions> (page: WebContents, name: K): Promise<ReturnType<typeof actions[K]>> {
  const code = '(() => {' + __MATERIAL_PAGE_ACTIONS__ + ';return siteActions.' + name + '()})()'
  return page.executeJavaScriptInIsolatedWorld(1012, [{ code }])
}

export async function searchMaterialSite (site: MaterialSite, query: string, signal: AbortSignal, filters?: VideoSearchFilters): Promise<MaterialHit[]> {
  signal.throwIfAborted()
  // An unattached WebContentsView reports a zero-width viewport on
  // macOS. Keep a laid-out, non-focusable, invisible site window so that
  // responsive grids and lazy result cards actually render.
  const view = new BrowserWindow({
    width: 1320, height: 920, useContentSize: true, show: false, skipTaskbar: true, focusable: false,
    webPreferences: {
      partition: COLLECTION_PARTITION, sandbox: true, contextIsolation: true, nodeIntegration: false,
      webviewTag: false, webSecurity: true, backgroundThrottling: false, disableDialogs: true,
    },
  })
  const page = view.webContents
  const close = () => { if (!view.isDestroyed()) view.destroy() }
  signal.addEventListener('abort', close, { once: true })
  try {
    protectMaterialPage(page, site)
    page.setAudioMuted(true)
    page.setIgnoreMenuShortcuts(true)
    const url = collectionSite(site, query, filters)
    let status = 0
    page.on('did-navigate', (_event, _url, code) => { status = code })
    // Revalidate the document after login, even if a logged-out response
    // for this exact query has already been cached in the partition.
    await page.loadURL(url, { extraHeaders: 'Cache-Control: no-cache\n' })
    const found = new Map<string, MaterialHit>()
    let submitted = site !== 'channels'
    let triedSearch = false
    let scrolled = false
    // A freshly opened site may render a sign-in shell for a moment
    // while it restores the active account.
    let loginFrames = 0
    for (let step = 0; step < 15; step++) {
      await pause(step === 0 ? 300 : 390, undefined, { signal })
      if (page.isDestroyed()) throw new CollectionError('unavailable')
      const location = page.getURL()
      if (!canBrowseSource(location) || platformFor(location) !== site) throw new CollectionError('restricted')
      if (status === 401) throw new CollectionError('login')
      if (/\/login(?:[/?#]|$)/.test(location)) {
        if (++loginFrames >= 3) throw new CollectionError('login')
        continue
      }
      if (status === 403 || status === 429) throw new CollectionError('restricted')
      if (status >= 400) throw new CollectionError('unavailable')
      let snapshot: SiteSnapshot
      try { snapshot = await read(page, 'visibleWorks') } catch { continue }
      if (location !== page.getURL()) continue
      if (snapshot.state === 'verify') throw new CollectionError('verify')
      if (snapshot.state === 'login') {
        if (++loginFrames >= 3) throw new CollectionError('login')
        continue
      }
      loginFrames = 0
      if (!submitted) {
        if (await read(page, 'focusChannelsSearch')) {
          await page.insertText(query)
          submitted = await read(page, 'submitChannelsSearch')
        } else if (!triedSearch) {
          triedSearch = await read(page, 'openChannelsSearch')
        }
        if (!submitted && step >= 7) throw new CollectionError('clientRequired')
        continue
      }
      if (site === 'channels' ? !await read(page, 'channelsResults') : !matchesSearchPage(location, site, query)) continue
      if (snapshot.state === 'empty') return []
      for (const hit of checkedWorks(snapshot.items, location)) found.set(materialKey(hit.url), hit)
      if (!found.size) continue
      if (found.size >= 20 || scrolled) break
      scrolled = true
      await read(page, 'moreResults')
      await pause(480, undefined, { signal })
    }
    if (!found.size) throw new CollectionError(site === 'channels' ? 'clientRequired' : 'unavailable')
    return [...found.values()].slice(0, site === 'bilibili' ? 42 : 32)
  } finally {
    signal.removeEventListener('abort', close)
    close()
  }
}
