import { randomUUID } from 'node:crypto'
import type { TerminalJob, TerminalLog } from '../shared/terminal'
import { prepareWorkspaceCommand, type CommandSandboxOptions } from './command-sandbox'
import { terminalWriteRoots } from './file-access'
import { HttpError } from './http'

const outputLimit = 32 * 1024
const jobs = new Map<string, CommandRun>()
const active = new Set<CommandRun>()
const lifecycle = new AbortController()

class CommandRun {
  readonly info: TerminalJob
  readonly finished: Promise<void>
  private readonly child: ReturnType<Awaited<ReturnType<typeof prepareWorkspaceCommand>>['launch']>
  private output = Buffer.alloc(0)
  private bytes = 0
  private stopping = false
  private closed = false

  constructor(readonly chat: string, cwd: string, command: string, sandbox: Awaited<ReturnType<typeof prepareWorkspaceCommand>>) {
    this.info = { id: randomUUID(), command, cwd, state: 'running', startedAt: new Date().toISOString() }
    const child = this.child = sandbox.launch()
    // Decode each pipe independently: a character can arrive in two chunks with a stderr write between them.
    for (const pipe of [child.stdout, child.stderr]) {
      pipe.setEncoding('utf8')
      pipe.on('data', (chunk: string) => this.append(Buffer.from(chunk)))
    }
    child.once('error', error => this.append(Buffer.from(error.message)))
    // Reap children in the same group even if they inherited a pipe from a shell that exited.
    if (process.platform !== 'win32') child.once('exit', () => this.killGroup())
    this.finished = new Promise(resolve => child.once('close', (code, signal) => {
      this.closed = true
      if (signal && !this.stopping) this.append(Buffer.from('\n终止信号 ' + signal))
      this.info.state = this.stopping ? 'stopped' : code === 0 ? 'succeeded' : 'failed'
      this.info.exitCode = code ?? undefined
      void sandbox.cleanup().catch(() => {}).finally(() => { active.delete(this); resolve() })
    }))
    active.add(this)
  }

  private append(chunk: Buffer) {
    this.bytes += chunk.length
    const combined = Buffer.concat([this.output, chunk])
    let start = Math.max(0, combined.length - outputLimit)
    while ((combined[start] & 0xc0) === 0x80) start++
    this.output = combined.subarray(start)
  }

  log(offset = 0): TerminalLog {
    const first = this.bytes - this.output.length
    const start = Math.max(0, offset - first)
    return { ...this.info, output: this.output.toString('utf8', start), nextOffset: this.bytes, truncated: offset < first }
  }

  private killGroup() {
    const pid = this.child.pid
    if (!pid) return
    if (process.platform === 'win32') {
      this.child.kill()
      return
    }
    try { process.kill(-pid, 'SIGKILL') }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ESRCH') this.child.kill('SIGKILL') }
  }

  stop() {
    if (this.closed) return
    this.stopping = true
    this.killGroup()
  }
}

function pruneHistory(chat: string) {
  const history = [...jobs.values()].filter(job => job.info.state !== 'running')
  const local = history.filter(job => job.chat === chat)
  for (const old of local.slice(0, Math.max(0, local.length - 15))) jobs.delete(old.info.id)
  for (const old of history.slice(0, Math.max(0, history.length - 127))) jobs.delete(old.info.id)
}

export async function startCommand(chat: string, cwd: string, command: string, background: boolean,
  options: CommandSandboxOptions = {}, signal?: AbortSignal) {
  const execution = signal ? AbortSignal.any([signal, lifecycle.signal]) : lifecycle.signal
  const sandbox = await prepareWorkspaceCommand(cwd, command,
    { model: options.model, writableRoots: terminalWriteRoots(chat), dangerFullAccess: options.dangerFullAccess === true }, execution)
  try {
    execution.throwIfAborted()
    if (background) {
      const running = [...jobs.values()].filter(job => job.info.state === 'running')
      if (running.length >= 64 || running.filter(job => job.chat === chat).length >= 8) throw new Error('后台终端已满，请先停止一个任务。')
      pruneHistory(chat)
    }
    const run = new CommandRun(chat, cwd, command, sandbox)
    if (background) jobs.set(run.info.id, run)
    return run
  } catch (error) {
    await sandbox.cleanup()
    throw error
  }
}

export function activeTerminalDirectories() {
  return [...active].map(job => job.info.cwd)
}

export function terminalJobs(chat: string) {
  return [...jobs.values()].filter(job => job.chat === chat).map(job => ({ ...job.info })).reverse()
}

function findJob(chat: string, id: string) {
  const job = jobs.get(id)
  if (!job || job.chat !== chat) throw new HttpError(404, '当前对话没有此后台任务。')
  return job
}

export function terminalLog(chat: string, id: string, offset = 0) {
  if (!Number.isSafeInteger(offset) || offset < 0) throw new HttpError(400, '日志位置无效。')
  return findJob(chat, id).log(offset)
}

export async function stopTerminalJob(chat: string, id: string) {
  const run = findJob(chat, id)
  run.stop()
  await run.finished
  return run.log()
}

export async function shutdownTerminals() {
  lifecycle.abort()
  const running = [...active]
  for (const job of running) job.stop()
  await Promise.all(running.map(job => job.finished))
  jobs.clear()
}
