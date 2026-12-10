import { createHash, randomBytes, randomUUID } from 'node:crypto'
import { existsSync, lstatSync, mkdirSync, readFileSync, realpathSync, renameSync, rmdirSync, rmSync, writeFileSync } from 'node:fs'
import { createServer, request, type IncomingMessage, type ServerResponse } from 'node:http'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { tryFileLock } from './file-lock'
import { HttpError, json } from './http'

type Handle = (req: IncomingMessage, res: ServerResponse) => Promise<unknown>
interface Peer { path: string; secret: string }

// Retire the old empty lock databases before touching the previous owner's IPC endpoint.
function retireLockDatabases(directory: string) {
  for (const name of ['runtime-lock.sqlite', 'memory-state.sqlite']) {
    const path = join(directory, name)
    if (!existsSync(path)) continue
    const db = new DatabaseSync(path)
    try {
      db.exec('BEGIN EXCLUSIVE')
      if (db.prepare('SELECT 1 FROM sqlite_schema LIMIT 1').get()) throw new Error(`旧锁文件含有数据：${path}`)
      db.exec('COMMIT')
    } catch (error) {
      if ((error as { errcode?: number }).errcode === 5) throw new Error('请先退出正在使用旧数据库的 Alpha 服务，再启动新版本。')
      throw error
    } finally { db.close() }
    rmSync(path)
  }
}

export class SharedRuntime {
  private releaseLock?: () => void
  private readonly registry: string
  private own?: Promise<void>
  private pipe?: ReturnType<typeof createServer>
  private socketDirectory?: string
  private stopping = false

  constructor(private readonly directory: string, private readonly initialize: () => Promise<void>, private readonly handle: Handle) {
    mkdirSync(directory, { recursive: true, mode: 0o700 })
    this.registry = join(directory, 'runtime-endpoint.json')
  }

  async prepare() {
    if (this.stopping) throw new HttpError(503, '工作台服务正在退出。')
    if (!this.own) {
      this.releaseLock = tryFileLock(join(this.directory, 'runtime.lock'))
      if (!this.releaseLock) return false
      try { retireLockDatabases(this.directory) }
      catch (error) { this.releaseLock(); this.releaseLock = undefined; throw error }
      this.own = this.startOwner().catch(error => {
        this.releaseOwner()
        throw error
      })
    }
    await this.own
    if (this.stopping) throw new HttpError(503, '工作台服务正在退出。')
    return true
  }

  async dispatch(req: IncomingMessage, res: ServerResponse) {
    if (await this.prepare()) return this.handle(req, res)
    return this.forward(req, res)
  }

  private async startOwner() {
    const id = randomUUID()
    let path: string
    if (process.platform === 'win32') path = '\\\\.\\pipe\\alpha-' + id
    else {
      // Unix socket paths are short on macOS. Reclaim the same private location after a crash.
      const uid = process.getuid!()
      const namespace = createHash('sha256').update(realpathSync(this.directory)).digest('hex').slice(0, 24)
      const directory = join('/tmp', 'alpha-' + uid + '-' + namespace)
      mkdirSync(directory, { recursive: true, mode: 0o700 })
      const info = lstatSync(directory)
      if (!info.isDirectory() || info.uid !== uid || (info.mode & 0o077) !== 0)
        throw new Error('本机服务通信目录权限无效。')
      this.socketDirectory = directory
      path = join(directory, 'api')
      rmSync(path, { force: true })
    }
    const secret = randomBytes(32).toString('hex')
    const pipe = createServer(async (req, res) => {
      if (req.headers['x-alpha-runtime'] !== secret) return json(res, 403, {})
      delete req.headers['x-alpha-runtime']
      try {
        await this.own
        if (this.stopping) throw new HttpError(503, '工作台服务正在退出。')
        await this.handle(req, res)
      } catch (error) { this.respondError(res, error) }
    })
    this.pipe = pipe
    await new Promise<void>((resolve, reject) => {
      pipe.once('error', reject)
      pipe.listen({ path, readableAll: false, writableAll: false }, resolve)
    })
    const temp = this.registry + '.' + id
    try {
      writeFileSync(temp, JSON.stringify({ path, secret }), { flag: 'wx', mode: 0o600 })
      renameSync(temp, this.registry)
    } finally { rmSync(temp, { force: true }) }
    await this.initialize()
  }

  private forward(req: IncomingMessage, res: ServerResponse) {
    let peer: Peer
    try { peer = JSON.parse(readFileSync(this.registry, 'utf8')) as Peer }
    catch { throw new HttpError(503, '工作台服务正在启动，请重试。') }
    const upstream = request({
      socketPath: peer.path, agent: false, path: req.url, method: req.method,
      headers: { ...req.headers, connection: 'close', 'x-alpha-runtime': peer.secret },
    }, incoming => {
      if (res.destroyed) { incoming.destroy(); return }
      res.writeHead(incoming.statusCode ?? 502, incoming.headers)
      res.flushHeaders()
      incoming.once('error', () => res.destroy())
      incoming.pipe(res)
    })
    upstream.once('error', () => this.respondError(res, new HttpError(503, '工作台服务连接已断开，请重试。')))
    res.once('close', () => upstream.destroy())
    req.once('error', () => upstream.destroy())
    req.pipe(upstream)
  }

  private respondError(res: ServerResponse, error: unknown) {
    if (res.destroyed) return
    if (res.headersSent) { res.destroy(); return }
    json(res, error instanceof HttpError ? error.status : 500,
      { error: error instanceof HttpError ? error.message : '本机服务出错，请检查服务状态。' })
  }

  private releaseOwner() {
    try {
      this.pipe?.close()
      this.pipe?.closeAllConnections()
      if (this.socketDirectory) rmdirSync(this.socketDirectory)
      rmSync(this.registry, { force: true })
    } finally {
      this.pipe = undefined
      this.socketDirectory = undefined
      this.releaseLock?.()
      this.releaseLock = undefined
      this.own = undefined
    }
  }

  async close(stopOwner: () => Promise<void>) {
    this.stopping = true
    if (this.own) {
      await this.own
      try { await stopOwner() } finally { this.releaseOwner() }
    }
  }
}
