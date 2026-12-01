import { AsyncLocalStorage } from 'node:async_hooks'
import { readdir } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { egoInstallRequest, type EgoDependency } from '../shared/ego-dependency'
import { probeEgo } from './ego-browser'
import { readInstallGuide } from './ego-install-guide'
import { planTurn } from './manager-planner'

export const installingEgo = new AsyncLocalStorage<boolean>()

export async function detectEgo(): Promise<EgoDependency> {
  try {
    await probeEgo(AbortSignal.timeout(15000))
    return { state: 'ready' }
  } catch (err) {
    const detail = (err as Error).message
    if (detail.startsWith('请在已打开的 Ego Lite 窗口完成首次设置')) return { state: 'setup', detail }
    if (!detail.startsWith('找不到 ego-browser')) return { state: 'error', detail }
    if (process.env.ALPHA_EGO_BROWSER) return { state: 'error', detail: '检查为 ego-browser 配置的 CLI 路径并重启服务。' }
    if (process.platform === 'darwin') {
      for (const dir of ['/Applications', join(homedir(), 'Applications')]) {
        try {
          if ((await readdir(dir)).some(name => /^ego[ -]?lite\.app$/i.test(name))) return { state: 'setup', detail: '打开应用程序中的 Ego Lite，完成首次设置并启用 CLI。如已设置，请将 ALPHA_EGO_BROWSER 指向 CLI 后重启服务。' }
        } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') return { state: 'error', detail: '无法读取应用程序目录。' } }
      }
    }
    return { state: 'missing' }
  }
}

export const dependencyPlanner: typeof planTurn = async request => {
  if (!installingEgo.getStore() || request.messages.findLast(m => m.role === 'user')?.text !== egoInstallRequest) return planTurn(request)
  request.onActivity?.('正在检查 Ego Lite')
  const detected = await detectEgo()
  request.signal.throwIfAborted()
  if (detected.state !== 'missing') return { kind: 'reply', text: detected.detail || 'Ego Lite 已可用。' }
  if (!request.discovery.agents.some(agent => agent.id === 'pi' && agent.available)) return { kind: 'reply', text: '请先在「供应商」中配置 alpha 模型，再点击安装。' }
  request.onActivity?.('正在从 GitHub 读取 Ego Lite 官方安装指南')
  try {
    const guide = await readInstallGuide(request.signal)
    request.onActivity?.('已读取官方指南，正在准备本机安装步骤')
    return { kind: 'direct', agent: 'pi', text: '按官方指南安装 Ego Lite。', input: [
      egoInstallRequest, `平台 ${process.platform}，架构 ${process.arch}。`,
      '以下是服务端从指定仓库读取的安装指南。根据本机平台选择安装步骤，使用 run_terminal 执行适用的安装命令。仅执行本次安装所需步骤。需要桌面授权、首次设置、替换占位符或指南中缺少适用命令时，说明具体待办。最后通过可用工具检查安装状态，用中文报告结果。',
      guide,
    ].join('\n\n') }
  } catch (error) {
    request.signal.throwIfAborted()
    return { kind: 'reply', text: `无法准备 Ego Lite 官方安装指南：${(error as Error).message}。可重新点击安装。` }
  }
}
