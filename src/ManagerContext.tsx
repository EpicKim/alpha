import { getLanguage, t } from './locale'
import { useEffect, useState, type CSSProperties } from 'react'
import { Box, ChevronDown, Grid3X3, Layers3, MoveDiagonal2, PanelsTopLeft } from 'lucide-react'
import { reportedCache, type ReplyContext, type ContextCache, type ContextItem, type ContextKind, type ContextSnapshot } from '../shared/context-window'
import type { Run, SubagentRun } from '../shared/types'
import { workflowSubagentAlias } from '../shared/agent-alias'
import type { ManagerChat } from '../shared/manager'
import { usePanelExpansion, WorkspacePanel } from './WorkspacePanel'
import { PreviewModal } from './ui'
import './manager-context.css'

const parts = {
  system: [() => t('系统提示词', 'System prompt'), '#8956e7'], tools: [() => t('工具', 'Tools'), '#249cdb'], skills: [() => t('技能', 'Skills'), '#65778d'],
  memory: [() => t('记忆', 'Memory'), '#e59618'], files: [() => t('文件', 'Files'), '#30ae7f'], results: [() => t('工具结果', 'Tool results'), '#ee6521'],
  chat: [() => t('会话内容', 'Conversation'), '#6252dc'], free: [() => t('剩余空间', 'Free space'), '#a6abb4'],
} as const
type Kind = keyof typeof parts
const kinds = Object.keys(parts) as Kind[]
const format = new Intl.NumberFormat('en', { notation: 'compact', maximumFractionDigits: 1 })
const num = (n: number) => format.format(n)
const color = (kind: Kind) => ({ '--part': parts[kind][1] }) as CSSProperties
const percent = (s: ContextSnapshot) => s.capacity > 0 ? Math.round(100 * s.used / s.capacity) + '%' : '—'
function windowReading(history: ReplyContext[]) {
  let snapshot: ContextSnapshot | undefined
  for (let i = history.length - 1; i >= 0; i--) {
    const record = history[i]
    snapshot ??= record.latest
    const current = reportedCache(record.latest)
    const cache = current ?? record.previousCache
    if (cache) return { snapshot, cache, previous: snapshot !== record.latest || !current }
  }
  return { snapshot, cache: undefined, previous: false }
}

function cachePercent(cache: ContextCache) {
  return (100 * cache.cacheRead / cache.used).toFixed(2) + '%'
}
const totals = (s: ContextSnapshot) => {
  const groups: Partial<Record<Kind, number>> = { free: Math.max(0, s.capacity - s.used) }
  for (const item of s.items) groups[item.kind] = (groups[item.kind] ?? 0) + item.tokens
  return groups
}

interface Tile { name: string; tokens: number; kind: Kind; entries?: ContextItem[] }
type Inspect = (tile: Tile) => void
interface Rect { x: number; y: number; w: number; h: number }

// Split at the closest half of the token weight, along the longer side of the rectangle.
function layout(items: Tile[], rect: Rect): (Tile & Rect)[] {
  if (!items.length) return []
  if (items.length === 1) return [{ ...rect, ...items[0] }]
  const total = items.reduce((sum, item) => sum + item.tokens, 0)
  let split = 1, weight = items[0].tokens
  while (split < items.length - 1 && Math.abs(total / 2 - weight - items[split].tokens) < Math.abs(total / 2 - weight)) {
    weight += items[split++].tokens
  }
  const fraction = weight / total
  const first = { ...rect }, rest = { ...rect }
  if (rect.w >= rect.h) { first.w *= fraction; rest.x += first.w; rest.w -= first.w }
  else { first.h *= fraction; rest.y += first.h; rest.h -= first.h }
  return [...layout(items.slice(0, split), first), ...layout(items.slice(split), rest)]
}

