import { t } from './locale'
import { useEffect, useState, type FormEvent } from 'react'
import type { McpConfig, McpToolInfo } from '../shared/mcp'
import type { Workflow } from '../shared/types'
import { subagentOptionLabels } from '../shared/agent-alias'
import { Cable, Plus } from 'lucide-react'
import { Modal } from './ui'
import { api } from './workspace'

function McpEditor({ config, workflows, close, saved }: {
  config?: McpConfig
  workflows: Workflow[]
  close: () => void
  saved: (next: McpConfig) => void
}) {
  const c = config?.connection
  const [type, setType] = useState(c?.type ?? 'http')
  const [name, setName] = useState(config?.name ?? '')
  const [url, setUrl] = useState(c?.type === 'http' ? c.url : '')
  const [bearerEnv, setBearerEnv] = useState(c?.type === 'http' ? c.bearerEnv : '')
  const [command, setCommand] = useState(c?.type === 'stdio' ? c.command : '')
  const [args, setArgs] = useState(c?.type === 'stdio' ? JSON.stringify(c.args) : '[]')
  const [env, setEnv] = useState(c?.type === 'stdio' ? c.env.join(', ') : '')
  const [manager, setManager] = useState(config?.manager ?? false)
  const [subagents, setNodes] = useState(config?.subagents ?? [])
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  async function save(event: FormEvent) {
    event.preventDefault()
    if (busy) return
    setBusy(true)
    setError('')
    try {
      const connection = type === 'http' ? { type, url, bearerEnv: bearerEnv.trim() } :
        { type, command, args: JSON.parse(args.trim() || '[]'), env: env.split(/[\s,，]+/).filter(Boolean) }
      const next = await api<McpConfig>(config ? '/mcp/' + config.id : '/mcp', config ? 'PUT' : 'POST',
        { revision: config?.revision, name, connection, manager, subagents })
      saved(next)
    } catch (err) { setError(err instanceof SyntaxError ? t('请把参数写成 JSON 字符串数组。', 'Enter arguments as a JSON array of strings.') : (err as Error).message) }
    finally { setBusy(false) }
  }
  return <Modal title={config ? t('编辑 MCP 服务', 'Edit MCP server') : t('添加 MCP 服务', 'Add MCP server')} onClose={() => { if (!busy) close() }}>
    <form className="mcp-form" onSubmit={event => void save(event)}>
      <fieldset className="fields" disabled={busy}>
        <label>{t('名称', 'Name')}<input required autoFocus value={name} maxLength={80} onChange={e => setName(e.target.value)} /></label>
        <label>{t('连接方式', 'Connection type')}<select value={type} onChange={e => setType(e.target.value as typeof type)}>
          <option value="http">Streamable HTTP</option><option value="stdio">{t('本机程序（stdio）', 'Local program (stdio)')}</option>
        </select></label>
        {type === 'http' ? <>
          <label>{t('服务地址', 'Server URL')}<input required type="url" placeholder="https://example.com/mcp" value={url} onChange={e => setUrl(e.target.value)} /></label>
          <label>{t('Bearer 令牌环境变量 ', 'Bearer token environment variable ')}<small>{t('选填', 'Optional')}</small><input value={bearerEnv} placeholder="MCP_API_TOKEN" onChange={e => setBearerEnv(e.target.value)} /></label>
        </> : <>
          <label>{t('可执行程序', 'Executable')}<input required value={command} onChange={e => setCommand(e.target.value)} /><small>{t('连接时以本机用户身份启动此程序。', 'Connecting starts this program as the local user.')}</small></label>
          <label>{t('参数（JSON 数组）', 'Arguments (JSON array)')}<textarea rows={2} value={args} onChange={e => setArgs(e.target.value)} /></label>
          <label>{t('传入的环境变量名 ', 'Environment variables to pass ')}<small>{t('选填，用逗号分隔', 'Optional, comma-separated')}</small><input value={env} onChange={e => setEnv(e.target.value)} /></label>
        </>}
        <div className="node-loop-field mcp-roles" role="group" aria-label={t('可使用此服务的角色', 'Roles with access')}>
          <span className="field-label">{t('可使用此服务的角色', 'Roles with access')}</span>
          <label className="node-loop-toggle"><input type="checkbox" checked={manager} onChange={e => setManager(e.target.checked)} />alpha</label>
          {workflows.filter(flow => flow.subagents.length > 0).map(flow => <details key={flow.id}>
            <summary>{flow.name} · {subagents.filter(t => t.workflowId === flow.id).length}{t(' 个 subagent', ' subagents')}</summary>
            {Array.from(subagentOptionLabels(flow.subagents), ([subagentId, label]) => <label className="node-loop-toggle" key={subagentId}>
              <input type="checkbox" checked={subagents.some(t => t.workflowId === flow.id && t.subagentId === subagentId)} onChange={e => {
                const checked = e.target.checked
                setNodes(items => checked ? [...items, { workflowId: flow.id, subagentId }] :
                  items.filter(t => t.workflowId !== flow.id || t.subagentId !== subagentId))
              }} />{label}
            </label>)}
          </details>)}
        </div>
        {error && <p className="form-error" role="alert">{error}</p>}
      </fieldset>
      <div className="form-actions"><button type="button" className="btn" disabled={busy} onClick={close}>{t('取消', 'Cancel')}</button>
        <button type="submit" className="btn primary" disabled={busy}>{busy ? t('保存中…', 'Saving…') : t('保存', 'Save')}</button></div>
    </form>
  </Modal>
}

