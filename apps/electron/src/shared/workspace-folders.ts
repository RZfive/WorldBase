/** Keep separate POSIX paths distinct, including on case-sensitive volumes. */
export function workspacePathKey (path: string): string {
  const trimmed = path.trim()
  if (/^(?:[a-z]:[\\/]|[\\/]{2})/i.test(trimmed)) {
    return trimmed.replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase()
  }
  return trimmed.replace(/\/+$/, '') || (trimmed ? '/' : '')
}

/** Compare directory boundaries, so /work and /work-data can have different grants. */
export function workspaceFoldersOverlap (left: string, right: string): boolean {
  const a = workspacePathKey(left)
  const b = workspacePathKey(right)
  return a === b || a.startsWith(b + '/') || b.startsWith(a + '/') || a === '/' || b === '/'
}

/** Preserve selection order and never turn a relative path into a workspace root. */
export function normalizeAdditionalRoots (rootPath: string, roots: unknown): string[] {
  if (!rootPath.trim() || !Array.isArray(roots)) return []
  const seen = new Set([workspacePathKey(rootPath)])
  const result: string[] = []
  for (const value of roots) {
    if (typeof value !== 'string') continue
    const root = value.trim()
    if (!/^(?:\/|[a-z]:[\\/]|\\\\)/i.test(root) || root.includes('\0')) continue
    const key = workspacePathKey(root)
    if (seen.has(key)) continue
    seen.add(key)
    result.push(root)
  }
  return result
}

/** Match directory boundaries, including when a nested project is also selected. */
export function workspaceFileLocation (
  primary: string, additional: string[], absolutePath: string
): { rootPath: string; filePath: string } | undefined {
  if (!primary || !absolutePath) return
  const normalized = absolutePath.replace(/\\/g, '/')
  const key = workspacePathKey(normalized)
  let match: { rootPath: string; filePath: string } | undefined
  for (const rootPath of [primary, ...additional]) {
    const prefix = workspacePathKey(rootPath).replace(/\/$/, '') + '/'
    if (!key.startsWith(prefix) || (match && match.rootPath.length >= rootPath.length)) continue
    const filePath = normalized.slice(prefix.length)
    if (!filePath || filePath.split('/').some(part => !part || part === '.' || part === '..')) continue
    match = { rootPath, filePath }
  }
  return match
}
