export const requestedTechniques = /转场|运镜|跟拍|航拍|延时|慢动作|开箱|测评|transitions?|timelapse/gi

const segmenter = new Intl.Segmenter('zh', { granularity: 'word' })

// The Chinese segmenter can split concepts such as 手冲 and 拉花
// into individual characters. Keep adjacent single characters together.
export function wordTokens (query: string) {
  const words: string[] = []
  let pending = ''
  function flush () {
    if (pending) words.push(pending)
    pending = ''
  }
  for (const part of segmenter.segment(query)) {
    if (!part.isWordLike || /^(?:的|和|或|与|有|是|做|教|在|下|感|之|了|要|给|用|找|看|让|我|及|中|\d+)$/.test(part.segment)) {
      flush()
    } else if (part.segment.length === 1) pending += part.segment
    else { flush(); words.push(part.segment) }
  }
  flush()
  return [...new Set(words)]
}

export const normalize = (s: string) => s.normalize('NFKC').toLowerCase().replace(/[\p{P}\p{Z}\s#]+/gu, '')
export const techniques = /转场|运镜|空镜|跟拍|航拍|延时|慢动作|特写|布光|教程|教学|开箱|测评|transitions?|timelapse|tutorial/gi
export const broad = /^(?:生活|日常|旅行|旅游|素材|作品|短片|短视频|视频|拍摄|场景|适合|关于|风格|画面|镜头|照片|摄影|片段|vlog|travel|video|the|and|for|with)$/i
const alternativeTerms: string[][] = [
  ['海边', '海滩', '沙滩', '海岸', '海浪', '海滨', '大海', '海景', 'beach', 'seaside'],
  ['旅行', '旅游', '旅拍', '出游', 'travel'], ['咖啡店', '咖啡馆', '咖啡厅', 'cafe', 'café', 'coffee shop'],
  ['转场', '镜头衔接', 'transition'], ['教程', '教学', '教你', '手把手', '学会', '掌握', '如何', '步骤', '方法', '技巧', '攻略', '实操', '指南', 'tutorial', 'how to'],
  ['布光', '打光', '用光', 'lighting'], ['测评', '评测', '实测', 'review'], ['开箱', 'unboxing'],
  ['延时', '缩时', 'timelapse'], ['运镜', '镜头运动', '推拉摇移'], ['露营', '野营', 'camping'],
  ['慢动作', '升格', 'slow motion'], ['广告', '推广', '带货', '商单'], ['综艺', '真人秀'],
  ['人物', '人出镜', '有人出镜', '真人出镜', '人像'], ['空镜', '空镜头'],
]
const aliases = new Map<string, string[]>()
for (const group of alternativeTerms) {
  const words = group.map(normalize)
  for (const word of words) aliases.set(word, words)
}
export const includes = (text: string, term: string) => (aliases.get(normalize(term)) ?? [normalize(term)]).some(word => word && text.includes(word))

export function topicTerms (query: string) {
  const tokens = wordTokens(query)
  const words = [...new Set([...tokens, ...query.match(techniques) ?? []])]
  return words.length ? words.slice(0, 10) : [query]
}
