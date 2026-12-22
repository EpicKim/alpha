import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import type { ToolCall } from '../shared/tool-call'
import { randomUUID } from 'node:crypto'
import { constants } from 'node:fs'
import { lstat, mkdir, open, rename, rm } from 'node:fs/promises'
import { homedir } from 'node:os'
import { basename, dirname, isAbsolute, join, parse, relative, resolve, sep } from 'node:path'
import type { Stats } from 'node:fs'
import { Type } from '@mariozechner/pi-ai'
import type { PromptTool } from './tool-prompt'
import type { FileOperation } from '../shared/file-access'
import { authorizeFile, hasFileAccessContext } from './file-access'
import { grepTool } from './grep'
import { readWorkspaceFile } from './read-file'
import { isAttachmentPath } from './store'

// The selected workspace is already canonical. Do not rebase it on a link
// installed in its place while an agent is running. Include every ancestor.
async function checkComponents(target: string) {
  let current = parse(target).root
  for (const part of relative(current, target).split(sep).filter(Boolean)) {
    current = join(current, part)
    try {
      if ((await lstat(current)).isSymbolicLink()) throw new Error('Symlinks are outside this tool’s scope.')
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
    }
  }
}

function validatePath(path: string) {
  const windows = process.platform === 'win32'
  const local = windows ? path.replace(/^[a-z]:[\\/]/i, '') : path
  if (/[:\x00-\x1f\u202a-\u202e\u2066-\u2069]/u.test(local)) throw new Error('无效的文件路径。')
  if (!windows) return
  const reserved = /^(?:con|prn|aux|nul|com[1-9¹²³]|lpt[1-9¹²³]|conin\$|conout\$)(?:\.|$)/i
  const ambiguous = local.split(/[\\/]/).some(p => p !== '.' && p !== '..' && (/[ .]$/.test(p) || reserved.test(p)))
  if (/^[\\/]{2}/.test(path) || ambiguous) throw new Error('无效的 Windows 本机路径。')
}

export async function workspacePath(root: string, path: string, operation: FileOperation | 'grep', signal?: AbortSignal) {
  if (!hasFileAccessContext() && isAbsolute(path)) throw new Error('Use a relative workspace path. Path is outside the workspace.')
  validatePath(path)
  const target = resolve(root, path)
  const rel = relative(root, target)
  const outside = isAbsolute(rel) || rel === '..' || rel.startsWith('..' + sep)
  if (outside && !(operation === 'read_file' && isAttachmentPath(target))) await authorizeFile(operation, target, signal)
  signal?.throwIfAborted()
  await checkComponents(target)
  return target
}

function result(text: string, resultSummary: string, diff?: ToolCall['diff']) {
  return { content: [{ type: 'text' as const, text }], details: { resultSummary, ...(diff && { diff }) } }
}

// Compare the two versions involved in this atomic write, under its path lock.
// Numstat precedes the patch, so counts stay exact even when the preview is clipped.
const run = promisify(execFile)
const previewLimit = 32 * 1024
async function writeDiff(before: string, after: string, signal?: AbortSignal): Promise<ToolCall['diff']> {
  try {
    await run('git', ['diff', '--no-index', '--no-ext-diff', '--no-textconv', '--no-color', '--numstat', '--patch', '--', before, after],
      { signal, timeout: 10000, maxBuffer: 4 * previewLimit })
  } catch (error) {
    const failure = error as { code?: number | string; stdout?: string }
    const clipped = failure.code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER'
    if (failure.code !== 1 && !clipped) return
    const output = failure.stdout ?? ''
    const counts = /^(\d+)\t(\d+)\t/.exec(output)
    if (!counts || !(+counts[1] || +counts[2])) return
    const hunk = output.indexOf('\n@@ ')
    const body = hunk < 0 ? '' : output.slice(hunk + 1).replace(/\n$/, '')
    return { added: +counts[1], deleted: +counts[2], patch: body.slice(0, previewLimit),
      ...(clipped || body.length > previewLimit ? { truncated: true } : {}) }
  }
}