function WindowMap({ snapshot, grid = false, mini = false, inspect }: { snapshot: ContextSnapshot; grid?: boolean; mini?: boolean; inspect: Inspect }) {
  const groups = totals(snapshot)
  const blocks = kinds.filter(kind => groups[kind]).map(kind => ({ kind, name: parts[kind][0](), tokens: groups[kind]! }))
  const scale = Math.max(snapshot.capacity, snapshot.used, 1)
  if (grid) {
    let sum = 0, at = 0
    const items = blocks.flatMap((block): Tile[] => block.kind === 'free' ? [block] : snapshot.items.filter(item => item.kind === block.kind && item.tokens > 0))
    return <div className="ctx-grid" aria-label={t('上下文占用网格', 'Context usage grid')}>{items.flatMap(block => {
      sum += block.tokens
      const end = Math.round(sum / scale * 400)
      const title = block.name + ' · ' + num(block.tokens) + ' token'
      const cells = Array.from({ length: end - at }, (_, index) => block.kind === 'free'
        ? <i key={at + index} data-kind="free" title={title} />
        : <button key={at + index} data-kind={block.kind} type="button" tabIndex={index === 0 ? 0 : -1}
          style={color(block.kind)} title={title} aria-label={title} onClick={() => inspect(block)} />)
      at = end
      return cells
    })}</div>
  }
  const width = mini ? 280 : 1100, height = mini ? 42 : 230
  const usedWidth = width * (snapshot.used / scale)
  const regions = layout(blocks.filter(b => b.kind !== 'free'), { x: 0, y: 0, w: usedWidth, h: height })
  if (groups.free) regions.push({ kind: 'free', name: t('剩余空间', 'Free space'), tokens: groups.free, x: usedWidth, y: 0, w: width - usedWidth, h: height })
  return <div className={'ctx-map' + (mini ? ' mini' : '')} aria-label={t('上下文占用分布', 'Context usage distribution')}>{regions.flatMap(region => {
    const entries = snapshot.items.filter(item => item.kind === region.kind && item.tokens > 0)
    const tiles: Tile[] = []
    if (!mini && region.w * region.h >= 3600) {
      const visible = entries.filter(item => item.tokens / region.tokens * region.w * region.h >= 1950).slice(0, 8)
      const extra = entries.filter(item => !visible.includes(item))
      tiles.push(...visible)
      if (extra.length === 1) tiles.push(extra[0])
      else if (extra.length) tiles.push({ kind: region.kind, name: t('另外 ', 'Another ') + extra.length + t(' 项', ' items'), tokens: extra.reduce((sum, i) => sum + i.tokens, 0), entries: extra })
    }
    const laid = layout(tiles, region)
    const readable = laid.length && laid.every(r => r.w >= 26 && r.h >= 15)
    return (readable ? laid : [{ ...region, entries }]).map(tile => {
      const suffix = tile.kind === 'free' ? Math.round(100 * tile.tokens / snapshot.capacity) + '%' : parts[tile.kind][0]()
      const note = tile.name === suffix ? num(tile.tokens) : num(tile.tokens) + ' · ' + suffix
      const label = 'count' in tile && typeof tile.count === 'number' && tile.count > 1 && tile.kind !== 'chat' ? tile.name + ' ×' + tile.count : tile.name
      const Tag = tile.kind === 'free' ? 'div' : 'button'
      return <Tag key={tile.kind + '/' + tile.name} className="ctx-tile" data-kind={tile.kind}
        type={Tag === 'button' ? 'button' : undefined} aria-label={label + ' · ' + note}
        onClick={Tag === 'button' ? () => inspect(tile) : undefined}
        title={label + ' · ' + note} style={{ ...color(tile.kind), left: tile.x / width * 100 + '%', top: tile.y / height * 100 + '%',
          width: tile.w / width * 100 + '%', height: tile.h / height * 100 + '%' }}>
        {!mini && tile.w >= 45 && tile.h >= 22 && <b>{label}</b>}
        {!mini && tile.w >= 45 && tile.h >= 48 && <small>{note}</small>}
      </Tag>
    })
  })}</div>
}

function Trend({ values, count }: { values: number[]; count: number }) {
  const series = values.slice(-64)
  const max = Math.max(1, ...series)
  const points = series.map((n, i) => [series.length === 1 ? 99 : 1 + 98 * i / (series.length - 1), 24 - 21 * n / max])
  const path = points.map(([x, y]) => x + ',' + y).join(' ')
  return <footer className="ctx-trend"><span>{t('本会话', 'This chat')}</span>
    <svg viewBox="0 0 100 26" preserveAspectRatio="none" role="img" aria-label={t('最近 ', 'Context usage for the last ') + series.length + t(' 次请求的上下文用量', ' requests')}>
      <polygon points={points[0][0] + ',26 ' + path + ' ' + points.at(-1)![0] + ',26'} />
      <polyline points={path} />
      {series.length === 1 && <line x1="98" x2="100" y1={points[0][1]} y2={points[0][1]} />}
    </svg><span>{count}{t(' 次请求', ' requests')}</span></footer>
}

