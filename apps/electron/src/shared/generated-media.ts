/** A chat receipt references local Studio data. Image queue IDs resolve to one
 * or more library IDs once the task finishes. */
export interface GeneratedMedia {
  kind: 'image' | 'video' | 'audio'
  status: 'queued' | 'running' | 'success' | 'error'
  id?: string
  error?: string
}

export function generatedMediaKind (name: string): GeneratedMedia['kind'] | undefined {
  switch (name) {
    case 'generate_image':
    case 'edit_image': return 'image'
    case 'generate_video': return 'video'
    case 'generate_audio': return 'audio'
  }
}

export function isGeneratedMediaId (value: unknown): value is string {
  return typeof value === 'string' && /^[a-zA-Z0-9_-]{1,128}$/.test(value)
}