async function openWorkspaceFile(target: string) {
  const info = await lstat(target)
  if (!info.isFile()) throw new Error('Choose a regular file.')
  const handle = await open(target, constants.O_RDONLY | constants.O_NONBLOCK | constants.O_NOFOLLOW)
  try {
    await checkComponents(target)
    const actual = await handle.stat()
    if (actual.dev !== info.dev || actual.ino !== info.ino || !actual.isFile()) throw new Error('文件已变化。')
    return { handle, info: actual }
  } catch (error) {
    await handle.close()
    throw error
  }
}

async function readText(target: string, signal?: AbortSignal) {
  const { handle, info } = await openWorkspaceFile(target)
  try {
    if (info.size > 1024 * 1024) throw new Error('Choose a text file of at most 1 MiB.')
    const bytes = await handle.readFile({ signal })
    return { bytes, info }
  } finally { await handle.close() }
}

const contextNames = ['AGENTS.override.md', 'AGENTS.md', 'AGENTS.MD', 'CLAUDE.md', 'CLAUDE.MD']
const contextLimit = 16000

async function directoryContext(dir: string, signal: AbortSignal) {
  for (const name of contextNames) {
    signal.throwIfAborted()
    const path = join(dir, name)
    try {
      const { bytes } = await readText(path, signal)
      const content = new TextDecoder('utf-8', { fatal: true }).decode(bytes)
      return { path, content: content.slice(0, contextLimit), ...(content.length > contextLimit && { excerpt: true }) }
    } catch {
      // A missing, inaccessible or non-regular candidate can fall back to the next name.
      signal.throwIfAborted()
    }
  }
}

type ProjectContext = NonNullable<Awaited<ReturnType<typeof directoryContext>>>

// Only a nested linked worktree shadows a same-named file in its main checkout.
// Git metadata can select which discovered ancestor to skip, never a new instruction path.
async function shadowedContext(dirs: string[], files: ProjectContext[], signal: AbortSignal) {
  if (files.length < 2) return
  for (const dir of dirs) {
    signal.throwIfAborted()
    const marker = join(dir, '.git')
    const stat = await lstat(marker).catch(() => undefined)
    if (!stat) continue
    if (!stat.isFile()) return
    try {
      const local = files.find(file => !relative(dir, dirname(file.path)))
      if (!local) return
      const pointer = (await readText(marker, signal)).bytes.toString().trim()
      if (!pointer.startsWith('gitdir: ')) return
      const gitDir = resolve(dir, pointer.slice(8))
      if (!(await lstat(join(gitDir, 'HEAD'))).isFile()) return
      const commonDir = resolve(gitDir, (await readText(join(gitDir, 'commondir'), signal)).bytes.toString().trim())
      const main = dirname(commonDir)
      if (relative(join(main, '.git'), commonDir) || !relative(main, dir)) return
      return files.find(file => !relative(file.path, join(main, basename(local.path))))
    } catch {
      signal.throwIfAborted()
      return
    }
  }
}

export async function workspacePrompt(cwd: string | undefined, signal: AbortSignal) {
  const location = cwd ? '\n工作目录：' + JSON.stringify(cwd) + '（shell 每条命令都在此目录启动，相对路径以此为基准，无需 cd 到该目录）' : ''
  const home = homedir()
  const agentDir = process.env.PI_CODING_AGENT_DIR || join(home, '.pi', 'agent')
  const globalDir = resolve(agentDir === '~' ? home : /^~[\\/]/.test(agentDir) ? join(home, agentDir.slice(2)) : agentDir)
  const dirs: string[] = []
  if (cwd) {
    let dir = resolve(cwd)
    for (;;) {
      dirs.push(dir)
      const parent = dirname(dir)
      if (dir === parent) break
      dir = parent
    }
  }
  const [global, ...ancestors] = await Promise.all([globalDir, ...dirs].map(dir => directoryContext(dir, signal)))
  const files = ancestors.filter((file): file is ProjectContext => file !== undefined)
  const shadowed = await shadowedContext(dirs, files, signal)
  const ordered = files.reverse().filter(file => file !== shadowed && (!global || relative(global.path, file.path)))
  if (global) ordered.unshift(global)
  if (!ordered.length) return location
  return location + '\n项目约定按全局、上级目录、当前目录的顺序列出。越接近工作目录的约定越具体。本轮用户明确要求优先，并遵守工具权限和回复格式。excerpt 表示节选。\n'
    + JSON.stringify(ordered)
}

