import type { IncomingMessage, ServerResponse } from 'node:http'
import { HttpError, json, readObject } from './http'
import { inspectMcp } from './mcp'
import { deleteMcpConfig, mcpConfigs, saveMcpConfig } from './mcp-settings'

export async function mcpRequest(req: IncomingMessage, res: ServerResponse, path: string) {
  const [, , , id, action, ...rest] = path.split('/')
  if (rest.length) throw new HttpError(404, '接口不存在。')
  if (!id && !action && req.method === 'GET') return json(res, 200, mcpConfigs())
  if (!action && ((!id && req.method === 'POST') || (id && req.method === 'PUT')))
    return json(res, id ? 200 : 201, saveMcpConfig(await readObject(req), id))
  if (id && !action && req.method === 'DELETE') {
    deleteMcpConfig(id, (await readObject(req)).revision)
    return json(res, 200, { deleted: true })
  }
  if (id && action === 'tools' && req.method === 'POST') {
    await readObject(req)
    const controller = new AbortController()
    const cancel = () => controller.abort()
    res.once('close', cancel)
    try { json(res, 200, await inspectMcp(id, controller.signal)) }
    finally { res.off('close', cancel) }
    return
  }
  throw new HttpError(405, '不支持此请求方法。')
}
