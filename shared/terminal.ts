export interface TerminalJob {
  id: string
  cwd: string
  command: string
  state: 'running' | 'succeeded' | 'failed' | 'stopped'
  exitCode?: number
  startedAt: string
}
export interface TerminalLog extends TerminalJob {
  output: string
  nextOffset: number
  truncated: boolean
}