// Workflow specialists can edit the same file concurrently within one run.
const writes = new Map<string, Promise<unknown>>()
async function withWriteLock<T>(target: string, fn: () => Promise<T>): Promise<T> {
  const next = (writes.get(target) ?? Promise.resolve()).catch(() => {}).then(fn)
  writes.set(target, next)
  try { return await next }
  finally { if (writes.get(target) === next) writes.delete(target) }
}

async function saveText(target: string, content: string, signal?: AbortSignal, expected?: Stats) {
  await mkdir(dirname(target), { recursive: true, mode: 0o700 })
  await checkComponents(target)
  const existing = await lstat(target).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== 'ENOENT') throw error
    return undefined
  })
  if (existing && !existing.isFile()) throw new Error('Choose a regular file.')
  const mode = existing ? existing.mode & 0o777 : undefined
  const temp = join(dirname(target), '.pi-' + randomUUID() + '.tmp')
  const bytes = Buffer.from(content, 'utf8')
  const handle = await open(temp, 'wx', mode)
  try {
    try {
      await checkComponents(temp)
      await handle.writeFile(bytes, { signal })
      if (mode !== undefined) await handle.chmod(mode)
    } finally { await handle.close() }
    await checkComponents(target)
    const diff = await writeDiff(existing ? target : '/dev/null', temp, signal)
    signal?.throwIfAborted()
    if (expected) {
      const current = await lstat(target)
      if (current.dev !== expected.dev || current.ino !== expected.ino || current.ctimeMs !== expected.ctimeMs)
        throw new Error('文件已变化，请重新读取后编辑。')
    }
    await rename(temp, target)
    return { size: bytes.length, diff }
  } finally {
    await checkComponents(temp)
    await rm(temp, { force: true })
  }
}

type Replacement = { oldText: string; newText: string }

function editArguments(input: unknown) {
  if (!input || typeof input !== 'object' || !('path' in input) || typeof input.path !== 'string')
    throw new Error('请提供要编辑的文件路径。')
  const legacy = 'oldText' in input || 'newText' in input
  if (legacy && 'edits' in input) throw new Error('请将所有替换放入同一个 edits 数组。')
  const edits = legacy ? [input] : 'edits' in input ? input.edits : undefined
  if (!Array.isArray(edits) || !edits.length) throw new Error('edits 至少需要一项替换。')
  if (!edits.every((edit): edit is Replacement => edit && typeof edit.oldText === 'string' &&
    edit.oldText.length > 0 && typeof edit.newText === 'string'))
    throw new Error('每项替换都需要非空的 oldText 和字符串 newText。')
  return { path: input.path, edits: edits.map(({ oldText, newText }) => ({ oldText, newText })) }
}

function preserveLineEndings(content: string, start: number, end: number, replacement: string) {
  if (!replacement.includes('\n')) return replacement
  let nearby = content.indexOf('\n', start)
  if (nearby < 0) nearby = content.lastIndexOf('\n', start)
  if (nearby < 0) return replacement
  const localEnding = content[nearby - 1] === '\r' ? '\r\n' : '\n'
  const original = content.slice(start, end).split(/(\r?\n)/)
  const updated = replacement.split(/(\r?\n)/)
  // Odd indices hold the terminators. Anchor shared trailing lines before assigning
  // endings by position so inserting or deleting lines does not shift their style.
  let oldEnding = original.length - 2
  let newEnding = updated.length - 2
  while (oldEnding > 0 && newEnding > 0 && original[oldEnding - 1] === updated[newEnding - 1]) {
    updated[newEnding] = original[oldEnding]
    oldEnding -= 2
    newEnding -= 2
  }
  const fallback = original[oldEnding] ?? localEnding
  for (let i = 1; i <= newEnding; i += 2) updated[i] = i <= oldEnding ? original[i] : fallback
  return updated.join('')
}

