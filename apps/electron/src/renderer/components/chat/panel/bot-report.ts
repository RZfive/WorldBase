import type { LongTermGoalRun } from '../../../../shared/long-term-goal-types'

/** Keep the original Markdown for copying and export, without the scheduler payload. */
export function reportContent (run: LongTermGoalRun): string {
  return run.resultText?.replace(/<!--\s*LONG_TERM_GOAL_RUN_METADATA\b[\s\S]*?(?:-->|$)/gi, '').trim() ||
    run.error?.trim() || run.progressSummary?.trim() || ''
}

/** Older reports sometimes contain a single dense Chinese paragraph. Only
 * introduce visual breaks between complete sentences in unformatted prose.
 * Never rewrite the source, interpret dates as a new schedule or split links. */
export function layoutReportText (text: string) {
  const unchanged = { lead: '', body: text, next: '' }
  if (text.length < 80 || /~[^~]+~|[\r\n`*_#<>|$\[\]\\]|:\/\/|^\s*(?:[-+]|\d+[.)])\s/.test(text)) return unchanged
  const sentences = text.split(/(?<=[。！？])(?=[^”’」』）])/u)
  if (sentences.length < 3) return unchanged

  const lead = sentences[0].length <= 32 ? sentences.shift()! : ''
  const next = /^\s*(?:下次执行|下一次执行|下次运行|下一步)/.test(sentences.at(-1)!) ? sentences.pop()! : ''
  const paragraphs: string[] = []
  for (const sentence of sentences) {
    const last = paragraphs.at(-1)
    if (!last || last.length + sentence.length > 64) paragraphs.push(sentence)
    else paragraphs[paragraphs.length - 1] += sentence
  }
  return { lead, body: paragraphs.join('\n\n'), next }
}
