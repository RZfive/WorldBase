<script setup lang="ts">
import { computed, nextTick, onActivated, onDeactivated, ref, shallowReactive, watch } from 'vue'
import { useI18n } from 'vue-i18n'
import {
  ArrowDownToLine, ArrowRight, ArrowUpRight, Check, CheckCheck, ChevronRight, CircleAlert, Clock3,
  Compass, ExternalLink, Eye, Film, Flame, Globe2, Headphones, Heart, Image as Picture, Images, Layers,
  Link2, LoaderCircle, MessageCircle, MessageSquarePlus, Play, RefreshCw, SearchX, Sparkles, Star, X,
} from '@lucide/vue'
import { useCanvasHost } from '../host-ui'
import { collectionSite, isShareRedirect, isSocialPost, canBrowseSource, materialKey, platformFor, type MaterialCredit, type MaterialFile, type MaterialHit, type MaterialKind, type MaterialPlatform, type MaterialSite } from '../contracts/material-collection'
import { minimums, platformLabel, popularity, requestedLimits, resultsFor, sharedLinks, videoFilters, type SearchScope, type Selection } from '../material-collection'
import { useMaterialCollection, type MaterialAttachment, type CollectionIssue, type CollectionProps, type CollectionTurn } from './useMaterialCollection'
import { useMaterialPreviews } from './material-previews'
import MaterialComposer from './MaterialComposer.vue'

