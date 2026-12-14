import { Zip, ZipPassThrough } from 'fflate'
import { t } from './locale'

const readConcurrency = 16

// A stalled directory reader can omit both callbacks. Limit each batch independently.
async function readBatch<T>(request: Promise<T>) {
  let timer: ReturnType<typeof setTimeout>
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new DOMException('Read timed out', 'TimeoutError')), 30_000)
  })
  return Promise.race([request, timeout]).finally(() => clearTimeout(timer))
}

async function readEntry(entry: FileSystemEntry) {
  if (entry.isDirectory) return entry as FileSystemDirectoryEntry
  const file = await new Promise<File>((resolve, reject) => (entry as FileSystemFileEntry).file(resolve, reject))
  return { name: entry.name, bytes: new Uint8Array(await file.arrayBuffer()) }
}

export async function zipFolder(folder: FileSystemDirectoryEntry): Promise<File> {
  const parts: BlobPart[] = []
  const zip = new Zip((error, chunk) => {
    if (error) throw error
    parts.push(chunk)
  })

  function add(path: string, bytes: Uint8Array) {
    const entry = new ZipPassThrough(path)
    zip.add(entry)
    entry.push(bytes, true)
  }

  async function visit(directory: FileSystemDirectoryEntry, path: string) {
    add(path, new Uint8Array())
    const reader = directory.createReader()
    // Chromium returns at most 100 entries per call. Only an empty batch means EOF.
    while (true) {
      const entries = await readBatch(new Promise<FileSystemEntry[]>((resolve, reject) => reader.readEntries(resolve, reject)))
      if (!entries.length) break
      for (let i = 0; i < entries.length; i += readConcurrency) {
        const batch = await readBatch(Promise.all(entries.slice(i, i + readConcurrency).map(readEntry)))
        for (const item of batch) {
          if ('bytes' in item) add(path + item.name, item.bytes)
          else await visit(item, path + item.name + '/')
        }
      }
    }
  }

  try {
    await visit(folder, folder.name + '/')
    zip.end()
    // Leave room for the extension within the server's 200-character limit.
    const name = folder.name.slice(0, 196).replace(/[\uD800-\uDBFF]$/, '')
    return new File(parts, name + '.zip', { type: 'application/zip' })
  } catch (error) {
    if (error instanceof DOMException && error.name === 'TimeoutError') {
      throw new Error(t(`读取文件夹「${folder.name}」超时，请重试。`, `Reading “${folder.name}” timed out. Try again.`))
    }
    throw new Error(t(`无法打包文件夹「${folder.name}」，请检查读取权限。`, `Unable to archive “${folder.name}”. Check read permissions.`))
  }
}
