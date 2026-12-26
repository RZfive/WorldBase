// Scrub credentials before shortening any command, progress or failure preview.
export function displayText (value: unknown): string {
  if (typeof value !== 'string') return ''
  return value
    .replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, '')
    .replace(/(\b[a-z][\w+.-]*:\/\/)[^/\s@]+@/gi, '$1[redacted]@')
    .replace(/(\b(?:authorization|cookie|set-cookie)\s*:\s*)[^'"\r\n]+/gi, '$1[redacted]')
    .replace(/(\b(?:Bearer|Basic)\s+)[^\s'"]+/gi, '$1[redacted]')
    .replace(/((?:\b|_)(?:api[_-]?key|(?:auth)?token|password|passwd|secret|access[_-]?key|authorization|cookie)["']?\s*[:=]\s*|--(?:api[_-]?key|token|password|secret|user)(?:\s+|=))(?:"[^"\n]*"|'[^'\n]*'|[^\s&;"']+)/gi, '$1[redacted]')
    .replace(/(\s-u\s+)(?:"[^"\n]*:[^"\n]*"|'[^'\n]*:[^'\n]*'|[^\s'"]+:[^\s'"]+)/g, '$1[redacted]')
    .replace(/\b(?:sk-[\w-]{16,}|gh[pousr]_\w{20,}|github_pat_\w{20,})\b/g, '[redacted]')
}
