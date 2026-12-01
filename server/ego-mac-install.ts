import { execFile } from 'node:child_process'
import { mkdir, mkdtemp, readdir, rm, rmdir } from 'node:fs/promises'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'

const exec = promisify(execFile)

// Use the user Applications directory so an install never needs sudo. Keep the
// mounted image outside the temporary download directory for safe cleanup.
export async function installMacImage(url: string, signal: AbortSignal, progress?: (text: string) => void) {
  const dir = await mkdtemp(join(tmpdir(), 'alpha-ego-'))
  const image = join(dir, 'Ego Lite.dmg')
  let mount: string | undefined
  let mounted = false
  try {
    progress?.('正在下载 Ego Lite')
    await exec('/usr/bin/curl', ['--fail', '--silent', '--show-error', '--location', '--proto', '=https', '--proto-redir', '=https', '--max-time', '300', '--output', image, '--', url], { signal })
    mount = await mkdtemp(join(tmpdir(), 'alpha-ego-volume-'))
    await exec('/usr/bin/hdiutil', ['attach', '-readonly', '-nobrowse', '-mountpoint', mount, image], { signal, timeout: 60000 })
    mounted = true
    const candidates = (await readdir(mount, { withFileTypes: true })).filter(entry => entry.isDirectory() && /^ego[ -]?lite\.app$/i.test(entry.name))
    if (candidates.length !== 1) throw new Error('未在磁盘映像中找到 Ego Lite。')
    const name = candidates[0].name
    const source = join(mount, name)
    await exec('/usr/sbin/spctl', ['--assess', '--type', 'execute', source], { signal, timeout: 60000 })
    const apps = join(homedir(), 'Applications')
    await mkdir(apps, { recursive: true })
    const target = join(apps, name)
    progress?.('正在安装 Ego Lite')
    // Claim an empty target. Never merge into an existing app on retry.
    await mkdir(target)
    try { await exec('/usr/bin/ditto', [source, target], { signal, timeout: 120000 }) }
    catch (error) { await rm(target, { recursive: true, force: true }); throw error }
    await exec('/usr/bin/open', [target], { signal, timeout: 20000 })
    return '已安装到用户应用程序目录。请在 Ego Lite 窗口确认系统授权并完成首次设置，然后重新检测。'
  } finally {
    if (mount) {
      if (mounted) await exec('/usr/bin/hdiutil', ['detach', mount], { timeout: 30000 }).catch(() => {})
      await rmdir(mount).catch(() => {})
    }
    await rm(dir, { recursive: true, force: true })
  }
}
