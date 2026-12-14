import { t } from './locale'
import { useEffect, useState } from 'react'
import { ArrowDownToLine, Cable, Check, ChevronRight, CirclePlus, Image, Laptop, Plug, RefreshCw, Search, Server, Terminal, Trash2 } from 'lucide-react'
import { isCustomSource, type CustomProviderProtocol, type Discovery, type ImageRoute, type ImageInputOverrides } from '../shared/types'
import { gatewayPresets, providerPresets, vendorPresets } from '../shared/provider-presets'
import { Form } from './forms'
import { api } from './workspace'
import { Modal } from './ui'
import './providers.css'

type Provider = NonNullable<Discovery['configs']>[number]
export interface ProviderDraft {
  name: string
  protocol: CustomProviderProtocol
  baseUrl: string
  key: string
  models: string[]
}

interface Props {
  discovery: Discovery
  updateDiscovery: (d: Discovery) => void
  configure: (id: string) => Promise<void>
  setDefault: (id: string) => Promise<void>
  saveModels: (id: string, models: string[] | undefined, imageInputOverrides?: ImageInputOverrides) => Promise<void>
  refreshModels: (id: string) => Promise<void>
  refresh: () => Promise<void>
  saveProvider: (id: string | null, draft: ProviderDraft) => Promise<void>
  removeProvider: (id: string) => Promise<void>
}

const protocols: Record<CustomProviderProtocol, string> = {
  'openai-completions': 'OpenAI Chat Completions',
  'openai-responses': 'OpenAI Responses',
  'anthropic-messages': 'Anthropic Messages',
}

function modelsOf(provider: Provider) {
  return provider.availableModels ?? [...new Set([provider.defaultModel, ...provider.importedModels.map(model => model.id)].filter(Boolean))]
}

function ProviderIcon({ source }: { source: string }) {
  const Icon = source === 'codex' ? Terminal : source === 'claude' ? Cable : source === 'claude-desktop' ? Laptop : Server
  return <span className={'provider-icon ' + (isCustomSource(source) ? 'custom' : source)}><Icon size={20} strokeWidth={1.65} /></span>
}

