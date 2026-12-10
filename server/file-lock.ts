import { closeSync, openSync } from 'node:fs'
import { toNamespacedPath } from 'node:path'
import { constants } from 'node:os'
import koffi from 'koffi'

// Leave the lock file in place. The kernel releases ownership when the handle closes,
// including when a process exits without running its shutdown handlers.
function bindLock(): (path: string) => (() => void) | undefined {
  if (process.platform === 'win32') {
    const kernel = koffi.load('kernel32.dll')
    const open = kernel.func('intptr_t __stdcall CreateFileW(const char16_t *, uint32_t, uint32_t, void *, uint32_t, uint32_t, void *)')
    const close = kernel.func('int __stdcall CloseHandle(intptr_t)')
    const lastError = kernel.func('uint32_t __stdcall GetLastError()')
    return path => {
      const handle = open(toNamespacedPath(path), 0xc0000000, 0, null, 4, 0x80, null)
      if (BigInt(handle) !== -1n) return () => { close(handle) }
      const code = lastError()
      if (code !== 32) throw new Error(`无法锁定 ${path} (Win32 ${code})`)
    }
  }
  const flock = koffi.load(null).func('int flock(int fd, int operation)')
  return path => {
    const fd = openSync(path, 'a', 0o600)
    if (flock(fd, 2 | 4) === 0) return () => closeSync(fd)
    const code = koffi.errno()
    closeSync(fd)
    if (code !== constants.errno.EAGAIN) throw new Error(`无法锁定 ${path} (errno ${code})`)
  }
}
let acquire: ReturnType<typeof bindLock>
export function tryFileLock(path: string) {
  acquire ??= bindLock()
  return acquire(path)
}
