import { AsyncLocalStorage } from 'node:async_hooks'
import type { PromptTool } from './tool-prompt'
import { Type } from '@mariozechner/pi-ai'
import { authorizeTerminal, terminalChat } from './file-access'
import { startCommand } from './terminal-jobs'

export const terminalModel = new AsyncLocalStorage<() => { id: string; provider: string }>()

const parameters = Type.Object({
  command: Type.String({ minLength: 1, maxLength: 16384 }),
  sandbox_permissions: Type.Optional(Type.Literal('require_escalated', { description: 'Request approval to run outside the workspace sandbox.' })),
  justification: Type.Optional(Type.String({ minLength: 1, maxLength: 1000, description: 'Why the command needs to run outside the sandbox.' })),
  background: Type.Optional(Type.Boolean({ description: 'Keep a foreground service or long-running command alive between turns.' })),
})

function result(text: string, resultSummary: string) {
  return { content: [{ type: 'text' as const, text }], details: { resultSummary } }
}

export function managerTerminal(cwd: string): PromptTool<typeof parameters> {
  return {
    name: 'run_terminal', label: '执行终端命令', executionMode: 'sequential', parameters,
    promptGuidelines: [
      '当前模型 ID 和供应商配置来源可查环境变量 ALPHA_MODEL、ALPHA_PROVIDER。',
      '实际修改后，按用户使用的入口验证交付，依据工具输出说明结果及未验证项。用户拒绝操作时停止。',
      'Ask 模式仅可写工作区、临时目录和已授权目录；需要越界写入时，对同一条命令申请提权。',
    ],
    description: (process.platform === 'win32'
      ? 'Run a command directly in the host Windows PowerShell 5.1 as the current user, from the selected workspace. '
      : 'Run a shell command outside the sandbox in YOLO mode or inside the workspace sandbox by default in Ask mode. ') +
      'In Ask mode, set sandbox_permissions="require_escalated" and justification when the command must write outside the workspace; the user approves it before the command runs unsandboxed. ' +
      'Foreground commands have a five-minute timeout. Use background=true for servers, watchers or longer jobs; start the actual command without shell backgrounding.',
    async execute(_id, input, signal) {
      const { command } = input
      const background = 'background' in input && input.background === true
      const escalated = 'sandbox_permissions' in input && input.sandbox_permissions === 'require_escalated'
      const justification = 'justification' in input && typeof input.justification === 'string' ? input.justification.trim() : ''
      if (!command.trim() || command.length > 16384 || /[\u0000-\u0008\u000b-\u001f\u007f\u202a-\u202e\u2066-\u2069]/u.test(command)) {
        throw new Error('请输入有效的终端命令。')
      }
      if (escalated && !justification) throw new Error('申请沙箱升级时请填写 justification。')
      const mode = await authorizeTerminal(cwd, command, signal, background, escalated ? { justification } : undefined)
      const dangerFullAccess = mode === 'yolo' || escalated
      const run = await startCommand(terminalChat(), cwd, command, background, { dangerFullAccess, model: terminalModel.getStore()?.() }, signal)
      if (background) return result(JSON.stringify(run.info), '后台任务已启动')
      const timeout = AbortSignal.timeout(300_000)
      const execution = signal ? AbortSignal.any([signal, timeout]) : timeout
      const cancel = () => run.stop()
      execution.addEventListener('abort', cancel, { once: true })
      if (execution.aborted) cancel()
      try {
        await run.finished
        execution.throwIfAborted()
        const { output, exitCode, truncated } = run.log()
        const text = (truncated ? '[仅保留末尾输出]\n' : '') + output.trimEnd()
        const status = exitCode === undefined ? '命令已终止' : '退出码 ' + exitCode
        const report = [status, text].filter(Boolean).join('\n')
        if (exitCode !== 0) {
          const denied = process.platform !== 'win32' && /Operation not permitted|Permission denied/.test(text)
          const hint = denied && !dangerFullAccess
            ? '\n提示：如需在工作区外写入，请用同一条命令并设置 sandbox_permissions="require_escalated"，同时填写 justification 重试。'
            : ''
          throw new Error(report + hint)
        }
        return result(report, status)
      } finally { execution.removeEventListener('abort', cancel) }
    },
  }
}
