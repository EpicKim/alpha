export type ToolState = 'running' | 'succeeded' | 'failed' | 'cancelled'

export interface ToolCall {
  id: string
  name: string
  state: ToolState
  label?: string
  target?: string
  durationMs?: number
  errorDetail?: string
  resultSummary?: string
  argumentPreview?: string
  resultText?: string
  command?: string
  imagePath?: string
  diff?: { added: number; deleted: number; patch?: string; truncated?: boolean }
}
