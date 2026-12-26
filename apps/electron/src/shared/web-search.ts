export interface WebSearchResultItem {
  rank: number
  title: string
  url: string
  snippet: string
  source: string
  published_at?: string
}

/** Older saved searches and ordinary no-hit searches omit access. */
export type WebSearchDetails = {
  query: string
  engine: string
  results: WebSearchResultItem[]
  access?: 'blocked' | 'degraded'
}
