import { AsyncLocalStorage } from 'node:async_hooks'
import type { PromptTool } from './tool-prompt'
import { Type } from '@mariozechner/pi-ai'
import { authorizeTerminal, terminalChat } from './file-access'
import { rtkCommand, rtkEnabled } from './rtk'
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

export function managerTerminal(cwd: string, chatId?: string): PromptTool<typeof parameters> {
  // Keep the description free of the workspace path so the tool block stays identical
  // across workspaces and keeps its prompt cache entry. The path lives in the prompt.
  return {
    name: 'shell', label: '执行终端命令', executionMode: 'sequential', parameters,
    description: (process.platform === 'win32'
      ? 'Run a command directly in the host Windows PowerShell 5.1 as the current user, from the selected workspace. '
      : 'Run a shell command outside the sandbox in YOLO mode or inside the workspace sandbox by default in Ask mode. ') +
      'Prefer the `grep` tool for file content searches. ' +
      'Every command starts in this session\'s working directory and relative paths already resolve there, so do not prefix commands with cd into that directory. ' +
      'In Ask mode, set sandbox_permissions="require_escalated" and justification when the command must write outside the workspace; the user approves it before the command runs unsandboxed. ' +
      'Foreground commands have a five-minute timeout. Use background=true for servers, watchers or longer jobs; start the actual command without shell backgrounding. ' +
      'Prefer one command per call over chaining commands with echo "=== ... ===" separators.',
    async execute(_id, input, signal, update) {
      const { command } = input
      const background = 'background' in input && input.background === true
      const escalated = 'sandbox_permissions' in input && input.sandbox_permissions === 'require_escalated'
      const justification = 'justification' in input && typeof input.justification === 'string' ? input.justification.trim() : ''
      if (!command.trim() || command.length > 16384 || /[\u0000-\u0008\u000b-\u001f\u007f\u202a-\u202e\u2066-\u2069]/u.test(command)) {
        throw new Error('请输入有效的终端命令。')
      }
      if (escalated && !justification) throw new Error('申请沙箱升级时请填写 justification。')
      const rewritten = !background && rtkEnabled() ? await rtkCommand(command, signal) : undefined
      const actual = rewritten?.shell ?? command
      const mode = await authorizeTerminal(cwd, actual, signal, background, escalated ? { justification } : undefined)
      const dangerFullAccess = mode === 'yolo' || escalated
      const run = await startCommand(terminalChat(), cwd, actual, background, { dangerFullAccess, model: terminalModel.getStore()?.(), chatId }, signal)
      if (background) return result(JSON.stringify(run.info), '后台任务已启动')
      try {
        if (rewritten) update?.({ content: [], details: { command: rewritten.display } })
      } catch (error) {
        run.stop()
        await run.finished
        throw error
      }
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
