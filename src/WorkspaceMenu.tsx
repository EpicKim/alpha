import { useEffect, useLayoutEffect, useRef } from 'react'
import { createPortal } from 'react-dom'

interface MenuItem {
  label: string
  action: () => void
  disabled?: boolean
  shortcut?: string
}

export function WorkspaceMenu({ x, y, label, items, onClose }: {
  x: number; y: number; label: string; items: MenuItem[]; onClose: () => void
}) {
  const menu = useRef<HTMLDivElement>(null)
  const previousFocus = useRef(document.activeElement)
  useLayoutEffect(() => {
    const element = menu.current!
    element.style.left = Math.max(4, Math.min(x, innerWidth - element.offsetWidth - 4)) + 'px'
    element.style.top = Math.max(4, Math.min(y, innerHeight - element.offsetHeight - 4)) + 'px'
    element.querySelector<HTMLButtonElement>('button:enabled')?.focus({ preventScroll: true })
  }, [x, y])
  useEffect(() => {
    window.addEventListener('resize', onClose)
    return () => window.removeEventListener('resize', onClose)
  }, [onClose])
  function close() {
    onClose()
    if (previousFocus.current instanceof HTMLElement) previousFocus.current.focus({ preventScroll: true })
  }
  return createPortal(<>
    <div className="workspace-menu-backdrop" aria-hidden="true" onClick={close} onAuxClick={close}
      onContextMenu={event => { event.preventDefault(); close() }} />
    <div ref={menu} role="menu" aria-label={label} className="workspace-context-menu"
      onContextMenu={event => event.preventDefault()} onKeyDown={event => {
        const buttons = [...event.currentTarget.querySelectorAll<HTMLButtonElement>('button:enabled')]
        const index = buttons.indexOf(document.activeElement as HTMLButtonElement)
        switch (event.key) {
          case 'Escape': case 'Tab': close(); break
          case 'ArrowDown': buttons[(index + 1) % buttons.length]?.focus(); break
          case 'ArrowUp': buttons[(index + buttons.length - 1) % buttons.length]?.focus(); break
          case 'Home': buttons[0]?.focus(); break
          case 'End': buttons.at(-1)?.focus(); break
          default: return
        }
        event.preventDefault()
        event.stopPropagation()
      }}>
      {items.map(item => <button key={item.label} role="menuitem" type="button" disabled={item.disabled}
        onClick={() => { close(); item.action() }}>{item.label}{item.shortcut && <kbd>{item.shortcut}</kbd>}</button>)}
    </div>
  </>, document.body)
}
