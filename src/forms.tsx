import { t } from './locale'
import { useState, type FormEvent, type ReactNode } from 'react'
import { ArrowRight, GitBranch, Play, Trash2 } from 'lucide-react'
import { maxLoopIterations } from '../shared/types'
import { resolveSubagentConfig, subagentModelIds } from '../shared/subagent-models'
import { maxAgentAliasLength, normalizeAgentAlias, subagentOptionLabels } from '../shared/agent-alias'
import type { Condition, Discovery, Edge, ReasoningEffort, WorkflowSubagent, Workflow } from '../shared/types'
import { effortNames, Modal } from './ui'
import { WorkspacePicker } from './WorkspacePicker'
import { WorkspaceAgentsEditor } from './WorkspaceAgentsEditor'
import { ModelPicker } from './ModelPicker'

export function Form({ children, onSubmit, onClose, submit = t('保存', 'Save'), extra, run = false, submitDisabled = false }: {
  children: ReactNode
  onSubmit: () => Promise<void>
  onClose: () => void
  submit?: string
  extra?: ReactNode
  run?: boolean
  submitDisabled?: boolean
}) {
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  async function handle(e: FormEvent) {
    e.preventDefault()
    if (busy) return
    setBusy(true)
    setError('')
    try { await onSubmit() } catch (err) { setError((err as Error).message) } finally { setBusy(false) }
  }
  return <form className="workflow-form" onSubmit={handle}>
    <fieldset className="fields" disabled={busy}>{children}</fieldset>
    {error && <p className="form-error" role="alert">{error}</p>}
    <div className="form-actions">
      {extra}<span className="spacer" />
      <button className="btn" type="button" disabled={busy} onClick={onClose}>{t('取消', 'Cancel')}</button>
      <button className="btn primary" disabled={busy || submitDisabled} type="submit">
        {run && <Play size={14} />} {busy ? t('处理中…', 'Processing…') : submit}
      </button>
    </div>
  </form>
}

export function WorkflowForm({ workflow, workspacePath, onClose, onSave, onDelete }: {
  workflow?: Workflow
  workspacePath?: string
  onClose: () => void
  onSave: (name: string, description: string, projectPath?: string) => Promise<void>
  onDelete: () => void
}) {
  const [projectPath, setProjectPath] = useState(workspacePath ?? '')
  const [name, setName] = useState(workflow?.name ?? '')
  const [description, setDescription] = useState(workflow?.description ?? '')
  return <Modal title={workflow ? t('编辑工作流', 'Edit workflow') : t('新建工作流', 'New workflow')} onClose={onClose}>
    <Form onClose={onClose} submit={workflow ? t('保存修改', 'Save changes') : t('创建工作流', 'Create workflow')} onSubmit={async () => {
      if (!name.trim()) throw new Error(t('请输入工作流名称。', 'Enter a workflow name.'))
      await onSave(name.trim(), description.trim(), projectPath || undefined)
    }} extra={workflow && <button type="button" className="danger-text" onClick={onDelete}><Trash2 size={15} />{t('删除工作流', 'Delete workflow')}</button>}>
      <label>{t('工作流名称', 'Workflow name')}
        <input autoFocus required maxLength={80} value={name} onChange={e => setName(e.target.value)} placeholder={t('例如：每周研究简报', 'e.g. Weekly research brief')} />
      </label>
      {!workflow && workspacePath && <label>{t('保存到', 'Save to')}
        <select value={projectPath} onChange={event => setProjectPath(event.target.value)}>
          <option value={workspacePath}>{t('本工作区', 'This workspace')}</option><option value="">{t('公有工作流', 'Public workflows')}</option>
        </select>
      </label>}
      <label>{t('描述', 'Description')} <small>{t('选填', 'Optional')}</small>
        <textarea rows={3} maxLength={1000} value={description} onChange={e => setDescription(e.target.value)} placeholder={t('这个工作流要完成什么？', 'What should this workflow accomplish?')} />
      </label>
    </Form>
  </Modal>
}

