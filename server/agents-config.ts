import { randomUUID } from 'node:crypto'
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join, resolve } from 'node:path'
import { lock } from 'proper-lockfile'
import { parse } from 'smol-toml'
import type { ThinkingLevel } from '@earendil-works/pi-agent-core'
import { sourceIds, isCustomSource, isSource, type ImageInputOverrides, type LocalSourceId, type ImageRoute, type CustomSourceId, type CustomProviderProtocol, type SourceId, reasoningEfforts, type ReasoningEffort } from '../shared/types.js'
import { providerPresets } from '../shared/provider-presets.js'
import { modelOptions } from './manager-models.js'
import { resolveSubagentConfig } from '../shared/subagent-models.js'
import { HttpError } from './http.js'
import { modelId, stringField } from './workflow.js'
import { imageCandidate, cacheImageListing, type ImageCandidate } from './image-auto.js'
import { dataDirectory } from './paths.js'
import { getModel, getModels, type Model } from '@earendil-works/pi-ai/compat'
import { modelsDevEfforts } from './models-dev.js'

import { desktopCredentials } from './claude-desktop-config.js'
export type { SourceId } from '../shared/types.js'
type WireApi = CustomProviderProtocol | 'openai-codex-responses'
type ImportedModel = { id: string; efforts: ReasoningEffort[]; effortsSource?: 'provider' | 'verified' | 'unknown'; input?: Model<WireApi>['input']; contextWindow?: number }
export interface Credentials {
  importedModels?: ImportedModel[]
  accountId?: string
  key: string
  model: Model<WireApi>
  thinkingLevel: ThinkingLevel
}

type Table = Record<string, unknown>
function table(value: unknown): Table {
  return value && typeof value === 'object' && !Array.isArray(value) ? (value as Table) : {}
}
function str(value: unknown) {
  return typeof value === 'string' && value.trim() ? value.trim() : undefined
}
function strings(value: unknown): Record<string, string> {
  return Object.fromEntries(
    Object.entries(table(value)).filter(
      (pair): pair is [string, string] => typeof pair[1] === 'string',
    ),
  )
}

export async function optionalConfig(path: string, parseText: (value: string) => unknown, missing: Table = {}) {
  try {
    return table(parseText((await readFile(path, 'utf8')).replace(/^\uFEFF/, '')))
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return missing
    throw new Error('无法读取本机配置，请检查文件格式和权限。')
  }
}

const defaultContextWindow = 272000

function positiveWindow(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0 ? value : undefined
}

export function model(
  id: string,
  api: WireApi,
  baseUrl: string,
  headers: Record<string, string>,
): Model<WireApi> {
  let url: URL
  try {
    url = new URL(baseUrl)
  } catch {
    throw new Error('本机配置中的服务地址无效。')
  }
  if (!['https:', 'http:'].includes(url.protocol) || url.username || url.password) {
    throw new Error('本机配置中的服务地址需要使用 HTTP 或 HTTPS。')
  }
  return {
    id,
    name: id,
    api,
    provider: api === 'anthropic-messages' ? 'anthropic' : 'openai',
    baseUrl: baseUrl.replace(/\/+$/, ''),
    headers,
    reasoning: false,
    input: ['text'],
    contextWindow: defaultContextWindow,
    maxTokens: 16384,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
  }
}

function configDirectory(id: LocalSourceId) {
  return id === 'codex'
    ? (process.env.CODEX_HOME || join(homedir(), '.codex'))
    : (process.env.CLAUDE_CONFIG_DIR || join(homedir(), '.claude'))
}

function readConfig(id: LocalSourceId) {
  const dir = configDirectory(id)
  return id === 'codex'
    ? optionalConfig(join(dir, 'config.toml'), parse)
    : optionalConfig(join(dir, 'settings.json'), JSON.parse)
}

export async function codexImageGateway(catalog: Catalog) {
  const codex = catalog.configs.find(entry => entry.source === 'codex')
  if (!codex) return
  const settings = table((await readConfig('codex'))['gpt-image'])
  const base = str(settings.base_url)
  const key = str(settings.api_key_env)
  if (base && key) {
    const url = URL.parse(base)
    if (url && ['http:', 'https:'].includes(url.protocol) && !url.username && !url.password && !url.search && !url.hash)
      return { baseUrl: url.href.replace(/\/+$/, ''), key, headers: {} }
  }
  if ('key' in codex) return { baseUrl: codex.model.baseUrl, key: codex.key, headers: codex.model.headers }
}

function codexProfile(config: Table) {
  return table(table(config.profiles)[str(config.profile) ?? ''])
}

function codexModel(config: Table) {
  return str(codexProfile(config).model ?? config.model)
}

const claudeAliases: Record<string, string> = {
  sonnet: 'claude-sonnet-4-6',
  opus: 'claude-opus-4-6',
  haiku: 'claude-haiku-4-5',
}

function claudeModel(config: Table, env: NodeJS.ProcessEnv) {
  const configured = str(env.ANTHROPIC_MODEL) ?? str(config.model)
  const alias = configured ?? 'sonnet'
  if (!Object.hasOwn(claudeAliases, alias)) return configured
  return str(env['ANTHROPIC_DEFAULT_' + alias.toUpperCase() + '_MODEL']) ?? configured
}

export function thinkingLevel(value: unknown): ThinkingLevel {
  switch (value) {
    case 'minimal': case 'low': case 'medium': case 'high': case 'xhigh': return value
    case 'max': case 'ultra': return 'xhigh'
    default: return 'off'
  }
}

function codexAuth() {
  return optionalConfig(join(configDirectory('codex'), 'auth.json'), JSON.parse)
}