function prefixNote(change: NonNullable<ContextSnapshot['prefixChange']>) {
  if (typeof change === 'number') return t(`第 ${change} 条输入发生变化`, `Input item ${change} changed`)
  return {
    route: t('模型或账号已切换', 'Model or account changed'),
    system: t('系统提示词已变化', 'System prompt changed'),
    tools: t('工具定义已变化', 'Tool definitions changed'),
    settings: t('请求设置已变化', 'Request settings changed'),
    unchanged: t('与上次请求前缀一致', 'Previous input prefix preserved'),
  }[change]
}

function ContextDetails({ snapshot, history, cache, previous, inspect }: {
  snapshot: ContextSnapshot; history: ReplyContext[]; cache?: ContextCache; previous: boolean; inspect: Inspect
}) {
  const [requestedFilter, setFilter] = useState<ContextKind | 'all'>('all')
  const [grid, setGrid] = useState(false)
  const [showAll, setShowAll] = useState(false)
  const groups = totals(snapshot)
  const available = kinds.filter((kind): kind is ContextKind => kind !== 'free' && !!groups[kind])
  const filter = requestedFilter !== 'all' && available.includes(requestedFilter) ? requestedFilter : 'all'
  const items = snapshot.items.filter(item => item.tokens > 0 && (filter === 'all' || item.kind === filter))
  const fill = snapshot.used / snapshot.capacity
  const cacheNote = cache ? (previous ? t('上次请求 · ', 'Previous request · ') : '') + num(cache.cacheRead) + t(' 来自缓存 · ', ' cached · ') + num(cache.used - cache.cacheRead) + t(' 新增', ' new') : t('尚无用量回报', 'No usage data yet')
  const select = (value: typeof filter) => { setFilter(value); setShowAll(false) }
  function row(item: ContextItem) {
    return <li key={item.kind + '/' + item.name} style={color(item.kind)}><button type="button" onClick={() => inspect(item)}><i className="ctx-dot" />
      <span title={item.name}>{item.name}</span>{item.count > 1 && <small>×{item.count}</small>}
      <i className="ctx-row-bar"><i style={{ width: item.tokens / Math.max(items[0]?.tokens ?? 0, 1) * 100 + '%' }} /></i>
      <b>{num(item.tokens)}</b></button></li>
  }
  return <div className="ctx-details">
    <div className="ctx-metrics">
      <div><label>{t('已用上下文 ', 'Context used ')}<em data-health={fill >= .9 ? 'high' : fill >= .75 ? 'medium' : 'low'}>{fill >= .9 ? t('接近上限', 'Near capacity') : fill >= .75 ? t('渐满', 'Filling up') : t('健康', 'Healthy')}</em></label>
        <strong>{num(snapshot.used)}</strong><span title={t('当前请求配置的上下文窗口', 'Context window configured for this request')}> / {num(snapshot.capacity)} token</span>
        <p>{t('已用 ', 'Used ')}{percent(snapshot)}{t(' · 剩余 ', ' · remaining ')}{num(groups.free!)} token</p></div>
      <div className={previous ? 'ctx-previous-cache' : undefined}><label>{t('提示词缓存', 'Prompt cache')}</label><strong>{cache ? cachePercent(cache) : '—'}</strong>{cache && <span>{t(' 命中', ' hit rate')}</span>}
        <div className="ctx-cache-track"><i style={{ width: cache ? cachePercent(cache) : '0%' }} /></div>
        <p>{cacheNote}</p>{!previous && snapshot.prefixChange && <p>{prefixNote(snapshot.prefixChange)}</p>}</div>
    </div>
    <WindowMap snapshot={snapshot} grid={grid} inspect={inspect} />
    <div className="ctx-map-footer"><div className="ctx-legend">{kinds.filter(k => groups[k]).map(k => <span key={k} style={color(k)}>
      <i className="ctx-dot" />{parts[k][0]()} <small>{num(groups[k]!)}</small></span>)}</div>
      <div className="ctx-segment">{([false, true] as const).map(value => <button key={String(value)} aria-label={value ? t('网格图', 'Grid view') : t('矩形图', 'Treemap')}
        aria-pressed={grid === value} onClick={() => setGrid(value)}>{value ? <Grid3X3 size={15} /> : <PanelsTopLeft size={15} />}</button>)}</div></div>
    <section className="ctx-list"><header><strong>{t('内容明细', 'Content breakdown')}</strong><small>{t('按占比估算', 'Estimated share')}</small>
      <div className="ctx-segment">{(['all', ...available] as const).map(k => <button key={k} aria-pressed={filter === k}
        onClick={() => select(k)}>{k === 'all' ? t('全部', 'All') : parts[k][0]()}</button>)}</div></header>
      <ul>{(showAll ? items : items.slice(0, 8)).map(row)}</ul>
      {items.length > 8 && <button className="ctx-link" onClick={() => setShowAll(!showAll)}>{showAll ? t('收起明细', 'Show less') : t('显示全部 ', 'Show all ') + items.length + t(' 项', ' items')}</button>}
    </section>
    <Trend values={history.flatMap(h => h.trend)} count={history.reduce((sum, h) => sum + h.requests, 0)} />
  </div>
}

