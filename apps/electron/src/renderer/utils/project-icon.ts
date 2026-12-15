export interface ResolvedProjectIcon {
  kind: 'text' | 'image'
  value: string
}

export function isImageIconSource (value?: string): boolean {
  if (typeof value !== 'string') return false
  const trimmed = value.trim()
  return /^(https?:\/\/|data:image\/|file:|blob:)/i.test(trimmed)
}

export function resolveProjectIcon (type?: string, customIcon?: string): ResolvedProjectIcon {
  if (typeof customIcon === 'string' && customIcon.trim()) {
    const trimmed = customIcon.trim()
    if (isImageIconSource(trimmed)) {
      return { kind: 'image', value: trimmed }
    }
    return { kind: 'text', value: trimmed }
  }

  return { kind: 'text', value: getProjectIcon(type) }
}

export function getProjectIcon (type?: string, customIcon?: string): string {
  if (typeof customIcon === 'string' && customIcon.trim()) return customIcon.trim()
  if (type === 'browser') return 'svg:globe'
  if (type === 'frontend') return 'svg:palette'
  if (type === 'backend') return 'svg:settings'
  if (type === 'fullstack') return 'svg:rocket'
  return 'svg:package'
}

/** Shared between the workbench launcher, Dock and application catalog. The
 * icon chosen by a user or supplied by an app always wins over a default. */
export function applicationMark (id?: string, type?: string, icon?: string) {
  const custom = typeof icon === 'string' ? icon.trim() : ''
  const image = isImageIconSource(custom) ? custom : ''
  let fallback: string
  switch (id) {
    case 'creative-canvas': fallback = 'studio'; break
    case 'worldbase.documents': fallback = 'svg:document'; break
    case 'worldbase.projects': fallback = 'svg:folder'; break
    case 'worldbase.data': fallback = 'svg:database'; break
    case 'worldbase.host': fallback = 'svg:laptop'; break
    default:
      switch (type) {
        case 'plugin': fallback = 'modules'; break
        case 'mcp_server': fallback = 'svg:plug'; break
        case 'electron_host': fallback = 'svg:laptop'; break
        case 'host_service': fallback = 'svg:settings'; break
        case 'managed_project': fallback = 'svg:code'; break
        case 'web': fallback = 'svg:globe'; break
        default: fallback = type ? getProjectIcon(type) : 'modules'
      }
  }
  const glyph = custom && !image ? custom : fallback
  return { image, glyph }
}
