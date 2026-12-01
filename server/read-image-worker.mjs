import { parentPort, workerData } from 'node:worker_threads'
import photon from '@silvia-odwyer/photon-node'

const { bytes, mimeType, maxSide, maxInlineBytes, orientation } = workerData

function preparePreview(original) {
  if (original.get_width() <= maxSide && original.get_height() <= maxSide && bytes.length <= maxInlineBytes && mimeType !== 'image/bmp') return null
  const scale = Math.min(1, maxSide / Math.max(original.get_width(), original.get_height()))
  let width = Math.max(1, Math.round(original.get_width() * scale))
  let height = Math.max(1, Math.round(original.get_height() * scale))
  while (true) {
    let preview = photon.resize(original, width, height, photon.SamplingFilter.Lanczos3)
    try {
      if (orientation >= 5 && orientation <= 8) {
        const rotated = photon.rotate(preview, orientation <= 6 ? 90 : 270)
        preview.free()
        preview = rotated
      }
      if ([2, 3, 5, 7].includes(orientation)) photon.fliph(preview)
      if (orientation === 3 || orientation === 4) photon.flipv(preview)
      let encoded = preview.get_bytes()
      let mimeType = 'image/png'
      if (encoded.length > maxInlineBytes) {
        encoded = preview.get_bytes_jpeg(80)
        mimeType = 'image/jpeg'
      }
      if (encoded.length <= maxInlineBytes) {
        return { bytes: encoded, mimeType, width: preview.get_width(), height: preview.get_height() }
      }
    } finally { preview.free() }
    width = Math.max(1, Math.floor(width * 0.75))
    height = Math.max(1, Math.floor(height * 0.75))
  }
}

let original
try {
  original = photon.PhotonImage.new_from_byteslice(bytes)
  parentPort.postMessage(preparePreview(original))
} catch {
  throw new Error('无法解码图片，请检查文件是否完整。')
} finally { original?.free() }

