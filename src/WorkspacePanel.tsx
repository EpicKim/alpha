import { createContext, useContext, useEffect, useId, useLayoutEffect, useRef, useState, useSyncExternalStore, type ReactNode } from 'react'
import { getPreference, setPreference, subscribePreferences } from './client-preferences'
import { ChevronDown, type LucideIcon } from 'lucide-react'
import './workspace-panels.css'

export const PanelWorkspace = createContext('')

export function usePanelExpansion(panel: 'git' | 'directory' | 'preview' | 'context' | 'history') {
  const workspace = useContext(PanelWorkspace)
  const key = 'alpha.manager.panel.' + panel + '.' + workspace
  const saved = useSyncExternalStore(subscribePreferences, () => getPreference(key))
  const expanded = !!saved
  return {
    expanded,
    onToggle: () => { void setPreference(key, expanded ? null : 'open').catch(console.error) },
  }
}

interface WorkspacePanelProps {
  className: string
  label: string
  icon: LucideIcon
  expanded: boolean
  onToggle: () => void
  onHeadingContextMenu?: (position: { x: number; y: number }) => void
  detail?: string
  title?: string
  children: ReactNode
}

export function WorkspacePanel({ className, label, icon: Icon, expanded, onToggle, onHeadingContextMenu, detail, title, children }: WorkspacePanelProps) {
  const panel = useRef<HTMLElement>(null)
  const content = useRef<HTMLDivElement>(null)
  const visibleHeight = useRef(0)
  const heightAnimation = useRef<Animation | null>(null)
  const bodyId = useId()
  const [keepContent, setKeepContent] = useState(expanded)
  const [exitSize, setExitSize] = useState<{ width: number; height: number }>()
  const [animate, setAnimate] = useState(false)
  useLayoutEffect(() => {
    const element = panel.current!
    const observer = new ResizeObserver(([entry]) => {
      visibleHeight.current = entry.borderBoxSize[0].blockSize
    })
    observer.observe(element, { box: 'border-box' })
    return () => {
      observer.disconnect()
      heightAnimation.current?.cancel()
    }
  }, [])

  useLayoutEffect(() => {
    const element = panel.current!
    const previous = heightAnimation.current
    if (expanded && previous?.playState === 'running') {
      previous.reverse()
      return
    }
    previous?.cancel()
    heightAnimation.current = null
    if (!animate || expanded || !visibleHeight.current || matchMedia('(prefers-reduced-motion: reduce)').matches) return
    // A scrollable panel may only show a fraction of its directory tree.
    const motion = getComputedStyle(element)
    heightAnimation.current = element.animate([
      { height: visibleHeight.current + 'px' },
      { height: motion.minHeight },
    ], {
      duration: parseFloat(motion.getPropertyValue('--panel-duration')),
      easing: motion.getPropertyValue('--panel-easing').trim(),
    })
  }, [expanded, animate])

  useEffect(() => {
    if (expanded) {
      setExitSize(undefined)
      setKeepContent(true)
      return
    }
    // Keep the outgoing content until the shell finishes shrinking, including on a rapid reversal.
    let current = true
    const transitions = panel.current?.getAnimations() ?? []
    void Promise.allSettled(transitions.map(animation => animation.finished)).then(() => {
      if (!current) return
      setKeepContent(false)
      setExitSize(undefined)
    })
    return () => { current = false }
  }, [expanded])

  return <aside ref={panel} className={'workspace-panel ' + className} data-expanded={expanded} data-animate={animate} aria-label={label}>
    <button className="workspace-panel-heading" type="button" aria-label={label} title={title ?? label}
      aria-expanded={expanded} aria-controls={bodyId} aria-haspopup={onHeadingContextMenu ? 'menu' : undefined}
      onContextMenu={onHeadingContextMenu && (event => {
        event.preventDefault()
        event.currentTarget.focus({ preventScroll: true })
        onHeadingContextMenu({ x: event.clientX, y: event.clientY })
      })}
      onKeyDown={onHeadingContextMenu && (event => {
        if (event.key !== 'ContextMenu' && !(event.shiftKey && event.key === 'F10')) return
        event.preventDefault()
        const rect = event.currentTarget.getBoundingClientRect()
        onHeadingContextMenu({ x: rect.left, y: rect.bottom })
      })}
      onClick={() => {
        // Clip the outgoing contents at their current size so the file list, tree and
        // preview don't have to lay out again at every intermediate panel width.
        if (expanded && content.current) {
          const { width, height } = content.current.getBoundingClientRect()
          setExitSize({ width, height })
        }
        setAnimate(true)
        onToggle()
      }}>
      <Icon size={18} aria-hidden="true" />
      <span className="workspace-panel-label" aria-hidden="true">
        <strong>{label}</strong>{detail && <small title={detail}>{detail}</small>}<ChevronDown size={14} />
      </span>
    </button>
    <div ref={content} className="workspace-panel-content" id={bodyId} inert={!expanded} style={expanded ? undefined : exitSize}>
      {(expanded || keepContent) && children}
    </div>
  </aside>
}
