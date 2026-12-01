import { supportsCapability, type CapabilityRole, type CapabilitySettings } from '../shared/capabilities.js'
import { disabledSettings, setSettingEnabled } from './switch-settings.js'
import { HttpError } from './http.js'

const prefix = (role: CapabilityRole) => 'disabled-capability:' + role + ':'
export const disabledCapabilities = (role: CapabilityRole) =>
  new Set([...disabledSettings(prefix(role))].filter(id => supportsCapability(role, id)))
export function capabilitySettings(): CapabilitySettings {
  return { alpha: [...disabledCapabilities('alpha')], subagent: [...disabledCapabilities('subagent')] }
}

export function updateCapability(role: unknown, id: unknown, enabled: unknown) {
  if ((role !== 'alpha' && role !== 'subagent') || typeof id !== 'string' || !supportsCapability(role, id) || typeof enabled !== 'boolean')
    throw new HttpError(400, '请选择有效的角色、能力和开关状态。')
  setSettingEnabled(prefix(role), id, enabled)
  return capabilitySettings()
}