function McpCard({ config, edit, removed }: { config: McpConfig; edit: () => void; removed: () => void }) {
  const [tools, setTools] = useState<McpToolInfo[]>()
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  async function perform(remove: boolean) {
    if (busy) return
    setError('')
    setBusy(true)
    try {
      if (remove) {
        await api('/mcp/' + config.id, 'DELETE', { revision: config.revision })
        removed()
      } else {
        setTools(undefined)
        setTools(await api<McpToolInfo[]>('/mcp/' + config.id + '/tools', 'POST', {}))
      }
    } catch (err) { setError((err as Error).message) }
    finally { setBusy(false) }
  }
  const roles = [config.manager ? 'alpha' : '', config.subagents.length ? config.subagents.length + t(' 个 subagent', ' subagents') : ''].filter(Boolean)
  return <li className="mcp-row">
    <div className="mcp-summary"><span className="service-symbol"><Cable size={18} aria-hidden="true" /></span>
      <div><h3>{config.name}</h3><p>{config.connection.type === 'http' ? 'Streamable HTTP' : 'stdio'} · {roles.join(t('、', ', ')) || t('未分配', 'Unassigned')}</p></div></div>
    <div className="mcp-actions"><button className="btn compact" disabled={busy} onClick={() => void perform(false)}>{t('连接并查看工具', 'Connect and view tools')}</button>{' '}
      <button className="btn compact" disabled={busy} onClick={edit}>{t('编辑', 'Edit')}</button>{' '}
      <button className="danger-text" disabled={busy} onClick={() => { if (window.confirm(t(`移除「${config.name}」？`, `Remove “${config.name}”?`))) void perform(true) }}>{t('移除', 'Remove')}</button></div>
    {busy && <p role="status">{t('处理中…', 'Processing…')}</p>}
    {error && <p className="skill-error" role="alert">{error}</p>}
    {tools && <details open className="mcp-tools"><summary>{t('已连接 · ', 'Connected · ')}{tools.length}{t(' 个工具', ' tools')}</summary>
      <ul>{tools.map(tool => <li key={tool.name}><strong>{tool.name}</strong>{tool.description && <p>{tool.description}</p>}</li>)}</ul>
    </details>}
  </li>
}

export function McpSettings() {
  const [configs, setConfigs] = useState<McpConfig[]>()
  const [workflows, setWorkflows] = useState<Workflow[]>([])
  const [editor, setEditor] = useState<McpConfig | 'new'>()
  const [error, setError] = useState('')
  const [attempt, setAttempt] = useState(0)
  useEffect(() => {
    let active = true
    setError('')
    void Promise.all([api<McpConfig[]>('/mcp'), api<Workflow[]>('/workflows')]).then(([configs, workflows]) => {
      if (active) { setConfigs(configs); setWorkflows(workflows) }
    }).catch(err => { if (active) setError(err.message) })
    return () => { active = false }
  }, [attempt])
  return <section className="surface manager-skills" aria-label={t('MCP 服务', 'MCP servers')}>
    <header className="panel-heading"><h2>{t('MCP 服务', 'MCP servers')}</h2>
      <button className="btn primary compact" disabled={!configs} onClick={() => setEditor('new')}><Plus size={15} />{t('添加服务', 'Add server')}</button></header>
    {error ? <p role="alert">{error} <button className="btn" onClick={() => setAttempt(i => i + 1)}>{t('重试', 'Retry')}</button></p> :
      !configs ? <p role="status">{t('正在读取…', 'Loading…')}</p> : configs.length === 0 ? <div className="settings-empty"><Cable size={24} aria-hidden="true" /><p>{t('尚未添加服务', 'No servers added')}</p></div> :
      <ul className="mcp-list">{configs.map(config => <McpCard key={config.id + ":" + config.revision} config={config} edit={() => setEditor(config)}
        removed={() => setConfigs(items => items?.filter(item => item.id !== config.id))} />)}</ul>}
    {editor && <McpEditor config={editor === 'new' ? undefined : editor} workflows={workflows} close={() => setEditor(undefined)}
      saved={next => { setConfigs(items => [...(items ?? []).filter(item => item.id !== next.id), next]); setEditor(undefined) }} />}
  </section>
}
