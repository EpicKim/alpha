import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import { access, constants, mkdir, mkdtemp, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'

const compile = promisify(execFile)
// Bundled development servers live under output/desktop-server, while tsx
// development runs live under server/. Allow the launcher to provide the
// checkout root so both modes use the same project-relative assets.
const projectRoot = process.env.ALPHA_PROJECT_ROOT ?? fileURLToPath(new URL('../', import.meta.url))
const sources = join(projectRoot, 'scripts')
const output = join(projectRoot, 'output/desktop-native')

const name = 'desktop-overlay'

function compiler(arch: string) {
  if (process.platform === 'darwin') {
    if (arch !== 'arm64' && arch !== 'x64') throw new Error(`不支持的 macOS 桌面工具架构 ${arch}`)
    const target = arch === 'arm64' ? 'arm64' : 'x86_64'
    return {
      command: '/usr/bin/xcrun', inputs: [`${name}.swift`],
      args: ['swiftc', '-O', '-target', `${target}-apple-macosx14.0`, `${name}.swift`, '-o', name],
    }
  }
  if (process.platform !== 'win32') throw new Error('桌面工具仅支持 macOS 和 Windows。')
  if (!['x64', 'ia32', 'arm64'].includes(arch)) throw new Error(`不支持的 Windows 桌面工具架构 ${arch}`)
  const framework = join(process.env.SystemRoot ?? 'C:\\Windows', 'Microsoft.NET', 'Framework', 'v4.0.30319')
  const source = 'desktop-overlay.cs'
  const markup = 'desktop-overlay.xaml'
  return {
    command: join(framework, 'csc.exe'), inputs: [source, markup],
    args: ['/nologo', '/noconfig', '/optimize+', '/target:exe', '/platform:anycpu', `/out:${name}.exe`,
      '/reference:System.dll,System.Core.dll,System.Drawing.dll',
      `/lib:${join(framework, 'WPF')}`, '/reference:PresentationFramework.dll,PresentationCore.dll,WindowsBase.dll,System.Xaml.dll,System.Windows.Forms.dll,System.Xml.dll', `/resource:${markup},${markup}`, source],
  }
}

// Build outside the request path. Publish only complete executables, even when
// a dev server and a release build start at the same time.
export async function buildDesktopOverlay(release?: { arch: string }) {
  const arch = release?.arch ?? process.arch
  const { command, inputs, args } = compiler(arch)
  const filename = process.platform === 'win32' ? `${name}.exe` : name
  const directory = join(output, `${process.platform}-${arch}`, release ? 'release' : 'dev')
  const hash = createHash('sha256').update(JSON.stringify([command, args]))
  const contents = await Promise.all(inputs.map(input => readFile(join(sources, input))))
  for (const data of contents) hash.update(data)
  const path = join(directory, filename)
  const stamp = `${path}.sha256`
  const digest = async (binary: string) => hash.copy().update(await readFile(binary)).digest('hex')
  if (!release) {
    try {
      await access(path, constants.X_OK)
      if (await readFile(stamp, 'utf8') === await digest(path)) return path
    } catch { /* missing or incomplete build */ }
  }
  await mkdir(directory, { recursive: true, mode: 0o700 })
  const work = await mkdtemp(join(directory, '.build-'))
  try {
    // Compile exactly the bytes that were hashed, even if a source is edited during the build.
    await Promise.all(inputs.map((input, i) => writeFile(join(work, input), contents[i])))
    await compile(command, args, { cwd: work, windowsHide: true, timeout: 120_000 })
    const binary = join(work, filename)
    if (!release) await writeFile(`${binary}.sha256`, await digest(binary))
    await rename(binary, path)
    if (!release) await rename(`${binary}.sha256`, stamp)
    return path
  } catch (error) {
    const detail = (error as { stdout?: string }).stdout?.trim() || (error as Error).message
    throw new Error(`无法编译 ${name}。${detail}`)
  } finally { await rm(work, { recursive: true, force: true }) }
}
