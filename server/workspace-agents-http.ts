import type { IncomingMessage, ServerResponse } from 'node:http'
import { HttpError, json, readObject, validateRequest } from './http'
import { workspaceAgents } from './workspace-agents'

export async function workspaceAgentsRequest(req: IncomingMessage, res: ServerResponse) {
  try {
    validateRequest(req)
    if (req.method !== 'POST' && req.method !== 'PUT') throw new HttpError(405, '不支持此请求方法。')
    json(res, 200, await workspaceAgents(await readObject(req), req.method === 'PUT'))
  } catch (error) {
    json(res, error instanceof HttpError ? error.status : 500, { error: error instanceof Error ? error.message : '文件操作失败。' })
  }
}
