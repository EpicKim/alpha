import { getModels } from '@earendil-works/pi-ai/compat'
import { verifiedCapabilities, type Credentials } from './agents-config.js'
import type { ImageInputOverrides } from '../shared/types.js'

type Catalog = NonNullable<Credentials['importedModels']>
type Config = Pick<Credentials, 'model'> & { importedModels: Catalog; imageInputOverrides?: ImageInputOverrides }

// Never use config.model.input: it can be a placeholder or an old snapshot
// of a different default. Only exact declarations describe the selected ID.
export function resolveImageInput(config: Config, id: string, codex: Catalog): boolean {
  const overrides = config.imageInputOverrides
  if (overrides && Object.hasOwn(overrides, id)) return overrides[id] === 'yes'
  const { api, baseUrl } = config.model
  const provider = api === 'anthropic-messages' ? 'anthropic' : api === 'openai-codex-responses' ? 'openai-codex' : 'openai'
  const input = config.importedModels.find(item => item.id === id)?.input ?? verifiedCapabilities(api, baseUrl, id)?.input ??
    (provider !== 'anthropic' ? codex.find(item => item.id === id)?.input : undefined) ??
    getModels(provider).find(item => item.id === id)?.input
  return input?.includes('image') ?? true
}

export function imageInputError(support: false | undefined) {
  return support === false ? '所选模型不支持图片，请切换支持图像输入的模型后重试。' :
    '无法确认所选模型支持图片，请在供应商设置中确认该模型的图片输入能力，或切换模型后重试。'
}