export function NodeForm({ node, workflow, agents, onClose, onSave, onDelete }: {
  node?: WorkflowSubagent
  workflow: Workflow
  agents: Discovery | null
  onClose: () => void
  onSave: (node: WorkflowSubagent, upstream: string) => Promise<void>
  onDelete: () => void
}) {
  const [prompt, setPrompt] = useState(node?.prompt ?? '')
  const [agentAlias, setAgentAlias] = useState(normalizeAgentAlias(node?.agentAlias))
  const [model, setModel] = useState(node?.model)
  const [effort, setEffort] = useState<ReasoningEffort | ''>(node?.reasoningEffort ?? '')
  const [loopEnabled, setLoopEnabled] = useState(!!node?.loop)
  const [iterationLimit, setIterationLimit] = useState(String(node?.loop?.maxIterations ?? ''))
  const configs = agents?.configs ?? []
  const modelOptions = new Set(configs.flatMap(subagentModelIds))
  const defaultConfig = resolveSubagentConfig(configs, agents?.selectedSource, node?.source)
  const configFor = (id?: string) => resolveSubagentConfig(configs, agents?.selectedSource, node?.source, id)
  const config = configFor(model)
  const levelsFor = (id?: string) => {
    const owner = configFor(id)
    return owner?.importedModels.find(item => item.id === (id ?? owner.defaultModel))?.efforts ?? []
  }
  const levels = levelsFor(model)
  const selectedEffort = effort && levels.includes(effort) ? effort : ''
  const inheritedEffortNames: Record<string, string> = {
    ...effortNames, off: t('关闭', 'Off'), none: t('关闭', 'Off'), minimal: t('最低', 'minimal'),
  }
  const defaultEffort = config?.defaultReasoningEffort
  const [upstream, setUpstream] = useState('')
  return <Modal title={node ? t('编辑 subagent', 'Edit subagent') : t('添加 subagent', 'Add subagent')} className="node-editor" onClose={onClose}>
    <Form onClose={onClose} submit={node ? t('保存修改', 'Save changes') : t('创建 subagent', 'Create subagent')} onSubmit={async () => {
      if (!prompt.trim()) throw new Error(t('请填写 subagent 指令。', 'Enter instructions for this subagent.'))
      if (model && !config) throw new Error(t('该模型已不可用，请重新选择。', 'This model is no longer available. Select another model.'))
      const parent = workflow.subagents.find((t) => t.id === upstream)
      const farX = Math.max(-306, ...workflow.subagents.map((t) => t.position.x))
      const position = parent ? { x: parent.position.x + 306, y: parent.position.y } : { x: farX + 306, y: 100 }
      while (workflow.subagents.some(t => Math.abs(t.position.x - position.x) < 220 && Math.abs(t.position.y - position.y) < 125)) position.y += 160
      await onSave({
        id: node?.id ?? crypto.randomUUID(), position: node?.position ?? position,
        prompt: prompt.trim(), agent: 'pi', agentAlias: agentAlias.trim(),
        ...(node?.icon && { icon: node.icon }),
        ...(loopEnabled && { loop: iterationLimit ? { maxIterations: Number(iterationLimit) } : {} }),
        ...(config && (model || node?.source) && { source: config.source }),
        ...(model && { model }), ...(selectedEffort && { reasoningEffort: selectedEffort }),
      }, upstream)
    }} extra={node && <button type="button" className="danger-text" onClick={onDelete}><Trash2 size={15} />{t('删除 subagent', 'Delete subagent')}</button>}>
      <div className="node-editor-settings">
        <label>{t('subagent 别名', 'Subagent alias')} <small>{t('选填', 'Optional')}</small>
          <input autoFocus={!node} value={agentAlias} maxLength={maxAgentAliasLength} onChange={e => setAgentAlias(e.target.value)} placeholder={t('例如：画师', 'e.g. Illustrator')} />
        </label>
        <div className="node-model-field">
          <span className="field-label">{t('模型', 'Model')}</span>
          <ModelPicker title={t('subagent 模型', 'Subagent model')} model={model ?? ''} options={[
            { value: '', label: defaultConfig ? t(`默认（${defaultConfig.defaultModel}）`, `Default (${defaultConfig.defaultModel})`) : t('默认模型', 'Default model') },
            ...(model && !modelOptions.has(model) ? [{ value: model, label: t(`${model}（不可用）`, `${model} (unavailable)`), disabled: true }] : []),
            ...[...modelOptions].map(id => ({ value: id, label: id })),
          ]} levels={levels} effort={selectedEffort || undefined}
            defaultLabel={defaultEffort ? (inheritedEffortNames[defaultEffort] ?? defaultEffort) + t('（默认）', ' (default)') : undefined}
            onModel={value => {
              const next = value || undefined
              setModel(next)
              if (effort && !levelsFor(next).includes(effort)) setEffort('')
            }} onEffort={value => setEffort(value ?? '')} />
        </div>
        <div className="node-loop-field">
          <label className="node-loop-toggle"><input type="checkbox" checked={loopEnabled} onChange={e => setLoopEnabled(e.target.checked)} />{t('复查', 'Review')}</label>
          {loopEnabled && <label>{t('最多轮数', 'Maximum rounds')} <small>{t('选填', 'Optional')}</small>
            <input type="number" min={1} max={maxLoopIterations} step={1} placeholder={t('不限轮数', 'Unlimited')} value={iterationLimit} onChange={e => setIterationLimit(e.target.value)} />
            <small>{t('完成任务后复查结果。问题全部解决后提前结束。', 'Review the result after the task is complete. Stop early when all issues are resolved.')}</small>
          </label>}
        </div>
        {!node && workflow.subagents.length > 0 && <label>{t('等待谁的结果', 'Wait for results from')}
          <select value={upstream} onChange={e => setUpstream(e.target.value)}>
            <option value="">{t('无需等待 · 由主 Agent 直接分派', 'No dependency · Assign immediately')}</option>
            {Array.from(subagentOptionLabels(workflow.subagents), ([id, label]) => <option key={id} value={id}>{label}</option>)}
          </select>
        </label>}
      </div>
      <label className="node-editor-prompt">{t('subagent 指令', 'Subagent instructions')}
        <textarea autoFocus={!!node} rows={16} required maxLength={20000} value={prompt} onChange={e => setPrompt(e.target.value)} placeholder={t('说明这个角色负责什么、要向主 Agent 返回什么结果。', 'Describe this role’s task and the result it should return to the lead agent.')} />
      </label>
    </Form>
  </Modal>
}

