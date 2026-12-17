import { spawn } from 'node:child_process'
import { existsSync } from 'node:fs'
import { mkdtemp, realpath, rm, stat } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { delimiter, isAbsolute, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const macosNetworkPolicy = `(allow system-socket
  (require-all
    (socket-domain AF_SYSTEM)
    (socket-protocol 2)))
(allow mach-lookup
  (global-name "com.apple.bsd.dirhelper")
  (global-name "com.apple.system.opendirectoryd.libinfo")
  (global-name "com.apple.system.opendirectoryd.membership")
  (global-name "com.apple.SecurityServer")
  (global-name "com.apple.networkd")
  (global-name "com.apple.ocspd")
  (global-name "com.apple.trustd.agent")
  (global-name "com.apple.SystemConfiguration.DNSConfiguration")
  (global-name "com.apple.SystemConfiguration.configd"))
(allow mach-lookup (global-name "com.apple.TrustEvaluationAgent"))
(allow sysctl-read (sysctl-name-regex #"^net.routetable"))`

function profile(writableRoots: number) {
  const extra = Array.from({ length: writableRoots }, (_, index) =>
    `(allow file-write* (subpath (param "WRITE${index}")))`).join('\n')
  return `(version 1)
(deny default)
(allow file-read* process-fork process-exec sysctl-read)
(allow signal (target same-sandbox))
(allow network* (local ip "*:*"))
(allow network-outbound (remote ip "*:*"))
${macosNetworkPolicy}
(allow network-outbound (literal "/private/var/run/mDNSResponder"))
(deny network-outbound (remote tcp "localhost:5566") (remote tcp (param "CONTROL")))
(allow file-write* (subpath (param "WORKSPACE")) (subpath (param "SCRATCH")) (literal "/dev/null"))
${extra}
`
}

const linuxSandbox = ['/usr/bin/bwrap', '/bin/bwrap'].find(existsSync)
const powershell = join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe')
let windowsTerminalEnabled = () => false

const shellDisabledMessage = '本机 PowerShell 已关闭。'
export const shellDisabledReminder = shellDisabledMessage + '[打开权限设置](#settings/permissions)'

export function configureWindowsTerminal(enabled: () => boolean) {
  windowsTerminalEnabled = enabled
}

const windowsBootstrap = `
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
[Console]::OutputEncoding = $OutputEncoding = [Text.UTF8Encoding]::new($false)
Add-Type -LiteralPath $env:ALPHA_JOB_SOURCE
[AlphaTerminalJob]::Attach()
$script = [ScriptBlock]::Create($env:ALPHA_COMMAND)
Remove-Item Env:ALPHA_COMMAND, Env:ALPHA_JOB_SOURCE
& $script
if ($LASTEXITCODE) { exit $LASTEXITCODE }
`

export function sandboxUnavailable(surface: 'chat' | 'settings' = 'chat') {
  if (process.platform === 'darwin' && existsSync('/usr/bin/sandbox-exec')) return
  if (process.platform === 'linux') return linuxSandbox ? undefined : '终端需要 Linux bubblewrap，请安装系统软件包 bubblewrap 后重试。'
  if (process.platform === 'win32') {
    if (!windowsTerminalEnabled()) return surface === 'settings' ? shellDisabledMessage : shellDisabledReminder
    if (!existsSync(powershell)) return '未找到系统 Windows PowerShell。'
    return
  }
  return '本机缺少受支持的命令沙箱。终端支持 macOS 的 sandbox-exec 和 Linux 的 bubblewrap。'
}

function backend(cwd: string, scratch: string, command: string, writableRoots: string[], dangerFullAccess: boolean) {
  if (dangerFullAccess && process.platform !== 'win32') {
    return { path: '/bin/sh', args: ['-c', command] }
  }
  const unavailable = sandboxUnavailable()
  if (unavailable) throw new Error(unavailable)
  if (process.platform === 'win32') {
    return { path: powershell, args: ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command', windowsBootstrap] }
  }
  if (process.platform === 'darwin') {
    const configured = Number(process.env.PORT ?? 4317)
    const port = Number.isInteger(configured) && configured > 0 && configured <= 65535 ? configured : 4317
    const roots = writableRoots.flatMap((root, index) => ['-D', 'WRITE' + index + '=' + root])
    return { path: '/usr/bin/sandbox-exec', args: ['-D', 'CONTROL=localhost:' + port, '-D', 'WORKSPACE=' + cwd, '-D', 'SCRATCH=' + scratch,
      ...roots, '-p', profile(writableRoots.length), '/bin/sh', '-c', command] }
  }
  if (process.platform === 'linux') {
    const roots = writableRoots.flatMap(root => root === cwd ? [] : ['--bind', root, root])
    return { path: linuxSandbox!, args: ['--die-with-parent', '--unshare-all', '--ro-bind', '/', '/', '--dev', '/dev',
      '--proc', '/proc', '--bind', cwd, cwd, ...roots, '--bind', scratch, scratch, '--chdir', cwd, '--', '/bin/sh', '-c', command] }
  }
  throw new Error('本机缺少受支持的命令沙箱。终端支持 macOS 的 sandbox-exec 和 Linux 的 bubblewrap。')
}

export interface CommandSandboxOptions {
  model?: { id: string; provider: string }
  chatId?: string
  writableRoots?: string[]
  dangerFullAccess?: boolean
}

async function existingDirectories(paths: string[]) {
  const roots = new Set<string>()
  for (const path of paths) {
    if (!isAbsolute(path)) continue
    try {
      const actual = await realpath(path)
      if ((await stat(actual)).isDirectory()) roots.add(actual)
    } catch {
      // A remembered directory may have been moved or deleted since approval.
    }
  }
  return [...roots]
}

export async function prepareWorkspaceCommand(cwd: string, command: string, options: CommandSandboxOptions = {}, signal?: AbortSignal) {
  signal?.throwIfAborted()
  if (await realpath(cwd) !== resolve(cwd)) throw new Error('工作目录已变化，请重新选择工作区。')
  const scratch = await mkdtemp(join(await realpath(tmpdir()), 'alpha-shell-'))
  try {
    const writableRoots = await existingDirectories(options.writableRoots ?? [])
    const spec = backend(cwd, scratch, command, writableRoots, options.dangerFullAccess === true)
    signal?.throwIfAborted()
    const windows = process.platform === 'win32'
    const windowsEnv = windows ? Object.fromEntries(
      ['SystemRoot', 'SystemDrive', 'ComSpec', 'PATHEXT', 'USERPROFILE', 'APPDATA', 'LOCALAPPDATA', 'ProgramData', 'ProgramFiles', 'ProgramFiles(x86)', 'ProgramW6432', 'PSModulePath', 'USERNAME', 'USERDOMAIN']
        .filter(key => process.env[key] !== undefined).map(key => [key, process.env[key]]),
    ) : {}
    const launch = () => spawn(spec.path, spec.args, {
      cwd, detached: !windows, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'],
      env: { ...windowsEnv, ALPHA_MODEL: options.model?.id, ALPHA_PROVIDER: options.model?.provider, ALPHA_CHAT_ID: options.chatId,
        PATH: [join(process.cwd(), 'bin'), process.env.PATH].filter(Boolean).join(delimiter), ...(windows && {
        ALPHA_JOB_SOURCE: fileURLToPath(new URL('./windows-terminal-job.cs', import.meta.url)),
        // Let PowerShell flush formatted objects on success. An unconditional
        // exit here would drop short tables such as Get-NetTCPConnection.
        ALPHA_COMMAND: command + '\nif ($?) { $global:LASTEXITCODE = 0 } elseif (-not $LASTEXITCODE) { $global:LASTEXITCODE = 1 }',
      }), HOME: process.env.HOME, LANG: process.env.LANG, LC_ALL: process.env.LC_ALL,
        TMPDIR: scratch, TMP: scratch, TEMP: scratch, XDG_CACHE_HOME: scratch, npm_config_cache: scratch },
    })
    const cleanup = () => rm(scratch, { recursive: true, force: true, maxRetries: 3 })
    return { launch, cleanup }
  } catch (error) {
    await rm(scratch, { recursive: true, force: true })
    throw error
  }
}
