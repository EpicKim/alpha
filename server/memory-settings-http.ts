import type { IncomingMessage, ServerResponse } from 'node:http'
import { HttpError, json, readObject } from './http.js'
import { readMemory, saveMemory } from './memory-store.js'

export async function memorySettingsRequest(req: IncomingMessage, res: ServerResponse, directory: string) {
  if (req.method === 'GET') return json(res, 200, await readMemory(directory))
  if (req.method === 'PUT') {
    const { content, version } = await readObject(req)
    return json(res, 200, await saveMemory(content, version, directory))
  }
  res.setHeader('Allow', 'GET, PUT')
  throw new HttpError(405, '不支持此请求方法。')
}