function ProviderEditor({ provider, onSave, onClose }: {
  provider?: Provider
  onSave: Props['saveProvider']
  onClose: () => void
}) {
  const [presetName, setPresetName] = useState('')
  function applyPreset(value: string) {
    const preset = providerPresets.find(item => item.name === value)
    setPresetName(value)
    setName(preset?.name ?? '')
    setBaseUrl(preset?.baseUrl ?? '')
    if (preset) setProtocol(preset.protocol)
    setModelIds(preset?.model ?? '')
    setKey('')
    setLookupMessage('')
  }
  const [name, setName] = useState(provider?.name ?? '')
  const [protocol, setProtocol] = useState<CustomProviderProtocol>(provider?.protocol ?? 'openai-completions')
  const [baseUrl, setBaseUrl] = useState(provider?.baseUrl ?? '')
  const [key, setKey] = useState('')
  const [modelIds, setModelIds] = useState(provider ? modelsOf(provider).join(', ') : '')
  const [saving, setSaving] = useState(false)
  const [fetching, setFetching] = useState(false)
  const [lookupMessage, setLookupMessage] = useState('')
  async function loadModels() {
    return api<{ models: string[]; truncated: boolean }>('/providers/models', 'POST', {
      source: provider?.source, protocol, baseUrl: baseUrl.trim(), key: key.trim(),
    })
  }
  async function previewModels() {
    setFetching(true)
    setLookupMessage('')
    try {
      const { models, truncated } = await loadModels()
      const current = modelIds.split(/[,，\n]/u, 1)[0]?.trim()
      const ordered = models.includes(current) ? [current, ...models.filter(id => id !== current)] : models
      setModelIds(ordered.join(', '))
      setLookupMessage(truncated ? t('已获取前 256 个模型，可编辑列表。', 'Fetched the first 256 models. You can edit the list.') : t(`已获取 ${models.length} 个模型。`, `Models fetched: ${models.length}.`))
    } catch (err) { setLookupMessage(err instanceof Error ? err.message : t('获取模型失败。', 'Could not fetch models.')) }
    finally { setFetching(false) }
  }
  let needsKey = !provider
  if (provider?.baseUrl) {
    try { needsKey = new URL(baseUrl).origin !== new URL(provider.baseUrl).origin } catch { /* URL input validates on submit. */ }
  }
  return <Modal title={provider ? t('编辑供应商', 'Edit provider') : t('添加 API 供应商', 'Add API provider')} onClose={() => { if (!saving) onClose() }}>
    <Form onClose={onClose} submitDisabled={fetching} submit={provider ? t('保存修改', 'Save changes') : t('添加供应商', 'Add provider')} onSubmit={async () => {
      let models = [...new Set(modelIds.split(/[,，\n]/u).map(id => id.trim()).filter(Boolean))]
      if (!name.trim()) throw new Error(t('请填写供应商名称。', 'Enter a provider name.'))
      if (needsKey && !key.trim()) throw new Error(t('请填写此服务地址的 API 密钥。', 'Enter the API key for this server URL.'))
      setSaving(true)
      try {
        if (!models.length) {
          const result = await loadModels()
          models = result.models
          if (result.truncated) {
            setModelIds(models.join(', '))
            throw new Error(t('模型超过 256 个，已填入前 256 个。请确认后保存。', 'More than 256 models were found. Review the first 256 before saving.'))
          }
        }
        await onSave(provider?.source ?? null, { name: name.trim(), protocol, baseUrl: baseUrl.trim(), key: key.trim(), models })
        onClose()
      } finally { setSaving(false) }
    }}>
      {!provider && <label>{t('供应商预设', 'Provider preset')}<select autoFocus disabled={fetching || saving} value={presetName} onChange={e => applyPreset(e.target.value)}>
        <option value="">{t('自定义端点', 'Custom endpoint')}</option>
        <optgroup label={t('模型厂商', 'Model providers')}>
          {vendorPresets.map(item => <option key={item.name}>{item.name}</option>)}
        </optgroup>
        <optgroup label={t('聚合平台', 'API gateways')}>
          {gatewayPresets.map(item => <option key={item.name}>{item.name}</option>)}
        </optgroup>
      </select></label>}
      <label>{t('名称', 'Name')}<input autoFocus={!!provider} required value={name} maxLength={100} onChange={e => setName(e.target.value)} placeholder={t('例如 My Relay', 'e.g. My Relay')} /></label>
      <label>{t('接口协议', 'API protocol')}<select disabled={fetching} value={protocol} onChange={e => setProtocol(e.target.value as CustomProviderProtocol)}>
        {Object.entries(protocols).map(([value, label]) => <option key={value} value={value}>{label}</option>)}
      </select></label>
      <label>{t('服务地址', 'Server URL')}<input disabled={fetching} type="url" required spellCheck={false} value={baseUrl} onChange={e => setBaseUrl(e.target.value)}
        placeholder={protocol === 'anthropic-messages' ? 'https://api.example.com' : 'https://api.example.com/v1'} /></label>
      <label>{t('API 密钥', 'API key')}<input disabled={fetching} type="password" autoComplete="new-password" required={needsKey} value={key}
        placeholder={needsKey ? t('输入此服务的 API 密钥', 'Enter the API key for this service') : t('留空以保留现有密钥', 'Leave blank to keep the current key')} onChange={e => setKey(e.target.value)} /></label>
      <label>{t('模型 ID ', 'Model IDs ')}<small>{t('第一个为默认模型', 'The first model is the default')}</small><textarea rows={2} disabled={fetching} spellCheck={false} value={modelIds}
        placeholder={t('留空自动获取，也可用逗号或换行分隔多个 ID', 'Leave blank to fetch automatically, or separate IDs with commas or line breaks')} onChange={e => setModelIds(e.target.value)} /></label>
      <div className="provider-model-lookup">
        <button className="btn compact" type="button" disabled={fetching || !baseUrl.trim() || (needsKey && !key.trim())}
          onClick={() => void previewModels()}><RefreshCw size={14} />{fetching ? t('获取中…', 'Fetching…') : t('获取模型', 'Fetch models')}</button>
        <small role="status">{lookupMessage}</small>
      </div>
    </Form>
  </Modal>
}

