import { once } from 'node:events'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { setTimeout as delay } from 'node:timers/promises'
import { browserCallPage, activePreviewCall, type ManagerChat } from '../shared/manager'
import { activeEgoBrowserRun, currentBrowserPreview, savedBrowserPreview } from './ego-browser'
import { desktopPreview } from './desktop-preview'
import { validateRequest, HttpError } from './http'

export async function managerPreview(req: IncomingMessage, res: ServerResponse, getChat: (id: string) => ManagerChat) {
  const url = validateRequest(req)
  if (req.method !== 'GET' || req.headers['sec-fetch-site'] === 'cross-site') throw new HttpError(403, '请通过 alpha 页读取预览。')
  const chatId = url.searchParams.get('chat') ?? ''
  const page = url.searchParams.get('page') ?? 'p1'
  if (!/^[\w-]{1,128}$/.test(chatId) || !/^p[1-9]\d*$/.test(page)) throw new HttpError(400, '预览参数无效。')
  const chat = getChat(chatId)
  const call = activePreviewCall(chat)
  if (!call || call.id !== url.searchParams.get('call') || page !== browserCallPage(call.target)) throw new HttpError(409, '预览已切换。')
  const stillActive = () => activePreviewCall(getChat(chatId))?.id === call.id
  res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-store', 'Cross-Origin-Resource-Policy': 'same-origin', 'X-Accel-Buffering': 'no' })
  res.flushHeaders()
  if (call.name === 'computer_use') {
    const preview = desktopPreview(chatId, call.id)
    if (!preview) {
      res.end(call.state === 'running' ? 'retry: 400\n\n' : 'event: ended\ndata: {}\n\n')
      return
    }
    if (typeof preview.source === 'string') {
      res.end('data: ' + preview.source + '\n\nevent: ended\ndata: {}\n\n')
      return
    }
    const closed = new AbortController()
    res.once('close', () => closed.abort())
    const signal = AbortSignal.any([closed.signal, preview.signal])
    try {
      let frame: string | undefined
      while (!signal.aborted && stillActive()) {
        const next = await preview.source(signal)
        if (!next || signal.aborted) break
        if (next !== frame) {
          if (!stillActive()) break
          frame = next
          if (!res.write('data: ' + frame + '\n\n')) await once(res, 'drain', { signal })
        }
        await delay(550, undefined, { signal })
      }
    } catch {
      if (!signal.aborted) res.end('event: unavailable\ndata: {}\n\n')
    } finally {
      if (!res.destroyed && !res.writableEnded) res.end('event: cleared\ndata: {}\n\n')
    }
    return
  }
  const run = activeEgoBrowserRun(chatId)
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
  const releasePreview = run.subscribePreview()
  const abort = new AbortController()
  const signal = AbortSignal.any([abort.signal, run.signal])
  const stop = () => abort.abort()
  res.once('close', stop)
  let sentId: string | undefined
  const sendLatest = async () => {
    const frame = currentBrowserPreview(chatId, page)
    if (!frame || frame.id === sentId || res.destroyed || res.writableEnded) return
    sentId = frame.id
    if (!res.write('data: ' + frame.data + '\n\n')) await once(res, 'drain', { signal })
  }
  try {
    while (!signal.aborted) {
      if (!stillActive()) return void res.end('event: cleared\ndata: {}\n\n')
      // Frames are produced by completed browser actions. Reading this
      // in-memory value keeps preview passive and never inserts a screenshot
      // command between browser-use operations.
      await sendLatest()
      await delay(100, undefined, { signal })
    }
  } catch {
    if (!signal.aborted) res.end('event: unavailable\ndata: {}\n\n')
  } finally {
    res.off('close', stop)
    releasePreview()
    if (run.signal.aborted && !res.destroyed && !res.writableEnded) end()
  }
}
