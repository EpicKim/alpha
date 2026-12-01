import { isCustomSource, type ImageRoute } from '../shared/types.js'
import { codexImageGateway, readCatalog, rememberImageSource } from './agents-config.js'
import { resolveAutoImageRoute } from './image-auto.js'

type Catalog = Awaited<ReturnType<typeof readCatalog>>

export function canOfferImageTool(catalog: Catalog) {
  return !catalog.imageOff && catalog.configs.some(p =>
    p.source === 'codex' ||
    (isCustomSource(p.source) && p.model.api !== 'anthropic-messages'))
}

export async function automaticImageRoute(catalog: Catalog): Promise<ImageRoute | undefined> {
  const codex = catalog.configs.find(p => p.source === 'codex' && p.model.api === 'openai-codex-responses')
  const gateway = await codexImageGateway(catalog)
  const configs = gateway ? [...catalog.configs, { source: 'codex-image' as const, key: gateway.key,
    model: { api: 'openai-responses', baseUrl: gateway.baseUrl, headers: gateway.headers, id: '' }, importedModels: [] }] : catalog.configs
  if (codex && (catalog.imageHeld === 'codex' || (!gateway && !catalog.imageHeld))) return { source: 'codex', model: 'gpt-image-2' }
  const route = await resolveAutoImageRoute(configs, catalog.imageHeld)
  return route ?? (codex ? { source: 'codex', model: 'gpt-image-2' } : undefined)
}

export async function currentImageRoute(catalog: Catalog) {
  if (catalog.imageOff) return
  if (catalog.imageRoute) return catalog.imageRoute
  const route = await automaticImageRoute(catalog)
  if (route && route.source !== catalog.imageHeld) await rememberImageSource(route.source)
  return route
}
