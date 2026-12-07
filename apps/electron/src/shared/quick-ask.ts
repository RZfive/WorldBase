export interface QuickAskRequest {
  question: string
  selection: string
  images?: string[]
  mode?: 'quick' | 'detailed' | 'canvas-project' | 'canvas-node'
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
