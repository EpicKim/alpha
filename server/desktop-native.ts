import { spawn } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { buildDesktopBinary, type DesktopBinary } from './desktop-build'
import { desktopHelper } from './desktop-helper'

const mac = process.platform === 'darwin'
const packaged = process.argv.includes('--production')
// Share only in-flight builds. A new turn checks the dev cache again in case
// sources changed, a previous compile failed, or output was cleaned.
function executable(name: DesktopBinary) {
  if (packaged) {
    const path = fileURLToPath(new URL(`../native/${name}${mac ? '' : '.exe'}`, import.meta.url))
    return () => Promise.resolve(path)
  }
  let building: Promise<string> | undefined
  return () => building ??= buildDesktopBinary(name).finally(() => { building = undefined })
}

export const prepareDesktopControl = executable('desktop-control')
const prepareIndicator = executable('desktop-overlay')
export function prepareDesktopOverlay() {
  return prepareIndicator().catch(error => {
    console.warn(error)
    return undefined
  })
}

type Overlay = { write(line: string): void; prepareCapture?(): Promise<void>; end(): Promise<void> }

// A cached controller can return a frame while the indicator is still building.
// Keep only the latest target. Windows must stay hidden throughout a capture.
export function nativeDesktopOverlay(start: (path: string) => Overlay, ready = prepareDesktopOverlay()) {
  let worker: Overlay | undefined, pending: string | undefined, executable: string | undefined
  let ended = false, capturing = false
  let closing: Promise<void> | undefined
  function flush() {
    if (ended || capturing || !executable || !pending) return
    try {
      worker ??= start(executable)
      worker.write(pending)
    } catch { /* decoration must not fail a completed action */ }
    pending = undefined
  }
  void ready.then(path => { executable = path; flush() })
  function end() {
    ended = true
    pending = undefined
    // Both a lost readiness pipe and a turn abort can request cleanup.
    return closing ??= Promise.resolve().then(() => worker?.end()).catch(() => {})
  }
  return {
    write(line: string) {
      if (ended) return
      capturing = false
      if (line !== 'resume' || !pending) pending = line
      flush()
    },
    async prepareCapture() {
      if (ended) return
      capturing = true
      try { await worker?.prepareCapture?.() }
      catch { await end() }
    },
    end,
  }
}

export function nativeDesktopHelper<Request extends { action: string }, Reply>(turn: AbortSignal, maxReplyBytes: number) {
  let path: string
  const run = desktopHelper<Request, Reply>(turn, {
    start: () => spawn(path, [], { detached: mac, cwd: mac ? '/' : undefined, windowsHide: true, stdio: 'pipe' }),
    processGroup: mac, maxReplyBytes,
    startupError: '无法启动桌面工具，请检查 Alpha 安装并重启服务。',
  })
  return async (request: Request, signal: AbortSignal) => {
    if (!path) {
      turn.throwIfAborted()
      signal.throwIfAborted()
      // A canceled tool stops waiting without canceling a shared dev build.
      const lifetime = AbortSignal.any([turn, signal])
      const ready = prepareDesktopControl()
      path = await new Promise<string>((resolve, reject) => {
        const abort = () => reject(lifetime.reason)
        lifetime.addEventListener('abort', abort, { once: true })
        ready.then(resolve, reject).finally(() => lifetime.removeEventListener('abort', abort))
      })
    }
    return run(request, signal)
  }
}