function subscriptionSession(auth: Table) {
  const token = str(table(auth.tokens).access_token)
  try {
    const parts = token?.split('.')
    if (parts?.length === 3 && token) {
      const claims = JSON.parse(Buffer.from(parts[1], 'base64url').toString())
      const accountId = str(claims['https://api.openai.com/auth']?.chatgpt_account_id)
      if (typeof claims.exp === 'number' && claims.exp * 1000 <= Date.now())
        throw new Error('expired')
      if (accountId) return { token, accountId }
    }
  } catch { /* Report a login error without exposing the token. */ }
  throw new Error('Codex 登录会话无效或已过期，请在 Codex 中重新登录。')
}

// A local gateway can expose both the Codex desktop route and a Responses API.
function localCodexGateway(providers: Table, override?: string) {
  const url = override && URL.parse(override)
  if (!url || !['localhost', '127.0.0.1', '[::1]'].includes(url.hostname) ||
      url.pathname.replace(/\/+$/, '') !== '/backend-api/codex' || url.search || url.hash || url.username || url.password) return
  const matches = Object.values(providers).map(table).filter(provider =>
    str(provider.base_url)?.replace(/\/+$/, '') === url.origin + '/v1' &&
    (provider.wire_api ?? 'responses') === 'responses')
  if (matches.length === 1) return matches[0]
  const desktop = matches.filter(provider => provider.requires_openai_auth === true)
  if (desktop.length === 1) return desktop[0]
}

function codexCredentials(config: Table, auth: Table): Credentials {
  const profile = codexProfile(config)
  const name = str(profile.model_provider ?? config.model_provider) ?? 'openai'
  const providers = table(config.model_providers)
  const override = str(profile.openai_base_url ?? config.openai_base_url)
  const gateway = !str(profile.model_provider ?? config.model_provider) && !providers[name]
    ? localCodexGateway(providers, override) : undefined
  const provider = gateway ?? table(providers[name])
  const headers = strings(provider.http_headers)
  for (const [header, envName] of Object.entries(strings(provider.env_http_headers))) {
    if (process.env[envName]) headers[header] = process.env[envName]!
  }
  const authorization = Object.entries(headers).find(
    ([key]) => key.toLowerCase() === 'authorization',
  )?.[1]
  const envKeyName = str(provider.env_key)
  const providerKey =
    str(provider.experimental_bearer_token) ??
    (envKeyName ? str(process.env[envKeyName]) : undefined) ??
    str(authorization?.match(/^Bearer\s+(.+)$/i)?.[1])
  if (envKeyName && !providerKey) throw new Error('请在服务进程的环境中设置提供商配置的 API Key。')
  const level = thinkingLevel(profile.model_reasoning_effort ?? config.model_reasoning_effort)
  const subscription = auth.auth_mode === 'chatgpt' || auth.auth_mode === 'chatgptAuthTokens' ||
    (!auth.auth_mode && auth.tokens && !str(auth.OPENAI_API_KEY))
  if (gateway && !providerKey) throw new Error('本机 Codex 网关缺少专用 API Key。')
  if (name === 'openai' && subscription && !providerKey) {
    const fallback = getModel('openai-codex', 'gpt-5.6-luna')
    const endpoint = str(provider.base_url) ?? override
    if (endpoint && endpoint.replace(/\/+$/, '') !== fallback.baseUrl.replace(/\/+$/, ''))
      throw new Error('自定义 Codex 地址需要专用 API Key，不能使用 ChatGPT 登录凭据。')
    const session = subscriptionSession(auth)
    const id = codexModel(config) ?? fallback.id
    const model: Credentials['model'] = getModels('openai-codex').find(model => model.id === id) ?? { ...fallback, id, name: id, input: ['text'] }
    return { key: session.token, accountId: session.accountId, thinkingLevel: level, model }
  }
  const key = providerKey ??
    (name === 'openai' || provider.requires_openai_auth === true
      ? (str(auth.OPENAI_API_KEY) ?? str(process.env.OPENAI_API_KEY))
      : undefined)
  if (!key) throw new Error('未找到 API Key，请检查 .codex 配置。')
  const baseUrl =
    str(provider.base_url) ??
    (name === 'openai'
      ? (override ??
        str(process.env.OPENAI_BASE_URL) ??
        'https://api.openai.com/v1')
      : undefined)
  if (!baseUrl) throw new Error('请在 .codex 的提供商配置中填写 base_url。')
  const wire = str(provider.wire_api) ?? 'responses'
  if (!['responses', 'chat', 'chat_completions'].includes(wire))
    throw new Error('当前提供商的协议不支持初始化 Pi。')
  const id = codexModel(config) ?? 'gpt-5-mini'
  return {
    key,
    thinkingLevel: level,
    model: model(
      id,
      wire === 'responses' ? 'openai-responses' : 'openai-completions',
      baseUrl,
      headers,
    ),
  }
}

