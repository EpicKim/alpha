import { mkdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises'
import { randomUUID } from 'node:crypto'
import { join } from 'node:path'
import { reasoningEfforts, type ReasoningEffort } from '../shared/types.js'
import { dataDirectory } from './paths.js'
import { modelsDevSnapshot } from './models-dev-snapshot.js'

type Provider = { api: string; models: Record<string, string[]> }
type Catalog = Record<string, Provider>
const makers = ['openai', 'anthropic', 'google', 'deepseek', 'moonshotai', 'zai', 'mistral', 'xai', 'minimax']
let catalog = modelsDevSnapshot as Catalog

function record(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {}
}

// Compact models.dev's catalog before saving it. An entry without effort values
// is retained: a vendor's explicit toggle-only model must not borrow levels.
export function compactModelsDev(value: unknown): Catalog {
  const out: Catalog = Object.create(null)
  for (const [id, providerValue] of Object.entries(record(value))) {
    const provider = record(providerValue)
    const models: Record<string, string[]> = Object.create(null)
    for (const [modelId, value] of Object.entries(record(provider.models))) {
      const model = record(value)
      const options = Array.isArray(model.reasoning_options) ? model.reasoning_options : []
      const effort = options.map(record).find(option => option.type === 'effort')
      models[modelId] = Array.isArray(effort?.values) ? effort.values.filter((v): v is string => typeof v === 'string') : []
    }
    out[id] = { api: typeof provider.api === 'string' ? provider.api : '', models }
  }
  if (!Object.keys(out).length || !out.openai || !Object.keys(out.openai.models).length) throw new Error('Invalid models.dev catalog')
  return out
}

function providerFor(baseUrl: string, data: Catalog): string | undefined {
  const normalized = baseUrl.replace(/\/+$/, '')
  if (!normalized) return undefined
  if (normalized === 'https://api.openai.com/v1') return 'openai'
  if (normalized === 'https://api.anthropic.com') return 'anthropic'
  const matches = Object.entries(data).filter(([, p]) => p.api && p.api.replace(/\/+$/, '') === normalized)
  return matches.length === 1 ? matches[0][0] : undefined
}

// Magpie's snapshotDate: a date a vendor dates a snapshot of a model by.
function snapshotDate(value: string): boolean {
  if (!/^[0-9]+$/.test(value)) return false
  if (value.length === 8) return value.startsWith('20')
  if (value.length !== 6) return false
  const year = Number(value.slice(0, 2)), month = Number(value.slice(2, 4)), day = Number(value.slice(4, 6))
  return year >= 23 && year <= 39 && month >= 1 && month <= 12 && day >= 1 && day <= 31
}

// Magpie's SameModel: the spelling vendors agree on, so a relay that lists its
// display name ("GPT-6 Sol"), a vendor prefix ("anthropic/sonnet"), a dot for a
// version ("deepseek-v4.1") or a snapshot date still finds its catalog entry.
function sameModel(id: string): string {
  let key = id.trim().toLowerCase()
  const slash = key.lastIndexOf('/')
  if (slash >= 0) key = key.slice(slash + 1)
  key = key.replace(/[\s\p{Zs}_-]+/gu, '-').replace(/^-+|-+$/g, '')
  key = key.replace(/(?<=[0-9])[.p](?=[0-9])/g, '-')
  const cut = Math.max(key.lastIndexOf('-'), key.lastIndexOf('@'))
  return cut > 0 && snapshotDate(key.slice(cut + 1)) ? key.slice(0, cut) : key
}

const indexes = new WeakMap<Catalog, Map<string, Map<string, string[]>>>()

// Each provider's models by SameModel, so both sides of a lookup agree on a
// spelling. The first key of a collision wins, as models.dev lists aliases apart.
function indexOf(data: Catalog): Map<string, Map<string, string[]>> {
  const indexed = indexes.get(data)
  if (indexed) return indexed
  const index = new Map<string, Map<string, string[]>>()
  for (const [id, provider] of Object.entries(data)) {
    const models = new Map<string, string[]>()
    for (const [model, levels] of Object.entries(provider.models)) {
      const key = sameModel(model)
      if (key && !models.has(key)) models.set(key, levels)
    }
    index.set(id, models)
  }
  indexes.set(data, index)
  return index
}

// Like Magpie, prefer the vendor's entry, then borrow the makers' spelling of
// the same model. A known vendor's entry with no effort levels is authoritative.
export function modelsDevEfforts(baseUrl: string, model: string, data: Catalog = catalog): ReasoningEffort[] | undefined {
  const index = indexOf(data)
  const key = sameModel(model)
  const provider = key ? providerFor(baseUrl, data) : undefined
  const own = provider ? index.get(provider)?.get(key) : undefined
  if (own) return reasoningEfforts.filter(level => own.includes(level))
  const candidates = makers.flatMap(id => {
    const levels = index.get(id)?.get(key)
    return levels ? [reasoningEfforts.filter(level => levels.includes(level))] : []
  })
  if (!candidates.length || candidates.some(levels => levels.join(',') !== candidates[0].join(','))) return undefined
  return candidates[0]
}

function compactCache(value: unknown): Catalog {
  const input = record(value)
  const out: Catalog = Object.create(null)
  for (const [id, value] of Object.entries(input)) {
    const provider = record(value)
    if (typeof provider.api !== 'string' || !provider.models || typeof provider.models !== 'object' || Array.isArray(provider.models))
      throw new Error('Invalid models.dev cache')
    const models: Record<string, string[]> = Object.create(null)
    for (const [model, levels] of Object.entries(provider.models)) {
      if (!Array.isArray(levels) || !levels.every(level => typeof level === 'string')) throw new Error('Invalid models.dev cache')
      models[model] = levels
    }
    out[id] = { api: provider.api, models }
  }
  if (!out.openai || !Object.keys(out.openai.models).length) throw new Error('Invalid models.dev cache')
  return out
}

async function boundedText(response: Response): Promise<string> {
  if (!response.body) throw new Error('Empty catalog')
  const reader = response.body.getReader()
  const chunks: Uint8Array[] = []
  let size = 0
  try {
    for (;;) {
      const { value, done } = await reader.read()
      if (done) break
      size += value.byteLength
      if (size > 32 * 1024 * 1024) throw new Error('Catalog too large')
      chunks.push(value)
    }
    return Buffer.concat(chunks).toString('utf8')
  } finally { await reader.cancel().catch(() => {}) }
}

// Startup loads the last successful copy immediately. Network refresh is
// anonymous, asynchronous, bounded, and never blocks provider import.
export async function startModelsDevCatalog() {
  const path = join(dataDirectory(), 'models-dev.json')
  let validCache = false
  try {
    const saved = record(JSON.parse(await readFile(path, 'utf8')))
    if (saved.version === 1) { catalog = compactCache(saved.providers); validCache = true }
  } catch { /* bundled snapshot */ }
  const refresh = async () => {
    try {
      const info = await stat(path).catch(() => undefined)
      if (validCache && info && Date.now() - info.mtimeMs < 24 * 60 * 60 * 1000) return
      const response = await fetch('https://models.dev/api.json', { signal: AbortSignal.timeout(12000) })
      if (!response.ok) { await response.body?.cancel(); return }
      if (Number(response.headers.get('content-length')) > 32 * 1024 * 1024) { await response.body?.cancel(); return }
      const text = await boundedText(response)
      const next = compactModelsDev(JSON.parse(text))
      await mkdir(dataDirectory(), { recursive: true, mode: 0o700 })
      const temp = `${path}.${randomUUID()}.tmp`
      try {
        await writeFile(temp, JSON.stringify({ version: 1, providers: next }), { flag: 'wx', mode: 0o600 })
        await rename(temp, path)
        catalog = next
        validCache = true
      } finally { await rm(temp, { force: true }) }
    } catch { /* keep last successful catalog or bundled snapshot */ }
  }
  void refresh()
  const timer = setInterval(() => void refresh(), 24 * 60 * 60 * 1000)
  timer.unref()
}
