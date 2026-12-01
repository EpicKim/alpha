import assert from 'node:assert/strict'
import { lookup } from 'node:dns/promises'
import test from 'node:test'
import { prepareWorkspaceCommand } from './command-sandbox'

test('macOS terminal sandbox resolves external hosts', { skip: process.platform !== 'darwin' }, async t => {
  const host = 'example.com'
  const resolution = await lookup(host).catch(() => undefined)
  if (!resolution) return t.skip('host DNS is unavailable')

  const command = `${JSON.stringify(process.execPath)} -e ${JSON.stringify(
    `require('node:dns').lookup(${JSON.stringify(host)}, error => process.exit(error ? 1 : 0))`,
  )}`
  const sandbox = await prepareWorkspaceCommand(process.cwd(), command)
  t.after(() => sandbox.cleanup())
  const child = sandbox.launch()
  let stderr = ''
  child.stdout.resume()
  child.stderr.setEncoding('utf8')
  child.stderr.on('data', chunk => { stderr += chunk })
  const code = await new Promise<number | null>(resolve => child.once('close', resolve))

  assert.equal(code, 0, stderr)
})

test('macOS sandbox lets SSH resolve the local account', { skip: process.platform !== 'darwin' }, async t => {
  const sandbox = await prepareWorkspaceCommand(process.cwd(), '/usr/bin/ssh -G -F /dev/null localhost')
  t.after(() => sandbox.cleanup())
  const child = sandbox.launch()
  child.stdout.resume()
  let stderr = ''
  child.stderr.setEncoding('utf8')
  child.stderr.on('data', chunk => { stderr += chunk })
  const code = await new Promise<number | null>(resolve => child.once('close', resolve))
  assert.equal(code, 0, stderr)
})
