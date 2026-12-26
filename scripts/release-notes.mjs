import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const projectRoot = fileURLToPath(new URL('..', import.meta.url))

function checkTag (tag) {
  if (!/^v\d+\.\d+\.\d+$/.test(tag) || tag.length > 41) {
    throw new Error('Expected a release tag such as v1.7.14')
  }
}

// Admin splits on newlines and the website renders each item as a plain <li>.
// Keep the original Markdown for GitHub, including the group headings.
function adminNotes (details, label) {
  const notes = []
  let group = ''
  let needsItem = false
  for (const line of details.split('\n').map(line => line.trim()).filter(Boolean)) {
    const heading = /^\*\*([^*]+)\*\*$/.exec(line)
    if (heading) {
      if (needsItem || !heading[1].trim()) throw new Error(`${label} contains an empty group`)
      group = heading[1].trim()
      needsItem = true
      continue
    }
    const item = /^[-*+]\s+(.+)$/.exec(line)
    if (!item) throw new Error(`${label} expects one "- " update per line or a **group heading**`)
    const text = item[1].replace(/\*\*(.+?)\*\*/g, '$1').replace(/`([^`]+)`/g, '$1').trim()
    if (!text) throw new Error(`${label} contains an empty update`)
    notes.push(group ? `${group} · ${text}` : text)
    needsItem = false
  }
  if (!notes.length || needsItem) throw new Error(`${label} is missing updates`)
  const result = notes.join('\n')
  if (result.length > 40_000 || notes.length > 100 || notes.some(line => line.length > 4000)) {
    throw new Error(`${label} exceeds Admin limits (100 items, 4000 characters each, 40000 total)`)
  }
  return result
}

export function parseReleaseNotes (markdown, tag) {
  checkTag(tag)
  const source = markdown.trim().replace(/\r\n?/g, '\n')
  if (/\{\{|\}\}|<!--|^(?:[-*+]\s+)?(?:TODO|TBD|待填写|待补充)\s*$/im.test(source)) {
    throw new Error('Remove template placeholders and comments before publishing')
  }
  // Consume the template in order so a duplicated or misplaced section cannot
  // silently replace another field or leak into a different language.
  const blocks = source.split(/^(#{1,3}[ \t]+[^\n]*)$/gm)
  const title = `WorldBase ${tag}`
  if (blocks.shift()) throw new Error(`Expected # ${title} on the first line`)
  function section (heading) {
    if (blocks.shift()?.trimEnd() !== heading) throw new Error(`Expected ${heading}`)
    return blocks.shift().trim()
  }
  const publishedAt = section(`# ${title}`)
  if (publishedAt && (!/^\d{4}-\d\d-\d\d$/.test(publishedAt) || !Number.isFinite(Date.parse(publishedAt)) ||
      new Date(publishedAt).toISOString().slice(0, 10) !== publishedAt)) {
    throw new Error('Expected a valid YYYY-MM-DD date or no date after the version')
  }
  function language (name, titleLabel, summaryLabel, detailsLabel) {
    if (section(`## ${name}`)) throw new Error(`Unexpected text before ${titleLabel}`)
    const headline = section(`### ${titleLabel}`)
    const summary = section(`### ${summaryLabel}`)
    const details = section(`### ${detailsLabel}`)
    if (!headline || headline.includes('\n') || headline.length > 300) {
      throw new Error(`${titleLabel} must be one line of 1–300 characters`)
    }
    const version = /^WorldBase\s+(v\d+\.\d+\.\d+)\b/i.exec(headline)?.[1]
    if (version && version !== tag) throw new Error(`${titleLabel} does not match ${tag}`)
    if (!summary || summary.length > 4000) throw new Error(`${summaryLabel} must be 1–4000 characters`)
    const notes = adminNotes(details, detailsLabel)
    return { headline, summary, notes, body: `## ${name}\n\n### ${headline}\n\n${summary}\n\n${details}` }
  }
  const zh = language('简体中文', '标题', '摘要', '详情')
  const en = language('English', 'Title', 'Summary', 'Details')
  if (blocks.length) throw new Error('Unexpected section after Details')
  const body = [publishedAt, zh.body, en.body].filter(Boolean).join('\n\n')
  if (body.length > 64_000) throw new Error('GitHub release body exceeds 64000 characters')
  const copy = {
    headlineZh: zh.headline, headlineEn: en.headline,
    summaryZh: zh.summary, summaryEn: en.summary,
    notesZh: zh.notes, notesEn: en.notes,
    ...(publishedAt ? { publishedAt } : {})
  }
  return { copy, title, body }
}

export async function readReleaseNotes (tag, root = projectRoot) {
  checkTag(tag)
  const path = join(root, 'docs', 'releases', `${tag}.md`)
  try {
    return parseReleaseNotes(await readFile(path, 'utf8'), tag)
  } catch (error) {
    throw new Error(`${path}: ${error.message}. See docs/releases/TEMPLATE.md`, { cause: error })
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const { title, body } = await readReleaseNotes(process.argv[2])
  // Avoid interpreting authored Markdown as workflow commands in CI logs.
  console.log(process.env.GITHUB_ACTIONS ? `Validated ${title} release notes` : `# ${title}\n\n${body}`)
}
