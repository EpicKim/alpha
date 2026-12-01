import { once } from 'node:events'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { setTimeout as delay } from 'node:timers/promises'
import { browserCallPage, latestBrowserCall, type ManagerChat } from '../shared/manager'
import { activeEgoBrowserRun, savedBrowserPreview } from './ego-browser'
import { validateRequest, HttpError } from './http'

export async function managerPreview(req: IncomingMessage, res: ServerResponse, getChat: (id: string) => ManagerChat) {
  const url = validateRequest(req)
  if (req.method !== 'GET' || req.headers['sec-fetch-site'] === 'cross-site') throw new HttpError(403, '请通过 alpha 页读取预览。')
  const chatId = url.searchParams.get('chat') ?? ''
  const page = url.searchParams.get('page') ?? 'p1'
  if (!/^[\w-]{1,128}$/.test(chatId) || !/^p[1-9]\d*$/.test(page)) throw new HttpError(400, '预览参数无效。')
  const chat = getChat(chatId)
  const call = latestBrowserCall(chat)
  if (!call || call.id !== url.searchParams.get('call') || page !== browserCallPage(call.target)) throw new HttpError(409, '浏览器页面已切换。')
  const run = activeEgoBrowserRun(chatId)
  res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-store', 'Cross-Origin-Resource-Policy': 'same-origin', 'X-Accel-Buffering': 'no' })
  res.flushHeaders()
  const end = () => {
    const frame = savedBrowserPreview(chatId, call.id, page)
    if (frame) res.write('data: ' + frame + '\n\n')
    res.end('event: ended\ndata: {}\n\n')
  }
  if (!run) {
    if (call.state === 'running' && chat.status === 'pending') res.end('retry: 350\n\n')
    else end()
    return
  }
  const abort = new AbortController()
  const signal = AbortSignal.any([abort.signal, run.signal])
  const stop = () => abort.abort()
  res.once('close', stop)
  try {
    while (!signal.aborted) {
      const frame = await run.capturePreview(page, signal)
      if (!res.write('data: ' + frame + '\n\n')) await once(res, 'drain', { signal })
      await delay(350, undefined, { signal })
    }
  } catch {
    if (!signal.aborted) res.end('event: unavailable\ndata: {}\n\n')
  } finally {
    res.off('close', stop)
    if (run.signal.aborted && !res.destroyed && !res.writableEnded) end()
  }
}
