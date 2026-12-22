import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { lstat } from 'node:fs/promises'
import { basename, dirname, join, sep } from 'node:path'
import { Minimatch } from 'minimatch'
import { Type } from '@mariozechner/pi-ai'
import type { PromptTool } from './tool-prompt'

export const grepDescription = 'Fast recursive file content search with ripgrep. Respects .gitignore, skips .git and symlinks. Returns paths and line numbers, up to 50 KiB, 500 characters per line and 15 seconds.'

const parameters = Type.Object({
  pattern: Type.String({ minLength: 1, maxLength: 8192, description: 'Ripgrep regex, or plain text with literal=true.' }),
  path: Type.Optional(Type.String({ description: 'Directory or file, default: workspace root.' })),
  glob: Type.Optional(Type.String({ minLength: 1, maxLength: 1024, description: 'File filter relative to path, e.g. *.{swift,m,h} or src/**/*.ts.' })),
  ignoreCase: Type.Optional(Type.Boolean()),
  literal: Type.Optional(Type.Boolean()),
  context: Type.Optional(Type.Integer({ minimum: 0, maximum: 100, description: 'Lines before and after each match.' })),
  limit: Type.Optional(Type.Integer({ minimum: 1, maximum: 5000, description: 'Maximum matching lines across all files (default 100).' })),
})

export function grepTool(resolvePath: (path: string, signal?: AbortSignal) => Promise<string>): PromptTool<typeof parameters> {
  return {
    name: 'grep', label: '搜索文件内容', parameters,
    description: grepDescription,
    async execute(_id, { pattern, path = '.', glob, ignoreCase, literal, context = 0, limit = 100 }, signal) {
      const target = await resolvePath(path, signal)
      if (target.split(sep).some(part => part.toLowerCase() === '.git')) throw new Error('搜索范围不包括 .git。')
      const info = await lstat(target)
      if (!info.isDirectory() && !info.isFile()) throw new Error('请选择目录或普通文件。')
      const directory = info.isDirectory() ? target : dirname(target)
      // Bound long lines in rg itself: JSON mode would send entire minified files and every submatch to Node.
      const args = ['--no-config', '--hidden', '--no-require-git', '--color=never', '--line-buffered',
        '--with-filename', '--null', '--line-number', '--no-heading', '--no-context-separator',
        '--max-columns=500', '--max-columns-preview', `--max-count=${limit}`]
      if (ignoreCase) args.push('--ignore-case')
      if (literal) args.push('--fixed-strings')
      if (context) args.push(`--context=${context}`)
      // Positive --glob rules override .gitignore. Filter filenames with an rg type instead,
      // then check the directory portion only for files that actually matched.
      const filter = glob?.replace(/^(!?)(?:\.\/)+/, '$1')
      const exclude = filter?.startsWith('!') ?? false
      const pathFilter = filter && (!info.isDirectory() || (!exclude && filter.includes('/')))
        ? new Minimatch(filter.replace(/^!/, ''), { dot: true, noext: true, nonegate: true, nocomment: true, braceExpandMax: 128 })
        : undefined
      if (filter && info.isDirectory()) {
        if (exclude) args.push('--glob', filter)
        else {
          const names = pathFilter ? pathFilter.globParts.map(parts => parts.at(-1)!) : [filter]
          for (const name of new Set(names)) args.push('--type-add', `alpha:${name}`)
          args.push('--type', 'alpha')
        }
      }
      args.push('--iglob', '!.git', '--', pattern, info.isDirectory() ? '.' : './' + basename(target))
      const { rgPath } = await import('@vscode/ripgrep')
      signal?.throwIfAborted()
      const child = spawn(rgPath, args, { cwd: directory, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] })
      const lines: string[] = []
      let bytes = 0, matches = 0, trailing = 0
      let lastFile = '', stopped = '', stderr = '', pending = ''
      let currentFile = '', name = ''
      const prefix = info.isDirectory() ? path : dirname(path)
      const cancel = () => child.kill()
      const stop = (reason: string) => {
        if (stopped) return
        stopped = reason
        cancel()
      }
      const timer = setTimeout(() => stop('搜索超时（15 秒）'), 15_000)
      signal?.addEventListener('abort', cancel, { once: true })
      child.stderr.setEncoding('utf8').on('data', chunk => { if (stderr.length < 4096) stderr += chunk.slice(0, 4096) })
      child.stdout.setEncoding('utf8').on('data', chunk => {
        if (stopped) return
        pending += chunk
        // --null separates the path from line numbers even for names containing colons or newlines.
        while (!stopped) {
          const nul = pending.indexOf('\0')
          if (nul < 0) return
          const end = pending.indexOf('\n', nul + 1)
          if (end < 0) return
          const file = pending.slice(0, nul)
          const row = /^(\d+)([:-])([\s\S]*)$/.exec(pending.slice(nul + 1, end).replace(/\r$/, ''))
          pending = pending.slice(end + 1)
          if (!row) continue
          const number = Number(row[1])
          const match = row[2] === ':' && matches < limit
          if (matches === limit && (file !== lastFile || number > trailing)) return stop(`达到 ${limit} 行匹配上限`)
          if (file !== currentFile) {
            currentFile = file
            const relative = file.replace(/^\.[\\/]/, '')
            const skip = pathFilter && pathFilter.match(relative) === exclude
            name = skip ? '' : join(prefix, relative).split(sep).join('/').replace(/[\r\n]/g, '?')
          }
          if (!name) continue
          const line = match ? `${name}:${number}: ${row[3]}` : `${name}-${number}- ${row[3]}`
          bytes += Buffer.byteLength(line) + 1
          if (bytes > 50 * 1024 - 128) return stop('达到 50 KiB 输出上限')
          lines.push(line)
          if (match && ++matches === limit) {
            lastFile = file
            trailing = number + context
          }
          if (matches === limit && number >= trailing) stop(`达到 ${limit} 行匹配上限`)
        }
      })
      try {
        const [code] = await once(child, 'close')
        signal?.throwIfAborted()
        if (!stopped && code !== 0 && code !== 1) throw new Error(stderr.trim() || `ripgrep 退出码 ${code}`)
      } finally {
        clearTimeout(timer)
        signal?.removeEventListener('abort', cancel)
      }
      if (stopped) lines.push(`[${stopped}，结果可能不完整。]`)
      const text = lines.length ? lines.join('\n') : '未找到匹配项。'
      const resultSummary = `匹配 ${matches} 行` + (stopped ? `（${stopped}）` : '')
      return { content: [{ type: 'text', text }], details: { resultSummary } }
    },
  }
}
