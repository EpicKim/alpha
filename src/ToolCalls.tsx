import { getLanguage, t } from './locale'
import { useState } from 'react'
import { Ban, Check, ChevronRight, CircleAlert, FilePenLine, FileText, Image as ImageIcon, LoaderCircle, Send, Wrench } from 'lucide-react'
import type { ToolCall } from '../shared/tool-call'
import type { RunStatus } from '../shared/types'
import { DiffPatch } from './DiffPatch'
import { MediaBlock } from './Media'

const fileTools = {
  read: { icon: FileText, get title() { return t('读取文件', 'Read file') } },
  write: { icon: FilePenLine, get title() { return t('写入文件', 'Write file') } },
  edit: { icon: FilePenLine, get title() { return t('编辑', 'Edit') } },
}
const tools = {
  ...fileTools,
  // Transcripts store the name used at execution time.
  read_file: fileTools.read,
  write_file: fileTools.write,
  edit_file: fileTools.edit,
  generate_image: { icon: ImageIcon, get title() { return t('生成图片', 'Generate image') } },
  send_message: { icon: Send, get title() { return t('发送消息', 'Send message') } },
}
const states = {
  running: { icon: LoaderCircle, get title() { return t('运行中', 'Running') } },
  succeeded: { icon: Check, get title() { return t('已完成', 'Completed') } },
  failed: { icon: CircleAlert, get title() { return t('失败', 'Failed') } },
  cancelled: { icon: Ban, get title() { return t('已取消', 'Cancelled') } },
  interrupted: { icon: Ban, get title() { return t('已中断', 'Interrupted') } },
}

export function ToolRow({ tool, message, at, active, status }: {
  tool: ToolCall; message: string; at: string; active: boolean; status?: RunStatus
}) {
  const [open, setOpen] = useState(false)
  const state = tool.state === 'running' && !active ? (status === 'cancelled' ? 'cancelled' : 'interrupted') : tool.state
  const { icon: StatusIcon, title: stateTitle } = states[state]
  const kind = Object.hasOwn(tools, tool.name) ? tools[tool.name as keyof typeof tools] : undefined
  const Icon = kind?.icon ?? Wrench
  const title = tool.label || kind?.title || tool.name
  // Older runs kept the action and path together in the activity label.
  const action = message.replace(/^正在/, '').replace(/（(?:已完成|失败|已取消)）$/, '')
  const target = tool.target || (action.startsWith(title + ' ') ? action.slice(title.length + 1) : '')
  const shellCommand = tool.name === 'shell' ? (() => {
    if (tool.command) return tool.command
    try {
      const parsed = JSON.parse(tool.argumentPreview ?? '')
      return typeof parsed?.command === 'string' ? parsed.command : undefined
    } catch { return undefined }
  })() : undefined
  const preview = shellCommand ?? tool.command ?? tool.argumentPreview ?? target
  const date = new Date(at)
  const duration = tool.durationMs
  return <details className="agent-tool" data-state={state} onToggle={event => setOpen(event.currentTarget.open)}>
    <summary>
      <Icon size={15} aria-hidden="true" /><span className="agent-tool-label">{tool.name}</span>
      {preview && <code className="agent-target">{preview}</code>}
      {tool.diff && <><span className="agent-added" aria-label={t(`新增 ${tool.diff.added} 行`, `${tool.diff.added} lines added`)}>+{tool.diff.added}</span>
        <span className="agent-deleted" aria-label={t(`删除 ${tool.diff.deleted} 行`, `${tool.diff.deleted} lines deleted`)}>−{tool.diff.deleted}</span></>}
      <span className="agent-tool-state"><StatusIcon size={13} aria-hidden="true" />{stateTitle}</span>
      <ChevronRight size={13} className="agent-chevron" aria-hidden="true" />
    </summary>
    {open && state === 'succeeded' && (tool.imagePath || tool.diff?.patch) && <div className="agent-tool-preview">
      {tool.imagePath && <MediaBlock src={'/api/media?' + new URLSearchParams({ path: tool.imagePath })} alt={t('生成图片', 'Generate image')} as="image" />}
      {tool.diff?.patch && <DiffPatch patch={tool.diff.patch} path={target} />}
      {tool.diff?.truncated && <small>{t('仅显示部分差异', 'Showing a partial diff')}</small>}
    </div>}
    <dl className="agent-tool-detail">
      {state === 'failed' && <><dt>{t('错误详情', 'Error details')}</dt><dd className="agent-error-detail">{tool.errorDetail || t('这次调用没有记录错误详情。', 'No error details were recorded for this call.')}</dd></>}
      <dt>{t('工具', 'Tool')}</dt><dd><code>{tool.name}</code></dd>
      {tool.name !== 'shell' && tool.argumentPreview && <><dt>{t('参数', 'Arguments')}</dt><dd><pre className="agent-tool-payload">{tool.argumentPreview}</pre></dd></>}
      {(tool.command || shellCommand) && <><dt>{t('命令', 'Command')}</dt><dd><code className="agent-command">{shellCommand ?? tool.command}</code></dd></>}
      {!tool.argumentPreview && target && <><dt>{t('路径', 'Path')}</dt><dd><code>{target}</code></dd></>}
      {!target && action && action !== title && <><dt>{t('记录', 'Log')}</dt><dd>{action}</dd></>}
      {Number.isFinite(date.getTime()) && <><dt>{t('开始', 'Started')}</dt><dd><time dateTime={at}>{date.toLocaleTimeString(getLanguage(), { hour12: false })}</time></dd></>}
      {duration !== undefined && <><dt>{t('耗时', 'Duration')}</dt><dd>{duration < 1000 ? duration + t(' 毫秒', ' ms') : (duration / 1000).toFixed(1) + t(' 秒', ' s')}</dd></>}
      {tool.resultText !== undefined ? <><dt>{t('结果', 'Result')}</dt><dd><pre className="agent-tool-payload">{tool.resultText || t('空结果', 'Empty result')}</pre></dd></>
        : tool.resultSummary && <><dt>{t('结果', 'Result')}</dt><dd>{tool.resultSummary}</dd></>}
    </dl>
  </details>
}