function ItemText({ chatId, detailId, item }: { chatId: string; detailId?: string; item: ContextItem }) {
  const [body, setBody] = useState<string[]>()
  const [error, setError] = useState('')
  useEffect(() => {
    if (!detailId) return
    const controller = new AbortController()
    const query = new URLSearchParams({ kind: item.kind, name: item.name })
    async function load() {
      try {
        const response = await fetch('/api/manager/chats/' + encodeURIComponent(chatId) + '/context/' + detailId + '?' + query, { signal: controller.signal })
        if (!response.ok) throw new Error(response.status === 404 ? t('这次请求的原文已不可用。', 'The original text of this request is no longer available.') : t('读取原文失败。', 'Could not load the original text.'))
        const text: string[] = await response.json()
        if (!controller.signal.aborted) setBody(text)
      } catch (cause) {
        if (!controller.signal.aborted) setError(cause instanceof Error ? cause.message : t('读取原文失败。', 'Could not load the original text.'))
      }
    }
    void load()
    return () => controller.abort()
  }, [chatId, detailId, item.kind, item.name])
  if (!body) return <p className="ctx-text-status">{detailId ? error || t('读取中…', 'Loading…') : t('这次请求只保留了用量记录。', 'Only usage data was kept for this request.')}</p>
  return <>{body.map((text, index) => <pre key={index} className="ctx-item-text">{text}</pre>)}</>
}

function ItemDetail({ tile, snapshot, chatId, close }: { tile: Tile; snapshot: ContextSnapshot; chatId: string; close: () => void }) {
  const entries = tile.entries ?? snapshot.items.filter(item => item.kind === tile.kind && item.name === tile.name)
  const [expanded, setExpanded] = useState<string | undefined>(entries[0]?.name)
  const share = new Intl.NumberFormat(getLanguage(), { style: 'percent', maximumSignificantDigits: 3 }).format(tile.tokens / Math.max(1, snapshot.capacity))
  return <PreviewModal title={tile.name} headingAside={<span className="ctx-meta">{tile.tokens.toLocaleString(getLanguage())}{t(' token · 占窗口 ', ' tokens · share of window: ')}{share}</span>} onClose={close}>
    <div className="ctx-item-details" style={color(tile.kind)}>{entries.length === 1 && entries[0].name === tile.name
      ? <ItemText chatId={chatId} detailId={snapshot.detailId} item={entries[0]} />
      : entries.map(item =>
      <section key={item.name}>
        <button type="button" aria-expanded={expanded === item.name} onClick={() => setExpanded(expanded === item.name ? undefined : item.name)}>
          <i className="ctx-dot" /><strong>{item.name}</strong>{item.count > 1 && <small>×{item.count}</small>}
          <span>{item.tokens.toLocaleString(getLanguage())} token</span><ChevronDown size={14} />
        </button>
        {expanded === item.name && <ItemText chatId={chatId} detailId={snapshot.detailId} item={item} />}
      </section>)}</div>
  </PreviewModal>
}

