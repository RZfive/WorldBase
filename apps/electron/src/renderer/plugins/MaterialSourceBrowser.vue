<script setup lang="ts">
import { ref, computed, onBeforeUnmount, watch } from 'vue'
import { useI18n } from 'vue-i18n'
import { ArrowDownToLine, ArrowLeft, ChevronLeft, ExternalLink, FileUp, Link2, RefreshCw, ScanSearch, LoaderCircle } from '@lucide/vue'
import {
  COLLECTION_PARTITION, canBrowseSource, isShareRedirect, isSocialPost, matchesSearchPage, materialSourceUrl, platformFor,
  type MaterialCredit, type MaterialHit, type MaterialFile, type MaterialTransfer,
} from '@worldbase/creative-canvas/contracts/material-collection'
import UiButton from '../components/ui/button/Button.vue'
import { checkedWorks, visibleWorks } from '../../shared/material-public-cards'

const props = defineProps<{ url: string; review?: boolean; resumeQuery?: string; download?: boolean; alternatives?: boolean }>()
const emit = defineEmits<{ close: []; collect: [hits: MaterialHit[]]; downloaded: [file: MaterialFile, post: MaterialCredit]; attachment: [method: 'local' | 'linked'] }>()
const { locale } = useI18n()
const say = (zh: string, en: string) => locale.value.startsWith('zh') ? zh : en
const guest = ref<Electron.WebviewTag>()
const reading = ref(false)
const loading = ref(true)
const ready = ref(false)
const canBack = ref(false)
const message = ref('')
const address = computed(() => canBrowseSource(props.url) ? props.url : '')

// When this page was opened to complete sign-in, resume only on the
// originally requested search. A login redirect to a home feed is not a
// search result. Browsing a post or a different query remains manual.
let resumeTimer: ReturnType<typeof setTimeout> | undefined
let active = true
const originalPlatform = platformFor(address.value)
const resume = computed(() => props.resumeQuery && originalPlatform !== 'web' && originalPlatform !== 'channels')
function checkResults () {
  clearTimeout(resumeTimer)
  if (!active || !resume.value) return
  resumeTimer = setTimeout(async () => {
    const page = guest.value
    if (!page || !active) return
    if (ready.value && !reading.value && originalPlatform !== 'web' &&
        matchesSearchPage(page.getURL(), originalPlatform, props.resumeQuery!)) await capture(true)
    if (active) checkResults()
  }, 1600)
}
// A guest can receive only a browser download started by the user on this
// post. Keep an expanded share link bound to the first actual work it opens.
let target = isShareRedirect(address.value) ? '' : materialSourceUrl(address.value)
let requestId = ''
const receiving = ref(false)
const transfer = ref<MaterialTransfer>()
const collectMaterial = window.electronAPI?.collectMaterial
const offTransfer = window.electronAPI?.onMaterialTransfer?.(progress => {
  if (progress.id === requestId) transfer.value = progress
})
function clearDownload () {
  if (requestId) void collectMaterial?.({ id: requestId, type: 'cancel' }).catch(() => {})
  requestId = ''
  transfer.value = undefined
  receiving.value = false
}
function currentPost () {
  if (!props.download || !active || !ready.value || !guest.value) return ''
  const url = guest.value.getURL()
  if (!isSocialPost(url) || platformFor(url) !== originalPlatform) return ''
  const key = materialSourceUrl(url)
  if (!target) target = key
  return key === target ? key : ''
}
async function creditFor (page: Electron.WebviewTag, url: string): Promise<MaterialCredit> {
  const location = page.getURL()
  const title = page.getTitle().replace(/\s+/g, ' ').trim().slice(0, 160)
  // Keep only attribution. No player URLs or temporary file links are
  // needed when the site has delivered the actual file to Chromium.
  const code = '(' + visibleWorks.toString() + ')().items.slice(0,1).map(({url,title,author,published})=>({url,title,author,published}))'
  let timer: ReturnType<typeof setTimeout> | undefined
  const timeout = new Promise<unknown>(done => { timer = setTimeout(() => done([]), 1200) })
  try {
    const rows = await Promise.race([page.executeJavaScript(code), timeout])
    const item = checkedWorks(rows, location).find(item => materialSourceUrl(item.url) === url)
    return { url, title: item?.title || title, author: item?.author, published: item?.published }
  } catch { return { url, title } } finally { clearTimeout(timer) }
}
async function listenForDownload () {
  const source = currentPost()
  if (!source || !guest.value || !collectMaterial) {
    clearDownload()
    return
  }
  if (requestId) return
  const id = crypto.randomUUID()
  requestId = id
  receiving.value = true
  const page = guest.value
  const result = await collectMaterial({ type: 'siteDownload', id, guestId: page.getWebContentsId(), source }).catch(() => null)
  if (!active || id !== requestId) return
  if (result?.type === 'file' && source === currentPost()) {
    const info = await creditFor(page, source)
    if (!active || id !== requestId || source !== currentPost()) return
    requestId = ''
    active = false
    emit('downloaded', result, info)
    return
  }
  requestId = ''
  transfer.value = undefined
  receiving.value = false
  if (source !== currentPost()) return
  const reason = result?.type === 'error' ? result.reason : undefined
  if (reason === 'cancelled') return
  if (reason === 'tooLarge') message.value = say('文件超过 96 MiB，未导入。', 'File exceeds 96 MiB.')
  else if (reason === 'unsupported') message.value = say('此下载不是支持的图片、视频或音频。', 'Choose a supported image, video or audio file.')
  else message.value = say('未能接收文件，请刷新后重试，或返回使用授权链接。', 'Reload to retry, or return and provide the authorized file link.')
  if (reason === 'tooLarge' || reason === 'unsupported') void listenForDownload()
}
watch(() => props.download, listenForDownload)
onBeforeUnmount(() => {
  active = false
  clearTimeout(resumeTimer)
  clearDownload()
  offTransfer?.()
})

