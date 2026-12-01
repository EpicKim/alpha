import { once } from 'node:events'
import { Worker } from 'node:worker_threads'
import { imageSize } from 'image-size'

export const maxReadImageBytes = 32 * 1024 * 1024
const maxPixels = 32_000_000
const maxSide = 2000
const maxInlineBytes = (4.5 * 1024 * 1024) * 3 / 4

interface PreparedImage {
  data: string
  mimeType: string
  note: string
}

export async function prepareReadImage(bytes: Buffer, mimeType: string, signal?: AbortSignal): Promise<PreparedImage> {
  signal?.throwIfAborted()
  if (bytes.length > maxReadImageBytes) throw new Error('图片超过 32 MiB，请先缩小图片。')
  const { width, height, orientation = 1 } = imageSize(bytes)
  if (!width || !height || width * height > maxPixels) throw new Error('图片尺寸过大或无效，请先缩小图片。')
  const note = `已读取 ${mimeType} 图片（${width} × ${height}）。`

  // Image decoding and resampling can take seconds. Keep the agent's event loop available for cancellation.
  const worker = new Worker(new URL('./read-image-worker.mjs', import.meta.url), {
    workerData: { bytes, mimeType, maxSide, maxInlineBytes, orientation }, execArgv: [],
  })
  try {
    const [result] = await once(worker, 'message', { signal }) as [null | {
      bytes: Uint8Array; mimeType: string; width: number; height: number
    }]
    if (!result) return { data: bytes.toString('base64'), mimeType, note }
    return {
      data: Buffer.from(result.bytes).toString('base64'), mimeType: result.mimeType,
      note: `${note}已转换为 ${result.mimeType}（${result.width} × ${result.height}）。`,
    }
  } finally { await worker.terminate() }
}
