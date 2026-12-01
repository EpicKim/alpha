import { createHash, randomUUID } from 'node:crypto'
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { isCustomSource, type ImageRoute, type SourceId } from '../shared/types.js'
import { dataDirectory } from './paths.js'

type Table = Record<string, unknown>
export type ImageCandidate = { id: string; cost?: number; released?: number }
type ImageListing = { fetchedAt?: number; candidates: ImageCandidate[]; excluded: string[] }
type Config = { source: SourceId | 'codex-image'; key?: string; model: { api: string; baseUrl: string; id: string; headers?: Record<string, string> }; importedModels: readonly { id: string }[] }

function imagesFamily(id: string) {
  const name = id.toLowerCase().split('/').at(-1)!
  return !/(video|(?:^|[-_.])(i2v|t2v|sora|seedance)(?:[-_.\d]|$))/.test(name) &&
    /^(gpt-image|chatgpt-image|dall-e|imagen|grok-imagine-image|qwen-image|wanx|seedream|cogview|flux|stable-diffusion|sdxl|kolors|hidream|sensenova-u1|hy-image|h3-image)(?:[-_.\d]|$)/.test(name)
}

function number(value: unknown) {
  if (typeof value !== 'number' && !(typeof value === 'string' && value.trim())) return
  const n = Number(value)
  return Number.isFinite(n) && n >= 0 ? n : undefined
}

function date(value: unknown) {
  if (typeof value === 'number' && Number.isFinite(value) && value > 0) return value < 1e12 ? value * 1000 : value
  if (typeof value === 'string' && /^\d{4}-\d\d-\d\d/.test(value)) return number(Date.parse(value))
}

export function imageCandidate(id: string, metadata: Table = {}): ImageCandidate | undefined {
  const endpoints = metadata.supported_endpoints
  if (Array.isArray(endpoints)) {
    if (!endpoints.some(e => typeof e === 'string' && /(?:^|\/)images\/generations\/?$/.test(e))) return
  } else {
    const modalities = metadata.modalities as Table | undefined
    const output = modalities?.output ?? modalities?.output_modalities ?? metadata.output_modalities
    if (Array.isArray(output) && output.length && !output.includes('image')) return
    if (metadata.kind === 'video' || metadata.type === 'video') return
    const imageOnly = Array.isArray(output) && output.length === 1 && output[0] === 'image'
    if (!imagesFamily(id) && metadata.kind !== 'image' && metadata.type !== 'image' && !imageOnly) return
  }
  const price = (metadata.magpie_price ?? metadata.price) as Table | null | undefined
  const input = number(price?.input), output = number(price?.output)
  const pricing = metadata.pricing as Table | undefined
  const prompt = number(pricing?.prompt), completion = number(pricing?.completion)
  // OpenRouter quotes per token, Magpie quotes per million tokens.
  const cost = input !== undefined && output !== undefined ? number(input + output) :
    prompt !== undefined && completion !== undefined ? number((prompt + completion) * 1_000_000) : undefined
  const released = date(metadata.released) ?? date(metadata.release_date) ?? date(metadata.created) ?? date(id.match(/\d{4}-\d\d-\d\d$/)?.[0])
  return { id, cost, released }
}

function cachePath(protocol: string, base: string, key: string) {
  const hash = createHash('sha256').update(JSON.stringify([protocol, base.replace(/\/+$/, ''), key])).digest('hex')
  return join(dataDirectory(), 'image-models', hash + '.json')
}

export async function cacheImageListing(protocol: string, base: string, key: string, listing: ImageListing) {
  const path = cachePath(protocol, base, key)
  const tmp = path + '.' + randomUUID()
  await mkdir(dirname(path), { recursive: true, mode: 0o700 })
  try {
    await writeFile(tmp, JSON.stringify({ ...listing, fetchedAt: Date.now() }), { mode: 0o600, flag: 'wx' })
    await rename(tmp, path)
  } finally { await rm(tmp, { force: true }) }
}