export function EdgeForm({ edge, workflow, onSave, onClose, onDelete }: {
  edge: Edge
  workflow: Workflow
  onSave: (edge: Edge) => Promise<void>
  onClose: () => void
  onDelete: () => void
}) {
  const [condition, setCondition] = useState<Condition>(edge.condition)
  const [value, setValue] = useState(edge.value ?? '')
  const [label, setLabel] = useState(edge.label ?? '')
  const labels = subagentOptionLabels(workflow.subagents)
  return <Modal title={t('分支设置', 'Branch settings')} onClose={onClose}>
    <Form onClose={onClose} onSubmit={() => onSave({ ...edge, condition, value: condition === 'contains' ? value.trim() : undefined, label: label.trim() })}
      extra={<button type="button" onClick={onDelete} className="danger-text"><Trash2 size={15} />{t('删除连线', 'Delete connection')}</button>}>
      <div className="edge-summary"><GitBranch size={17} /><strong>{labels.get(edge.source)}</strong><ArrowRight size={15} /><strong>{labels.get(edge.target)}</strong></div>
      <label>{t('主 Agent 何时分派下一项任务', 'When should the lead agent assign the next task?')}
        <select value={condition} onChange={e => setCondition(e.target.value as Condition)}>
          <option value="success">{t('上游 subagent 成功时', 'When the preceding subagent succeeds')}</option><option value="failure">{t('上游 subagent 失败时', 'When the preceding subagent fails')}</option>
          <option value="always">{t('上游 subagent 执行结束时', 'When the preceding subagent finishes')}</option><option value="contains">{t('上游输出包含指定文本时', 'When the preceding output contains text')}</option>
        </select>
      </label>
      {condition === 'contains' && <label>{t('匹配文本', 'Text to match')}<input required value={value} onChange={e => setValue(e.target.value)} /></label>}
      <label>{t('连线名称', 'Connection name')} <small>{t('选填', 'Optional')}</small>
        <input maxLength={80} placeholder={t('显示在流程图连线上', 'Shown on the connection in the diagram')} value={label} onChange={e => setLabel(e.target.value)} />
      </label>
    </Form>
  </Modal>
}