async function claudeCredentials(): Promise<Credentials> {
  const config = await readConfig('claude')
  const env = { ...strings(config.env), ...process.env }
  const bearer = str(env.ANTHROPIC_AUTH_TOKEN)
  const key = bearer ?? str(env.ANTHROPIC_API_KEY)
  if (!key) throw new Error('未找到可导入 Pi 的 API Key 或 Auth Token。')
  if (
    env.CLAUDE_CODE_USE_BEDROCK === '1' ||
    env.CLAUDE_CODE_USE_VERTEX === '1' ||
    env.CLAUDE_CODE_USE_FOUNDRY === '1'
  ) {
    throw new Error('此云提供商的凭据暂不支持导入 Pi。')
  }
  const configured = claudeModel(config, env) ?? 'sonnet'
  const id = Object.hasOwn(claudeAliases, configured) ? claudeAliases[configured] : configured
  const headers: Record<string, string> = {}
  if (bearer) headers.Authorization = `Bearer ${bearer}`
  return {
    key,
    thinkingLevel: thinkingLevel(env.CLAUDE_CODE_EFFORT_LEVEL ?? config.effortLevel),
    model: model(
      id,
      'anthropic-messages',
      str(env.ANTHROPIC_BASE_URL) ?? 'https://api.anthropic.com',
      headers,
    ),
  }
}

export async function credentials(source: LocalSourceId, includeCatalog = false): Promise<Credentials> {
  if (source === 'claude-desktop') return desktopCredentials()
  if (source === 'claude') return claudeCredentials()
  const [config, auth] = await Promise.all([readConfig('codex'), codexAuth()])
  const result = codexCredentials(config, auth)
  if (includeCatalog) {
    const path = str(codexProfile(config).model_catalog_json ?? config.model_catalog_json)
    result.importedModels = await codexModels(path)
  }
  return result
}

interface PiConfig extends Credentials {
  imageInputOverrides?: ImageInputOverrides
  enabledModels?: string[]
  modelCapabilitiesVersion?: 3 | 4
  name?: string
  version: 1
  source: SourceId
  importedModels: ImportedModel[]
}

export async function codexModels(catalog?: string): Promise<PiConfig['importedModels']> {
  const path = resolve(configDirectory('codex'), catalog ?? 'models_cache.json')
  const cache = catalog
    ? await optionalConfig(path, JSON.parse)
    : await optionalConfig(path, JSON.parse).catch(() => ({} as Table))
  if (!Array.isArray(cache.models)) {
    if (catalog) throw new Error('Codex 配置指定的模型目录缺失或格式无效。')
    return []
  }
  return cache.models.flatMap(value => {
    const entry = table(value)
    const id = str(entry.slug)
    if (!id || entry.visibility === 'hide') return []
    const input = advertisedInput(entry)
    const contextWindow = positiveWindow(entry.context_window)
    return [{ id, ...(contextWindow && { contextWindow }), efforts: advertisedEfforts(entry) ?? [],
      ...(input && { input }) }]
  })
}

function effectiveModel(entry: SavedConfig) {
  return entry.enabledModels && !entry.enabledModels.includes(entry.model.id) ? entry.enabledModels[0] : entry.model.id
}

export function providerModels(entry: SavedConfig) {
  const provider = entry.model.api === 'anthropic-messages' ? 'anthropic' :
    entry.model.api === 'openai-codex-responses' ? 'openai-codex' : 'openai'
  const available = modelOptions({ defaultModel: entry.model.id, defaultReasoningEffort: entry.thinkingLevel,
    importedModels: entry.importedModels }, provider)
  const availableModels = [...new Set([entry.model.id, ...available.map(item => item.id)])]
  const { enabledModels } = entry
  const importedModels = enabledModels ? available.filter(item => enabledModels.includes(item.id)) : available
  return { availableModels, enabledModels, imageInputOverrides: entry.imageInputOverrides, importedModels, defaultModel: effectiveModel(entry) }
}

function retainSelection(snapshot: SavedConfig, previous?: SavedConfig) {
  const selection = previous?.enabledModels
  const { availableModels } = providerModels(snapshot)
  if (previous?.imageInputOverrides) {
    const retained = Object.entries(previous.imageInputOverrides).filter(([id]) => availableModels.includes(id))
    if (retained.length) snapshot = { ...snapshot, imageInputOverrides: Object.fromEntries(retained) }
  }
  if (!selection) return snapshot
  const enabledIds = new Set(selection)
  if (snapshot.source === 'codex' && previous.model.id !== snapshot.model.id) {
    enabledIds.add(snapshot.model.id)
  }
  const enabled = availableModels.filter(id => enabledIds.has(id))
  return { ...snapshot, enabledModels: enabled.length ? enabled : [snapshot.model.id] }
}

function isImageInputOverrides(value: unknown): value is ImageInputOverrides {
  return value !== null && typeof value === 'object' && !Array.isArray(value) &&
    Object.values(value).every(mode => mode === 'yes' || mode === 'no')
}

export async function setEnabledModels(source: SourceId, value: unknown, overrides?: unknown) {
  if (!(value === undefined && overrides !== undefined) && (!Array.isArray(value) || !value.length)) throw new HttpError(400, '请至少启用一个模型。')
  await updateCatalog(catalog => {
    const entry = catalog.configs.find(item => item.source === source)
    if (!entry) throw new HttpError(404, '供应商不存在。')
    const { availableModels } = providerModels(entry)
    let enabledModels = entry.enabledModels
    if (Array.isArray(value)) {
      const selected = new Set(value)
      enabledModels = availableModels.filter(id => selected.has(id))
      if (enabledModels.length !== selected.size) throw new HttpError(409, '模型列表已变化，请重新打开供应商。')
    }
    let imageInputOverrides = entry.imageInputOverrides
    if (overrides !== undefined) {
      if (!isImageInputOverrides(overrides)) throw new HttpError(400, '图片输入配置无效。')
      if (Object.keys(overrides).some(id => !availableModels.includes(id))) throw new HttpError(409, '模型列表已变化，请重新打开供应商。')
      imageInputOverrides = Object.keys(overrides).length ? overrides : undefined
    }
    return { ...catalog, configs: catalog.configs.map(item => item === entry ? { ...entry, enabledModels, imageInputOverrides } : item) }
  })
}