function generation(id: string) {
  const name = id.toLowerCase().split('/').at(-1)!
  if (/^(dall-e|chatgpt-image)/.test(name)) return [0, 0, 0]
  const match = /^gpt-image-(\d+)(?:\.(\d+))?/.exec(name)
  if (match) return [+match[1], Number(match[2] ?? 0), name.includes('mini') ? 0 : name.includes('flare') ? 1 : 2]
}
function compareGen(a: number[], b: number[]) { return a[0] - b[0] || a[1] - b[1] || a[2] - b[2] }

const pending = new Map<string, Promise<ImageListing | undefined>>()
const retryAfter = new Map<string, number>()
async function discover(path: string, api: 'openai-completions' | 'openai-responses', base: string, key: string, headers?: Record<string, string>) {
  if ((retryAfter.get(path) ?? 0) > Date.now()) return
  const running = pending.get(path)
  if (running) return running
  const request = (async () => {
    // The settings lookup and runtime share validation, result limits and disk cache.
    const { lookupProviderModels } = await import('./agents-config.js')
    return (await lookupProviderModels(api, new URL(base), key, undefined, headers)).imageListing
  })().catch(() => { retryAfter.set(path, Date.now() + 60_000); return undefined }).finally(() => pending.delete(path))
  pending.set(path, request)
  return request
}

export async function resolveAutoImageRoute(configs: readonly Config[], heldSource?: ImageRoute['source']): Promise<ImageRoute | undefined> {
  const providers = await Promise.all(configs.map(async ({ source, model, importedModels, key }) => {
    const api = model.api
    if ((!isCustomSource(source) && source !== 'codex-image') || !key || (api !== 'openai-completions' && api !== 'openai-responses')) return
    const path = cachePath(api, model.baseUrl, key)
    const cached = await readFile(path, 'utf8').then(text => JSON.parse(text)).catch(() => undefined)
    const listing: ImageListing | undefined = Array.isArray(cached?.candidates) && Array.isArray(cached.excluded) ? cached : undefined
    const saved = [model.id, ...importedModels.map(m => m.id)].flatMap(id => imageCandidate(id) ?? [])
    const offered = (list?: ImageListing) => {
      const models = new Map(list?.candidates.map(c => [c.id, c]))
      for (const c of saved) if (!models.has(c.id) && !list?.excluded.includes(c.id)) models.set(c.id, c)
      return [...models.values()].map(c => ({ ...c, source, gen: generation(c.id) }))
    }
    const candidates = offered(listing)
    const refresh = () => discover(path, api, model.baseUrl, key, model.headers)
    if ((listing || candidates.length) && Date.now() - (listing?.fetchedAt ?? 0) > 24 * 3600_000) void refresh()
    return { source, candidates, cold: !listing && !candidates.length ? async () => offered(await refresh()) : undefined }
  }))
  let candidates = providers.flatMap(p => p?.candidates ?? [])
  const waitForCold = !candidates.length
  for (const found of await Promise.all(providers.map(p => {
    if (!p?.cold) return []
    const discovery = p.cold()
    return waitForCold || p.source === heldSource ? discovery : []
  }))) candidates.push(...found)
  const family = candidates.filter(c => c.gen).sort((a, b) => compareGen(b.gen!, a.gen!))
  const familyCost = family.find(c => c.cost !== undefined)?.cost
  candidates = candidates.filter(c => !c.gen || !compareGen(c.gen, family[0].gen!))
  if (candidates.some(c => c.source === heldSource)) candidates = candidates.filter(c => c.source === heldSource)
  const cost = (c: typeof candidates[number]) => c.cost ?? (c.gen ? familyCost : undefined) ?? Infinity
  candidates.sort((a, b) => cost(a) - cost(b) || (b.released ?? 0) - (a.released ?? 0))
  const best = candidates[0]
  return best && { source: best.source, model: best.id }
}