function loaded () {
  checkResults()
  loading.value = false
  ready.value = true
  void listenForDownload()
  canBack.value = guest.value?.canGoBack() || false
  if (!canBrowseSource(guest.value?.getURL() ?? '')) {
    message.value = say('站点未能在工作台中打开。可在浏览器中查找，再粘贴分享链接。', 'Page unavailable here. Open in a browser and paste a share link.')
  }
}
function refreshPage () {
  const page = guest.value
  if (!page || !address.value) return
  message.value = ''
  if ((resume.value || props.download) && page.getURL() !== address.value) {
    void page.loadURL(address.value).catch(() => { message.value = say('搜索页加载失败，请返回结果重试。', 'Go back to the results and retry.') })
  } else page.reloadIgnoringCache()
}
async function external () {
  if (!address.value) return
  const current = guest.value && ready.value ? guest.value.getURL() : ''
  const result = await window.electronAPI?.openExternalUrl?.(canBrowseSource(current) ? current : address.value).catch(() => null)
  if (!result?.ok) message.value = say('无法打开浏览器。', 'Could not launch the browser.')
}
function navigated (event: Event) {
  const status = (event as Event & { httpResponseCode?: number }).httpResponseCode ?? 0
  if (status >= 400) {
    message.value = say('站点限制访问或链接已失效。可尝试在浏览器打开，或粘贴新的分享链接。', 'Access restricted or link expired. Try opening in a browser or pasting a new link.')
  }
}
function failed (event: Event) {
  const details = event as Event & { isMainFrame?: boolean; errorCode?: number }
  if (details.isMainFrame && details.errorCode !== -3) {
    loading.value = false
    message.value = say('网页暂时不可用，可返回粘贴分享链接。', 'Page unavailable. Go back to paste a share link.')
  }
}
async function capture (automatic = false) {
  const page = guest.value
  if (!page || !ready.value || reading.value) return
  if (!canBrowseSource(page.getURL())) {
    message.value = say('页面不可用，请在浏览器打开后复制分享链接。', 'Open this site in a browser and copy a share link.')
    return
  }
  if (resume.value && originalPlatform !== 'web' && !matchesSearchPage(page.getURL(), originalPlatform, props.resumeQuery!)) {
    if (!automatic) refreshPage()
    return
  }
  if (!automatic) reading.value = true
  try {
    const url = page.getURL()
    const results = await page.executeJavaScript('(' + visibleWorks.toString() + ')()')
    if (!active || page !== guest.value) return
    if (page.getURL() !== url) {
      if (automatic) return
      message.value = say('页面已跳转，请在加载完成后再次采集。', 'The page changed. Collect again when it is ready.')
      return
    }
    if (results?.state === 'login' || results?.state === 'verify') {
      if (automatic) return
      message.value = say('请先在当前页面完成登录或验证。', 'Complete sign-in or verification on this page first.')
      return
    }
    const hits = checkedWorks(results?.items, url)
    if (hits.length) {
      active = false
      clearTimeout(resumeTimer)
      emit('collect', hits)
    } else if (!automatic) message.value = say('当前页面没有可识别的作品。请打开作品详情，或返回粘贴分享链接。', 'No works detected. Open a post or paste its share link.')
  } catch {
    if (!automatic) message.value = say('暂时无法读取，请等待网页加载完成。', 'Wait for the page to load and try again.')
  } finally { if (!automatic) reading.value = false }
}
</script>

