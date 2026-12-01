import { disabledSettings, setSettingEnabled } from './switch-settings.js'

const prefix = 'disabled-skill:'
export const disabledSkillIds = () => disabledSettings(prefix)
export const setSkillEnabled = (id: string, enabled: boolean) => setSettingEnabled(prefix, id, enabled)
