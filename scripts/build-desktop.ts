import { pathToFileURL } from 'node:url'
import { Arch, type Configuration } from 'electron-builder'
import { buildDesktopBinary } from '../server/desktop-build'

async function buildPrograms(arch: string) {
  await Promise.all([buildDesktopBinary('desktop-control', { arch }), buildDesktopBinary('desktop-overlay', { arch })])
}

// Electron Builder runs this hook for each architecture, including both halves of a universal app.
export default {
  async beforePack({ electronPlatformName, arch }) {
    if (electronPlatformName !== process.platform) throw new Error(`请在 ${electronPlatformName} 上构建桌面工具。`)
    await buildPrograms(Arch[arch])
  },
} satisfies Configuration

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) await buildPrograms(process.arch)
