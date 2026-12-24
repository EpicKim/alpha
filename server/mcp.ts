import { createHash } from 'node:crypto'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js'
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js'
import type { Tool } from '@modelcontextprotocol/sdk/types.js'
import type { AgentTool } from '@earendil-works/pi-agent-core'
import type { ImageContent, TextContent } from '@earendil-works/pi-ai/compat'
import type { McpConfig, McpSubagentTarget, McpToolInfo } from '../shared/mcp'
import { mcpChanges, mcpConfig, mcpConfigs } from './mcp-settings'
import { HttpError } from './http'
import { dataDirectory } from './paths'

function environment(name: string) {
  const value = process.env[name]
  if (!value) throw new HttpError(400, 'Alpha 服务进程缺少环境变量 ' + name + '。')
  return value
}

const active = new Map<() => Promise<void>, string>()

mcpChanges.on('changed', (id: string) => {
  for (const [close, owner] of active) if (owner === id) void close().catch(() => {})
})

export async function shutdownMcp() {
  await Promise.allSettled([...active.keys()].map(close => close()))
}

function transportFor(connection: McpConfig['connection'], lifetime: AbortSignal) {
  if (connection.type === 'stdio') return new StdioClientTransport({
    command: connection.command, args: connection.args, cwd: dataDirectory(), stderr: 'ignore',
    env: Object.fromEntries(connection.env.map(key => [key, environment(key)])),
  })
  return new StreamableHTTPClientTransport(new URL(connection.url), {
    requestInit: { redirect: 'error', headers: connection.bearerEnv ? { Authorization: 'Bearer ' + environment(connection.bearerEnv) } : {} },
    fetch: (url, init) => {
      const signal = init?.method === 'DELETE' ? AbortSignal.timeout(2000) : lifetime
      return fetch(url, { ...init, signal: init?.signal ? AbortSignal.any([signal, init.signal]) : signal })
    },
  })
}

async function connect(config: McpConfig, signal: AbortSignal) {
  signal.throwIfAborted()
  const lifetime = new AbortController()
  const transport = transportFor(config.connection, lifetime.signal)
  const client = new Client({ name: 'Alpha', version: '1.0' })
  let closing: Promise<void> | undefined
  function close() {
    closing ??= (async () => {
      lifetime.abort()
      if (transport instanceof StreamableHTTPClientTransport) await transport.terminateSession().catch(() => {})
      await client.close()
    })().finally(() => {
      signal.removeEventListener('abort', cancel)
      active.delete(close)
    })
    return closing
  }
  function cancel() { void close().catch(() => {}) }
  active.set(close, config.id)
  signal.addEventListener('abort', cancel, { once: true })
  // SDK request timeouts do not cover notifications/initialized.
  const deadline = setTimeout(cancel, 15000)
  try {
    const options = { signal: lifetime.signal }
    await client.connect(transport, options)
    const tools: Tool[] = []
    const cursors = new Set<string>()
    if (client.getServerCapabilities()?.tools) {
      let cursor: string | undefined
      do {
        const page = await client.listTools({ cursor }, options)
        tools.push(...page.tools)
        cursor = page.nextCursor
        if (tools.length > 2048 || (cursor && cursors.has(cursor))) throw new Error('无效的 MCP 工具目录。')
        if (cursor) cursors.add(cursor)
      } while (cursor)
    }
    lifetime.signal.throwIfAborted()
    return { client, tools, close }
  } catch (error) {
    await close()
    signal.throwIfAborted()
    if (error instanceof HttpError) throw error
    throw new HttpError(502, '无法连接「' + config.name + '」，请检查服务地址、凭据或启动命令。')
  } finally { clearTimeout(deadline) }
}

export async function inspectMcp(id: string, signal: AbortSignal): Promise<McpToolInfo[]> {
  const session = await connect(mcpConfig(id), signal)
  try { return session.tools.map(({ name, description }) => ({ name, description })) }
  finally { await session.close() }
}

function agentTool(config: McpConfig, tool: Tool, client: Client, turnSignal: AbortSignal): AgentTool {
  const suffix = createHash('sha256').update(config.id + '/' + tool.name).digest('hex').slice(0, 12)
  const alias = tool.name.replace(/[^\w-]/g, '_').slice(0, 46)
  return {
    name: 'mcp_' + alias + '_' + suffix, label: config.name + ' · ' + tool.name,
    description: config.name + ' / ' + tool.name + '\n' + (tool.description ?? ''),
    parameters: tool.inputSchema,
    async execute(_id, args, toolSignal) {
      if (mcpConfig(config.id).revision !== config.revision) throw new Error('MCP 配置已更新，请在下一轮使用。')
      const signal = toolSignal ? AbortSignal.any([turnSignal, toolSignal]) : turnSignal
      signal.throwIfAborted()
      const result = await client.callTool({ name: tool.name, arguments: args as Record<string, unknown> }, undefined, { signal, timeout: 60000 })
      if (!Array.isArray(result.content)) throw new Error('MCP 服务返回了无效结果。')
      if (result.isError) throw new Error(result.content.filter(block => block.type === 'text').map(block => block.text).join('\n').slice(0, 4000) || 'MCP 工具执行失败。')
      const content: (TextContent | ImageContent)[] = result.content.map(block => {
        if (block.type === 'image') return { type: 'image', data: block.data, mimeType: block.mimeType }
        if (block.type === 'text') return { type: 'text', text: block.text }
        if (block.type === 'audio') return { type: 'text', text: '音频（' + block.mimeType + '）' }
        if (block.type === 'resource') return { type: 'text', text: String(block.resource.text ?? block.resource.uri) }
        return { type: 'text', text: JSON.stringify(block) }
      })
      if (result.structuredContent) {
        const text = JSON.stringify(result.structuredContent)
        if (!content.some(block => block.type === 'text' && block.text === text)) content.push({ type: 'text', text })
      }
      return { content, details: { resultSummary: config.name + ' · ' + tool.name } }
    },
  }
}

export async function withMcpTools<T>(target: 'manager' | McpSubagentTarget | undefined, signal: AbortSignal,
  run: (tools: AgentTool[], unavailable: string[]) => Promise<T>) {
  const configs = target && mcpConfigs().filter(config => target === 'manager' ? config.manager :
    config.subagents.some(item => item.workflowId === target.workflowId && item.subagentId === target.subagentId))
  if (!configs?.length) return run([], [])
  const connections = await Promise.allSettled(configs.map(config => connect(config, signal)))
  const tools: AgentTool[] = [], unavailable: string[] = []
  try {
    signal.throwIfAborted()
    connections.forEach((entry, i) => {
      if (entry.status === 'rejected') unavailable.push(configs[i].name)
      else tools.push(...entry.value.tools.map(tool => agentTool(configs[i], tool, entry.value.client, signal)))
    })
    return await run(tools.sort((a, b) => a.name.localeCompare(b.name)), unavailable.sort())
  } finally {
    await Promise.allSettled(connections.flatMap(entry => entry.status === 'fulfilled' ? [entry.value.close()] : []))
  }
}