<template>
  <section class="source-browser">
    <header>
      <UiButton variant="ghost" size="sm" class="source-close" @click="emit('close')"><ArrowLeft />{{ transfer ? say('取消下载并返回', 'Cancel and return') : say('返回结果', 'Results') }}</UiButton>
      <UiButton variant="ghost" size="icon-sm" :aria-label="say('后退', 'Back')" :disabled="!canBack || !!transfer" @click="guest?.goBack()"><ChevronLeft /></UiButton>
      <UiButton variant="ghost" class="refresh-page" size="sm" :disabled="(!ready && loading) || !!transfer" @click="refreshPage"><RefreshCw :class="{ 'animate-spin': loading }" />{{ resume ? say('刷新搜索', 'Reload search') : say('刷新', 'Reload') }}</UiButton>
      <UiButton variant="ghost" size="icon-sm" :title="say('在浏览器打开', 'Open in browser')" :aria-label="say('在浏览器打开', 'Open in browser')" @click="external"><ExternalLink /></UiButton>
      <span v-if="resume">{{ say('登录后点「返回结果」继续搜索', 'After sign-in, return to results to resume') }}</span>
      <span v-else-if="!download">{{ say('仅读取页面展示的公开作品', 'Only public works shown on this page') }}</span>
      <template v-if="download && alternatives">
        <UiButton variant="ghost" size="sm" class="source-attach" :disabled="!!transfer" @click="emit('attachment', 'local')"><FileUp />{{ say('本地原件', 'Local file') }}</UiButton>
        <UiButton variant="secondary" size="sm" class="source-link" :disabled="!!transfer" @click="emit('attachment', 'linked')"><Link2 />{{ say('用授权链接', 'Use file link') }}</UiButton>
      </template>
      <UiButton v-else variant="default" size="sm" class="source-scan" :disabled="!ready || reading || !!transfer" @click="capture()">
        <LoaderCircle v-if="reading || loading" class="animate-spin" /><ScanSearch v-else />{{ review ? say('采集并审核', 'Collect and review') : say('采集本页', 'Collect from page') }}
      </UiButton>
    </header>
    <p v-if="message && !transfer" role="status">{{ message }}</p>
    <div v-else-if="transfer" class="download-status" role="status">
      <LoaderCircle class="animate-spin" />
      {{ say('下载中', 'Downloading') }} · {{ (transfer.received / 1048576).toFixed(1) }} MiB
      <template v-if="transfer.total > 0"> / {{ (transfer.total / 1048576).toFixed(1) }} MiB</template>
      <progress :value="transfer.total > 0 ? transfer.received : undefined" :max="transfer.total || 1" />
    </div>
    <div v-else-if="download && ready" class="download-status" role="status">
      <ArrowDownToLine />
      <span v-if="receiving">{{ say('点作品页提供的「下载」，文件下载完成后会自动入库。', 'Use Download on the post. The file is added to the library automatically.') }}</span>
      <span v-else>{{ say('请登录后刷新，回到原作品页下载。', 'Sign in, then reload to return to the original post.') }}</span>
    </div>
    <webview v-if="address" ref="guest" :src="address" :partition="COLLECTION_PARTITION"
      webpreferences="sandbox=yes,contextIsolation=yes,nodeIntegration=no,webSecurity=yes"
      @did-start-loading="loading = true; message = ''" @dom-ready="loaded" @did-navigate="navigated" @did-navigate-in-page="listenForDownload" @did-stop-loading="loaded" @did-fail-load="failed" />
  </section>
</template>

<style scoped>
@reference '../../tailwind.css';
.source-browser { @apply flex flex-col flex-1 min-h-0 min-w-0 gap-2.5; }
header { @apply flex items-center gap-1 flex-wrap; }
header span, p { color: var(--ui-muted); font-size: 12px; margin: 0 6px; }
.source-scan, .source-attach { margin-left: auto; }
.download-status { display: flex; align-items: center; padding: 8px 12px; gap: 8px; color: var(--ui-accent-ink); border-radius: 9px; font-size: 12px; line-height: 1.6; background: color-mix(in srgb, currentColor 6%, transparent); }
.download-status svg { width: 15px; height: 15px; flex: none; }
.download-status progress { flex: 1; min-width: 56px; height: 5px; accent-color: currentColor; }
webview { flex: 1; min-height: 0; width: 100%; background: var(--ui-surface); border-radius: 12px; overflow: hidden; }
@container (max-width: 700px) {
  header span { display: none; }
}
</style>
