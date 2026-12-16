// Keep only the current turn's preview source. A live source validates the
// window on every subscription, including a reconnect after a long pause.
type PreviewSource = string | ((signal: AbortSignal) => Promise<string | undefined>)
type DesktopPreview = { call: string; source: PreviewSource; signal: AbortSignal }
const current = new Map<string, DesktopPreview>()

export function desktopPreview(chat: string, call: string) {
  const frame = current.get(chat)
  if (frame?.call === call && !frame.signal.aborted) return frame
}

export function previewPublisher(chat: string | undefined, turn: AbortSignal) {
  let lifetime: AbortController | undefined
  function clear() {
    if (!lifetime || !chat) return
    if (current.get(chat)?.signal === lifetime.signal) current.delete(chat)
    lifetime.abort()
    lifetime = undefined
  }
  turn.addEventListener('abort', clear, { once: true })
  return {
    clear,
    publish(call: string, source: PreviewSource) {
      clear()
      if (!chat || turn.aborted) return
      lifetime = new AbortController()
      current.set(chat, { call, source, signal: lifetime.signal })
    },
  }
}