async function localSnapshot(source: LocalSourceId): Promise<SavedConfig & { source: LocalSourceId }> {
  const config = await credentials(source, true)
  const importedModels = config.importedModels ?? []
  const { key, accountId, ...settings } = config
  const auth = accountId ? { accountId } : { key }
  return { version: 1, source, ...settings, ...auth, importedModels }
}

export async function importPiConfig(source: LocalSourceId) {
  const snapshot = await localSnapshot(source)
  await updateCatalog(catalog => ({
    ...catalog, defaultSource: catalog.defaultSource ?? source,
    removedSources: catalog.removedSources?.filter(id => id !== source),
    configs: [...catalog.configs.filter(entry => entry.source !== source), retainSelection(snapshot, catalog.configs.find(entry => entry.source === source))],
  }))
}

async function hasUsableProvider({ configs }: Catalog) {
  if (configs.some(entry => 'key' in entry)) return true
  const subscription = configs.find(entry => 'accountId' in entry)
  if (!subscription) return false
  const session = await codexAuth().then(subscriptionSession).catch(() => undefined)
  return session?.accountId === subscription.accountId
}

export async function importLocalProvidersIfNeeded() {
  const catalog = await readCatalog()

  // Rebinding an existing Codex source to a different account requires a manual reimport.
  const missing = sourceIds.filter(id => !catalog.removedSources?.includes(id) && !catalog.configs.some(entry => entry.source === id))
  const results = await Promise.allSettled(missing.map(localSnapshot))
  const imported = results.flatMap(result => result.status === 'fulfilled' ? [result.value] : [])
  if (!imported.length) return []
  const added: LocalSourceId[] = []

  await updateCatalog(async current => {
    const additions = imported.filter(entry => !current.removedSources?.includes(entry.source) && !current.configs.some(saved => saved.source === entry.source))
    if (!additions.length) return current
    added.push(...additions.map(entry => entry.source))
    return { ...current, defaultSource: await hasUsableProvider(current) ? current.defaultSource : additions[0].source, configs: [...current.configs, ...additions] }
  })
  return added
}

