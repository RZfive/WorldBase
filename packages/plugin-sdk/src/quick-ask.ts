export interface QuickAskRequest {
  question: string
  selection: string
  images?: string[]
  mode?: string
  providerId?: string
  model?: string
  reasoningStrength?: 'none' | 'minimal' | 'low' | 'medium' | 'high' | 'xhigh' | 'max' | 'ultra'
  temperature?: number
}

export interface QuickAskResult {
  ok: boolean
  answer?: string
  error?: string
}
