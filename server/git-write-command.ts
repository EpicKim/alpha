import { spawn } from 'node:child_process'
import { HttpError } from './http'

// Hooks and local transports can outlive git. On timeout, signal their process group and
// wait for close before refreshing the repository or releasing the write lock.
export function gitWrite(cwd: string, args: string[], index?: string) {
  return new Promise<void>((resolve, reject) => {
    const group = process.platform !== 'win32'
    const child = spawn('git', ['--literal-pathspecs', ...args], {
      cwd, detached: group, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'],
      env: { ...process.env, GIT_TERMINAL_PROMPT: '0', ...(index ? { GIT_INDEX_FILE: index } : {}) },
    })
    let output = ''
    const collect = (chunk: string) => { output = (output + chunk).slice(-65536) }
    child.stdout.setEncoding('utf8').on('data', collect)
    child.stderr.setEncoding('utf8').on('data', collect)
    let force: ReturnType<typeof setTimeout> | undefined
    function kill(sig: NodeJS.Signals) {
      if (!child.pid) return
      try { if (group) process.kill(-child.pid, sig); else child.kill(sig) }
      catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ESRCH') child.kill(sig) }
    }
    function stop() {
      if (force) return
      kill('SIGTERM')
      force = setTimeout(() => kill('SIGKILL'), 1500)
    }
    const timeout = setTimeout(stop, 60000)
    child.once('error', reject)
    child.once('close', (code, sig) => {
      clearTimeout(timeout)
      clearTimeout(force)
      if (code === 0) resolve()
      else reject(new HttpError(409, output.trim() || `Git 操作失败（${sig ?? code}）。`))
    })
  })
}
