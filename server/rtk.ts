import { execFile } from 'node:child_process'
import { constants } from 'node:fs'
import { access, mkdtemp, readdir, realpath, rm, stat } from 'node:fs/promises'
import { homedir, tmpdir } from 'node:os'
import { delimiter, dirname, isAbsolute, join } from 'node:path'
import { promisify } from 'node:util'
import type { RtkStatus } from '../shared/rtk'
import { HttpError } from './http'
import type { Store } from './store'

const exec = promisify(execFile)
const windows = process.platform === 'win32'
const localBin = join(homedir(), '.local', 'bin')
const cargoBin = join(process.env.CARGO_HOME || join(homedir(), '.cargo'), 'bin')
const extraDirs = windows ? [join(process.env.LOCALAPPDATA || '', 'Microsoft', 'WinGet', 'Links'), cargoBin]
  : [localBin, cargoBin, '/opt/homebrew/bin', '/usr/local/bin', '/home/linuxbrew/.linuxbrew/bin']
const installer = 'https://raw.githubusercontent.com/rtk-ai/rtk/refs/heads/master/install.sh'
const options = { cwd: homedir(), windowsHide: true, timeout: 5000, maxBuffer: 1024 * 1024 }

async function executable(name: string) {
  const dirs = new Set([...(process.env.PATH || '').split(delimiter), ...extraDirs])
  if (windows && name === 'rtk' && process.env.LOCALAPPDATA) {
    const packages = join(process.env.LOCALAPPDATA, 'Microsoft', 'WinGet', 'Packages')
    const entries = await readdir(packages).catch(() => [])
    for (const entry of entries) if (entry.startsWith('rtk-ai.rtk_')) dirs.add(join(packages, entry))
  }
  for (const dir of dirs) {
    // npm prepends project-local package binaries when starting Alpha via npm run.
    if (!isAbsolute(dir) || /[\\/]node_modules[\\/]\.bin[\\/]?$/i.test(dir)) continue
    const file = join(dir, windows ? `${name}.exe` : name)
    try { await access(file, constants.X_OK); if ((await stat(file)).isFile()) return file } catch { /* Try the next location. */ }
  }
}

function channelFor(path: string, target: string): RtkStatus['channel'] {
  if (target.includes('/Cellar/rtk/')) return 'Homebrew'
  if (windows && /[\\/]WinGet[\\/]/i.test(path + '\n' + target)) return 'WinGet'
  if (dirname(path) === cargoBin || dirname(target) === cargoBin) return 'Cargo'
  if (!windows && dirname(target) === localBin) return 'RTK'
}

// Ignore build metadata when comparing release precedence.
function newerRelease(before: string, after: string) {
  const release = /^(\d+\.\d+\.\d+)(?:-([\da-zA-Z-]+(?:\.[\da-zA-Z-]+)*))?(?:\+[\da-zA-Z-]+(?:\.[\da-zA-Z-]+)*)?$/
  const old = release.exec(before), next = release.exec(after)
  if (!old || !next) return false
  const core = next[1].localeCompare(old[1], 'en', { numeric: true })
  if (core !== 0) return core > 0
  if (!old[2] || !next[2]) return !!old[2] && !next[2]
  const left = old[2].split('.'), right = next[2].split('.')
  for (let i = 0; i < Math.min(left.length, right.length); i++) {
    const a = left[i], b = right[i]
    if (a === b) continue
    const numericA = /^\d+$/.test(a), numericB = /^\d+$/.test(b)
    if (numericA && numericB) return BigInt(b) > BigInt(a)
    if (numericA !== numericB) return numericA
    return b > a
  }
  return right.length > left.length
}

async function inspectRtk(enabled: boolean): Promise<{ status: RtkStatus; path?: string; target?: string }> {
  const path = await executable('rtk')
  if (!path) return { status: { enabled } }
  const target = await realpath(path)
  const channel = channelFor(path, target)
  try {
    const { stdout } = await exec(target, ['--version'], options)
    const version = /^rtk\s+(\d+\.\d+\.\d+[^\s]*)$/i.exec(stdout.trim())?.[1]
    if (version) return { path, target, status: { enabled, channel, version } }
  } catch { /* The settings page can still disable RTK or repair a known installation. */ }
  return { path, target, status: { enabled, channel, problem: '无法读取 RTK 版本。请检查本机安装。' } }
}

export async function detectRtk(enabled: boolean) {
  return (await inspectRtk(enabled)).status
}