export function RunForm({ workflow, workspacePaths, agents, onClose, onStart, onConfigure }: {
  workspacePaths: string[]
  workflow: Workflow
  agents: Discovery | null
  onClose: () => void
  onStart: (input: string, workspacePath: string, sourceId?: string) => Promise<void>
  onConfigure: () => void
}) {
  const [input, setInput] = useState('')
  const [workspacePath, setWorkspacePath] = useState(workflow.workspacePath ?? '')
  const [source, setSource] = useState('')
  const needsConfig = !agents?.agents.find(a => a.id === 'pi')?.available
  const sources = agents?.sources.filter(s => s.available) ?? []
  const canImport = needsConfig && sources.length > 0
  return <Modal title={t('运行工作流', 'Run workflow')} onClose={onClose}>
    <Form run onClose={onClose} submit={t('开始运行', 'Start run')} submitDisabled={needsConfig && !canImport}
      onSubmit={() => onStart(input, workspacePath, canImport ? source : undefined)}>
      <div className="run-summary"><strong>{workflow.name}</strong><span>{t(`${workflow.subagents.length} 个 subagent`, `${workflow.subagents.length} ${workflow.subagents.length === 1 ? 'subagent' : 'subagents'}`)}</span></div>
      <p className="muted small-text">{t('主 Agent 按连线分派任务，收集各 subagent 的结果后汇报。', 'The lead agent follows the connections to assign tasks, then collects the results and reports back.')}</p>
      <div className="workflow-workspace-field"><span className="field-label">{t('本次运行的工作区', 'Workspace for this run')}</span>
        {workspacePath && <WorkspaceAgentsEditor key={workspacePath} path={workspacePath} />}
        <WorkspacePicker workspacePaths={workspacePaths} value={workspacePath} onChange={setWorkspacePath} />
      </div>
      {canImport && <label>{t('导入本机配置', 'Import local configuration')}
        <select value={source} required onChange={e => setSource(e.target.value)}>
          <option value="">{t('选择本机配置来源', 'Select a local configuration source')}</option>
          {sources.map(s => <option key={s.id} value={s.id}>{s.name}</option>)}
        </select>
      </label>}
      {needsConfig && <div className="setup-note">{!canImport && <span>{t('尚未配置供应商。', 'No provider configured.')}</span>}
        <button type="button" onClick={onConfigure}>{t('前往供应商', 'Go to providers')} <ArrowRight size={13} /></button>
      </div>}
      <label>{t('运行输入', 'Run input')} <small>{t('选填', 'Optional')}</small>
        <textarea autoFocus rows={5} maxLength={50000} value={input} onChange={e => setInput(e.target.value)} placeholder={t('输入本次运行的主题、材料或具体要求…', 'Enter the topic, materials, or requirements for this run…')} />
      </label>
    </Form>
  </Modal>
}