function ImageRouteEditor({ discovery, close, saved }: { discovery: Discovery; close: () => void; saved: (d: Discovery) => void }) {
  const [source, setSource] = useState<string>(discovery.imageOff ? 'off' : discovery.imageRoute?.source ?? 'auto')
  const [model, setModel] = useState(discovery.imageRoute?.model ?? '')
  const providers = discovery.configs?.filter(p => p.provider === 'openai-codex' || (isCustomSource(p.source) && p.protocol !== 'anthropic-messages')) ?? []
  const provider = providers.find(item => item.source === source)
  const hasCodex = discovery.configs?.some(p => p.source === 'codex')
  const [codexModels, setCodexModels] = useState<string[]>([])
  const [lookupError, setLookupError] = useState('')
  useEffect(() => {
    if (!hasCodex) return
    let active = true
    api<{ models: string[] }>('/providers/models', 'POST', { source: 'codex-image', kind: 'image' })
      .then(result => { if (active) setCodexModels(result.models) })
      .catch((error: Error) => { if (active) setLookupError(error.message) })
    return () => { active = false }
  }, [hasCodex])
  const [choices, setChoices] = useState<string[]>([])
  const [status, setStatus] = useState('')
  useEffect(() => {
    let active = true
    setChoices([])
    if (source === 'auto') {
      setStatus(t('正在选择模型…', 'Selecting a model…'))
      api<{ route?: ImageRoute }>('/providers/image-route/auto').then(({ route }) => {
        if (!active) return
        const name = route?.source === 'codex-image' ? 'Codex' : discovery.configs?.find(p => p.source === route?.source)?.name
        setStatus(route ? `${name} / ${route.model}` : t('暂无可用的生图模型。', 'No image models available.'))
      }).catch(() => { if (active) setStatus(t('无法获取自动选择结果。', 'Could not determine the automatically selected model.')) })
      return () => { active = false }
    }
    if (!provider || provider.source === 'codex') return
    setStatus(t('正在获取生图模型…', 'Fetching image models…'))
    api<{ models: string[]; truncated: boolean }>('/providers/models', 'POST', {
      source: provider.source, protocol: provider.protocol, baseUrl: provider.baseUrl, kind: 'image',
    }).then(({ models, truncated }) => {
      if (!active) return
      setChoices(models)
      if (models.length === 1) setModel(current => current || models[0])
      setStatus(truncated ? t('已检查前 256 个模型。', 'Checked the first 256 models.') : models.length ? '' : t('未识别到生图模型，可填写模型 ID。', 'No image models detected. Enter a model ID manually.'))
    }).catch((error: Error) => { if (active) setStatus(error.message) })
    return () => { active = false }
  }, [provider, source, discovery.configs])
  return <Modal title={t('生图模型', 'Image model')} onClose={close}><Form onClose={close} onSubmit={async () => {
    saved(await api<Discovery>('/providers/image-route', 'PUT', { source: source === 'off' ? null : source, model: model.trim() }))
    close()
  }}>
    <label>{t('生图路由', 'Image generation route')}<select value={source === 'codex-image' ? 'codex-image/' + model : source} onChange={e => {
      const value = e.target.value
      setSource(value.startsWith('codex-image/') ? 'codex-image' : value)
      setModel(value.startsWith('codex-image/') ? value.slice('codex-image/'.length) : '')
    }}>
      <option value="auto">{t('自动', 'Automatic')}</option>
      <option value="off">{t('关闭', 'Off')}</option>
      {providers.map(p => <option key={p.source} value={p.source}>{p.source === 'codex' ? 'Codex / gpt-image-2' : p.name}</option>)}
      {Array.from(new Set([...codexModels, ...(source === 'codex-image' && model ? [model] : [])])).map(id =>
        <option key={id} value={'codex-image/' + id}>{'Codex / ' + id}</option>)}
    </select></label>
    {lookupError && <small role="status">{lookupError}</small>}
    {source === 'auto' ? <small role="status">{status}</small> : provider?.source === 'codex' ? <small>gpt-image-2</small> : provider ? <>
      <label>{t('生图模型 ID', 'Image model ID')}<input required list="image-model-options" maxLength={256} value={model} placeholder={t('选择或填写模型 ID', 'Select or enter a model ID')} onChange={e => setModel(e.target.value)} />
        <datalist id="image-model-options">{choices.map(id => <option key={id} value={id} />)}</datalist>
      </label>
      {status && <small role="status">{status}</small>}
    </>
      : null}
  </Form></Modal>
}

type Dialog = { kind: 'image' | 'import' | 'create' } | { kind: 'details' | 'edit' | 'remove'; id: string }

