import { t } from './locale'
import { useEffect, useState, type ReactNode } from 'react'
import { Globe, Monitor, Maximize2 } from 'lucide-react'
import { browserCallPage, activePreviewCall, type ManagerChat } from '../shared/manager'
import type { Run } from '../shared/types'
import { ManagerContext } from './ManagerContext'
import { usePanelExpansion, WorkspacePanel } from './WorkspacePanel'
import { PreviewModal } from './ui'
import { DependencyPanel } from './DependencyPanel'
import './manager-preview.css'

type StreamStatus = 'connecting' | 'live' | 'reconnecting' | 'unavailable' | 'ended'

function PreviewPanel({ src, desktop, collapsed, onToggle }: { src: string; desktop: boolean; collapsed: boolean; onToggle: () => void }) {
  const [picture, setPicture] = useState<{ src: string; url: string }>()
  // Keep the last desktop frame visible while the next computer-use action is
  // being captured. The stream is intentionally re-established between calls,
  // but the preview should not flash an empty "disconnected" state.
  // A call refresh on the same page should keep the previous frame visible
  // until its replacement arrives. Page changes remount this panel via key.
  const image = picture?.url
  const [streamState, setStreamState] = useState<{ src: string; status: StreamStatus }>()
  const [large, setLarge] = useState(false)
  const status = streamState?.src === src ? streamState?.status : undefined
  const labels = {
    connecting: t('连接中', 'Connecting'), live: t('实时画面', 'Live'),
    reconnecting: t('重新连接中', 'Reconnecting'), unavailable: t('画面暂不可用', 'Preview unavailable'),
    ended: image ? t('最后画面', 'Last frame') : t('暂无画面', 'No preview yet'),
  }
  const label = labels[status ?? 'connecting']
  useEffect(() => {
    if (collapsed) return
    const setStatus = (status: StreamStatus) => setStreamState({ src, status })
    // Stream refreshes must not dismiss an open enlarged preview. The modal
    // follows the latest frame until the panel is explicitly collapsed.
    const clear = () => { if (!desktop) setPicture(undefined) }
    const stream = new EventSource(src)
    stream.onopen = () => setStatus('connecting')
    stream.onmessage = event => {
      setPicture({ src, url: 'data:image/png;base64,' + event.data })
      setStatus('live')
    }
    stream.onerror = () => {
      if (desktop) clear()
      setStatus(stream.readyState === EventSource.CLOSED ? 'unavailable' : 'reconnecting')
    }
    stream.addEventListener('unavailable', () => { stream.close(); clear(); setStatus('unavailable') })
    stream.addEventListener('ended', () => { stream.close(); setStatus('ended') })
    stream.addEventListener('cleared', () => {
      stream.close()
      // Keep the last frame while the next browser action is taking over the
      // stream. A different page remounts this panel and starts empty.
      setStatus(desktop ? 'reconnecting' : 'ended')
    })
    return () => { stream.close() }
  }, [src, collapsed, desktop])
  useEffect(() => {
    if (collapsed) setLarge(false)
  }, [collapsed])
  const Icon = desktop ? Monitor : Globe
  const source = desktop ? 'Computer Use' : t('浏览器', 'Browser')
  const frame = image ? <img src={image} alt={source} /> : <Icon size={20} aria-hidden="true" />
  const toggleLabel = source + ' · ' + (collapsed ? t('展开预览', 'Expand preview') : t('收起预览', 'Collapse preview'))
  return <WorkspacePanel className="mgr-preview" label={t('预览', 'Preview')} icon={Icon} expanded={!collapsed}
    title={toggleLabel} detail={label} onToggle={onToggle}>
    <button type="button" disabled={!image} className="preview-screen" aria-label={t('放大预览', 'Enlarge preview')} aria-haspopup="dialog" onClick={() => setLarge(true)}>
      {frame}{image && <Maximize2 size={13} className="preview-zoom-icon" aria-hidden="true" />}
    </button>
    {large && <PreviewModal title={source + ' · ' + label} onClose={() => setLarge(false)}>
      <div className="preview-large-screen">{frame}</div>
    </PreviewModal>}
  </WorkspacePanel>
}

function ChatPreview({ chat }: { chat: ManagerChat | null }) {
  const { expanded, onToggle } = usePanelExpansion('preview')
  const last = chat && activePreviewCall(chat)
  if (!chat || !last) return null
  const desktop = last.name === 'computer_use'
  const page = browserCallPage(last.target)
  const src = '/manager-preview.png?' + new URLSearchParams({ chat: chat.id, page, call: last.id })
  return <PreviewPanel key={JSON.stringify([chat.id, chat.activeAssistantId, desktop, page])} desktop={desktop} src={src} collapsed={!expanded} onToggle={onToggle} />
}

export function ManagerPreview({ chat, runs, history, terminal }: { runs?: Run[]; chat: ManagerChat | null; history: ReactNode; terminal: ReactNode }) {
  return <aside className="mgr-ego-rail" aria-label={t('会话工具', 'Chat tools')}>
    {history}
    <ManagerContext key={chat?.id} chat={chat} runs={runs} />
    <DependencyPanel />
    {terminal}
    <ChatPreview chat={chat} />
  </aside>
}