const props = defineProps<CollectionProps>()
const emit = defineEmits<{ back: [reveal?: boolean]; status: [text: string] }>()
const { ui: { UiButton, UiInput, UiNativeSelect, MaterialSourceBrowser }, services } = useCanvasHost()
const { locale } = useI18n()
const zh = computed(() => locale.value.startsWith('zh'))
const say = (cn: string, en: string) => zh.value ? cn : en
const siteName = (value: MaterialPlatform | 'all') => platformLabel(value, zh.value)
const { turns, current, jobFor, coverJob, batch, searching, importing, error, submit, refresh, stop, reset, restore, send, importHits, addResults, analyze } = useMaterialCollection(props, () => zh.value)
const vPreview = useMaterialPreviews(send)
const composer = ref<InstanceType<typeof MaterialComposer>>()
const timeline = ref<HTMLElement>()
const gallery = ref<HTMLElement>()
const selected = ref(new Set<string>())
const linkTarget = ref('')
const downloadLink = ref('')
const validDownloadLink = computed(() => {
  try {
    const url = new URL(downloadLink.value.trim())
    return url.protocol === 'https:' && !url.username && !url.password && !url.port && url.href.length <= 8192
  } catch { return false }
})
const originalInput = ref<HTMLInputElement>()
const originalTarget = ref<MaterialHit>()
const originalAccept = computed(() => {
  const types = { video: 'video/mp4,video/webm,video/quicktime', audio: 'audio/*', image: 'image/png,image/jpeg,image/webp,image/gif,image/avif' }
  const kind = originalTarget.value?.kind
  return kind ? types[kind] : Object.values(types).join(',')
})
const filter = ref<Selection>('all')
const ranked = ref(false)
const direct = ref(false)
const mediaKind = ref<MaterialKind | 'all'>('all')
const filtered = computed(() => direct.value || filter.value !== 'all' || mediaKind.value !== 'all')
const browserUrl = ref('')
const showHistory = ref(false)
const sites: SearchScope[] = ['all', 'douyin', 'xiaohongshu', 'channels', 'bilibili']
const busy = computed(() => searching.value || importing.value || !!current.value?.insight?.pending)
const examples = computed(() => [
  { image: new URL('./artwork/train.jpg', import.meta.url).href, title: say('海边旅行转场', 'Seaside transitions'), prompt: say('帮我找海边旅行转场短视频，不要教程', 'Short videos of seaside travel transitions, without tutorials') },
  { image: new URL('./artwork/cafe.jpg', import.meta.url).href, title: say('咖啡店日常', 'Coffee rituals'), prompt: say('有生活感的咖啡店日常 Vlog，优先看高赞作品', 'Everyday coffee shop vlogs with high engagement') },
  { image: new URL('./artwork/scent.jpg', import.meta.url).href, title: say('香水静物布光', 'Fragrance still life'), prompt: say('自然光下的香水静物摄影，暖色调图片', 'Warm natural light perfume photography') },
  { image: new URL('./artwork/moon.jpg', import.meta.url).href, title: say('月夜电影感', 'Moonlit cinema'), prompt: say('月夜山谷电影感空镜，适合做短片开场', 'Cinematic moonlit valleys for a film opening') },
])
const hits = computed(() => current.value?.hits ?? [])
const browserHit = computed(() => hits.value.find(hit => hit.url === browserUrl.value))
const matches = computed(() => current.value ? resultsFor(hits.value, current.value.plan, 'all', false) : [])
const formats = computed(() => (['video', 'image', 'audio'] as const).filter(kind => matches.value.some(item => item.kind === kind)))
const ordered = computed(() => current.value ? resultsFor(hits.value, current.value.plan, filter.value, ranked.value) : [])
const forFormat = computed(() => ordered.value.filter(hit => mediaKind.value === 'all' || hit.kind === mediaKind.value))
const visible = computed(() => direct.value ? forFormat.value.filter(hit => hit.files?.length) : forFormat.value)
const hasSignal = (items: MaterialHit[]) => items.some(hit => Object.keys(hit.counts ?? {}).length)
const hotHint = computed(() => say('至少 1 万赞、10 万次播放或 5 千收藏，仅统计公开数据。', 'At least 10K likes, 100K views or 5K saves, based on public counts.'))
const readyCount = computed(() => forFormat.value.filter(hit => hit.files?.length).length)
const selection = computed(() => visible.value.filter(hit => selected.value.has(materialKey(hit.url))))
const savedAssets = computed(() => new Map(props.assets.filter(asset => asset.webSource).map(asset => [asset.id, asset])))
const collected = computed(() => savedAssets.value.size)
const cards = computed(() => visible.value.map(hit => {
  const job = jobFor(hit)
  const asset = job?.ids[0] && job.stage === 'saved' ? savedAssets.value.get(job.ids[0]) : undefined
  return { hit, key: materialKey(hit.url), job, asset, cover: coverJob(hit) }
}))
const shortNumber = computed(() => new Intl.NumberFormat(zh.value ? 'zh-CN' : 'en', { notation: 'compact', maximumFractionDigits: 1 }))
const number = (value: number) => shortNumber.value.format(value)
const shortDate = computed(() => new Intl.DateTimeFormat(zh.value ? 'zh-CN' : 'en', { year: 'numeric', month: 'short', day: 'numeric' }))
function published (date?: string) {
  if (!date || !/^\d{4}-\d\d-\d\dT/.test(date)) return date
  const stamp = Date.parse(date)
  return Number.isFinite(stamp) ? shortDate.value.format(stamp) : date
}
function metricsLabel (hit: MaterialHit) {
  const labels = zh.value
    ? { likes: '点赞', views: '播放', saves: '收藏', comments: '评论', shares: '分享' }
    : { likes: 'Likes', views: 'Views', saves: 'Saves', comments: 'Comments', shares: 'Shares' }
  return Object.entries(hit.counts ?? {}).map(([key, value]) => labels[key as keyof typeof labels] + ' ' + value).join(' · ')
}
const linksMode = computed(() => current.value?.method === 'links')
const isLoading = computed(() => searching.value && !matches.value.length)
const sourceSite = computed<MaterialSite>(() => {
  const plan = current.value?.plan
  if (plan?.sites?.length) return plan.sites[0]
  if (plan && plan.platform !== 'all') return plan.platform
  return current.value?.sources.find(s => s.status === 'ok' && s.platform !== 'web')?.platform as MaterialSite || 'douyin'
})
const needsAction = computed(() => current.value?.sources.filter(s => ['login', 'verify', 'clientRequired'].includes(s.status)) ?? [])
const accessNeeded = computed(() => !current.value?.inspected && current.value?.stage === 'done' && needsAction.value.length > 0)
const emptyHeading = computed(() => {
  if (matches.value.length && filtered.value) return say('暂无符合全部条件的作品', 'No matches for all filters')
  if (current.value?.stage === 'stopped') return say('搜索已停止', 'Stopped')
  if (current.value?.inspected) return say('没有足够相关的作品', 'No closely related works')
  if (needsAction.value.length) {
    if (needsAction.value.every(s => s.status === 'login')) return say('登录平台后继续搜索', 'Sign in to continue searching')
    if (needsAction.value.every(s => s.status === 'clientRequired')) return say('在微信里搜索视频号', 'Find Channels posts in WeChat')
    return say('打开对应平台继续搜索', 'Continue on the selected sites')
  }
  return say('站内没有返回作品', 'No results on these sites')
})
const accessLabel = (site: CollectionTurn['sources'][number]) => {
  if (site.status === 'clientRequired') return say('复制关键词并打开微信', 'Copy keywords and open WeChat')
  return (site.status === 'login' ? say('登录', 'Sign in to ') : say('验证', 'Verify on ')) + siteName(site.platform)
}
const statusText = (state: string) => {
  if (state === 'login') return say('去登录', 'Sign in')
  if (state === 'verify') return say('去验证', 'Verify')
  if (state === 'clientRequired') return say('复制词并打开微信', 'Copy and open WeChat')
  if (state === 'cancelled') return say('已停止', 'Stopped')
  if (state === 'timeout') return say('连接超时', 'Timed out')
  return say('暂不可用', 'Unavailable')
}
const resumeQuery = computed(() => {
  const plan = current.value?.plan
  if (plan?.query && needsAction.value.some(site => (site.status === 'login' || site.status === 'verify') &&
    site.platform !== 'web' && browserUrl.value === collectionSite(site.platform, plan.query, videoFilters(plan)))) return plan.query
})
const wechatHint = ref('')
const activeSite = (site: SearchScope) => {
  const plan = current.value?.plan
  if (plan?.sites) return site !== 'all' && plan.sites.includes(site)
  return plan?.platform === site
}
const sourceLabel = computed(() => {
  const site = sourceSite.value
  return needsAction.value.some(s => s.platform === site && s.status === 'clientRequired')
    ? say('复制关键词并打开微信', 'Copy keywords and open WeChat') : say('去' + siteName(site) + '查找', 'Browse ' + siteName(site))
})
const minLabel = computed(() => {
  const plan = current.value?.plan
  if (!plan) return ''
  const limits = []
  if (plan.maxSeconds) limits.push('≤ ' + plan.maxSeconds + say(' 秒', 's'))
  if (plan.maxDays) limits.push(say('近 ' + plan.maxDays + ' 天', 'Last ' + plan.maxDays + ' days'))
  for (const { metric, value, exclusive } of minimums(plan)) {
    const label = metric === 'likes' ? say('赞', ' likes') : metric === 'views' ? say('播放', ' views') : say('收藏', ' saves')
    limits.push((exclusive ? '> ' : '≥ ') + number(value) + label)
  }
  if (plan.heat === 'required') limits.push(plan.heatMetric === 'likes' ? say('万赞', '10K likes') :
    plan.heatMetric === 'views' ? say('十万播放', '100K views') : plan.heatMetric === 'saves' ? say('五千收藏', '5K saves') : say('高互动', 'Popular'))
  return limits.join(' · ')
})
const related = computed(() => current.value ? resultsFor(hits.value, current.value.plan, 'relevant', false).length : 0)
const methodLabel = computed(() => {
  const turn = current.value
  if (!turn) return ''
  if (turn.stage === 'planning') return say('理解需求', 'Planning')
  if (turn.stage === 'searching') return say('站内搜索', 'Searching sites')
  if (turn.stage === 'checking') return say('核对信息', 'Checking details')
  if (turn.stage === 'reviewing') return say('AI 审核 ', 'AI reviewing ') + turn.reviewed + '/' + turn.reviewTotal
  if (turn.stage === 'stopped') return say('已停止', 'Stopped')
  if (!turn.inspected) return say('站内搜索', 'Site search')
  if (turn.refiltered) return say('沿用上轮结果', 'Previous results')
  if (turn.reviewed) return say('AI 已审 ', 'Reviewed ') + turn.reviewed + (turn.visual ? say(' · 含封面 ', ' · Covers ') + turn.visual : '')
  if (turn.reviewFailed || turn.method === 'fallback' || turn.method === 'keywords') return say('规则筛选', 'Rule checks')
  return say('站内搜索', 'Site search')
})
function issue (reason?: CollectionIssue) {
  const labels: Record<CollectionIssue, string> = {
    login: say('需要先登录该平台', 'Sign in to this site'),
    verify: say('需要完成站点验证', 'Complete site verification'),
    clientRequired: say('请在微信客户端搜索视频号', 'Search Channels inside WeChat'),
    invalid: say('请使用有效的网页或媒体链接', 'Use a valid web or media link'),
    unavailable: say('网络或来源暂时不可用', 'Network or source unavailable'),
    unsupported: say('未检测到支持的媒体文件', 'No supported media detected'),
    restricted: say('需登录或来源限制访问', 'Sign-in or access restriction'),
    tooLarge: say('文件过大，单个媒体上限 96 MiB', 'File too large. Media limit is 96 MiB'),
    mismatch: say('所选文件与作品的媒体类型不符', 'Select a file of the same media type as the post'),
    cancelled: say('已停止', 'Stopped'),
    timeout: say('连接超时', 'Connection timed out'),
    busy: say('请求较多，请稍后重试', 'Too many requests. Try again shortly'),
    noFile: say('网页未提供可直接导入的原件', 'No direct file on this page'),
    storage: say('无法写入本地素材库', 'Cannot save to the local library'),
    tooMany: say('一次最多解析 12 个链接', 'Import up to 12 links at a time'),
  }
  return reason ? labels[reason] : ''
}
function message (turn: CollectionTurn) {
  return turn.method === 'links' ? say('解析并导入 ' + turn.hits.length + ' 个链接', 'Import ' + turn.hits.length + ' links') : turn.message
}
function response (turn: CollectionTurn) {
  if (turn.stage === 'planning') return say('正在提取主题、形式和排除条件…', 'Identifying the subject, format and exclusions…')
  if (turn.stage === 'searching') return say('正在各平台站内查找…', 'Searching the selected sites…')
  if (turn.stage === 'checking') return say('正在核对候选作品的简介、时长和发布时间…', 'Checking descriptions, duration and dates…')
  if (turn.stage === 'reviewing') return say('AI 正在逐条核对相关性…', 'Reviewing relevance with AI…')
  if (turn.stage === 'stopped') return say('搜集已停止，已筛选的结果会保留。', 'Stopped. Reviewed matches are kept.')
  if (turn.method === 'links') return say('按链接解析原文件，相同文件只保存一次。', 'Resolving original files. Duplicates are skipped.')
  if (!turn.inspected && turn.sources.length === 1 && turn.sources[0].status === 'clientRequired') {
    return say('当前网页没有提供视频号搜索。可以在微信搜一搜中打开「视频号」。', 'Channels search is available in the WeChat app.')
  }
  if (!turn.inspected) return turn.sources.some(s => s.status === 'login' || s.status === 'verify')
    ? say('登录或验证后返回，自动继续本次搜索。也可以点「刷新」。', 'Return after sign-in to resume this search, or click Refresh.')
    : say('本轮没有取得作品，查看平台状态或换个关键词。', 'No posts returned. Check the sites or try different keywords.')
  const results = resultsFor(turn.hits, turn.plan, 'all', false)
  const count = results.length
  const matching = requestedLimits(turn.plan) ? resultsFor(results, turn.plan, 'threshold', false).length : count
  if (turn.refiltered) return say('上轮 ' + count + ' 件相关作品中，' + matching + ' 件符合当前条件。', matching + ' of ' + count + ' previous matches meet these filters.')
  const intro = say('站内找到 ' + turn.inspected + ' 件，筛出 ' + count + ' 件相关作品。', turn.inspected + ' found, ' + count + ' relevant.')
  if (matching < count) return intro + say('其中 ' + matching + ' 件符合全部条件。', ' ' + matching + ' meet all filters.')
  return intro
}
function hostname (url: string) { return new URL(url).hostname.replace(/^www\./, '') }
function badge (hit: MaterialHit) { return hit.platform === 'web' ? hostname(hit.url) : siteName(hit.platform) }
function label (hit: MaterialHit) {
  const job = jobFor(hit)
  if (job?.stage === 'resolving') return say('解析中', 'Resolving')
  if (job?.stage === 'downloading') return job.total > 1 ? job.ids.length + '/' + job.total : say('入库中', 'Saving')
  if (job?.stage === 'saved') return job.added ? say('已入库', 'Saved') : say('库中已有', 'In library')
  if (job?.stage === 'failed') return say('重试', 'Retry')
  return hit.files?.length ? say('入库', 'Save') : say('解析入库', 'Import')
}
function canDownload (hit: MaterialHit) {
  return !!MaterialSourceBrowser && (isSocialPost(hit.url) || isShareRedirect(hit.url)) && hit.rendition !== 'sample'
}
function receiveDownload (file: MaterialFile, post: MaterialCredit) {
  const hit = browserHit.value
  if (!hit || importing.value) return
  hit.title ||= post.title
  hit.author ||= post.author
  hit.published ||= post.published
  browserUrl.value = ''
  save([hit], { via: 'platform', file, source: post.url })
}
async function alternateDownload (method: 'local' | 'linked') {
  const hit = browserHit.value
  if (!hit) return
  browserUrl.value = ''
  await nextTick()
  if (method === 'local') await chooseOriginal(hit)
  else await toggleDownloadLink(materialKey(hit.url))
}
function open (value: string) {
  clearDownloadLink()
  if (!/^https?:\/\//i.test(value)) return
  if (MaterialSourceBrowser && canBrowseSource(value)) browserUrl.value = value
  else void services.openExternalUrl?.(value).then(result => { if (!result.ok) error.value = 'unavailable' }).catch(() => { error.value = 'unavailable' })
}
async function browse (site: MaterialSite = sourceSite.value) {
  const turn = current.value
  if (!turn) return
  if (site === 'channels' && turn.sources.some(s => s.platform === site && s.status === 'clientRequired')) {
    const copied = await navigator.clipboard?.writeText(turn.plan.query).then(() => true).catch(() => false)
    const result = await send({ type: 'openChannels' }, new AbortController().signal)
    if (current.value !== turn) return
    wechatHint.value = (copied ? say('关键词已复制。', 'Keywords copied. ') : '') +
      (result.type === 'opened' ? '' : say('请打开微信。', 'Open WeChat. ')) +
      say('在「搜一搜 → 视频号」搜索，可粘贴分享链接入库。', 'Search in WeChat → Channels, then paste share links to import.')
    return
  }
  open(collectionSite(site, turn.plan.query, videoFilters(turn.plan)))
}
// Sign-in may finish while other platforms are still being reviewed.
const pendingRefresh = shallowReactive(new Map<MaterialPlatform, MaterialHit[] | undefined>())
function stopSearch () {
  pendingRefresh.clear()
  stop()
}
function resumeSearch () {
  if (busy.value || browserUrl.value || !pendingRefresh.size) return
  const [site, captured] = pendingRefresh.entries().next().value!
  pendingRefresh.delete(site)
  if (captured) void addResults(captured)
  else void refresh(site)
}
function closeBrowser () {
  if (resumeQuery.value) pendingRefresh.set(platformFor(browserUrl.value), undefined)
  browserUrl.value = ''
  resumeSearch()
}
watch(busy, resumeSearch)
function clearFilters () {
  filter.value = 'all'
  mediaKind.value = 'all'
  direct.value = false
}
function accept (items: MaterialHit[]) {
  if (resumeQuery.value) {
    pendingRefresh.set(platformFor(browserUrl.value), items)
    browserUrl.value = ''
    resumeSearch()
    return
  }
  browserUrl.value = ''
  void addResults(items)
  direct.value = false
  mediaKind.value = 'all'
  selected.value.clear()
  void nextTick(() => gallery.value?.scrollTo({ top: 0 }))
}
function analyzeCurrent (question = say('这批作品有什么共同点？', 'What do these works have in common?')) {
  const items = selection.value.length ? selection.value : visible.value
  showHistory.value = true
  void analyze(items, question, zh.value)
  void nextTick(() => { if (timeline.value) timeline.value.scrollTop = timeline.value.scrollHeight })
}
function ask (text: string, scope?: SearchScope) {
  const followUp = /(?:这些|它们|这批|选中|以上|刚才|这组).*(?:共性|共同|亮点|分析|拆解|为什么|为何|火|思路)|(?:分析|拆解|总结).*(?:这些|这批|这组|以上|选中)|(?:analy[sz]e|compare|summari[sz]e) (?:these|the selected)/i
  if (props.askAi && !linksMode.value && visible.value.length && followUp.test(text) && !/https?:\/\//i.test(text) && !sharedLinks(text).length) {
    analyzeCurrent(text)
  } else void submit(text, scope)
}
function changeSite (platform: SearchScope) {
  const turn = current.value
  if (!turn || importing.value || (!turn.plan.sites && turn.plan.platform === platform)) return
  const label = platform === 'all' ? say('全部平台', 'All sites') : say('只看', 'Only ') + siteName(platform)
  void submit(label, platform, { ...turn.plan, platform, sites: undefined })
}
function toggle (hit: MaterialHit) {
  const key = materialKey(hit.url)
  if (selected.value.has(key)) selected.value.delete(key)
  else selected.value.add(key)
}
async function chooseOriginal (hit: MaterialHit) {
  originalTarget.value = hit
  await nextTick()
  originalInput.value?.click()
}
function attachOriginal () {
  const field = originalInput.value
  const hit = originalTarget.value
  const file = field?.files?.[0]
  if (field) field.value = ''
  originalTarget.value = undefined
  if (file && hit && hits.value.includes(hit)) save([hit], { via: 'local', file })
}
function clearDownloadLink () {
  linkTarget.value = ''
  downloadLink.value = ''
}
async function toggleDownloadLink (key: string) {
  const closing = linkTarget.value === key
  clearDownloadLink()
  if (closing) return
  linkTarget.value = key
  await nextTick()
  gallery.value?.querySelector<HTMLInputElement>('.download-link input')?.focus()
}
function attachLink (hit: MaterialHit) {
  if (!validDownloadLink.value || materialKey(hit.url) !== linkTarget.value) return
  save([hit], { via: 'linked', url: downloadLink.value.trim() })
}
function save (items: MaterialHit[], original?: MaterialAttachment) {
  if (!items.length || importing.value) return
  clearDownloadLink()
  selected.value.clear()
  error.value = undefined
  void importHits(items, original)
}
function saveCover (hit: MaterialHit) {
  if (!hit.cover || importing.value) return
  save([{ ...hit, kind: 'image', rendition: 'cover', files: [{ url: hit.cover, kind: 'image' }] }])
}
function repeat () {
  const turn = current.value
  if (turn) void submit(turn.message, turn.plan.platform, turn.plan)
}
function startOver () {
  reset()
  browserUrl.value = ''
  composer.value?.clear()
}
function escape (event: KeyboardEvent) {
  if (event.isComposing || event.defaultPrevented) return
  if (browserUrl.value) closeBrowser()
  else if (linkTarget.value) clearDownloadLink()
  else if (selected.value.size) selected.value.clear()
  else if (showHistory.value) showHistory.value = false
  else emit('back')
  event.preventDefault()
}
function pauseMedia (except?: EventTarget | null) {
  gallery.value?.querySelectorAll<HTMLMediaElement>('audio, video').forEach(media => {
    if (media !== except) media.pause()
  })
}
onActivated(() => composer.value?.focus())
onDeactivated(() => {
  clearDownloadLink()
  pendingRefresh.clear()
  browserUrl.value = ''
  pauseMedia()
})
watch(() => {
  if (importing.value && batch.value) return say('入库中 ', 'Saving ') + batch.value.finished + '/' + batch.value.total
  if (searching.value) return say('搜集中…', 'Searching…')
  if (current.value?.insight?.pending) return say('分析中…', 'Analyzing…')
  return ''
}, value => emit('status', value))
watch(() => current.value?.id, () => {
  pendingRefresh.clear()
  clearDownloadLink()
  browserUrl.value = ''
  showHistory.value = false
  clearFilters()
  filter.value = current.value && requestedLimits(current.value.plan) ? 'threshold' : 'all'
  ranked.value = !!current.value?.plan.heat
  wechatHint.value = ''
  selected.value.clear()
  void nextTick(() => {
    if (timeline.value && current.value === turns.value.at(-1)) timeline.value.scrollTop = timeline.value.scrollHeight
    gallery.value?.scrollTo({ top: 0 })
    composer.value?.focus()
  })
})
watch(() => current.value?.stage, () => {
  const feed = timeline.value
  if (feed && current.value === turns.value.at(-1) && feed.scrollHeight - feed.scrollTop - feed.clientHeight < 60) {
    void nextTick(() => { feed.scrollTop = feed.scrollHeight })
  }
})
watch(() => current.value?.insight?.result, value => {
  if (value) void nextTick(() => { if (timeline.value) timeline.value.scrollTop = timeline.value.scrollHeight })
})
watch([filter, direct, mediaKind], () => { clearDownloadLink(); selected.value.clear(); gallery.value?.scrollTo({ top: 0 }) })
</script>

<template>
  <section class="material-collector" :class="{ searching: current, 'history-open': showHistory, browsing: browserUrl }"
    :aria-label="say('AI 素材搜集', 'AI discovery')" @keydown.esc="escape">
    <UiInput as-child><input ref="originalInput" class="collection-original" type="file" :accept="originalAccept" hidden @change="attachOriginal" @cancel="originalTarget = undefined" /></UiInput>
    <div class="collection-workspace">
      <div class="research">
        <div v-if="!current" class="intro">
          <div class="discovery-mark" aria-hidden="true"><Compass /><Sparkles /></div>
          <h1>{{ say('想搜集什么素材？', 'What are you looking for?') }}</h1>
          <p>{{ say('输入关键词直搜平台，或粘贴作品分享链接、授权下载链接。', 'Search sites directly, or paste a post or authorized download link.') }}</p>
        </div>
        <template v-else>
          <header class="thread-title">
            <h2><Sparkles />{{ say('搜集对话', 'Discovery chat') }}</h2>
            <UiButton variant="ghost" size="icon-sm" class="new-session" :disabled="importing" :aria-label="say('新建搜集', 'New search')" :title="say('新建搜集', 'New search')" @click="startOver"><MessageSquarePlus /></UiButton>
          </header>
          <div ref="timeline" class="turns">
            <article v-for="turn in turns" :key="turn.id" class="turn" :class="{ 'previous-turn': current !== turn }">
              <p class="brief">{{ message(turn) }}</p>
              <div class="reply">
                <LoaderCircle v-if="current === turn && searching" class="spinner" /><Sparkles v-else />
                <div>
                  <p aria-live="polite">{{ response(turn) }}</p>
                  <span v-if="!turn.refiltered && turn.method === 'fallback'" class="fallback">{{ say('关键词由本地规则提取', 'Used local search terms') }}</span>
                  <span v-if="turn.reviewFailed" class="fallback">{{ say('AI 未完成全部审核，其余结果已按文字严格筛选。', 'Review interrupted. Remaining matches use strict text checks.') }}</span>
                  <UiButton v-if="current !== turn" variant="ghost" size="xs" :disabled="importing" @click="restore(turn); showHistory = false">
                    {{ say('查看这轮结果', 'Show these results') }}<ChevronRight />
                  </UiButton>
                  <div v-else-if="!linksMode && turn.stage === 'done'" class="discovery-actions">
                    <UiButton v-if="askAi && visible.length && !turn.insight" class="analyze-works" variant="secondary" size="xs" :disabled="busy"
                      :title="say('根据前 6 件作品的标题和公开互动数据分析', 'Use titles and public counts for up to six works')" @click="analyzeCurrent()"><Sparkles />{{ say('分析亮点', 'Find patterns') }}</UiButton>
                    <UiButton v-if="readyCount" variant="secondary" size="xs" @click="direct = !direct" :aria-pressed="direct">
                      {{ say('可直接入库', 'Direct links') }} · {{ readyCount }}
                    </UiButton>
                  </div>
                </div>
              </div>
              <template v-if="turn.insight">
                <p class="brief">{{ turn.insight.question }}</p>
                <div class="reply insight" aria-live="polite">
                  <LoaderCircle v-if="turn.insight.pending" class="spinner" /><Sparkles v-else />
                  <div v-if="turn.insight.pending">{{ say('正在分析标题和互动数据…', 'Comparing titles and engagement…') }}</div>
                  <div v-else-if="turn.insight.result">
                    <small>{{ say('基于 ' + turn.insight.size + ' 件作品的标题和公开数据', 'From ' + turn.insight.size + ' titles and public counts') }}</small>
                    <p>{{ turn.insight.result.observation }}</p>
                    <p><strong>{{ say('创作思路', 'Try this') }}</strong> · {{ turn.insight.result.idea }}</p>
                    <UiButton v-if="turn === current" class="idea-query" variant="ghost" size="row" @click="composer?.suggest(turn.insight.result.query)">
                      {{ turn.insight.result.query }}<ArrowUpRight />
                    </UiButton>
                  </div>
                  <div v-else>{{ say('未能生成分析，搜索结果已保留。', 'Could not analyze. Results are retained.') }}
                    <UiButton v-if="turn === current" size="xs" variant="link" @click="analyzeCurrent(turn.insight.question)">{{ say('重试', 'Retry') }}</UiButton>
                  </div>
                </div>
              </template>
            </article>
          </div>
          <div v-if="!linksMode && !browserUrl && !accessNeeded" class="site-entry">
            <UiButton variant="ghost" size="sm" :disabled="importing" @click="browse()"><Globe2 />{{ sourceLabel }}<ArrowUpRight /></UiButton>
          </div>
        </template>
        <MaterialComposer ref="composer" :compact="!!current" :busy="busy" :platform="current?.plan.platform ?? 'all'" :sites="current?.plan.sites" @submit="ask" @stop="stopSearch" />
        <p v-if="error && !current" class="input-error" role="alert">{{ issue(error) }}</p>
        <template v-if="!current">
          <div class="examples">
            <UiButton v-for="idea in examples" :key="idea.title" variant="custom" class="example" @click="composer?.suggest(idea.prompt)">
              <img :src="idea.image" alt="" />
              <span>{{ idea.title }}<ArrowUpRight /></span>
            </UiButton>
          </div>
          <p class="hint">{{ askAi ? (vision ? say('当前模型会核对标题、简介和公开封面。', 'Your model checks titles, descriptions and public covers. ') : say('当前模型会核对标题和简介。', 'Your model checks titles and descriptions. ')) : say('未启用语言模型，使用文字匹配。', 'No language model. Using text matching. ') }}{{ say('支持导入已获授权的版权作品。', 'Licensed works can be imported.') }}</p>
        </template>
        <small v-else class="hint">{{ say('支持平台下载和授权文件直链', 'Site downloads and authorized file links supported') }}</small>
      </div>

      <MaterialSourceBrowser v-if="browserUrl && MaterialSourceBrowser" :key="browserUrl" :url="browserUrl" :review="!linksMode" :resume-query="resumeQuery"
        :download="!!browserHit && canDownload(browserHit) && !importing"
        :alternatives="!!browserHit && jobFor(browserHit)?.stage === 'failed'" @attachment="alternateDownload" @downloaded="receiveDownload" @collect="accept" @close="closeBrowser" />
      <section v-else-if="current" class="results-pane">
        <header class="results-heading">
          <div class="results-query">
            <h2>{{ linksMode ? say('链接解析', 'Link import') : current.plan.query }}</h2>
            <span v-if="!isLoading || matches.length">{{ filtered && visible.length !== matches.length ? visible.length + ' / ' + matches.length : matches.length }}</span>
          </div>
          <span v-if="!linksMode" class="method">
            <LoaderCircle v-if="searching" class="spinner" /><Sparkles v-else-if="current.reviewed" /><Globe2 v-else />
            {{ methodLabel }}
          </span>
          <UiButton v-if="!linksMode" class="refresh-results" size="sm" variant="ghost" :disabled="busy || !current.sources.length"
            :title="say('用当前条件刷新搜索结果', 'Refresh using the current search criteria')" @click="refresh()">
            <RefreshCw :class="{ spinner: searching }" />{{ say('刷新', 'Refresh') }}
          </UiButton>
          <div class="mobile-turns">
            <UiButton variant="ghost" size="icon-sm" :aria-pressed="showHistory" :aria-label="say('对话记录', 'History')" @click="showHistory = !showHistory"><Clock3 /></UiButton>
            <UiButton variant="ghost" size="icon-sm" :disabled="importing" :aria-label="say('新建搜集', 'New search')" @click="startOver"><MessageSquarePlus /></UiButton>
          </div>
          <UiButton v-if="collected" variant="ghost" size="sm" class="view-collection" @click="emit('back', true)"><Images />{{ say('已入库', 'In library') }} {{ collected }}<ChevronRight /></UiButton>
        </header>
        <nav v-if="!linksMode" class="filters" :aria-label="say('筛选作品', 'Filter works')">
          <div class="source-filters">
            <UiButton v-for="site in sites" :key="site" variant="ghost" size="sm" :disabled="importing" :data-site="site"
              :aria-pressed="activeSite(site)" @click="changeSite(site)">{{ siteName(site) }}</UiButton>
          </div>
          <div class="result-filters">
            <UiNativeSelect v-if="formats.length > 1" class="format-filter" :model-value="mediaKind" :aria-label="say('素材类型', 'Media type')" @update:model-value="mediaKind = $event as MaterialKind | 'all'">
              <option value="all">{{ say('全部类型', 'All media') }}</option>
              <option v-for="kind in formats" :key="kind" :value="kind">{{ kind === 'video' ? say('视频', 'Video') : kind === 'image' ? say('图片', 'Images') : say('音频', 'Audio') }}</option>
            </UiNativeSelect>
            <UiButton v-if="minLabel" variant="ghost" size="xs" data-filter="threshold" :title="current.plan.heat === 'required' ? hotHint : minLabel" :aria-pressed="filter === 'threshold'" @click="filter = filter === 'threshold' ? 'all' : 'threshold'">{{ minLabel }}</UiButton>
            <UiButton v-else variant="ghost" size="xs" data-filter="popular" :title="hotHint" :aria-pressed="filter === 'popular'" @click="filter = filter === 'popular' ? 'all' : 'popular'"><Flame />{{ say('高互动', 'Popular') }}</UiButton>
            <UiButton variant="ghost" size="xs" data-filter="ready" :aria-pressed="direct" @click="direct = !direct"><ArrowDownToLine />{{ say('可直存', 'Direct') }}</UiButton>
            <UiButton v-if="hasSignal(matches)" variant="ghost" size="xs" data-sort="ranked" :aria-pressed="ranked" @click="ranked = !ranked"><Flame v-if="ranked" />{{ ranked ? say('同等相关看热度', 'Popular on ties') : say('相关优先', 'Relevance') }}</UiButton>
          </div>
        </nav>
        <div v-if="!linksMode && (current.sources.length || current.plan.exclude?.length)" class="source-status" role="status">
          <span v-if="current.plan.exclude?.length" class="exclusions">{{ say('已排除', 'Excludes') }} {{ current.plan.exclude.join('、') }}</span>
          <template v-for="site in current.sources" :key="site.platform">
            <span v-if="pendingRefresh.has(site.platform)" class="source-count"><i />{{ siteName(site.platform) }} · {{ say('等待刷新', 'Refresh queued') }}</span>
            <span v-else-if="site.status === 'pending' || site.status === 'ok' || site.status === 'cancelled' || site.platform === 'web'" class="source-count" :class="{ complete: site.status === 'ok' }">
              <i />{{ site.platform === 'web' ? 'Openverse' : siteName(site.platform) }} {{ site.status === 'pending' ? say('搜索中', 'Searching') : site.status === 'ok' ? say(site.count + ' 件候选', site.count + ' found') : statusText(site.status) }}
            </span>
            <UiButton v-else variant="ghost" size="xs" :disabled="importing" :data-action-site="site.platform" class="site-action"
              :title="site.status === 'clientRequired' ? say('复制关键词并打开微信', 'Copy keywords and open WeChat') : issue(site.status)" @click="browse(site.platform)">
              {{ siteName(site.platform) }} · {{ statusText(site.status) }}<ArrowUpRight />
            </UiButton>
          </template>
        </div>
        <div v-if="wechatHint && !linksMode" class="collection-alert" role="status">
          <span>{{ wechatHint }}</span>
          <UiButton variant="ghost" size="icon-xs" :aria-label="say('关闭提示', 'Dismiss')" @click="wechatHint = ''"><X /></UiButton>
        </div>
        <div v-if="error" class="collection-alert" role="alert"><CircleAlert />{{ issue(error) }}
          <UiButton variant="ghost" size="icon-xs" :aria-label="say('关闭提示', 'Dismiss')" @click="error = undefined"><X /></UiButton>
        </div>
        <div v-if="selection.length" class="batch-toolbar">
          <span>{{ say('已选 ' + selection.length + ' 件', selection.length + ' selected') }}</span>
          <UiButton v-if="askAi && !linksMode" variant="ghost" size="xs" :disabled="busy" @click="analyzeCurrent(say('分析选中作品的亮点', 'Analyze selected works'))"><Sparkles />{{ say('分析亮点', 'Find patterns') }}</UiButton>
          <UiButton variant="ghost" size="xs" @click="selected.clear()">{{ say('取消选择', 'Clear') }}</UiButton>
          <UiButton variant="default" size="sm" class="import-selection" :disabled="importing" @click="save(selection)"><ArrowDownToLine />{{ say('批量入库', 'Import selected') }}</UiButton>
        </div>
        <div v-else-if="batch" class="batch-toolbar progress" role="status">
          <LoaderCircle v-if="importing" class="spinner" /><CircleAlert v-else-if="batch.failed" /><CheckCheck v-else />
          <span v-if="importing">{{ say('正在入库', 'Importing') }} {{ batch.finished }}/{{ batch.total }}</span>
          <span v-else>{{ say('新增 ' + batch.saved + ' 件', batch.saved + ' saved') }}<template v-if="batch.duplicate"> · {{ say('重复 ' + batch.duplicate + ' 件', batch.duplicate + ' duplicates') }}</template><template v-if="batch.failed"> · {{ say(batch.failed + ' 个来源未完成', batch.failed + ' incomplete') }}</template></span>
          <UiButton v-if="!importing && (batch.saved || batch.duplicate)" variant="link" size="xs" class="reveal-imported" @click="emit('back', true)">{{ say('查看已入库', 'View library') }}<ArrowRight /></UiButton>
          <UiButton v-if="!importing" variant="ghost" size="icon-xs" :aria-label="say('关闭提示', 'Dismiss')" @click="batch = undefined"><X /></UiButton>
        </div>
        <div ref="gallery" class="results-scroll" :aria-busy="isLoading">
          <div v-if="!visible.length && searching" class="works loading-works" aria-hidden="true"><div v-for="n in 6" :key="n"><i /><i /><i /></div></div>
          <div v-else-if="!visible.length" class="empty-state">
            <SearchX />
            <h3>{{ emptyHeading }}</h3>
            <p v-if="matches.length && direct">{{ say('可以取消“可直存”，再解析作品页。', 'Clear Direct and try importing from a post.') }}</p>
            <p v-else-if="matches.length && filter === 'threshold' && related">{{ say('有 ' + related + ' 件相关作品，但互动量未达标或未公开。', related + ' relevant works have lower or unknown engagement.') }}</p>
            <p v-else-if="matches.length && filter === 'threshold'">{{ say('时长或日期超出范围，或来源未提供所需信息。', 'Duration or date is outside the requested range or missing.') }}</p>
            <p v-else-if="matches.length && filter === 'popular'">{{ say('仅保留达到公开互动门槛的作品。', 'Only works above the engagement threshold are included.') }}</p>
            <p v-else-if="current.inspected">{{ say('已核对 ' + current.inspected + ' 件候选。试试换一个描述，或从站内页面补充作品。', 'Checked ' + current.inspected + ' candidates. Rephrase the request or collect from a site.') }}</p>
            <p v-else-if="current.plan.platform === 'channels' && needsAction.some(site => site.status === 'clientRequired')">{{ say('在微信「搜一搜」选择视频号，复制作品分享链接到对话框。', 'Choose Channels in WeChat search and paste share links here.') }}</p>
            <p v-else-if="needsAction.length">{{ say('在工作台内登录后，返回即可继续。仍显示「去登录」时，点右上方「刷新」。', 'Sign in inside the workspace, then return to retry. If prompted again, click Refresh.') }}</p>
            <p v-else-if="current.sources.some(site => site.status === 'timeout' || site.status === 'unavailable')">{{ say('平台暂时没有响应。可以重试，或直接打开站内搜索页。', 'Site unavailable. Retry or open a site directly.') }}</p>
            <p v-else>{{ say('可以更换关键词，或粘贴作品分享链接。', 'Try other keywords or paste a share link.') }}</p>
            <div>
              <template v-if="accessNeeded">
                <UiButton v-for="(site, i) in needsAction" :key="site.platform" :variant="i ? 'secondary' : 'default'" size="sm"
                  :disabled="importing" @click="site.platform !== 'web' && browse(site.platform)">{{ accessLabel(site) }}<ArrowUpRight /></UiButton>
              </template>
              <UiButton v-else-if="filter === 'threshold' && !direct && related && !visible.length" variant="default" size="sm" @click="filter = 'relevant'; mediaKind = 'all'">{{ say('放宽互动要求', 'Relax engagement') }} · {{ related }}</UiButton>
              <UiButton v-else-if="matches.length && filtered" variant="default" size="sm" @click="clearFilters">{{ say('查看相关作品', 'Show relevant') }} · {{ matches.length }}</UiButton>
              <UiButton v-else-if="current.plan.query" variant="secondary" size="sm" @click="repeat"><RefreshCw />{{ say('重新搜索', 'Try again') }}</UiButton>
              <UiButton v-if="!accessNeeded && !linksMode && current.plan.kind !== 'audio'" :variant="matches.length ? 'secondary' : 'default'" class="browse-site" size="sm" @click="browse()">{{ sourceLabel }}<ArrowUpRight /></UiButton>
            </div>
          </div>
          <div v-else class="works">
            <article v-for="{ hit, key, job, asset, cover } in cards" :key="key" class="work-card" :class="{ marked: selected.has(key) }">
              <div class="frame">
                <video v-if="asset?.kind === 'video'" class="stored-video" @play="pauseMedia($event.target)" :src="asset.src" :aria-label="asset.title" controls playsinline preload="metadata" />
                <div v-else-if="asset?.kind === 'audio'" class="stored-audio">
                  <Headphones aria-hidden="true" /><audio @play="pauseMedia($event.target)" :src="asset.src" :aria-label="asset.title" controls preload="metadata" />
                </div>
                <UiButton v-else variant="custom" class="open-work" :aria-label="say('查看来源', 'Open source') + ' · ' + (hit.title || badge(hit))"
                  :title="canDownload(hit) ? say('查看作品并接收平台下载', 'Open the post for site downloads') : say('查看来源', 'Open source')" @click="open(hit.url)">
                  <component :is="hit.kind === 'image' ? Picture : hit.kind === 'video' ? Film : hit.kind === 'audio' ? Headphones : Link2" class="media-glyph" />
                  <img v-if="asset?.kind === 'image'" :src="asset.src" class="loaded" alt="" />
                  <img v-else-if="hit.cover" v-preview="hit.cover" alt="" />
                  <span class="source-tag">{{ badge(hit) }}<template v-if="hit.rendition === 'sample'"> · {{ say('试听版', 'Sample') }}</template></span>
                  <span v-if="hit.kind === 'video'" class="stamp"><Play fill="currentColor" />{{ hit.duration || say('视频', 'Video') }}</span>
                  <span v-else-if="hit.files && hit.files.length > 1" class="stamp"><Layers />{{ hit.files.length }}</span>
                  <span v-else class="open-icon"><ExternalLink /></span>
                </UiButton>
                <UiButton v-if="job?.stage !== 'saved'" variant="custom" class="pick" :class="{ 'pick-visible': selected.size }"
                  :aria-label="say('选择', 'Select') + ' · ' + (hit.title || badge(hit))" :aria-pressed="selected.has(key)" :disabled="importing" @click="toggle(hit)">
                  <Check v-if="selected.has(key)" />
                </UiButton>
              </div>
              <div class="caption">
                <h3 :title="hit.title || asset?.title">{{ hit.title || asset?.title || (linksMode ? say('链接 ', 'Link ') + (hits.indexOf(hit) + 1) + ' · ' : '') + hostname(hit.url) }}</h3>
                <p class="credit" :title="[hit.author, published(hit.published), hit.license].filter(Boolean).join(' · ')">
                  {{ hit.author || published(hit.published) || badge(hit) }}<template v-if="hit.license"> · {{ hit.license }}</template><template v-else-if="hit.author && hit.published"> · {{ published(hit.published) }}</template>
                </p>
                <p v-if="hit.review" class="review-reason" :title="hit.review.reason">
                  <Sparkles v-if="hit.review.method !== 'rules'" :aria-label="hit.review.method === 'vision' ? say('已核对封面和文字', 'Cover and text reviewed') : say('已核对文字', 'Text reviewed')" /><Check v-else />
                  <span>{{ hit.review.reason }}</span>
                </p>
                <div class="card-foot">
                  <div class="metrics" :title="metricsLabel(hit)">
                    <Flame v-if="(ranked || filter === 'popular') && popularity(hit.counts, current.plan.heatMetric) >= 1" class="hot" :aria-label="say('高互动', 'Popular')" />
                    <span v-if="hit.counts?.likes != null" :title="say('点赞', 'Likes') + ' ' + hit.counts.likes"><Heart />{{ number(hit.counts.likes) }}</span>
                    <span v-if="hit.counts?.views != null && !(hit.counts.saves && hit.counts.saves >= 5000 && hit.counts.views < 100000)" :title="say('播放', 'Views') + ' ' + hit.counts.views"><Eye />{{ number(hit.counts.views) }}</span>
                    <span v-else-if="hit.counts?.saves != null" :title="say('收藏', 'Saves') + ' ' + hit.counts.saves"><Star />{{ number(hit.counts.saves) }}</span>
                    <span v-else-if="hit.counts?.comments != null" :title="say('评论', 'Comments') + ' ' + hit.counts.comments"><MessageCircle />{{ number(hit.counts.comments) }}</span>
                    <UiButton v-if="!hasSignal([hit])" variant="ghost" size="xs" class="source-action" @click="open(hit.url)">{{ say('原网页', 'Source') }}<ArrowUpRight /></UiButton>
                  </div>
                  <UiButton v-if="job?.stage === 'saved'" variant="ghost" size="xs" class="saved" @click="emit('back', true)"><Check />{{ label(hit) }}</UiButton>
                  <UiButton v-else-if="job?.stage === 'failed' && canDownload(hit)" variant="secondary" size="xs" class="platform-download"
                    :title="say('在作品页点击平台提供的下载，完成后自动入库', 'Use the download on the post to import automatically')" :disabled="importing" @click="open(hit.url)">
                    <ArrowDownToLine />{{ say('平台下载', 'Site download') }}
                  </UiButton>
                  <UiButton v-else variant="secondary" size="xs" class="import-hit" :disabled="importing" @click="save([hit])">
                    <LoaderCircle v-if="['downloading', 'resolving'].includes(job?.stage ?? '')" class="spinner" />
                    <RefreshCw v-else-if="job?.stage === 'failed'" /><ArrowDownToLine v-else />{{ label(hit) }}
                  </UiButton>
                </div>
                <div v-if="job?.stage === 'failed'" class="failed">
                  <span>{{ issue(job.reason) }}</span>
                  <UiButton v-if="canDownload(hit)" size="xs" variant="link" :disabled="importing" class="retry-parse" @click="save([hit])">{{ say('重试', 'Retry') }}</UiButton>
                  <div>
                    <UiButton v-if="hit.rendition !== 'sample'" class="attach-link" :aria-expanded="linkTarget === key" variant="link" size="xs"
                      :disabled="importing" @click="toggleDownloadLink(key)">{{ say('用授权链接', 'Use file link') }}</UiButton>
                    <UiButton v-if="hit.cover && !hit.files?.length && hit.kind !== 'image' && cover?.stage !== 'saved'" variant="link" size="xs"
                      class="save-cover" :disabled="importing" @click="saveCover(hit)">{{ say('只存封面', 'Save cover') }}</UiButton>
                    <span v-else-if="cover?.stage === 'saved'">{{ say('封面已入库', 'Cover saved') }}</span>
                    <UiButton v-if="hit.rendition !== 'sample'" variant="link" size="xs" class="attach-original" :disabled="importing"
                      :title="say('选择你有权使用的文件，保留作品来源', 'Select a file you may use and keep the source')" @click="chooseOriginal(hit)">{{ say('本地原件', 'Local file') }}</UiButton>
                    <UiButton v-if="!canDownload(hit)" variant="link" size="xs" @click="open(hit.url)">{{ say('查看原页', 'Open source') }}<ArrowUpRight /></UiButton>
                  </div>
                  <form v-if="linkTarget === key" class="download-link" @submit.prevent="attachLink(hit)">
                    <div>
                      <UiInput v-model="downloadLink" type="url" autocomplete="off" maxlength="8192" :spellcheck="false"
                        :aria-label="say('授权文件下载链接', 'Authorized file link')" :placeholder="say('粘贴 HTTPS 下载链接', 'HTTPS file URL')" />
                      <UiButton variant="default" size="xs" type="submit" :disabled="importing || !validDownloadLink">{{ say('入库', 'Save') }}</UiButton>
                      <UiButton variant="ghost" size="icon-xs" type="button" :aria-label="say('取消', 'Cancel')" @click="clearDownloadLink"><X /></UiButton>
                    </div>
                    <span v-if="downloadLink && !validDownloadLink" role="alert">{{ say('请输入有效的 HTTPS 文件链接', 'Enter a valid HTTPS file URL') }}</span>
                    <span v-else>{{ say('可用作者或平台提供的文件直链。仅保留原作品出处。', 'Use a file URL from the author or site. Only the original source is kept.') }}</span>
                  </form>
                  <span v-if="cover?.stage === 'failed'">{{ say('封面', 'Cover') }} · {{ issue(cover.reason) }}</span>
                </div>
              </div>
            </article>
          </div>
        </div>
      </section>
    </div>
  </section>
</template>

<style scoped src="./material-collector.css"></style>
