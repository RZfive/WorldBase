export interface PrivacyRedaction {
  enabled: boolean
  fields: string[]
}

/** Masked metadata only. The original is requested separately for a single row. */
export interface RecentRedaction {
  id: string
  field: string
  preview: string
  replacement: string
  source: 'chat' | 'image' | 'embedding' | 'media'
  updatedAt: string
  count: number
}
