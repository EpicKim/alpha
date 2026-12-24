import { homedir } from 'node:os'
import { join } from 'node:path'
import { getModels, getSupportedThinkingLevels } from '@earendil-works/pi-ai/compat'
import { standardReasoningEfforts } from '../shared/types.js'
import { model, optionalConfig, thinkingLevel, type Credentials } from './agents-config.js'

function profileDirectories() {
  const override = process.env.CLAUDE_DESKTOP_CONFIG_DIR
  if (override) return [override]
  const root = process.platform === 'darwin' ? join(homedir(), 'Library', 'Application Support')
    : process.platform === 'win32' ? process.env.APPDATA || join(homedir(), 'AppData', 'Roaming')
      : process.env.XDG_CONFIG_HOME || join(homedir(), '.config')
  return [join(root, 'Claude-3p'), join(root, 'Claude')]
}

function text(value: unknown) {
  return typeof value === 'string' ? value.trim() : ''
}

async function appliedProfile() {
  for (const directory of profileDirectories()) {
    const library = join(directory, 'configLibrary')
    const meta = await optionalConfig(join(library, '_meta.json'), JSON.parse)
    const id = text(meta.appliedId)
    if (!id) continue
    if (!/^[a-zA-Z0-9_-]+$/.test(id)) throw new Error('Claude Desktop 配置标识无效。')
    const profile = await optionalConfig(join(library, id + '.json'), JSON.parse)
    if (!profile.inferenceProvider) throw new Error('Claude Desktop 当前配置缺少模型提供商。')
    return profile
  }
  throw new Error('请先在 Claude Desktop 中启用 API Key 或模型网关配置。')
}

export async function desktopCredentials(): Promise<Credentials> {
  const profile = await appliedProfile()
  const gateway = profile.inferenceProvider === 'gateway'
  if (!gateway && profile.inferenceProvider !== 'anthropic') {
    throw new Error('Claude Desktop 当前提供商暂不支持导入，请选择 Anthropic API 或模型网关。')
  }
  if (profile.inferenceCredentialKind && profile.inferenceCredentialKind !== 'static') {
    throw new Error('请在 Claude Desktop 当前配置中使用静态 API Key。')
  }
  const key = text(gateway ? profile.inferenceGatewayApiKey : profile.inferenceAnthropicApiKey)
  if (!key) throw new Error('Claude Desktop 当前配置缺少 API Key。')
  const baseUrl = gateway ? text(profile.inferenceGatewayBaseUrl) : 'https://api.anthropic.com'
  const scheme = gateway ? profile.inferenceGatewayAuthScheme ?? 'bearer' : 'x-api-key'
  if (scheme !== 'bearer' && scheme !== 'x-api-key') {
    throw new Error('Claude Desktop 当前网关需要静态 API Key 或 Bearer Token。')
  }
  const customHeaders = profile.inferenceCustomHeaders
  const headers: Record<string, string> = {}
  if (customHeaders && typeof customHeaders === 'object' && !Array.isArray(customHeaders)) {
    for (const [header, value] of Object.entries(customHeaders)) {
      if (typeof value === 'string') headers[header] = value
    }
  }
  const bearer = scheme === 'bearer'
  headers[bearer ? 'Authorization' : 'x-api-key'] = bearer ? 'Bearer ' + key : key
  // @ts-expect-error Anthropic accepts null to suppress auth inherited from the server environment.
  headers[bearer ? 'x-api-key' : 'Authorization'] = null

  const catalog = getModels('anthropic')
  const entries: unknown[] = Array.isArray(profile.inferenceModels) ? profile.inferenceModels : []
  const importedModels = entries.flatMap(entry => {
    const details = entry && typeof entry === 'object' ? entry as Record<string, unknown> : {}
    const id = text(typeof entry === 'string' ? entry : details.name)
    if (!id) return []
    const known = catalog.find(candidate => candidate.id === id)
    const maxEffort = thinkingLevel(details.maxEffort)
    const efforts = standardReasoningEfforts.filter((effort, index) => {
      if (maxEffort !== 'off') return index <= ['low', 'medium', 'high', 'xhigh'].indexOf(maxEffort)
      return known ? getSupportedThinkingLevels(known).includes(effort) : false
    })
    return [{ id, efforts }]
  })
  const id = importedModels[0]?.id ?? 'claude-sonnet-4-6'
  return { key, thinkingLevel: thinkingLevel(profile.defaultModelEffort), importedModels,
    model: model(id, 'anthropic-messages', baseUrl, headers) }
}
