import { capabilities, type CapabilitySettings } from '../shared/capabilities.js'
import { capabilityDescriptions } from './capability-prompts.js'
import { disabledSettings, setSettingEnabled } from './switch-settings.js'
import { HttpError } from './http.js'

const prefix = 'disabled-tool:'
export const disabledCapabilities = () =>
  new Set([...disabledSettings(prefix)].filter(id => Object.hasOwn(capabilities, id)))
export function capabilitySettings(): CapabilitySettings {
  return { disabled: [...disabledCapabilities()], descriptions: capabilityDescriptions() }
}

export function updateCapability(change: Record<string, unknown>) {
  if (Object.keys(change).some(key => key !== 'id' && key !== 'enabled'))
    throw new HttpError(400, '能力开关对所有 Agent 生效，请刷新设置后重试。')
  const { id, enabled } = change
  if (typeof id !== 'string' || !Object.hasOwn(capabilities, id) || typeof enabled !== 'boolean')
    throw new HttpError(400, '请选择有效的能力和开关状态。')
  setSettingEnabled(prefix, id, enabled)
  return capabilitySettings()
}
