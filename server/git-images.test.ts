import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { gitSnapshot } from './git-changes'
import { gitImageRequest } from './git-images'
import { HttpError, json } from './http'
import { mediaRequest } from './media'

test('image previews follow each side of the selected diff in a workspace subdirectory', async t => {
  const root = await mkdtemp(join(tmpdir(), 'alpha-git-images-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const workspacePath = join(root, 'sub')
  await mkdir(workspacePath)
  const git = (...args: string[]) => execFileSync('git', ['-c', 'user.name=Fixture', '-c', 'user.email=test@example.invalid', '-c', 'commit.gpgSign=false', ...args], { cwd: workspacePath })
  const server = createServer(async (req, res) => {
    const url = new URL(req.url!, 'http://localhost')
    try {
      if (url.pathname === '/api/media') await mediaRequest(req, res, url, workspacePath, root)
      else if (url.pathname === '/api/workspaces/git-image') await gitImageRequest(req, res, url.searchParams)
      else json(res, 404, {})
    } catch (err) { json(res, err instanceof HttpError ? err.status : 500, {}) }
  })
  await new Promise<void>(done => server.listen(0, '127.0.0.1', done))
  t.after(() => new Promise<void>(done => server.close(() => done())))
  const base = 'http://127.0.0.1:' + (server.address() as AddressInfo).port
  const path = '[图] #100%.svg'
  const file = join(workspacePath, path)
  const svg = (color: string) => '<svg xmlns="http://www.w3.org/2000/svg"><circle r="10" fill="' + color + '"/></svg>\n'
  async function check(group: string, before?: string, after?: string) {
    const diff = (await gitSnapshot({ workspacePath, group, path })).diff
    assert.ok(diff?.patch)
    const sides = Object.entries({ before, after }).filter(([, color]) => color)
    assert.deepEqual(diff.images?.map(image => image.side), sides.map(([side]) => side))
    for (const [index, image] of diff.images!.entries()) {
      const response = await fetch(base + image.url, { headers: { 'Sec-Fetch-Site': 'same-origin' } })
      assert.equal(response.status, 200)
      assert.equal(response.headers.get('content-type'), 'image/svg+xml')
      assert.equal(await response.text(), svg(sides[index][1]!))
    }
  }
  execFileSync('git', ['init', '-q', root])
  await writeFile(file, svg('red'))
  await check('untracked', undefined, 'red')
  git('add', '.')
  await check('staged', undefined, 'red')
  git('commit', '-qm', 'base')
  await writeFile(file, svg('green'))
  git('add', '.')
  await writeFile(file, svg('blue'))
  await check('staged', 'red', 'green')
  await check('unstaged', 'green', 'blue')
  await rm(file)
  await check('unstaged', 'green')
  git('add', '-u')
  await check('staged', 'red')

  const binaryPath = '新增.png'
  const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+j23kAAAAASUVORK5CYII=', 'base64')
  await writeFile(join(workspacePath, binaryPath), png)
  const binary = (await gitSnapshot({ workspacePath, group: 'untracked', path: binaryPath })).diff
  assert.match(binary?.note ?? '', /二进制/)
  const response = await fetch(base + binary!.images![0].url)
  assert.deepEqual(Buffer.from(await response.arrayBuffer()), png)
})
