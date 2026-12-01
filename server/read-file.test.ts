import assert from 'node:assert/strict'
import { mkdtemp, realpath, rm, symlink, unlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test, { type TestContext } from 'node:test'
import { workspaceTools } from './agents-tools'
import { readImageSupport } from './read-file'

async function fixture(t: TestContext) {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'alpha-read-')))
  t.after(() => rm(root, { recursive: true, force: true, maxRetries: 3 }))
  const read = workspaceTools(root, { readOnly: true }).find(tool => tool.name === 'read_file')!
  const page = async (path: string, offset?: number, limit?: number) => {
    const [content] = (await read.execute('test', { path, offset, limit })).content
    assert.equal(content.type, 'text')
    return content.text
  }
  return { root, read, page }
}

test('read_file pages files larger than one MiB on complete lines and reports the next offset', async t => {
  const { root, page } = await fixture(t)
  const large = '界'.repeat(10000)
  await writeFile(join(root, 'large.txt'), [large, ...Array(40).fill(large), '最后一行'].join('\r\n'))
  assert.equal((await page('large.txt')).split('\n\n')[0], large + '\r')
  assert.match(await page('large.txt'), /offset=2/)
  assert.equal(await page('large.txt', 42), '最后一行')
  await assert.rejects(page('large.txt', 43), /共 42 行.*tail -n 50 "large\.txt"/)
  await writeFile(join(root, 'lines.txt'), 'a\n'.repeat(2000) + 'tail\n')
  assert.match(await page('lines.txt'), /offset=2001/)
  assert.equal(await page('lines.txt', 2001), 'tail\n')
  assert.match(await page('lines.txt', 1, 3), /^a\na\na\n\n.*offset=4/s)
  assert.equal(await page('lines.txt', 2002), '')
  await writeFile(join(root, 'long-line.txt'), 'x'.repeat(1024 * 1024) + '\n\uFEFFtail\r\n')
  const clipped = await page('long-line.txt')
  assert.equal(clipped.split('\n\n')[0], 'x'.repeat(50 * 1024))
  assert.match(clipped, /第 1 行超出单页 50 KiB，只返回开头 51200 字节。续读该行：run_terminal 执行 tail -c \+51201 "long-line\.txt"；或用 offset=2 跳过。/)
  assert.equal(await page('long-line.txt', 2), '\uFEFFtail\r\n')
  await writeFile(join(root, 'wide.txt'), '界'.repeat(20000))
  const wide = await page('wide.txt')
  assert.equal(wide.split('\n\n')[0], '界'.repeat(17066))
  assert.match(wide, /只返回开头 51198 字节。续读该行：run_terminal 执行 tail -c \+51199 "wide\.txt"/)
  await assert.rejects(page('large.txt', 0), /正整数/)
  await assert.rejects(page('large.txt', 1, 0), /正整数/)
})

test('read_file recognizes an image without its extension and delivers it only to vision models', async t => {
  const { root, read, page } = await fixture(t)
  const data = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGP438AAAAQBAYDFKhhdAAAAAElFTkSuQmCC'
  await writeFile(join(root, 'picture'), Buffer.from(data, 'base64'))
  await writeFile(join(root, 'plain.gif'), 'ordinary text')
  assert.equal(await page('plain.gif'), 'ordinary text')
  await assert.rejects(readImageSupport.run(() => false, () => page('picture')), /不支持图片/)
  const { content } = await readImageSupport.run(() => true, () => read.execute('test', { path: 'picture' }))
  assert.deepEqual(content[1], { type: 'image', mimeType: 'image/png', data })
  await symlink(join(root, 'picture'), join(root, 'ref'))
  try { await assert.rejects(readImageSupport.run(() => true, () => page('ref')), /Symlinks/) }
  finally { await unlink(join(root, 'ref')) }
  await writeFile(join(root, 'binary.txt'), Buffer.from([255, 0, 127]))
  await assert.rejects(page('binary.txt'), /UTF-8.*run_terminal/)
})