async function installPackage(channel: RtkStatus['channel'], target?: string) {
  const update = !!target
  const opts = { ...options, timeout: 300_000, maxBuffer: 4 * 1024 * 1024 }
  if (channel === 'WinGet') {
    const winget = await executable('winget')
    if (!winget) throw new HttpError(409, '请先安装 WinGet。')
    try {
      await exec(winget, [update ? 'upgrade' : 'install', '--id', 'rtk-ai.rtk', '--exact', '--silent', '--accept-package-agreements', '--accept-source-agreements', '--disable-interactivity'], opts)
    } catch (err) {
      // APPINSTALLER_CLI_ERROR_UPDATE_NOT_APPLICABLE means the channel is already current.
      if (!update || (Number((err as NodeJS.ErrnoException).code) >>> 0) !== 0x8a15002b) throw err
    }
    return
  }
  if (channel === 'Cargo') {
    const cargo = await executable('cargo')
    if (!cargo) throw new HttpError(409, '请先安装 Cargo。')
    await exec(cargo, ['install', '--git', 'https://github.com/rtk-ai/rtk', '--branch', 'master', 'rtk', '--force', '--root', dirname(cargoBin)], opts)
    return
  }
  // An Intel and an Apple Silicon Homebrew can coexist. Upgrade the prefix that owns this RTK.
  const brew = channel === 'Homebrew' && target
    ? join(target.slice(0, target.lastIndexOf('/Cellar/rtk/')), 'bin', 'brew')
    : await executable('brew')
  const hasBottle = brew && !update && await exec(brew, ['info', 'rtk'], { ...options, timeout: 30000 })
    .then(({ stdout }) => stdout.split('\n')[0].includes('(bottled)')).catch(() => false)
  if (brew && (channel === 'Homebrew' || hasBottle)) {
    await exec(brew, [update ? 'upgrade' : 'install', 'rtk'], opts)
    return
  }
  const dir = await mkdtemp(join(tmpdir(), 'alpha-rtk-'))
  try {
    const script = join(dir, 'install.sh')
    await exec('curl', ['--fail', '--silent', '--show-error', '--location', '--proto', '=https', '--output', script, installer], { ...opts, timeout: 30000 })
    await exec('/bin/sh', [script], { ...opts, env: { ...process.env, RTK_INSTALL_DIR: localBin, RTK_SKIP_CHECKSUM: '0' } })
  } finally { await rm(dir, { recursive: true, force: true }) }
}

type RtkPreferences = Pick<Store, 'rtkEnabled' | 'setRtkEnabled'>
let changing: Promise<RtkStatus> | undefined

export function readRtkStatus(store: RtkPreferences) {
  return changing ?? detectRtk(store.rtkEnabled)
}

export async function changeRtk(store: RtkPreferences, action: unknown) {
  if (changing) throw new HttpError(409, 'RTK 操作进行中。')
  if (action !== 'enable' && action !== 'disable' && action !== 'install' && action !== 'update') {
    throw new HttpError(400, '未知的 RTK 操作。')
  }
  changing = applyRtkChange(store, action)
  try { return await changing }
  finally { changing = undefined }
}

async function applyRtkChange(store: RtkPreferences, action: 'enable' | 'disable' | 'install' | 'update') {
  if (action === 'disable') store.setRtkEnabled(false)
  const { status, path, target } = await inspectRtk(store.rtkEnabled)
  if (action === 'disable') return status
  if (action === 'enable') {
    if (!status.version) throw new HttpError(409, status.problem || '请先安装 RTK。')
    store.setRtkEnabled(true)
    return { ...status, enabled: true }
  }
  if (action === 'install' && target) {
    if (status.problem) throw new HttpError(409, status.problem)
    return status
  }
  if (action === 'update' && !status.channel) throw new HttpError(409, '请通过 RTK 的原安装渠道更新。')
  try {
    await installPackage(status.channel ?? (windows ? 'WinGet' : undefined), target)
  } catch (err) {
    if (err instanceof HttpError) throw err
    // Package-manager cleanup can fail after the new binary is already in place.
    if (action === 'update' && status.version) {
      const current = await inspectRtk(store.rtkEnabled).catch(() => undefined)
      if (current?.status.version && current.path === path && current.status.channel === status.channel
        && newerRelease(status.version, current.status.version)) return current.status
    }
    throw new HttpError(502, action === 'update' ? 'RTK 更新失败，请重试。' : 'RTK 安装失败，请重试。')
  }
  const result = await detectRtk(store.rtkEnabled)
  if (!result.version) throw new HttpError(409, result.problem || '安装结束，但未检测到 RTK。')
  return result
}

let enabled = () => false
export function configureRtk(setting: () => boolean) { enabled = setting }
export function rtkEnabled() { return enabled() }

// Rewrite only standalone commands. Pipes, redirects and shell expressions may depend on raw output.
export async function rtkCommand(command: string, signal?: AbortSignal) {
  if (!/^[a-z][\w-]*(?: +[\w./:@=,+-]+)*$/u.test(command) || command.startsWith('rtk ')) return undefined
  if (windows && !/^(git|rg|cargo|gh|docker|kubectl|npm|pnpm|npx|dotnet) /.test(command)) return undefined
  const path = await executable('rtk')
  if (!path) return undefined
  let output: string
  try {
    output = (await exec(path, ['rewrite', '--', command], { ...options, signal })).stdout
  } catch (err) {
    signal?.throwIfAborted()
    const { code, stdout, stderr } = err as { code?: number; stdout?: string; stderr?: string }
    if (code === 2) throw new Error(stdout?.trim() || stderr?.trim() || 'RTK 拒绝了此命令。')
    if (code !== 3 || !stdout) return undefined
    output = stdout
  }
  // Only accept a single literal RTK invocation. Keep the detected binary even outside PATH.
  const args = /^rtk ((?:[\w./:@=,+-]+)(?: +[\w./:@=,+-]+)*)$/u.exec(output.trim())?.[1]
  if (!args) return undefined
  const shell = windows ? `& '${path.replaceAll("'", "''")}' ${args}` : `'${path.replaceAll("'", "'\\''")}' ${args}`
  return { shell, display: `rtk ${args}` }
}
