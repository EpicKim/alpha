import { execFile, spawn } from 'node:child_process'
import { promisify } from 'node:util'
import { createInterface } from 'node:readline'
import { fileURLToPath } from 'node:url'
import { buildDesktopOverlay } from './desktop-build'
import { desktopHelper } from './desktop-helper'

const mac = process.platform === 'darwin'
let building: Promise<string> | undefined
export function prepareDesktopOverlay() {
  if (process.argv.includes('--production')) return Promise.resolve(fileURLToPath(new URL(`../native/desktop-overlay${mac ? '' : '.exe'}`, import.meta.url)))
  building ??= buildDesktopOverlay().finally(() => { building = undefined })
  return building.catch(error => { console.warn(error); return undefined })
}

export async function macWindowAtPoint(pid: number, x: number, y: number, signal: AbortSignal) {
  const path = await prepareDesktopOverlay()
  if (!path) return
  try {
    const { stdout } = await promisify(execFile)(path, ['--hit-test', ...[pid, x, y].map(String)], { signal, timeout: 2000 })
    const id = Number(stdout)
    if (Number.isSafeInteger(id) && id > 0) return id
  } catch {
    signal.throwIfAborted()
  }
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

function macOverlay(executable: string) {
  const child = spawn(executable, [], { detached: true, cwd: '/', stdio: ['pipe', 'ignore', 'ignore'] })
  child.on('error', () => { /* decoration is independent of input */ })
  child.stdin.on('error', () => { /* the overlay may have already closed */ })
  const closed = new Promise<void>(resolve => child.once('close', () => resolve()))
  const write = (line: string) => {
    // A destroyed pipe can still throw between the writable check and the write.
    try { if (child.stdin.writable) child.stdin.write(`${line}\n`) } catch { /* decoration only */ }
  }
  return {
    write,
    end() {
      try { child.stdin.end() } catch { /* the overlay may have already closed */ }
      const timer = setTimeout(() => {
        if (!child.pid) return
        try { process.kill(-child.pid, 'SIGKILL') }
        catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ESRCH') child.kill('SIGKILL') }
      }, 3000)
      return closed.finally(() => clearTimeout(timer))
    },
  }
}

function windowsOverlay(executable: string) {
  const child = spawn(executable, [], { windowsHide: true, stdio: ['pipe', 'pipe', 'ignore'] })
  child.on('error', () => { /* decoration is independent of input */ })
  child.stdin.on('error', () => child.kill())
  const lines = createInterface({ input: child.stdout })
  // A broken readiness pipe cannot confirm that the window is hidden. Wait
  // for the indicator to exit before allowing another capture.
  lines.on('error', () => child.kill())
  let stopped = false, ready: (() => void) | undefined
  lines.on('line', line => { if (line === 'ready') ready?.() })
  const closed = new Promise<void>(resolve => child.once('close', () => {
    stopped = true
    ready?.()
    resolve()
  }))
  const write = (line: string) => { if (child.stdin.writable) child.stdin.write(`${line}\n`) }
  return {
    write,
    async prepareCapture() {
      if (stopped) return
      const timer = setTimeout(() => child.kill(), 5000)
      try {
        await new Promise<void>(resolve => { ready = resolve; write('capture') })
      } finally { clearTimeout(timer); ready = undefined }
    },
    end() {
      try { child.stdin.end() } catch { child.kill() }
      const timer = setTimeout(() => child.kill(), 3000)
      return closed.finally(() => clearTimeout(timer))
    },
  }
}

export function desktopIndicator() {
  return nativeDesktopOverlay(mac ? macOverlay : windowsOverlay)
}

export type DriverRequest = { action: string; args: Record<string, unknown> }
export type DriverReply = { data: Record<string, unknown>; image?: string; failed?: boolean; code?: string; message?: string }

export function cuaDriver(turn: AbortSignal, onClose?: () => void) {
  const worker = fileURLToPath(new URL('./cua-worker.mjs', import.meta.url))
  const env: NodeJS.ProcessEnv = { CUA_DRIVER_RS_TELEMETRY_ENABLED: '0', CUA_DRIVER_EMBEDDED: '1' }
  if (process.versions.electron) env.ELECTRON_RUN_AS_NODE = '1'
  for (const key of ['HOME', 'USER', 'LOGNAME', 'PATH', 'LANG', 'TMPDIR', 'TEMP', 'TMP', 'SYSTEMROOT', 'USERPROFILE', 'APPDATA', 'LOCALAPPDATA',
    'DISPLAY', 'WAYLAND_DISPLAY', 'XDG_RUNTIME_DIR', 'XDG_SESSION_TYPE', 'XAUTHORITY', 'DBUS_SESSION_BUS_ADDRESS']) {
    if (process.env[key]) env[key] = process.env[key]
  }
  return desktopHelper<DriverRequest, DriverReply>(turn, {
    start: () => spawn(process.execPath, [worker], { env, cwd: mac ? '/' : undefined, detached: mac, windowsHide: true, stdio: 'pipe' }),
    onClose, processGroup: mac, maxReplyBytes: 12 * 1024 * 1024,
    startupError: '无法启动 Cua Driver，请检查 Alpha 安装。',
  })
}
