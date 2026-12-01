export const memoryLimit = 2200
export const memorySettingsRoute = '/manager/settings/memory'

export interface MemorySettings {
  content: string
  path: string
  version: string
}

export type MemoryUpdate = Pick<MemorySettings, 'content' | 'version'>
