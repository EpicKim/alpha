import photon from '@silvia-odwyer/photon-node'
import type { Snapshot } from './desktop-window'

// Compact 3×5 numerals at 2×. Paint only the copy sent to the model: neither
// the live preview nor the driver's capture_id ever sees annotated pixels.
const digits = [0o75557, 0o26227, 0o71747, 0o71717, 0o55711, 0o74717, 0o74757, 0o71111, 0o75757, 0o75717]
export function numberedImage({ image, elements, width, height }: Snapshot) {
  if (!image || !width || !height || !elements.size) return image
  const labels: { x: number; y: number; w: number; text: string }[] = []
  for (const [index, { center }] of elements) {
    if (!center) continue
    const [cx, cy] = center, text = String(index), w = text.length * 8 + 4
    if (width < w || height < 16) continue
    const x = Math.min(width - w, Math.max(0, cx - Math.floor(w / 2)))
    const y = cy >= 17 ? cy - 17 : Math.min(height - 16, cy + 2)
    if (!labels.some(l => l.x < x + w && x < l.x + l.w && Math.abs(l.y - y) < 17)) labels.push({ x, y, w, text })
  }
  if (!labels.length) return image
  const source = photon.PhotonImage.new_from_byteslice(Buffer.from(image, 'base64'))
  let pixels: Uint8Array
  try { pixels = source.get_raw_pixels() } finally { source.free() }
  const white = [255, 255, 255, 255], blue = [0, 69, 194, 255]
  for (const { x, y, w, text } of labels) {
    for (let j = 0; j < 16; j++) for (let i = 0; i < w; i++) {
      const col = (i - 3) >> 1, row = (j - 3) >> 1
      const glyph = digits[Number(text[col >> 2])]
      const ink = row >= 0 && row < 5 && col % 4 !== 3 && (glyph & (1 << (14 - row * 3 - col % 4)))
      pixels.set(ink || !i || !j || j === 15 || i === w - 1 ? white : blue, ((y + j) * width + x + i) * 4)
    }
  }
  const marked = new photon.PhotonImage(pixels, width, height)
  try { return Buffer.from(marked.get_bytes()).toString('base64') } finally { marked.free() }
}
