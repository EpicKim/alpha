import assert from 'node:assert/strict'
import { mkdtemp, mkdir, realpath, rename, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, relative, sep } from 'node:path'
import test, { type TestContext } from 'node:test'
import { workspacePrompt } from './agents-tools'

async function fixture(t: TestContext) {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'alpha-context-')))
  const globalDir = join(root, 'global')
  await mkdir(globalDir)
  const previous = process.env.PI_CODING_AGENT_DIR
  process.env.PI_CODING_AGENT_DIR = globalDir
  t.after(async () => {
    if (previous === undefined) delete process.env.PI_CODING_AGENT_DIR
    else process.env.PI_CODING_AGENT_DIR = previous
    await rm(root, { recursive: true, force: true })
  })
  async function entries(dir?: string) {
    const prompt = await workspacePrompt(dir, AbortSignal.timeout(5000))
    const line = prompt.split('\n').at(-1)!
    const files: { path: string; content: string; excerpt?: boolean }[] = JSON.parse(line)
    return files.filter(file => file.path.startsWith(root + sep))
  }
  return { root, globalDir, entries }
}

test('project context loads global then root-to-cwd instructions, respecting priority and file boundaries', async t => {
  const { root, globalDir, entries } = await fixture(t)
  const cwd = join(root, 'project', 'lib')
  await mkdir(cwd, { recursive: true })
  await writeFile(join(globalDir, 'AGENTS.md'), 'unused global')
  await writeFile(join(globalDir, 'AGENTS.override.md'), '\uFEFFglobal override')
  await writeFile(join(root, 'CLAUDE.MD'), 'parent')
  await writeFile(join(root, 'project', 'AGENTS.md'), 'unused repo')
  await writeFile(join(root, 'project', 'AGENTS.override.md'), 'repo override')
  await mkdir(join(cwd, 'AGENTS.override.md'))
  await writeFile(join(cwd, 'private.txt'), 'unrelated')
  if (process.platform !== 'win32') await symlink(join(cwd, 'private.txt'), join(cwd, 'AGENTS.md'))
  await writeFile(join(cwd, 'CLAUDE.md'), 'nested')
  assert.deepEqual((await entries(cwd)).map(entry => entry.content), ['global override', 'parent', 'repo override', 'nested'])
  const prompt = await workspacePrompt(cwd, AbortSignal.timeout(5000))
  assert.equal(prompt.split('\n')[1], '工作目录：' + JSON.stringify(cwd) + '（shell 每条命令都在此目录启动，相对路径以此为基准，无需 cd 到该目录）')
  assert.deepEqual((await entries()).map(entry => entry.content), ['global override'])
  assert.deepEqual((await entries(globalDir)).map(entry => entry.content), ['global override', 'parent'])

  await writeFile(join(cwd, 'CLAUDE.md'), 'x'.repeat(16001))
  const excerpt = (await entries(cwd)).at(-1)!
  assert.equal(excerpt.excerpt, true)
  assert.equal(excerpt.content.length, 16000)
  await assert.rejects(workspacePrompt(cwd, AbortSignal.abort()), { name: 'AbortError' })
})

test('nested linked worktree shadows only the main checkout file of the same name', async t => {
  const { root, entries } = await fixture(t)
  const repo = join(root, 'repo')
  const checkout = join(repo, 'worktrees', 'feature')
  const gitDir = join(repo, '.git', 'worktrees', 'feature')
  const subdir = join(checkout, 'src')
  await mkdir(subdir, { recursive: true })
  await mkdir(gitDir, { recursive: true })
  await writeFile(join(gitDir, 'HEAD'), 'ref: refs/heads/feature\n')
  await writeFile(join(gitDir, 'commondir'), '../..\n')
  await writeFile(join(checkout, '.git'), 'gitdir: ' + relative(checkout, gitDir) + '\n')
  await writeFile(join(root, 'AGENTS.md'), 'outer')
  await writeFile(join(repo, 'AGENTS.md'), 'main repo')
  await writeFile(join(checkout, 'AGENTS.md'), 'worktree')
  const contents = async () => (await entries(subdir)).map(file => file.content)
  assert.deepEqual(await contents(), ['outer', 'worktree'])
  await rename(join(repo, 'AGENTS.md'), join(repo, 'CLAUDE.md'))
  assert.deepEqual(await contents(), ['outer', 'main repo', 'worktree'])
  await rm(join(checkout, 'AGENTS.md'))
  assert.deepEqual(await contents(), ['outer', 'main repo'])
})
