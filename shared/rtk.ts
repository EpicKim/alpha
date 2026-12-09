export interface RtkStatus {
  version?: string
  channel?: 'Homebrew' | 'WinGet' | 'Cargo' | 'RTK'
  problem?: string
  enabled: boolean
}
