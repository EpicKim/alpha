import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdir, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { click } from './ego-ui.mjs'

// Runs in the workspace-switch fixture with isolated A/B directories and a bare remote.
export async function verifyGitPanel({ page, root, a, b, add, switchTo, selectChat, a2 }) {
  function git(cwd, ...args) {
    execFileSync('git', ['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', '-c', 'commit.gpgSign=false', ...args], { cwd })
  }
  const file = join(a, 'change.txt')
  const write = line => writeFile(file, line + '\n')
  const rows = (group, path) => `[data-group="${group}"] button[title^="${path} ·"]`
  const hidden = () => page.waitForFunction(() => !document.querySelector('.git-files, .git-primary'))
  const closed = () => page.waitForFunction(() => !document.querySelector('dialog.preview-modal[open]'))
  async function dismissPatch() {
    await click(page, 'dialog.preview-modal button[aria-label="关闭"]')
    await closed()
  }
  const pushOne = () => page.waitForFunction(() => document.querySelector('.git-primary')?.textContent === 'Push（1）')
  const patch = (removed, added) => page.waitForFunction(({ removed, added }) => {
    const line = kind => document.querySelector(`.git-patch [data-kind="${kind}"]`)?.textContent.trimEnd()
    return line('del') === (removed && '−' + removed) && line('add') === '+' + added
  }, { removed, added }, { timeout: 15000 })

  await page.evaluate(() => {
    window.gitReads = {}
    const original = window.fetch.bind(window)
    window.fetch = async (url, init) => {
      const response = await original(url, init)
      if (url === '/api/workspaces/git-changes' && response.ok) {
        const { workspacePath } = JSON.parse(init.body)
        window.gitReads[workspacePath] = (window.gitReads[workspacePath] ?? 0) + 1
      }
      return response
    }
  })
  const reads = dir => page.evaluate(dir => window.gitReads[dir] ?? 0, dir)
  const waitReads = (dir, count) => page.waitForFunction(({ dir, count }) => window.gitReads[dir] >= count, { dir, count }, { timeout: 30000 })
  async function expandPanel() {
    await page.waitForSelector('.mgr-git > .workspace-panel-heading', { state: 'visible' })
    if (await page.evaluate(() => !!document.querySelector('.mgr-git > .workspace-panel-heading[aria-expanded="false"]'))) {
      await click(page, '.mgr-git > .workspace-panel-heading')
    }
  }
  git(a, 'init', '-q'); await write('A'); git(a, 'add', '.'); git(a, 'commit', '-qm', 'base')
  const remote = join(root, 'remote.git'); git(root, 'init', '--bare', '-q', remote); git(a, 'remote', 'add', 'origin', remote)
  git(b, 'init', '-q'); await writeFile(join(b, 'B-only.txt'), 'B only\n')
  await switchTo(a); await waitReads(a, 2); await expandPanel(); await pushOne(); await click(page, '.git-primary'); await hidden()
  const fresh = join(a, 'fresh.txt')
  await writeFile(fresh, 'first\n'); await click(page, rows('untracked', 'fresh.txt')); await patch(undefined, 'first')
  await rm(fresh); await hidden(); await writeFile(fresh, 'again\n'); await page.waitForSelector(rows('untracked', 'fresh.txt'))
  await rm(fresh); await hidden()
  console.log('PASS existing pending commit, first push and clean → untracked → clean')

  await write('B'); git(a, 'add', 'change.txt'); await write('C')
  await click(page, rows('staged', 'change.txt')); await patch('A', 'B')
  await dismissPatch(); await click(page, rows('unstaged', 'change.txt')); await patch('B', 'C')
  assert.equal(await page.evaluate(() => document.querySelector('.git-files section').dataset.group), 'unstaged')
  await write('D'); await patch('B', 'D')
  await dismissPatch()
  await click(page, '.git-primary'); await page.fill('[aria-label="提交说明"]', 'work in progress')
  await selectChat(a2)
  assert.equal(await page.evaluate(() => document.querySelector('[aria-label="提交说明"]')?.value), 'work in progress')
  await click(page, 'loc=role:button[name="取消"]')
  await click(page, rows('staged', 'change.txt')); await patch('A', 'B')
  console.log('PASS external save refreshes open patch and switching chats preserves repository changes')

  await dismissPatch(); await click(page, rows('unstaged', 'change.txt')); await patch('B', 'D')
  git(a, 'add', 'change.txt'); await closed(); await click(page, rows('staged', 'change.txt')); await patch('A', 'D')
  git(a, 'reset', '-q', 'HEAD'); await closed(); await click(page, rows('unstaged', 'change.txt')); await patch('A', 'D')
  git(a, 'add', 'change.txt'); git(a, 'commit', '-qm', 'D'); await pushOne(); await closed()
  await write('E'); await click(page, rows('unstaged', 'change.txt')); await patch('D', 'E')
  assert.deepEqual(await page.evaluate(() => Array.from(document.querySelectorAll('.git-actions button'), el => el.textContent)), ['全部丢弃', '提交'])
  const discard = '.git-action-row button:first-child'
  await dismissPatch(); await click(page, discard); await click(page, 'loc=role:button[name="取消"]')
  await click(page, rows('unstaged', 'change.txt')); await patch('D', 'E'); await dismissPatch()
  await click(page, discard); await click(page, '.git-danger'); await pushOne(); await closed()
  await switchTo(b); await expandPanel(); await click(page, rows('untracked', 'B-only.txt')); await patch(undefined, 'B only')
  assert.deepEqual(await page.evaluate(() => [...document.querySelectorAll('.git-files button span')].map(el => el.textContent)), ['B-only.txt'])
  await dismissPatch()
  const plain = join(root, 'plain'); await mkdir(plain); await add(plain); await waitReads(plain, 1); await hidden()
  const before = await reads(a); await write('outside'); await waitReads(plain, 3); await hidden()
  assert.equal(await reads(a), before)
  console.log('PASS pending push hidden until workspace is clean, A → B → non-Git')
}