function providerConnection(body: Table) {
  const protocol = body.protocol
  if (protocol !== 'openai-completions' && protocol !== 'openai-responses' && protocol !== 'anthropic-messages')
    throw new HttpError(400, '请选择有效的 API 协议。')
  const baseUrl = stringField(body.baseUrl, '服务地址', 2048).trim()
  const url = URL.canParse(baseUrl) ? new URL(baseUrl) : undefined
  if (!url || !['http:', 'https:'].includes(url.protocol) || url.username || url.password || /[?#]/.test(baseUrl))
    throw new HttpError(400, '请输入 HTTP 或 HTTPS 基础地址，地址中不能包含凭据、查询参数或片段。')
  const newKey = stringField(body.key ?? '', 'API Key', 32768, true).trim()
  if (/[\p{Cc}]/u.test(newKey)) throw new HttpError(400, 'API Key 应为单行文字。')
  return { protocol: protocol as CustomProviderProtocol, url, newKey }
}

function providerKey(previous: SavedConfig | undefined, existingId: CustomSourceId | undefined, url: URL, newKey: string) {
  if (existingId && !previous) throw new HttpError(404, '此供应商不存在。')
  if (previous && !newKey && new URL(previous.model.baseUrl).origin !== url.origin)
    throw new HttpError(400, '更换服务主机后，请重新填写 API Key。')
  const key = newKey || (previous && 'key' in previous ? previous.key : '')
  if (!key) throw new HttpError(400, '请填写 API Key。')
  return key
}

export async function fetchProviderModels(body: Table) {
  if (body.source === 'codex-image' && body.kind === 'image') {
    const gateway = await codexImageGateway(await readCatalog())
    if (!gateway) return { models: [], truncated: false }
    const result = await lookupProviderModels('openai-responses', new URL(gateway.baseUrl), gateway.key, undefined, gateway.headers)
    return { models: result.imageModels, truncated: result.imagesTruncated }
  }
  const { protocol, url, newKey } = providerConnection(body)
  const source = body.source
  if (source !== undefined && !isCustomSource(source)) throw new HttpError(400, '请选择自定义供应商。')
  const previous = source ? (await readCatalog()).configs.find(entry => entry.source === source) : undefined
  const key = providerKey(previous, source, url, newKey)
  const { models, imageModels, imagesTruncated, truncated } = await lookupProviderModels(protocol, url, key)
  return { models: body.kind === 'image' ? imageModels : models, truncated: body.kind === 'image' ? imagesTruncated : truncated }
}

function advertisedEfforts(entry: Table): ReasoningEffort[] | undefined {
  const capabilities = table(entry.capabilities)
  if (entry.reasoning === false || capabilities.reasoning === false) return []
  const supported = [entry.supported_reasoning_levels, entry.supported_reasoning_efforts,
    capabilities.supported_reasoning_levels, capabilities.supported_reasoning_efforts].find(Array.isArray)
  return supported && reasoningEfforts.filter(level => supported.some(item => item === level || table(item).effort === level))
}

export function verifiedCapabilities(protocol: WireApi, baseUrl: string | URL, id: string): Omit<ImportedModel, 'id'> | undefined {
  const url = URL.parse(baseUrl)
  if (!url || url.username || url.password) return
  // https://api-docs.deepseek.com/guides/thinking_mode/ lists these three distinct wire efforts.
  if (['openai-completions', 'openai-responses'].includes(protocol) && url.origin === 'https://api.deepseek.com' &&
      ['', '/v1'].includes(url.pathname.replace(/\/+$/, '')) && !url.search && !url.hash &&
      ['deepseek-flash', 'deepseek-v4-flash', 'deepseek-v4-pro'].includes(id))
    return { efforts: ['low', 'high', 'max'] }
  if (protocol === 'openai-responses' && url.origin === 'https://aiccc.qiseek.com' &&
      url.pathname.replace(/\/+$/, '') === '/v1' && !url.search && !url.hash) {
    if (id === 'gpt-6.2-sol' || id === 'gpt-6.2-astra') return { input: ['text', 'image'], efforts: [...reasoningEfforts] }
    // These listed IDs are absent from the relay's detailed catalog. Its Responses
    // endpoint accepted and returned each of Alpha's five wire efforts for all three.
    if (['gpt-6', 'gpt-5.6', 'codex-auto-review'].includes(id)) return { efforts: [...reasoningEfforts] }
  }
}

function advertisedInput(entry: Table): ImportedModel['input'] {
  for (const list of [entry.input_modalities, table(entry.architecture).input_modalities]) {
    if (!Array.isArray(list) || !list.length || !list.every(kind => typeof kind === 'string' && kind.trim())) continue
    // An audio-only declaration explicitly excludes images; [] is not unknown.
    return (['text', 'image'] as const).filter(kind => list.includes(kind))
  }
}

// Responses relays can serve Codex's richer catalog at the same /models URL.
async function codexRelayCapabilities(listUrl: URL, headers: Record<string, string>, signal: AbortSignal) {
  const url = new URL(listUrl)
  url.searchParams.set('client_version', '0.169.1')
  const response = await fetch(url, { headers, redirect: 'error', signal })
  if (!response.ok) {
    await response.body?.cancel()
    return []
  }
  const page = table(await response.json())
  const entries = Array.isArray(page.data) ? page.data : page.models
  if (!Array.isArray(entries)) return []
  return entries.flatMap(value => {
    const entry = table(value)
    const id = str(entry.id) ?? str(entry.slug)
    const efforts = advertisedEfforts(entry)
    const input = advertisedInput(entry)
    return id && (efforts || input) ? [{ id, efforts, input }] : []
  })
}

export async function lookupProviderModels(protocol: CustomProviderProtocol, baseUrl: URL, key: string, importIds?: string[], extraHeaders?: Record<string, string>) {
  const url = new URL(baseUrl)
  const anthropic = protocol === 'anthropic-messages'
  const headers: Record<string, string> = anthropic
    ? { 'x-api-key': key, 'anthropic-version': '2023-06-01' }
    : { Authorization: 'Bearer ' + key, ...extraHeaders }
  url.pathname = url.pathname.replace(/\/+$/, '') + (anthropic ? '/v1/models' : '/models')
  if (anthropic) url.searchParams.set('limit', '256')
  const signal = AbortSignal.timeout(12000)
  const models = new Map<string, ReasoningEffort[] | undefined>()
  const inputs = new Map<string, NonNullable<ImportedModel['input']>>()
  const images = new Map<string, ImageCandidate>()
  const excluded = new Set<string>()
  let imagesTruncated = false
  const windows = new Map<string, number>()
  const cursors = new Set<string>()
  try {
    for (;;) {
      const response = await fetch(url, { headers, redirect: 'error', signal })
      if (!response.ok) {
        await response.body?.cancel()
        const hint = [401, 403].includes(response.status) ? '请检查 API 密钥及其权限。' : '可手动填写模型 ID。'
        throw new HttpError(502, `供应商模型列表请求失败（HTTP ${response.status}），${hint}`)
      }
      const page = table(await response.json())
      const codexList = !Array.isArray(page.data) && protocol === 'openai-responses' && Array.isArray(page.models)
      const entries = codexList ? page.models : page.data
      if (!Array.isArray(entries)) throw new Error()
      let truncated = false
      for (const entry of entries) {
        const metadata = table(entry)
        const id = str(metadata.id) ?? (protocol === 'openai-responses' ? str(metadata.slug) : undefined)
        if (!id || id.length > 256 || /^-|[,，\p{Cc}]/u.test(id)) continue
        if (!anthropic) {
          const candidate = imageCandidate(id, metadata)
          if (candidate && (images.size < 256 || images.has(id))) images.set(id, candidate)
          else if (candidate) imagesTruncated = true
          else if (imageCandidate(id)) excluded.add(id)
        }
        if (models.size === 256 && !models.has(id)) { truncated = true; continue }
        const window = positiveWindow(metadata.context_window) ?? positiveWindow(metadata.context_length)
        if (window) windows.set(id, window)
        const input = advertisedInput(metadata)
        if (input) inputs.set(id, input)
        models.set(id, advertisedEfforts(metadata) ?? models.get(id))
      }
      if (truncated || !anthropic || page.has_more !== true || models.size === 256) {
        if (!models.size) throw new HttpError(502, '未获取到可用模型，请手动填写模型 ID。')
        if (protocol === 'openai-responses' && !codexList && importIds?.some(id =>
          models.has(id) && (models.get(id) === undefined || !inputs.has(id)) && !images.has(id))) {
          const details = await codexRelayCapabilities(url, headers, signal).catch(() => [])
          for (const { id, efforts, input } of details) {
            if (!models.has(id)) continue
            if (efforts && models.get(id) === undefined) models.set(id, efforts)
            if (input && !inputs.has(id)) inputs.set(id, input)
          }
        }
        const imageListing = { candidates: [...images.values()], excluded: [...excluded] }
        if (!anthropic) await cacheImageListing(protocol, baseUrl.href, key, imageListing).catch(() => {})
        return { models: [...models.keys()], imageModels: [...images.keys()], imageListing, imagesTruncated, windows, inputs, truncated: truncated || (anthropic && page.has_more === true),
          capabilities: [...models].flatMap(([id, efforts]) => efforts ? [{ id, efforts }] : []) }
      }
      const cursor = str(page.last_id)
      if (!cursor || cursors.has(cursor)) throw new Error()
      cursors.add(cursor)
      url.searchParams.set('after_id', cursor)
    }
  } catch (error) {
    if (error instanceof HttpError) throw error
    throw new HttpError(502, '未能读取模型列表，请检查服务地址，或手动填写模型 ID。')
  }
}

type ProviderLookup = Awaited<ReturnType<typeof lookupProviderModels>>

function customModelEntries(ids: string[], lookup: ProviderLookup | undefined, previousModels: Map<string, ImportedModel>, protocol: CustomProviderProtocol, url: URL) {
  const capabilities = new Map(lookup?.capabilities.map(item => [item.id, item.efforts]))
  return ids.map(id => {
    const saved = previousModels.get(id)
    const contextWindow = lookup?.windows.get(id) ?? saved?.contextWindow
    const input = lookup?.inputs.get(id) ?? saved?.input
    const advertised = capabilities.get(id)
    const verified = verifiedCapabilities(protocol, url, id)?.efforts
    // The provider's own answer wins. A model it says nothing about is unknown
    // again, so the catalog may answer what an import could not, and an import
    // that does state levels keeps them when a refresh fails to.
    const previousKnown = saved?.effortsSource === 'provider' || saved?.effortsSource === 'verified'
    const effortsSource: NonNullable<ImportedModel['effortsSource']> = advertised !== undefined ? 'provider' :
      previousKnown ? saved!.effortsSource ?? 'provider' : verified ? 'verified' : 'unknown'
    const efforts = advertised ?? (previousKnown ? saved!.efforts : undefined) ?? verified ?? []
    return { id, efforts, effortsSource,
      ...(input && { input }),
      ...(contextWindow && { contextWindow }) }
  })
}

export async function saveCustomProvider(body: Table, existingId?: CustomSourceId) {
  const source: CustomSourceId = existingId ?? `custom-${randomUUID()}`
  const name = stringField(body.name, '供应商名称', 100).trim()
  const { protocol, url, newKey } = providerConnection(body)
  if (/[\p{Cc}]/u.test(name)) throw new HttpError(400, '供应商名称应为单行文字。')
  if (!Array.isArray(body.models) || !body.models.length || body.models.length > 256)
    throw new HttpError(400, '请填写 1 至 256 个模型 ID。')
  const ids = [...new Set(body.models.map(modelId))]
  const original = (await readCatalog()).configs.find(entry => entry.source === source)
  const key = providerKey(original, existingId, url, newKey)
  const lookup = await lookupProviderModels(protocol, url, key, ids).catch(() => undefined)
  await updateCatalog(catalog => {
    const previous = catalog.configs.find(entry => entry.source === source)
    if (providerKey(previous, existingId, url, newKey) !== key)
      throw new HttpError(409, '供应商凭据已变化，请重新保存。')
    const sameConnection = previous?.model.api === protocol &&
      previous.model.baseUrl.replace(/\/+$/, '') === url.href.replace(/\/+$/, '') && 'key' in previous && previous.key === key
    const previousModels = new Map(sameConnection ? previous.importedModels.map(item => [item.id, item]) : [])
    const headers: Record<string, string> = {}
    if (protocol === 'anthropic-messages') {
      // @ts-expect-error Anthropic supports null to suppress the server's ambient auth token.
      headers.Authorization = null
      headers['x-api-key'] = key
    }
    const snapshot: SavedConfig = { version: 1, source, name, key, thinkingLevel: 'off', modelCapabilitiesVersion: 4,
      model: { ...model(ids[0], protocol, url.href, headers),
        // OpenAI-compatible chat servers need not implement OpenAI's storage or strict tool schema options.
        ...(protocol === 'openai-completions' && providerPresets.some(item => item.protocol === protocol && item.baseUrl === url.href.replace(/\/+$/, '')) && {
          compat: { supportsStore: false, supportsDeveloperRole: false, supportsStrictMode: false },
        }),
      }, importedModels: customModelEntries(ids, lookup, previousModels, protocol, url) }
    return { ...catalog, defaultSource: catalog.defaultSource ?? source,
      configs: previous ? catalog.configs.map(entry => entry.source === source ? retainSelection(snapshot, previous) : entry) : [...catalog.configs, snapshot] }
  })
  return source
}

export async function refreshProviderModels(source: SourceId) {
  if (!isCustomSource(source)) throw new HttpError(400, '只有自定义供应商支持重新拉取模型。')
  const catalog = await readCatalog()
  const current = catalog.configs.find(entry => entry.source === source)
  if (!current) throw new HttpError(404, '供应商不存在。')
  if (!('key' in current)) throw new HttpError(400, '供应商缺少 API Key。')
  const protocol = current.model.api
  if (protocol === 'openai-codex-responses') throw new HttpError(400, '当前供应商协议不支持重新拉取模型。')
  const url = new URL(current.model.baseUrl)
  const baseUrl = current.model.baseUrl
  const key = current.key
  const lookup = await lookupProviderModels(protocol, url, key, current.importedModels.map(item => item.id))
  if (lookup.truncated) throw new HttpError(409, '供应商返回超过 256 个模型，请在编辑供应商时确认模型列表。')
  const ids = lookup.models
  await updateCatalog(nextCatalog => {
    const previous = nextCatalog.configs.find(entry => entry.source === source)
    if (!previous || !('key' in previous) || previous.model.api !== protocol || previous.model.baseUrl !== baseUrl || previous.key !== key)
      throw new HttpError(409, '供应商配置已变化，请重新打开后重试。')
    const previousModels = new Map(previous.importedModels.map(item => [item.id, item]))
    const first = ids[0]
    const input = lookup.inputs.get(first)
    const snapshot: SavedConfig = { ...previous,
      model: { ...previous.model, id: first, name: first,
        ...(lookup.windows.get(first) && { contextWindow: lookup.windows.get(first) }),
        ...(input && { input }) },
      importedModels: customModelEntries(ids, lookup, previousModels, protocol, url) }
    return { ...nextCatalog, configs: nextCatalog.configs.map(entry => entry.source === source ? retainSelection(snapshot, previous) : entry) }
  })
}

export async function removeProvider(source: SourceId) {
  await updateCatalog(catalog => {
    const configs = catalog.configs.filter(entry => entry.source !== source)
    if (configs.length === catalog.configs.length) throw new HttpError(404, '此供应商不存在。')
    return {
      ...catalog, configs,
      removedSources: configs.length === 0 ? undefined : isCustomSource(source) ? catalog.removedSources : [...(catalog.removedSources ?? []), source],
      imageRoute: (catalog.imageRoute?.source === source || (source === 'codex' && catalog.imageRoute?.source === 'codex-image')) ? undefined : catalog.imageRoute,
      imageHeld: (catalog.imageHeld === source || (source === 'codex' && catalog.imageHeld === 'codex-image')) ? undefined : catalog.imageHeld,
      defaultSource: catalog.defaultSource === source ? configs[0]?.source ?? null : catalog.defaultSource,
    }
  })
}

export async function setDefaultSource(source: SourceId) {
  await updateCatalog(catalog => {
    if (!catalog.configs.some(entry => entry.source === source)) throw new Error('请先导入该来源。')
    return { ...catalog, defaultSource: source }
  })
}

export async function setImageRoute(body: Table) {
  await updateCatalog(async catalog => {
    if (body.source === null || body.source === 'auto') return { ...catalog, imageRoute: undefined, imageOff: body.source === null }
    const source = body.source
    if (source === 'codex-image' && await codexImageGateway(catalog))
      return { ...catalog, imageOff: false, imageRoute: { source, model: modelId(body.model) } }
    if (source === 'codex' && catalog.configs.some(entry => entry.source === source && entry.model.api === 'openai-codex-responses'))
      return { ...catalog, imageOff: false, imageRoute: { source, model: 'gpt-image-2' } }
    if (!isCustomSource(source) || !catalog.configs.some(entry => entry.source === source && entry.model.api !== 'anthropic-messages'))
      throw new HttpError(400, '请选择支持 OpenAI Images API 的供应商。')
    return { ...catalog, imageOff: false, imageRoute: { source, model: modelId(body.model) } }
  })
}

interface Catalog {
  removedSources?: LocalSourceId[]
  imageRoute?: ImageRoute
  imageOff?: boolean
  imageHeld?: ImageRoute['source']
  version: 2
  defaultSource: SourceId | null
  configs: SavedConfig[]
}

// Preserve request order locally and serialize read-modify-write across backend processes.
let pendingWrite = Promise.resolve()
export function rememberImageSource(source: ImageRoute['source']) {
  return updateCatalog(catalog => catalog.imageOff || catalog.imageRoute || !catalog.configs.some(c => c.source === (source === 'codex-image' ? 'codex' : source))
    ? catalog : { ...catalog, imageHeld: source })
}
function updateCatalog(update: (previous: Catalog) => Catalog | Promise<Catalog>) {
  const write = pendingWrite.then(async () => {
    const dir = dataDirectory()
    await mkdir(dir, { recursive: true, mode: 0o700 })
    const unlock = await lock(join(dir, 'pi.json'), {
      realpath: false, retries: { retries: 30, minTimeout: 20, maxTimeout: 500, randomize: true },
    })
    try {
      const previous = await readCatalog()
      const next = await update(previous)
      if (next !== previous) await writeCatalog(next)
    } finally { await unlock() }
  })
  pendingWrite = write.catch(() => {})
  return write
}

async function writeCatalog(catalog: Catalog) {
  const dir = dataDirectory()
  const temp = join(dir, 'pi-' + randomUUID() + '.tmp')
  try {
    await writeFile(temp, JSON.stringify(catalog), { flag: 'wx', mode: 0o600 })
    await rename(temp, join(dir, 'pi.json'))
  } finally {
    await rm(temp, { force: true })
  }
}

type SavedConfig = Omit<PiConfig, 'key' | 'accountId'> & ({ key: string } | { accountId: string })

function savedSettings(config: Table): SavedConfig {
  const model = table(config.model)
  if (config.imageInputOverrides !== undefined && !isImageInputOverrides(config.imageInputOverrides)) throw new Error('图片输入配置无效。')
  if (config.enabledModels !== undefined && (!Array.isArray(config.enabledModels) || !config.enabledModels.length ||
      !config.enabledModels.every(id => typeof id === 'string' && id.trim()))) throw new Error('供应商生效模型配置无效。')
  const hasCredentials = model.api === 'openai-codex-responses'
    ? config.source === 'codex' && str(config.accountId) && model.baseUrl === getModel('openai-codex', 'gpt-5.6-luna').baseUrl
    : !('accountId' in config) && str(config.key)
  if (isCustomSource(config.source) && !str(config.name)) throw new Error('自定义供应商缺少名称。')
  if (config.version !== 1 || !isSource(config.source) || !hasCredentials || !str(model.id) || !Array.isArray(config.importedModels)) {
    throw new Error('Pi 配置无效，请重新导入。')
  }
  return config as unknown as SavedConfig
}

export async function readCatalog(): Promise<Catalog> {
  const saved = await optionalConfig(join(dataDirectory(), 'pi.json'), JSON.parse, { version: 2, defaultSource: null, configs: [] })
  const removedSources = Array.isArray(saved.removedSources)
    ? sourceIds.filter(id => (saved.removedSources as unknown[]).includes(id)) : undefined
  if (saved.version === 2 && Array.isArray(saved.configs) && !saved.configs.length && saved.defaultSource === null)
    return { version: 2, defaultSource: null, configs: [], imageOff: saved.imageOff === true }
  if (saved.version === 2 && Array.isArray(saved.configs) && isSource(saved.defaultSource)) {
    const configs = saved.configs.map(value => {
      const entry = savedSettings(table(value))
      if (!isCustomSource(entry.source)) return entry
      const baseUrl = typeof entry.model.baseUrl === 'string' ? entry.model.baseUrl : ''
      return { ...entry, importedModels: entry.importedModels.map(item => {
        // Imports before effortsSource recorded a list but not where it came from,
        // and wrote an empty one both for a model that doesn't reason and for one
        // whose levels were unknown. What they did report stays authoritative; an
        // empty list is read as unknown and answered by the catalog, as an import
        // that found no levels of its own marks the model.
        const efforts = Array.isArray(item.efforts) ? item.efforts : []
        if (item.effortsSource === 'provider' || item.effortsSource === 'verified' || (!item.effortsSource && efforts.length))
          return { ...item, efforts, effortsSource: item.effortsSource ?? 'provider' as const }
        return { ...item, efforts: modelsDevEfforts(baseUrl, item.id) ?? efforts, effortsSource: 'unknown' as const }
      }) }
    })
    if (configs.some(config => config.source === saved.defaultSource) &&
        new Set(configs.map(config => config.source)).size === configs.length)
      {
        const route = table(saved.imageRoute)
        const imageRoute: ImageRoute | undefined = (isCustomSource(route.source) || route.source === 'codex' || route.source === 'codex-image') && typeof route.model === 'string' && configs.some(entry =>
          route.source === 'codex-image' ? entry.source === 'codex' : entry.source === route.source && (entry.source === 'codex' ? entry.model.api === 'openai-codex-responses' : entry.model.api !== 'anthropic-messages')) ? { source: route.source, model: route.model } : undefined
        const imageHeld = isCustomSource(saved.imageHeld) || saved.imageHeld === 'codex' || saved.imageHeld === 'codex-image' ? saved.imageHeld : undefined
        return { version: 2, removedSources, defaultSource: saved.defaultSource, configs, imageRoute, imageHeld, imageOff: saved.imageOff === true }
      }
  }
  throw new Error('Pi 配置无效，请检查 pi.json。')
}

export async function readPiConfig(source?: SourceId, nodeModel?: string): Promise<(PiConfig & { contextWindowFor: (id: string) => number; costFor: (id: string) => Model<WireApi>['cost'] }) | null> {
  const catalog = await readCatalog()
  if (nodeModel) {
    const options = catalog.configs.map(entry => ({ source: entry.source, ...providerModels(entry) }))
    // Older unrestricted configurations also accept manually entered model IDs.
    source = resolveSubagentConfig(options, catalog.defaultSource, source, nodeModel)?.source ?? source
  }
  const config = catalog.configs.find(entry => entry.source === (source ?? catalog.defaultSource)) ?? null
  if (source && !config) throw new Error('请先导入所选来源的配置。')
  if (!config) return null
  const defaultId = effectiveModel(config)
  // Input modalities describe the saved model, not every enabled model.
  const provider = config.model.api === 'openai-codex-responses' ? 'openai-codex' : config.model.api === 'anthropic-messages' ? 'anthropic' : 'openai'
  const catalogModels = getModels(provider)
  const nativeFor = (id: string) => catalogModels.find(entry => entry.id === id && entry.baseUrl.replace(/\/+$/, '') === config.model.baseUrl.replace(/\/+$/, ''))
  const costFor = (id: string) => {
    const native = nativeFor(id)
    if (native) return native.cost
    // Unknown subscription models use a template whose prices belong to another model.
    if (provider !== 'openai-codex' && id === config.model.id && config.model.cost) return config.model.cost
    return { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }
  }
  const contextWindowFor = (id: string) => {
    const advertised = config.importedModels.find(entry => entry.id === id)?.contextWindow
    return positiveWindow(advertised) ?? nativeFor(id)?.contextWindow ??
      (config.model.id === id ? positiveWindow(config.model.contextWindow) : undefined) ?? defaultContextWindow
  }
  const model: PiConfig['model'] = { ...config.model, cost: costFor(defaultId), contextWindow: contextWindowFor(defaultId),
    ...(defaultId !== config.model.id && { id: defaultId, name: defaultId,
      input: catalogModels.find(item => item.id === defaultId)?.input ?? ['text'] }) }
  if (!('accountId' in config)) return { ...config, model, costFor, contextWindowFor }
  const session = subscriptionSession(await codexAuth())
  if (session.accountId !== config.accountId) throw new Error('Codex 登录账号已切换，请重新导入配置。')
  return { ...config, model, costFor, contextWindowFor, key: session.token }
}
