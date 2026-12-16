import type { ChildProcessWithoutNullStreams } from 'node:child_process'

type Options = {
  start: () => ChildProcessWithoutNullStreams
  startupError: string
  maxReplyBytes: number
  processGroup?: boolean
}

type Pending<Reply> = {
  resolve: (value: Reply) => void
  reject: (error: Error) => void
  failure?: Error
  needsCleanup: boolean
}

// One lazy, serial JSON-lines pipe per turn. A failed write or a missing reply may
// mean input was already delivered. Never replay it, even after a worker crash.
export function desktopHelper<Request extends { action: string }, Reply>(turn: AbortSignal, options: Options) {
  let worker: ReturnType<typeof start> | undefined

  function start() {
    const child = options.start()
    let pending: Pending<Reply> | undefined
    let stopping = false
    let stderr = '', bytes = 0
    const chunks: Buffer[] = []
    let forceStop: NodeJS.Timeout | undefined
    function kill() {
      if (!child.pid) return
      if (!options.processGroup) { child.kill(); return }
      try { process.kill(-child.pid, 'SIGKILL') }
      catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ESRCH') child.kill('SIGKILL') }
    }
    function stop(error: Error) {
      if (stopping) return
      stopping = true
      if (pending) pending.failure = error
      if (!pending?.needsCleanup) { kill(); return }
      // Close the pipe for PeekNamedPipe/poll. Give the helper time to
      // release held input or restore the pasteboard before termination.
      child.stdin.destroy()
      forceStop ??= setTimeout(kill, 5000)
    }
    const onAbort = () => stop(new Error('桌面操作已取消。'))
    turn.addEventListener('abort', onAbort, { once: true })
    child.on('error', () => stop(new Error(options.startupError)))
    const disconnected = () => stop(new Error('桌面工具连接已断开，请重新 inspect。'))
    child.stdin.on('error', disconnected)
    child.stdout.on('error', disconnected)
    child.stderr.on('error', disconnected)
    child.stderr.on('data', chunk => { stderr = (stderr + chunk).slice(-6000) })
    child.once('close', () => {
      clearTimeout(forceStop)
      turn.removeEventListener('abort', onAbort)
      worker = undefined
      // Do not release keyboard ownership until an interrupted helper has exited.
      pending?.reject(pending.failure ?? new Error(stderr.trim() || '桌面工具意外退出，请先 inspect 核对结果，勿重复输入。'))
    })
    child.stdout.on('data', (chunk: Buffer) => {
      if (stopping) return
      const end = chunk.indexOf(10)
      if (!pending || (end >= 0 && end !== chunk.length - 1)) return stop(new Error('桌面工具返回了意外的数据。'))
      bytes += chunk.length
      if (bytes > options.maxReplyBytes) return stop(new Error('窗口截图或无障碍树过大，请缩小窗口后重试。'))
      chunks.push(chunk)
      if (end < 0) return
      try {
        const reply = JSON.parse(Buffer.concat(chunks, bytes).toString('utf8'))
        if (reply.error) {
          const error = Object.assign(new Error(reply.error.message), { code: reply.error.code })
          // macOS can cache a negative privacy decision in the requesting process.
          // Retire it before reporting the error, without retrying the request.
          if (['permissions_pending', 'ax_denied', 'screen_denied'].includes(error.code)) stop(error)
          else pending.reject(error)
        } else pending.resolve(reply)
      } catch { stop(new Error('桌面工具回执无效，请先 inspect 核对结果。')) }
      chunks.length = bytes = 0
    })
    return async (request: Request, signal: AbortSignal) => {
      if (pending) throw new Error('另一个桌面操作正在进行。')
      if (stopping) throw new Error('桌面工具正在退出，请重新 inspect。')
      const data = JSON.stringify(request) + '\n'
      const timer = setTimeout(() => stop(new Error('桌面工具超时；请查看窗口现状，不要重复输入。')), 90_000)
      if (signal !== turn) signal.addEventListener('abort', onAbort, { once: true })
      try {
        return await new Promise<Reply>((resolve, reject) => {
          // Let macOS finish its focus guard on launch or menu activation,
          // just as a tap must release a held key or button before exit.
          const needsCleanup = ['click', 'key', 'drag', 'type', 'scroll', 'paste', 'pressMenu'].includes(request.action) ||
            (process.platform === 'darwin' && request.action === 'open')
          pending = { resolve, reject, needsCleanup }
          try { child.stdin.write(data) } catch { disconnected() }
        })
      } finally {
        clearTimeout(timer)
        if (signal !== turn) signal.removeEventListener('abort', onAbort)
        pending = undefined
      }
    }
  }

  return async (request: Request, signal: AbortSignal) => {
    turn.throwIfAborted()
    signal.throwIfAborted()
    worker ??= start()
    return worker(request, signal)
  }
}