export function ManagerContext({ chat, runs = [] }: { chat: ManagerChat | null; runs?: Run[] }) {
  const panel = usePanelExpansion('context')
  const [details, setDetails] = useState(false)
  const [selection, setSelection] = useState<{ tile: Tile; snapshot: ContextSnapshot }>()
  const [agent, setAgent] = useState('')
  const sources = new Map<string, { name: string; history: ReplyContext[] }>()
  const mainName = t('主 Agent', 'Main agent')
  sources.set('', { name: mainName, history: [] })
  const labels = new Set([mainName])
  function addSource(id: string, name: string, record?: ReplyContext) {
    let source = sources.get(id)
    if (!source) {
      let label = name
      let suffix = 2
      while (labels.has(label)) label = `${name} (${suffix++})`
      labels.add(label)
      source = { name: label, history: [] }
      sources.set(id, source)
    }
    if (record) source.history.push(record)
  }
  let hasRunningSubagent = false
  function addHelper(helper: SubagentRun) {
    addSource(helper.subagentId, helper.agentAddress ?? helper.subagentId, helper.contextWindow)
  }
  for (const message of chat?.messages ?? []) {
    if (message.contextWindow) sources.get('')!.history.push(message.contextWindow)
    if (chat?.status === 'pending' && message.subagents?.some(helper => helper.status === 'running')) hasRunningSubagent = true
    message.subagents?.forEach(addHelper)
  }
  for (const run of runs) {
    for (const node of run.subagents) {
      if (node.status === 'running') hasRunningSubagent = true
      addSource(JSON.stringify([run.id, node.subagentId]), workflowSubagentAlias(node), node.contextWindow)
      node.subagents?.forEach(addHelper)
    }
  }
  useEffect(() => {
    if (!hasRunningSubagent) setAgent('')
  }, [hasRunningSubagent])
  const selected = hasRunningSubagent && sources.has(agent) ? agent : ''
  const history = sources.get(selected)!.history
  const picker = hasRunningSubagent && <label className="ctx-agent-picker" title={sources.get(selected)!.name}>
    <span aria-hidden="true">{sources.get(selected)!.name}</span><ChevronDown size={12} aria-hidden="true" />
    <select className="ctx-agent" aria-label={t('选择 Agent', 'Select agent')} value={selected} onChange={event => setAgent(event.target.value)}>
      {Array.from(sources, ([id, source]) => <option key={id} value={id}>{source.name}</option>)}
    </select>
  </label>
  const { snapshot, cache, previous } = windowReading(history)
  const groups = snapshot && totals(snapshot)
  const inspect: Inspect = tile => { if (snapshot) setSelection({ tile, snapshot }) }
  return <WorkspacePanel className="mgr-context" label={t('上下文', 'Context')} icon={Layers3} {...panel}>
    <div className="ctx-summary">
      {snapshot ? <><div className="ctx-summary-heading"><strong>{num(snapshot.used)}</strong><span title={t('当前请求配置的上下文窗口', 'Context window configured for this request')}> / {num(snapshot.capacity)} token</span>
          <em>{snapshot.measured ? '' : t('约 ', 'About ')}{percent(snapshot)}</em></div>
        <WindowMap snapshot={snapshot} mini inspect={inspect} />
        <div className="ctx-summary-legend">{kinds.filter(k => k !== 'free' && groups?.[k])
          .sort((a, b) => groups![b]! - groups![a]!).slice(0, 2).map(k =>
            <span key={k} style={color(k)}><i className="ctx-dot" />{parts[k][0]()}</span>)}</div></>
        : <small className="ctx-quiet">{t('下一次模型请求后显示用量', 'Usage appears after the next model request')}</small>}
      <div className="ctx-summary-foot"><small>{cache ? (previous ? t('上次请求命中 ', 'Previous cache hit rate ') : t('缓存命中 ', 'Cache hit rate ')) + cachePercent(cache) : snapshot?.model ?? t('暂无上下文记录', 'No context data yet')}</small>
        {picker}
        <button type="button" className="ctx-expand" title={t('展开上下文', 'Expand context')} aria-label={t('展开上下文', 'Expand context')} aria-haspopup="dialog" onClick={() => setDetails(true)}>
          <MoveDiagonal2 size={14} aria-hidden="true" />
        </button></div>
    </div>
    {details && <PreviewModal title={t('上下文窗口', 'Context window')} headingAside={<>{picker}{snapshot && <div className="ctx-meta"><Box size={14} />
      <span>{snapshot.model}</span><small data-measured={snapshot.measured}>{snapshot.measured ? t('已计数', 'Measured') : t('估算', 'Estimated')}</small></div>}</>} onClose={() => setDetails(false)}>
      {snapshot && chat ? <ContextDetails key={selected} snapshot={snapshot} history={history} cache={cache} previous={previous} inspect={inspect} /> : <p className="ctx-empty">{t('下一次模型请求后，这里会显示上下文用量和内容分布。', 'Context usage and content distribution will appear after the next model request.')}</p>}
    </PreviewModal>}
    {selection && chat && <ItemDetail {...selection} chatId={chat.id} close={() => setSelection(undefined)} />}
  </WorkspacePanel>
}
