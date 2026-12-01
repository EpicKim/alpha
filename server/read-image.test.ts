import assert from 'node:assert/strict'
import test from 'node:test'
import { imageSize } from 'image-size'
import { prepareReadImage } from './read-image'

function bitmap(width: number, height: number) {
  const stride = Math.ceil(width * 3 / 4) * 4
  const bytes = Buffer.alloc(54 + stride * height)
  bytes.write('BM')
  bytes.writeUInt32LE(bytes.length, 2)
  bytes.writeUInt32LE(54, 10)
  bytes.writeUInt32LE(40, 14)
  bytes.writeInt32LE(width, 18)
  bytes.writeInt32LE(height, 22)
  bytes.writeUInt16LE(1, 26)
  bytes.writeUInt16LE(24, 28)
  return bytes
}

test('converts and resizes a workspace BMP to an inline model image', async () => {
  const image = await prepareReadImage(bitmap(3000, 30), 'image/bmp')
  assert.equal(image.mimeType, 'image/png')
  const { width, height } = imageSize(Buffer.from(image.data, 'base64'))
  assert.deepEqual([width, height], [2000, 20])
  assert.match(image.note, /3000 × 30/)
  assert.match(image.note, /2000 × 20/)
})

test('rejects an excessive declared pixel count before decoding', async () => {
  const bytes = bitmap(1, 1)
  bytes.writeUInt32LE(40_000, 18)
  bytes.writeUInt32LE(40_000, 22)
  await assert.rejects(prepareReadImage(bytes, 'image/bmp'), /尺寸/)
})

test('checks that an image actually decodes before sending its bytes', async () => {
  const incomplete = bitmap(10, 10).subarray(0, 54)
  await assert.rejects(prepareReadImage(incomplete, 'image/bmp'), /解码/)
})