function applyEdits(content: string, edits: Replacement[]) {
  const searchable = content.replaceAll('\r\n', '\n')
  const matches = edits.map(({ oldText, newText }, index) => {
    const needle = oldText.replaceAll('\r\n', '\n')
    const start = searchable.indexOf(needle)
    if (start < 0) throw new Error(`第 ${index + 1} 项没有找到原文，请重新读取文件。`)
    if (searchable.indexOf(needle, start + 1) !== -1) throw new Error(`第 ${index + 1} 项原文匹配多处，请提供更多上下文。`)
    return { start, end: start + needle.length, newText }
  }).sort((a, b) => a.start - b.start)

  // Translate the sorted match boundaries back to offsets in the original text.
  let removed = 0
  let nextCRLF = content.indexOf('\r\n')
  function originalOffset(offset: number) {
    while (nextCRLF >= 0 && nextCRLF < offset + removed) {
      removed++
      nextCRLF = content.indexOf('\r\n', nextCRLF + 2)
    }
    return offset + removed
  }
  const parts: string[] = []
  let cursor = 0
  for (const [index, match] of matches.entries()) {
    if (index && match.start < matches[index - 1].end) throw new Error('替换范围重叠，请合并为一项替换。')
    const start = originalOffset(match.start)
    const end = originalOffset(match.end)
    parts.push(content.slice(cursor, start), preserveLineEndings(content, start, end, match.newText))
    cursor = end
  }
  parts.push(content.slice(cursor))
  return parts.join('')
}

export function workspaceTools(cwd: string, { readOnly = false } = {}): PromptTool[] {
  const pathSchema = Type.Object({ path: Type.String({ description: 'Workspace-relative path. The alpha may request an absolute local path with user authorization.' }) })
  const writeSchema = Type.Object({ path: Type.String(), content: Type.String() })
  const readSchema = Type.Object({
    path: pathSchema.properties.path,
    offset: Type.Optional(Type.Integer({ minimum: 1, description: 'First line to read (1-based).' })),
    limit: Type.Optional(Type.Integer({ minimum: 1, description: 'Maximum number of lines to return.' })),
  })
  const read: PromptTool<typeof readSchema> = {
    name: 'read', label: '读取文件', description: 'Read UTF-8 text in pages of up to 2000 lines or 50 KiB. Continue with the returned offset to read more. A line longer than one page is returned truncated, with the shell command to continue it. For vision models, attach a PNG, JPEG, GIF, WebP or BMP image (up to 32 MiB and 32 megapixels), resized when needed.', parameters: readSchema,
    async execute(_id, { path, offset, limit }, signal) {
      const target = await workspacePath(cwd, path, 'read_file', signal)
      const { handle, info } = await openWorkspaceFile(target)
      try {
        return await readWorkspaceFile(handle, info.size, path, offset, limit, signal)
      } finally { await handle.close() }
    },
  }
  const grep = grepTool((path, signal) => workspacePath(cwd, path, 'grep', signal))
  if (readOnly) return [read, grep]
  const write: PromptTool<typeof writeSchema> = {
    name: 'write', label: '写入文件', description: 'Create or replace a UTF-8 text file.', parameters: writeSchema,
    async execute(_id, { path, content }, signal) {
      const target = await workspacePath(cwd, path, 'write_file', signal)
      if (target === resolve(cwd)) throw new Error('Provide a file name.')
      return withWriteLock(target, async () => {
        const { size, diff } = await saveText(target, content, signal)
        return result('Saved ' + path, `已写入 ${size} 字节`, diff)
      })
    },
  }
  const editSchema = Type.Object({
    path: Type.String(),
    edits: Type.Array(Type.Object({ oldText: Type.String({ minLength: 1 }), newText: Type.String() }), { minItems: 1 }),
  })
  const edit: PromptTool<typeof editSchema> = {
    name: 'edit', label: '编辑', description: 'Batch exact replacements in one UTF-8 file. Each oldText must match one unique, non-overlapping region of the original file. All replacements are saved together.', parameters: editSchema,
    prepareArguments: editArguments,
    async execute(_id, input, signal) {
      const { path, edits } = editArguments(input)
      const target = await workspacePath(cwd, path, 'edit_file', signal)
      return withWriteLock(target, async () => {
        const { bytes, info } = await readText(target, signal)
        const content = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes)
        const { diff } = await saveText(target, applyEdits(content, edits), signal, info)
        return result(`Edited ${path} (${edits.length} replacements)`, `已替换 ${edits.length} 处`, diff)
      })
    },
  }
  return [read, write, edit, grep]
}
