import { EventEmitter } from 'node:events'
import { randomUUID } from 'node:crypto'
import { mkdirSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import type { McpConfig } from '../shared/mcp'
import { HttpError } from './http'
import { dataDirectory } from './paths'

export const mcpChanges = new EventEmitter()

const idPattern = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/
const envPattern = /^[A-Za-z_][A-Za-z0-9_]*$/
function directory() { return join(dataDirectory(), 'mcp') }
function pathFor(id: string) {
  if (!idPattern.test(id)) throw new HttpError(404, '找不到 MCP 服务。')
  return join(directory(), id + '.json')
}

export function mcpConfig(id: string): McpConfig {
  try { return JSON.parse(readFileSync(pathFor(id), 'utf8')) }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') throw new HttpError(404, '找不到 MCP 服务。')
    throw error
  }
}

export function mcpConfigs(): McpConfig[] {
  let files: string[]
  try { files = readdirSync(directory()) }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return []
    throw error
  }
  return files.filter(file => file.endsWith('.json') && idPattern.test(file.slice(0, -5)))
    .map(file => mcpConfig(file.slice(0, -5))).sort((a, b) => a.name.localeCompare(b.name))
}

function object(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new HttpError(400, 'MCP 配置格式有误。')
  return value as Record<string, unknown>
}
function field(value: unknown, label: string, max: number) {
  if (typeof value !== 'string' || !value.trim() || value.length > max || /[\x00-\x1f]/.test(value)) throw new HttpError(400, label + '无效。')
  return value.trim()
}
function strings(value: unknown): string[] {
  if (!Array.isArray(value) || value.length > 128 || value.some(s => typeof s !== 'string' || s.length > 8192 || s.includes('\0')))
    throw new HttpError(400, '命令参数或环境变量列表无效。')
  return value
}
function parseConnection(raw: unknown): McpConfig['connection'] {
  const c = object(raw)
  if (c.type === 'stdio') {
    const env = strings(c.env ?? [])
    if (!env.every(name => envPattern.test(name))) throw new HttpError(400, '请填写有效的环境变量名。')
    return { type: 'stdio', command: field(c.command, '可执行程序', 2048), args: strings(c.args ?? []), env }
  }
  if (c.type !== 'http') throw new HttpError(400, '请选择 MCP 连接方式。')
  const url = URL.parse(field(c.url, '服务地址', 8192))
  if (!url || !['http:', 'https:'].includes(url.protocol) || url.username || url.password)
    throw new HttpError(400, '请填写 HTTP 或 HTTPS 服务地址。')
  const bearerEnv = c.bearerEnv || ''
  if (typeof bearerEnv !== 'string' || (bearerEnv && !envPattern.test(bearerEnv))) throw new HttpError(400, 'Bearer 环境变量名无效。')
  return { type: 'http', url: url.href, bearerEnv }
}

export function saveMcpConfig(body: Record<string, unknown>, id?: string): McpConfig {
  if (id && body.revision !== mcpConfig(id).revision) throw new HttpError(409, '服务配置已变化，请重新打开。')
  if (typeof body.manager !== 'boolean' || !Array.isArray(body.subagents) || body.subagents.length > 1024)
    throw new HttpError(400, '请选择有效的 MCP 使用范围。')
  const subagents = body.subagents.map(raw => {
    const item = object(raw)
    return { workflowId: field(item.workflowId, '工作流 ID', 256), subagentId: field(item.subagentId, 'subagent ID', 256) }
  })
  const config: McpConfig = { id: id ?? randomUUID(), revision: randomUUID(), name: field(body.name, '服务名称', 80),
    manager: body.manager, subagents, connection: parseConnection(body.connection) }
  mkdirSync(directory(), { recursive: true, mode: 0o700 })
  const path = pathFor(config.id), temp = join(directory(), config.revision + '.tmp')
  try {
    writeFileSync(temp, JSON.stringify(config), { mode: 0o600, flag: 'wx' })
    renameSync(temp, path)
  } finally { rmSync(temp, { force: true }) }
  mcpChanges.emit('changed', config.id)
  return config
}

export function deleteMcpConfig(id: string, revision: unknown) {
  if (mcpConfig(id).revision !== revision) throw new HttpError(409, '服务配置已变化，请重新打开。')
  rmSync(pathFor(id))
  mcpChanges.emit('changed', id)
}