export function AgentsPage({ discovery, updateDiscovery, configure, setDefault, saveModels, refreshModels, refresh, saveProvider, removeProvider }: Props) {
  const [query, setQuery] = useState('')
  const [overrideDraft, setOverrideDraft] = useState<ImageInputOverrides | null>(null)
  const [selection, setSelection] = useState<string[] | null>(null)
  const [dialog, setDialog] = useState<Dialog | null>(null)
  const [busy, setBusy] = useState('')
  const [error, setError] = useState('')
  const configs = discovery.configs ?? []
  const selected = dialog && 'id' in dialog ? configs.find(item => item.source === dialog.id) : undefined
  const search = query.trim().toLowerCase()
  const visible = configs.filter(provider =>
    [provider.name, provider.host, ...modelsOf(provider)].some(value => value?.toLowerCase().includes(search)))
  function show(next: Dialog | null) {
    setSelection(null)
    setOverrideDraft(null)
    setError('')
    setDialog(next)
  }
  function close() { if (!busy) show(null) }
  async function action(id: string, run: () => Promise<void>, dismiss = false) {
    setBusy(id)
    setError('')
    try {
      await run()
      if (dismiss) show(null)
    } catch (err) { setError(err instanceof Error ? err.message : t('操作失败，请重试。', 'The operation failed. Try again.')) }
    finally { setBusy('') }
  }
  const available = selected ? modelsOf(selected) : []
  const overrides = overrideDraft ?? selected?.imageInputOverrides ?? {}
  const checked = selection ?? selected?.enabledModels ?? available
  const errorMessage = error && <p className="form-error" role="alert">{error}</p>
  return <div className="providers-page">
    <section className="provider-directory" aria-label={t('已配置的供应商', 'Configured providers')}>
      <div className="provider-toolbar">
        <label className="provider-search"><Search size={17} />
          <input type="search" aria-label={t('查找供应商', 'Find a provider')} placeholder={t('查找供应商', 'Find a provider')} value={query} onChange={e => setQuery(e.target.value)} />
        </label>
        <button className="btn" disabled={!!busy} onClick={() => void action('refresh', refresh)}>
          <RefreshCw size={15} aria-hidden="true" />{busy === 'refresh' ? t('检测中…', 'Checking…') : t('重新检测', 'Check again')}
        </button>
      </div>
      {visible.map(provider => {
        const active = provider.source === discovery.selectedSource
        return <button className="provider-row" key={provider.source} onClick={() => show({ kind: 'details', id: provider.source })}>
          <ProviderIcon source={provider.source} />
          <span className="provider-copy"><strong>{provider.name}</strong>
            <small>{[provider.host, (provider.enabledModels?.length ?? modelsOf(provider).length) + t(' 个生效模型', ' enabled models')].filter(Boolean).join(' · ')}</small>
          </span>
          {active && <span className="provider-default"><Check size={12} />{t('默认', 'Default')}</span>}
          <ChevronRight size={16} className="provider-chevron" />
        </button>
      })}
      {!visible.length && <div className="provider-empty">
        {search ? <Search size={24} /> : <Plug size={24} />}
        <span>{search ? t('没有匹配的供应商', 'No matching providers') : t('尚未添加供应商', 'No providers added')}</span>
      </div>}
    </section>
    <section className="provider-add" aria-labelledby="provider-add-title">
      <h2 id="provider-add-title">{t('添加供应商', 'Add provider')}</h2>
      <div className="provider-add-actions">
        <button className="provider-add-action" onClick={() => show({ kind: 'create' })}><CirclePlus size={18} />{t('预设或自定义供应商', 'Preset or custom provider')}<ChevronRight size={14} /></button>
        <button className="provider-add-action" onClick={() => show({ kind: 'import' })}><ArrowDownToLine size={18} />{t('从本机导入', 'Import from this device')}<ChevronRight size={14} /></button>
      </div>
    </section>
    <section className="provider-add"><button className="provider-add-action" onClick={() => show({ kind: 'image' })}>
      <Image size={18} />{t('生图模型 · ', 'Image model · ')}{discovery.imageOff ? t('关闭', 'Off') : discovery.imageRoute?.model ?? t('自动', 'Automatic')}<ChevronRight size={14} />
    </button></section>
    {dialog?.kind === 'image' && <ImageRouteEditor discovery={discovery} close={close} saved={updateDiscovery} />}
    {!dialog && errorMessage}
    {dialog?.kind === 'import' && <Modal title={t('从本机导入', 'Import from this device')} onClose={close}>
      <div className="provider-import-list">
        {discovery.sources.map(source => {
          const imported = configs.some(config => config.source === source.id)
          return <div className="provider-import-row" key={source.id}>
            <ProviderIcon source={source.id} />
            <div className="provider-copy"><strong>{source.name}</strong><small>{!source.available ? source.detail : imported ? t('已导入', 'Imported') : t('可导入', 'Available to import')}</small></div>
            <button className="btn compact" disabled={!!busy || !source.available}
              onClick={() => void action(source.id, () => configure(source.id))}>{busy === source.id ? t('导入中…', 'Importing…') : imported ? t('重新导入', 'Reimport') : t('导入', 'Import')}</button>
          </div>
        })}
      </div>{errorMessage}
    </Modal>}
    {dialog?.kind === 'details' && selected && <Modal title={selected.name} onClose={close}>
      <div className="provider-details">
        {selected.host && <p>{selected.host}</p>}
        <div className="provider-model-toolbar">
          <h3>{t('生效模型 ', 'Enabled models ')}<span>{checked.length} / {available.length}</span></h3>
          <div role="group" aria-label={t('批量选择模型', 'Select models in bulk')}>
            <button type="button" className="btn compact" disabled={!!busy || checked.length === available.length}
              onClick={() => setSelection(available)}>{t('全选', 'Select all')}</button>
            <button type="button" className="btn compact" disabled={!!busy || !checked.length}
              onClick={() => setSelection([])}>{t('全不选', 'Deselect all')}</button>
          </div>
        </div>
        <ul aria-label={t('可用模型', 'Available models')}>{available.map(id => <li key={id}>
          <label className="provider-model-option">
            <input type="checkbox" checked={checked.includes(id)} disabled={!!busy}
              onChange={e => setSelection(e.target.checked ? [...checked, id] : checked.filter(model => model !== id))} />
            <span>{id}</span>
          </label>
          <label className="provider-image-input">{t('图片输入', 'Image input')}
            <select aria-label={`${id} · ${t('图片输入', 'Image input')}`} disabled={!!busy}
              value={Object.hasOwn(overrides, id) ? overrides[id] : 'auto'} onChange={e => {
                const next = { ...overrides }
                const mode = e.target.value
                if (mode === 'yes' || mode === 'no') setOverrideDraft({ ...next, [id]: mode })
                else { delete next[id]; setOverrideDraft(next) }
              }}>
              <option value="auto">{t('自动', 'Auto')}</option><option value="yes">{t('是', 'Yes')}</option><option value="no">{t('否', 'No')}</option>
            </select>
          </label>
          {id === selected.defaultModel && checked.includes(id) && <small>{t('默认模型', 'Default model')}</small>}
        </li>)}</ul>
        {!checked.length && <small>{t('请至少启用一个模型。', 'Enable at least one model.')}</small>}

      </div>
      {errorMessage}
      <div className="form-actions provider-actions">
        {selection || overrideDraft ? <>
          <span className="spacer" />
          <button className="btn" disabled={!!busy} onClick={() => { setSelection(null); setOverrideDraft(null) }}>{t('取消修改', 'Discard changes')}</button>
          <button className="btn primary" disabled={!!busy || !checked.length}
            onClick={() => void action('models', () => saveModels(selected.source, selection ?? undefined, overrideDraft ?? undefined), true)}>{t('保存', 'Save')}</button>
        </> : <>
        <button className="danger-text" disabled={!!busy}
          onClick={() => show({ kind: 'remove', id: selected.source })}><Trash2 size={14} />{t('删除供应商', 'Delete provider')}</button>
        <span className="spacer" />
        {selected.source !== discovery.selectedSource && <button className="btn" disabled={!!busy}
          onClick={() => void action('default', () => setDefault(selected.source), true)}>{t('设为默认', 'Set as default')}</button>}
        {isCustomSource(selected.source) && <button className="btn" disabled={!!busy}
          onClick={() => void action('refresh-models', () => refreshModels(selected.source))}>{busy === 'refresh-models' ? t('更新中…', 'Updating…') : t('更新模型', 'Refresh models')}</button>}
        {isCustomSource(selected.source)
          ? <button className="btn primary" disabled={!!busy} onClick={() => show({ kind: 'edit', id: selected.source })}>{t('编辑供应商', 'Edit provider')}</button>
          : <button className="btn primary" disabled={!!busy || !discovery.sources.find(s => s.id === selected.source)?.available}
            onClick={() => void action(selected.source, () => configure(selected.source), true)}>{busy === selected.source ? t('导入中…', 'Importing…') : t('重新导入', 'Reimport')}</button>}</>}

      </div>
    </Modal>}
    {(dialog?.kind === 'create' || (dialog?.kind === 'edit' && selected)) &&
      <ProviderEditor provider={selected} onSave={saveProvider} onClose={close} />}
    {dialog?.kind === 'remove' && selected && <Modal title={t('删除供应商', 'Delete provider')} onClose={close}>
      <div className="fields"><p>{t(`删除「${selected.name}」后，使用此供应商的 subagent 需要重新选择来源。`, `Subagents using “${selected.name}” will need a new source after you delete this provider.`)}</p></div>
      {errorMessage}
      <div className="form-actions"><span className="spacer" />
        <button className="btn" disabled={!!busy} onClick={close}>{t('取消', 'Cancel')}</button>
        <button className="btn provider-remove" disabled={!!busy} onClick={() => void action('remove', () => removeProvider(selected.source), true)}>{t('删除供应商', 'Delete provider')}</button>
      </div>
    </Modal>}
  </div>
}
