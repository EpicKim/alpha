export type ContextKind = 'system' | 'tools' | 'skills' | 'memory' | 'files' | 'results' | 'chat'

export interface ContextItem {
  kind: ContextKind
  name: string
  tokens: number
  count: number
}

export interface ContextSnapshot {
  detailId?: string
  model: string
  capacity: number
  used: number
  measured: boolean
  cacheRead?: number
  prefixChange?: 'route' | 'system' | 'tools' | 'settings' | 'unchanged' | number
  items: ContextItem[]
}

export interface ContextCache {
  used: number
  cacheRead: number
}

export function reportedCache(snapshot: ContextSnapshot): ContextCache | undefined {
  if (snapshot.measured && snapshot.cacheRead !== undefined && snapshot.used > 0)
    return { used: snapshot.used, cacheRead: snapshot.cacheRead }
}

export interface ReplyContext {
  previousCache?: ContextCache
  latest: ContextSnapshot
  requests: number
  trend: number[]
}

export function updateContext(previous: ReplyContext | undefined, latest: ContextSnapshot, newRequest: boolean): ReplyContext {
  const trend = previous?.trend.slice(newRequest ? -63 : 0) ?? []
  if (!newRequest) trend.pop()
  trend.push(latest.used)
  const previousCache = newRequest && previous ? reportedCache(previous.latest) ?? previous.previousCache : previous?.previousCache
  return { latest, previousCache, requests: (previous?.requests ?? 0) + Number(newRequest), trend }
}
