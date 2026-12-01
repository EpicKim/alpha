import { t } from './locale'
import { useEffect, useState, type ReactNode } from 'react'
import { AppWindow, Maximize2 } from 'lucide-react'
import { browserCallPage, latestBrowserCall, type ManagerChat } from '../shared/manager'
import type { Run } from '../shared/types'
import { ManagerContext } from './ManagerContext'
import { usePanelExpansion, WorkspacePanel } from './WorkspacePanel'
import { PreviewModal } from './ui'
import { DependencyPanel } from './DependencyPanel'
import './manager-preview.css'

type StreamStatus = 'connecting' | 'live' | 'reconnecting' | 'unavailable' | 'ended'

function PreviewPanel({ src, collapsed, onToggle }: { src?: string; collapsed: boolean; onToggle: () => void }) {
  const [image, setImage] = useState('')
  const [streamState, setStreamState] = useState<{ src: string; status: StreamStatus }>()
  const [large, setLarge] = useState(false)
  const status = streamState?.src === src ? streamState?.status : undefined
  const labels = {
    connecting: t('连接中', 'Connecting'), live: t('实时画面', 'Live'),
    reconnecting: t('重新连接中', 'Reconnecting'), unavailable: t('画面暂不可用', 'Preview unavailable'),
    ended: image ? t('最后画面', 'Last frame') : t('暂无画面', 'No preview yet'),
  }
  const label = labels[src ? status ?? 'connecting' : 'ended']
  useEffect(() => {
    if (!src || collapsed) return
    const setStatus = (status: StreamStatus) => setStreamState({ src, status })
    const stream = new EventSource(src)
    stream.onopen = () => setStatus('connecting')
    stream.onmessage = event => {
      setImage('data:image/png;base64,' + event.data)
      setStatus('live')
    }
    stream.onerror = () => setStatus(stream.readyState === EventSource.CLOSED ? 'unavailable' : 'reconnecting')
    stream.addEventListener('unavailable', () => { stream.close(); setStatus('unavailable') })
    stream.addEventListener('ended', () => { stream.close(); setStatus('ended') })
    return () => stream.close()
  }, [src, collapsed])
  const frame = image ? <img src={image} alt={t('Ego Lite 画面', 'Ego Lite screen')} /> : <AppWindow size={20} aria-hidden="true" />
  const toggleLabel = collapsed ? t('展开 Ego Lite 预览', 'Expand Ego Lite preview') : t('收起 Ego Lite 预览', 'Collapse Ego Lite preview')
  return <WorkspacePanel className="mgr-preview" label="Ego Lite" icon={AppWindow} expanded={!collapsed}
    title={toggleLabel} detail={label} onToggle={onToggle}>
    <button type="button" disabled={!image} className="preview-screen" aria-label={t('放大 Ego Lite 画面', 'Enlarge Ego Lite screen')} aria-haspopup="dialog" onClick={() => setLarge(true)}>
      {frame}{image && <Maximize2 size={13} className="preview-zoom-icon" aria-hidden="true" />}
    </button>
    {large && <PreviewModal title={'Ego Lite · ' + label} onClose={() => setLarge(false)}>
      <div className="preview-large-screen">{frame}</div>
    </PreviewModal>}
  </WorkspacePanel>
}

function ChatPreview({ chat }: { chat: ManagerChat | null }) {
  const { expanded, onToggle } = usePanelExpansion('preview')
  const last = chat && latestBrowserCall(chat)
  const page = browserCallPage(last?.target)
  const src = last && chat ? '/manager-preview.png?' + new URLSearchParams({ chat: chat.id, page, call: last.id }) : undefined
  return <PreviewPanel key={JSON.stringify([chat?.id, page])} src={src} collapsed={!expanded} onToggle={onToggle} />
}

export function ManagerPreview({ chat, runs, history, terminal }: { runs?: Run[]; chat: ManagerChat | null; history: ReactNode; terminal: ReactNode }) {
  return <aside className="mgr-ego-rail" aria-label={t('会话工具', 'Chat tools')}>
    {history}
    <ManagerContext key={chat?.id} chat={chat} runs={runs} />
    <ChatPreview chat={chat} />
    <DependencyPanel />
    {terminal}
  </aside>
}
