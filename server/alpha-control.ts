import { Type, type Static } from '@mariozechner/pi-ai'
import { commitDefaults, commitEnabled, commitKey, commitLabels, displayLanguage, displayLanguageKey, displayLanguages,
  replyLanguage, replyLanguageKey, replyLanguages, type CommitOption } from '../shared/alpha-settings'
import type { Store } from './store'
import type { PromptTool } from './tool-prompt'
import { HttpError } from './http'

function settings(values: Record<string, string>, workspace?: string) {
  return [
    { key: 'displayLanguage', name: '界面语言', scope: 'global', options: displayLanguages, value: displayLanguage(values[displayLanguageKey]), storageKey: displayLanguageKey },
    { key: 'replyLanguage', name: '当前 Agent 的回复语言', scope: 'agent', options: replyLanguages, value: replyLanguage(values[replyLanguageKey(workspace)]), storageKey: replyLanguageKey(workspace) },
    ...Object.keys(commitDefaults).map(id => {
      const key = id as CommitOption
      return { key, name: commitLabels[key][0], scope: 'global', options: [false, true], value: commitEnabled(key, values[commitKey(key)]), storageKey: commitKey(key) }
    }),
  ]
}

const parameters = Type.Object({
  action: Type.Union([Type.Literal('settings.list'), Type.Literal('settings.set'), Type.Literal('workspace.create'), Type.Literal('chat.create')]),
  key: Type.Optional(Type.String({ description: 'settings.set 使用 settings.list 返回的 key。' })),
  value: Type.Optional(Type.Union([Type.Boolean(), Type.String()], { description: '目标值，开关使用布尔值。' })),
  name: Type.Optional(Type.String({ minLength: 1, maxLength: 80, description: '新工作区的文件夹名称。' })),
  task: Type.Optional(Type.String({ minLength: 1, maxLength: 65536, description: '仅当用户要求立即启动新项目时提供完整交接任务。省略则仅创建空工作区。' })),
}, { additionalProperties: false })

type CreateWorkspace = (name: string, task?: string) => { name: string; chatId: string; workspacePath: string; taskStarted: boolean }
export function alphaControlTool(store: Store, workspace: string | undefined, root: string, create: CreateWorkspace, createChat?: (toolCallId: string) => { chatId: string; taskStarted: boolean }): PromptTool {
  return {
    name: 'alpha_control', label: '管理 Alpha', parameters,
    description: `查询或修改 Alpha 设置（界面语言、当前 Agent 回复语言、开发开关），在 ${root} 创建工作区，或用 chat.create 将当前消息转交到同项目的新会话（无需其他参数）。每条用户消息最多创建一个工作区。`,
    // The SDK coerces values (including null and 0) before execute. Require the
    // original JSON types for settings writes and workspace creation.
    prepareArguments(args) {
      if (!args || typeof args !== 'object' || Array.isArray(args)) throw new HttpError(400, '工具参数必须是对象。')
      const { key, value, name, task } = args as Static<typeof parameters>
      if (key !== undefined && typeof key !== 'string') throw new HttpError(400, '设置名称必须是文本。')
      if (typeof key === 'string' && Object.hasOwn(commitDefaults, key) && typeof value !== 'boolean')
        throw new HttpError(400, '无效的设置值，开关需要 true 或 false。')
      if ((name !== undefined && typeof name !== 'string') || (task !== undefined && typeof task !== 'string'))
        throw new HttpError(400, '工作区名称和任务必须是文本。')
      return args
    },
    promptGuidelines: [
      '用户提出与当前上下文明确无关的独立需求时，在执行需求前调用 alpha_control 的 chat.create，自动转交当前消息及附件到同项目的新会话。追问、补充、纠正、回答问题、查询进度、继续任务或无法确定关联时留在当前会话。首次消息不转交；同一批工具中仅调用此操作，成功后原会话结束处理。',
      '用户明确开始独立新项目时用 alpha_control 的 workspace.create 并提供 task；当前项目开发和已初始化项目的交接任务在原工作区完成，不重复创建。仅讨论或先要方案时不创建；项目归属不明时先澄清。',
      '按 workspace.create 回执报告是否初始化成功；taskStarted 为真时说明 Agent 已开始工作，后续在对应项目交付。',
    ],
    async execute(_id, args, signal) {
      signal?.throwIfAborted()
      const { action, key, value, name, task } = args as Static<typeof parameters>
      if (action === 'chat.create') {
        if (key !== undefined || value !== undefined || name !== undefined || task !== undefined) throw new HttpError(400, '新会话直接转交当前消息，无需其他参数。')
        if (!createChat) throw new HttpError(409, '当前上下文不能创建新会话。')
        const result = createChat(_id)
        return { content: [{ type: 'text', text: JSON.stringify(result) }], details: result }
      }
      if (action === 'workspace.create') {
        if (typeof name !== 'string' || key !== undefined || value !== undefined ||
          (task !== undefined && (typeof task !== 'string' || !task.trim() || task.length > 65536))) throw new HttpError(400, '请提供工作区名称，需要启动时提供完整任务。')
        const result = create(name, task?.trim())
        return { content: [{ type: 'text', text: JSON.stringify(result) }], details: result }
      }
      if (name !== undefined || task !== undefined) throw new HttpError(400, '设置操作不接受工作区参数。')
      const entries = settings(store.clientPreferences, workspace)
      if (action === 'settings.list' && key === undefined && value === undefined) {
        const list = entries.map(({ storageKey: _, ...entry }) => entry)
        return { content: [{ type: 'text', text: JSON.stringify(list) }], details: { resultSummary: '已查询设置' } }
      }
      const entry = entries.find(item => item.key === key)
      if (action !== 'settings.set' || !entry || !entry.options.some(option => option === value)) throw new HttpError(400, '无效的设置或目标值，请查看 settings.list。')
      const saved = store.saveClientPreferences({ [entry.storageKey]: String(value) })
      const result = settings(saved, workspace).find(item => item.key === key)!
      const receipt = { key, value: result.value, scope: result.scope }
      return { content: [{ type: 'text', text: JSON.stringify(receipt) }], details: { resultSummary: `${entry.name} · ${receipt.value}` } }
    },
  }
}
