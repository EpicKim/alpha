import { getLanguage, t } from './locale'
import { useLayoutEffect, useId, useRef, type ReactNode } from 'react'
import { createPortal } from 'react-dom'
import { dismissDialog } from './dialog-motion'
import { X } from 'lucide-react'
import type { ReasoningEffort, RunStatus, WorkflowSubagentRun } from '../shared/types'

export const effortNames: Record<ReasoningEffort, string> = {
  get low() { return t('低', 'low') },
  get medium() { return t('中', 'medium') },
  get high() { return t('高', 'high') },
  get xhigh() { return t('超高', 'xhigh') },
  get max() { return t('最高', 'max') },
}

export function NodeSettings({ node }: { node: Pick<WorkflowSubagentRun, 'model' | 'reasoningEffort' | 'loop' | 'iteration' | 'status'> }) {
  const settings = [
    node.model,
    node.reasoningEffort && effortNames[node.reasoningEffort],
    node.loop && (node.iteration
      ? t(`复查 ${node.iteration}${node.loop.maxIterations ? '/' + node.loop.maxIterations : ''} 轮`, `Review round ${node.iteration}${node.loop.maxIterations ? '/' + node.loop.maxIterations : ''}`)
      : node.status === 'running' ? t('执行 subagent 中', 'Running subagent') : undefined),
  ]
    .filter(Boolean)
    .join(' · ')
  return settings ? <small className="node-settings">{settings}</small> : null
}

type DisplayAgent = WorkflowSubagentRun['agent'] | NonNullable<WorkflowSubagentRun['historicalAgent']>
const agentNames: Record<DisplayAgent, string> = {
  a2a: 'A2A subagent',
  pi: '',
  codex: 'Codex CLI',
  claude: 'Claude Code',
}
export const statusNames: Record<RunStatus, string> = {
  get queued() { return t('排队中', 'Queued') },
  get running() { return t('运行中', 'Running') },
  get paused() { return t('已暂停', 'Paused') },
  get waiting() { return t('等待回答', 'Awaiting answer') },
  get succeeded() { return t('已完成', 'Completed') },
  get failed() { return t('失败', 'Failed') },
  get cancelled() { return t('已取消', 'Cancelled') },
  get skipped() { return t('已跳过', 'Skipped') },
}
export function RoleIcon({ specialist = false, size = 24 }: { specialist?: boolean; size?: number }) {
  return (
    <img className="role-paw" src={specialist ? '/node-paw.png' : '/alpha-paw.png'}
      width={size} height={size} alt="" />
  )
}

export function AgentBadge({ id }: { id: DisplayAgent }) {
  const label = agentNames[id]
  return label ? <span className={'agent-badge ' + id} title={label}>{label}</span> : null
}
export function Status({ status }: { status: RunStatus }) {
  return (
    <span className={'status ' + status}>
      <i />
      {statusNames[status]}
    </span>
  )
}
export function timeLabel(date: string) {
  return new Date(date).toLocaleString(getLanguage(), {
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  })
}

interface ModalProps {
  title: string
  children: ReactNode
  onClose: () => void
  headingAside?: ReactNode
  className?: string
}

export function PreviewModal({ children, className = '', ...props }: ModalProps) {
  return createPortal(<Modal {...props} className={['preview-modal', className].filter(Boolean).join(' ')}>
    <div className="preview-modal-body">{children}</div>
  </Modal>, document.body)
}

export function Modal({
  title, children, onClose, wide = false, headingAside, dialogRef, className = '',
}: ModalProps & {
  wide?: boolean
  className?: string
  dialogRef?: React.RefObject<HTMLDialogElement | null>
}) {
  const localRef = useRef<HTMLDialogElement>(null)
  const dialog = dialogRef ?? localRef
  const dismiss = () => dismissDialog(dialog.current, onClose)
  const heading = useId()
  useLayoutEffect(() => {
    const previousFocus = document.activeElement
    const el = dialog.current
    el?.showModal()
    return () => {
      el?.close()
      if (previousFocus instanceof HTMLElement && previousFocus.isConnected) previousFocus.focus({ preventScroll: true })
    }
  }, [dialog])
  return (
    <dialog
      className={['modal', wide && 'wide', className].filter(Boolean).join(' ')}
      ref={dialog}
      aria-labelledby={heading}
      onCancel={(e) => {
        e.preventDefault()
        e.stopPropagation()
        dismiss()
      }}
      onClick={(e) => {
        if (e.target === e.currentTarget) {
          const r = e.currentTarget.getBoundingClientRect()
          if (
            e.clientX < r.left ||
            e.clientX > r.right ||
            e.clientY < r.top ||
            e.clientY > r.bottom
          )
            dismiss()
        }
      }}
    >
      <div className="modal-heading">
        <h2 id={heading}>{title}</h2>
        {headingAside}
        <button className="icon-btn" onClick={dismiss} aria-label={t('关闭', 'Off')}>
          <X size={19} />
        </button>
      </div>
      {children}
    </dialog>
  )
}
